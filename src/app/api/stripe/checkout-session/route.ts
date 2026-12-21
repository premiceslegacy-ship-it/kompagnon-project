import { createHash } from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { hasOperatorMasterSecret, readOperatorRequest } from '@/lib/operator'
import { createOperatorAdminClient, isOperatorModeEnabled } from '@/lib/supabase/operator'
import { isSellableTier } from '@/lib/subscription-access'

export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {
  if (!isOperatorModeEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const stripeKey = process.env.STRIPE_SECRET_KEY?.trim()
  if (!stripeKey || !hasOperatorMasterSecret()) return NextResponse.json({ error: 'Configuration Stripe manquante' }, { status: 500 })

  const rawBody = await req.text()
  const check = readOperatorRequest<Record<string, unknown>>(rawBody, req.headers, { requireMaster: true })
  if (!check.ok) return NextResponse.json({ error: check.error }, { status: check.status })
  const body = check.body
  const sourceInstance = typeof body.source_instance === 'string' ? body.source_instance : ''
  const organizationId = typeof body.organization_id === 'string' ? body.organization_id : ''
  const returnUrl = typeof body.return_url === 'string' ? body.return_url : ''
  const tier = body.tier
  if (!sourceInstance || !organizationId || !returnUrl || !isSellableTier(tier)) {
    return NextResponse.json({ error: 'Paramètres invalides' }, { status: 400 })
  }

  const allowedSource = process.env.OPERATOR_SELF_SERVICE_SOURCE_INSTANCE?.trim() || 'atelier-app'
  if (sourceInstance !== allowedSource) return NextResponse.json({ error: 'Source instance not allowed' }, { status: 403 })

  const operator = createOperatorAdminClient()
  const [{ data: settings }, { data: subscription, error: subscriptionError }] = await Promise.all([
    operator.from('operator_client_settings').select('app_url, contact_email').eq('source_instance', sourceInstance).eq('organization_id', organizationId).maybeSingle(),
    operator.from('operator_client_subscriptions').select('billing_model, stripe_customer_id, stripe_subscription_id, stripe_status').eq('source_instance', sourceInstance).eq('organization_id', organizationId).maybeSingle(),
  ])
  if (subscriptionError) {
    console.error('[stripe/checkout-session] DB error:', subscriptionError)
    return NextResponse.json({ error: 'Erreur base de données' }, { status: 500 })
  }
  if (subscription?.billing_model === 'setup') {
    return NextResponse.json({ error: 'Cette organisation dispose d’une offre setup payée manuellement' }, { status: 409 })
  }
  if (!settings?.app_url) return NextResponse.json({ error: 'Organisation introuvable' }, { status: 404 })
  try {
    if (new URL(returnUrl).origin !== new URL(settings.app_url).origin) {
      return NextResponse.json({ error: 'URL de retour invalide' }, { status: 400 })
    }
  } catch {
    return NextResponse.json({ error: 'URL de retour invalide' }, { status: 400 })
  }
  if (subscription?.stripe_subscription_id && !['canceled', 'incomplete_expired'].includes(subscription.stripe_status || '')) {
    return NextResponse.json({ error: 'Un abonnement existe déjà pour cette organisation' }, { status: 409 })
  }

  const priceId = tier === 'pro' ? process.env.STRIPE_PRICE_PRO?.trim() : process.env.STRIPE_PRICE_EXPERT?.trim()
  if (!priceId) return NextResponse.json({ error: `Prix ${tier} non configuré` }, { status: 500 })
  const successUrl = new URL(returnUrl)
  successUrl.searchParams.set('checkout', 'success')
  successUrl.searchParams.set('session_id', '{CHECKOUT_SESSION_ID}')
  const successUrlForStripe = successUrl.toString().replace('%7BCHECKOUT_SESSION_ID%7D', '{CHECKOUT_SESSION_ID}')
  const cancelUrl = new URL('/activation?checkout=cancelled', settings.app_url).toString()

  type CheckoutReservation = {
    result?: string
    reservation_id?: string
    tier?: string
    checkout_session_id?: string | null
    checkout_url?: string | null
    expires_at?: string
  }
  const { data: claimedData, error: claimError } = await operator.rpc('claim_subscription_checkout', {
    p_source_instance: sourceInstance,
    p_organization_id: organizationId,
    p_tier: tier,
  })
  if (claimError || !claimedData || typeof claimedData !== 'object') {
    console.error('[stripe/checkout-session] reservation:', claimError?.message)
    return NextResponse.json({ error: 'Impossible de préparer le paiement sécurisé' }, { status: 500 })
  }
  let reservation = claimedData as CheckoutReservation
  if (reservation.result === 'existing') {
    if (reservation.tier === tier && reservation.checkout_url && reservation.checkout_session_id) {
      const { error: preferenceError } = await operator.from('operator_client_subscriptions').update({
        preferred_tier: tier,
        updated_at: new Date().toISOString(),
      }).eq('source_instance', sourceInstance).eq('organization_id', organizationId)
      if (preferenceError) {
        console.error('[stripe/checkout-session] preference:', preferenceError.message)
        return NextResponse.json({ error: 'Impossible de finaliser le paiement sécurisé' }, { status: 500 })
      }
      return NextResponse.json({ url: reservation.checkout_url })
    }
    if (!reservation.checkout_session_id) {
      if (reservation.tier !== tier || !reservation.reservation_id) {
        return NextResponse.json({ error: 'Un paiement est déjà en cours de préparation pour cette organisation.' }, { status: 409 })
      }
      // Reprend une réservation restée sans session après un échec réseau ou
      // un arrêt entre la réservation et son rattachement. Stripe reçoit la
      // même clé d’idempotence pour cette reservation_id.
      reservation = { ...reservation, result: 'reserved' }
    } else {
      if (!reservation.tier) {
        return NextResponse.json({ error: 'Un checkout précédent est encore actif. Réessayez dans un instant.' }, { status: 409 })
      }
      const previousSessionId = encodeURIComponent(reservation.checkout_session_id)
      const previousResponse = await fetch(`https://api.stripe.com/v1/checkout/sessions/${previousSessionId}`, {
        headers: { Authorization: `Bearer ${stripeKey}` },
      })
      const previousSession = await previousResponse.json().catch(() => ({})) as { id?: string; status?: string }
      if (!previousResponse.ok || previousSession.id !== reservation.checkout_session_id) {
        return NextResponse.json({ error: 'Un checkout précédent est encore actif. Réessayez dans un instant.' }, { status: 409 })
      }
      if (previousSession.status === 'open') {
        const expireResponse = await fetch(`https://api.stripe.com/v1/checkout/sessions/${previousSessionId}/expire`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${stripeKey}` },
        })
        if (!expireResponse.ok) {
          return NextResponse.json({ error: 'Un checkout précédent est encore actif. Réessayez dans un instant.' }, { status: 409 })
        }
      } else if (previousSession.status !== 'expired') {
        return NextResponse.json({ error: 'Un checkout précédent est encore actif. Réessayez dans un instant.' }, { status: 409 })
      }
      const { data: replacedData, error: replaceError } = await operator.rpc('replace_subscription_checkout', {
        p_source_instance: sourceInstance,
        p_organization_id: organizationId,
        p_tier: tier,
        p_previous_session_id: reservation.checkout_session_id,
        p_previous_tier: reservation.tier,
      })
      if (replaceError || !replacedData || typeof replacedData !== 'object') {
        console.error('[stripe/checkout-session] replacement:', replaceError?.message)
        return NextResponse.json({ error: 'Impossible de préparer le paiement sécurisé' }, { status: 500 })
      }
      reservation = replacedData as CheckoutReservation
      if (reservation.result !== 'reserved') {
        return NextResponse.json({ error: 'Un checkout précédent est encore actif. Réessayez dans un instant.' }, { status: 409 })
      }
    }
  }
  if (reservation.result !== 'reserved' || !reservation.reservation_id) {
    return NextResponse.json({ error: 'Impossible de préparer le paiement sécurisé' }, { status: 500 })
  }
  const reservationExpiresAt = reservation.expires_at ? Date.parse(reservation.expires_at) : NaN
  if (!Number.isFinite(reservationExpiresAt) || reservationExpiresAt <= Date.now() + 30 * 60 * 1000) {
    return NextResponse.json({ error: 'La réservation du paiement a expiré. Réessayez.' }, { status: 409 })
  }

  const params = new URLSearchParams({
    mode: 'subscription',
    'line_items[0][price]': priceId,
    'line_items[0][quantity]': '1',
    expires_at: String(Math.floor(reservationExpiresAt / 1000)),
    success_url: successUrlForStripe,
    cancel_url: cancelUrl,
    client_reference_id: organizationId,
    'metadata[source_instance]': sourceInstance,
    'metadata[organization_id]': organizationId,
    'metadata[tier]': tier,
    'subscription_data[metadata][source_instance]': sourceInstance,
    'subscription_data[metadata][organization_id]': organizationId,
    'subscription_data[metadata][tier]': tier,
  })
  if (subscription?.stripe_customer_id) params.set('customer', subscription.stripe_customer_id)
  else if (settings.contact_email) params.set('customer_email', settings.contact_email)

  const idempotencyKey = `checkout-${createHash('sha256').update(JSON.stringify([
    sourceInstance,
    organizationId,
    reservation.reservation_id,
  ])).digest('hex')}`
  const stripeResponse = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${stripeKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': idempotencyKey,
    },
    body: params.toString(),
  })
  const stripeData = await stripeResponse.json() as { id?: string; url?: string; error?: { message?: string } }
  if (!stripeResponse.ok || !stripeData.id || !stripeData.url) {
    console.error('[stripe/checkout-session]', stripeData.error?.message)
    return NextResponse.json({ error: 'Impossible de démarrer le paiement sécurisé' }, { status: 502 })
  }

  const { data: attached, error: attachError } = await operator.rpc('attach_subscription_checkout', {
    p_source_instance: sourceInstance,
    p_organization_id: organizationId,
    p_reservation_id: reservation.reservation_id,
    p_checkout_session_id: stripeData.id,
    p_checkout_url: stripeData.url,
  })
  let checkoutUrl = stripeData.url
  if (attachError || attached !== true) {
    const { data: currentData, error: currentError } = await operator.rpc('claim_subscription_checkout', {
      p_source_instance: sourceInstance,
      p_organization_id: organizationId,
      p_tier: tier,
    })
    const current = currentData && typeof currentData === 'object' ? currentData as CheckoutReservation & { result?: string } : null
    if (currentError || current?.result !== 'existing' || current.reservation_id !== reservation.reservation_id
      || current.checkout_session_id !== stripeData.id || !current.checkout_url) {
      console.error('[stripe/checkout-session] attachment:', attachError?.message || currentError?.message)
      return NextResponse.json({ error: 'Impossible de finaliser le paiement sécurisé' }, { status: 502 })
    }
    checkoutUrl = current.checkout_url
  }

  const { error: preferenceError } = await operator.from('operator_client_subscriptions').update({
    preferred_tier: tier,
    updated_at: new Date().toISOString(),
  }).eq('source_instance', sourceInstance).eq('organization_id', organizationId)
  if (preferenceError) {
    console.error('[stripe/checkout-session] preference:', preferenceError.message)
    return NextResponse.json({ error: 'Impossible de finaliser le paiement sécurisé' }, { status: 502 })
  }

  return NextResponse.json({ url: checkoutUrl })
}
