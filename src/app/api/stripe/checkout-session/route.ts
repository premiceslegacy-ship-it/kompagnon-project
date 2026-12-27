import { createHash } from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { readSignedSetupPayload } from '@/lib/operator/setup-request'
import { createOperatorAdminClient, isOperatorModeEnabled } from '@/lib/supabase/operator'
import { ATELIER_PRICING, type SellablePlanId } from '@/lib/pricing'
import { ATELIER_TERMS_VERSION, checkoutReturnPath, stripeSessionId } from '@/lib/stripe-elements'
import {
  baseElementsParams, checkoutHasLineItem, checkoutHasTotal, elementsPayload, elementsPublishableKey,
  expireCheckoutSession, retrieveCheckoutSession, stripeElementsRequest, type StripeCheckoutSession,
} from '@/lib/stripe-elements-server'

export const dynamic = 'force-dynamic'

const identity = { source_instance: z.string().min(1).max(80), organization_id: z.uuid(), account_id: z.uuid() }
const payload = z.union([
  z.object({ ...identity, tier: z.enum(['pro', 'expert']), terms: z.literal(ATELIER_TERMS_VERSION) }).strict(),
  z.object({ ...identity, session_id: stripeSessionId }).strict(),
])
type Reservation = { result?: string; reservation_id?: string; tier?: string; checkout_session_id?: string; expires_at?: string }
const noStore = { 'Cache-Control': 'no-store' }
const subscriptionReply = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: noStore })
const fail = (status: number, error = 'Impossible de préparer le paiement sécurisé.') => subscriptionReply({ error }, status)

function priceIdOf(tier: SellablePlanId) {
  const id = (tier === 'pro' ? process.env.STRIPE_PRICE_PRO : process.env.STRIPE_PRICE_EXPERT)?.trim()
  return id && /^price_[A-Za-z0-9_]{3,100}$/.test(id) ? id : null
}

function matchesSubscription(session: StripeCheckoutSession, input: z.infer<typeof payload>, tier: SellablePlanId, price: string) {
  const metadata = session.metadata
  return session.ui_mode === 'elements' && session.mode === 'subscription'
    && session.client_reference_id === input.organization_id && metadata?.organization_id === input.organization_id
    && metadata.source_instance === input.source_instance && metadata.account_id === input.account_id
    && metadata.tier === tier && metadata.atelier_terms === ATELIER_TERMS_VERSION
    && checkoutHasTotal(session, ATELIER_PRICING[tier].amountEur * 100) && checkoutHasLineItem(session, price)
}

export async function POST(request: NextRequest) {
  if (!isOperatorModeEnabled()) return fail(404)
  const parsed = await readSignedSetupPayload(request, payload)
  if (!parsed.ok) return fail(parsed.status)
  const input = parsed.value
  const { source_instance: source, organization_id: org } = input
  if (source !== (process.env.OPERATOR_SELF_SERVICE_SOURCE_INSTANCE?.trim() || 'atelier-app')) return fail(403)
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim()
  if (!secretKey || !/^sk_(live|test)_/.test(secretKey)) return fail(503)
  const operator = createOperatorAdminClient()
  const scope = { p_source_instance: source, p_organization_id: org }

  // A return request reads the previously attached reservation; it never creates
  // a session or updates the entitlement. It cannot retrieve another owner’s checkout.
  if ('session_id' in input) {
    const { data: row, error } = await operator.from('operator_subscription_checkouts').select('tier')
      .eq('source_instance', source).eq('organization_id', org).eq('checkout_session_id', input.session_id).maybeSingle()
    if (error) return fail(503)
    const tier = row?.tier
    if (tier !== 'pro' && tier !== 'expert') return subscriptionReply({ state: 'unknown' })
    const price = priceIdOf(tier)
    const session = await retrieveCheckoutSession(secretKey, input.session_id)
    if (!session || !price) return fail(503)
    if (!matchesSubscription(session, input, tier, price)) return subscriptionReply({ state: 'unknown' })
    if (session.status === 'expired') return subscriptionReply({ state: 'expired', tier })
    if (session.status === 'open') return subscriptionReply({ state: 'incomplete', tier })
    return subscriptionReply({ state: session.status === 'complete' && session.payment_status === 'paid' ? 'paid' : 'pending', tier })
  }

  const publishableKey = elementsPublishableKey(secretKey)
  const { tier } = input
  const price = priceIdOf(tier)
  if (!publishableKey || !price || !process.env.STRIPE_WEBHOOK_SECRET?.trim()) return fail(503)

  const [{ data: settings, error: settingsError }, { data: subscription, error: subscriptionError }] = await Promise.all([
    operator.from('operator_client_settings').select('app_url, contact_email').eq('source_instance', source).eq('organization_id', org).maybeSingle(),
    operator.from('operator_client_subscriptions').select('billing_model, stripe_customer_id, stripe_subscription_id, stripe_status').eq('source_instance', source).eq('organization_id', org).maybeSingle(),
  ])
  if (settingsError || subscriptionError) return fail(503)
  if (!settings?.app_url || !subscription) return fail(404)
  if (subscription.billing_model === 'setup') return fail(409, 'Cette organisation a déjà réglé l’offre clé en main.')
  if (subscription.stripe_subscription_id && !['canceled', 'incomplete_expired'].includes(subscription.stripe_status || '')) {
    return fail(409, 'Un abonnement existe déjà pour cette organisation. Vérifiez votre accès avant de payer à nouveau.')
  }
  let origin: string
  try {
    const url = new URL(settings.app_url)
    if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) return fail(409)
    origin = url.origin
  } catch { return fail(409) }
  if (secretKey.startsWith('sk_live_') && !origin.startsWith('https:')) return fail(409)

  const priceRecord = await stripeElementsRequest<{
    id: string; active: boolean; livemode: boolean; type: string; currency: string; unit_amount: number;
    recurring?: { interval: string; interval_count: number; usage_type: string };
  }>(secretKey, `prices/${price}`)
  if (!priceRecord || priceRecord.id !== price || !priceRecord.active || priceRecord.type !== 'recurring'
    || priceRecord.livemode !== secretKey.startsWith('sk_live_') || priceRecord.currency !== 'eur'
    || priceRecord.unit_amount !== ATELIER_PRICING[tier].amountEur * 100 || priceRecord.recurring?.interval !== 'month'
    || priceRecord.recurring.interval_count !== 1 || priceRecord.recurring.usage_type !== 'licensed') return fail(503)

  const claim = () => operator.rpc('claim_subscription_checkout', { ...scope, p_tier: tier })
  const { data, error } = await claim()
  if (error || !data || typeof data !== 'object') return fail(503)
  let reservation = data as Reservation
  const conflict = () => fail(409, 'Une autre tentative est en cours. Vérifiez votre paiement avant de réessayer.')
  if (reservation.result === 'existing' && reservation.checkout_session_id) {
    const previousId = reservation.checkout_session_id
    const previous = await retrieveCheckoutSession(secretKey, previousId)
    if (!previous || previous.client_reference_id !== org || previous.metadata?.organization_id !== org
      || previous.metadata.source_instance !== source || previous.metadata.tier !== reservation.tier) return conflict()
    if (previous.ui_mode === 'elements' && previous.metadata.account_id !== input.account_id) return conflict()
    if (reservation.tier === tier && matchesSubscription(previous, input, tier, price)) {
      if (previous.status === 'complete') return subscriptionReply({ next: checkoutReturnPath('subscription', previousId) })
      const checkout = elementsPayload(previous, publishableKey)
      if (checkout) return subscriptionReply({ checkout })
    }
    if (!reservation.tier || (previous.status !== 'expired'
      && (previous.status !== 'open' || !await expireCheckoutSession(secretKey, previousId)))) return conflict()
    const replaced = await operator.rpc('replace_subscription_checkout', {
      ...scope, p_tier: tier, p_previous_session_id: previousId, p_previous_tier: reservation.tier,
    })
    if (replaced.error || !replaced.data || typeof replaced.data !== 'object') return fail(503)
    reservation = replaced.data as Reservation
    if (reservation.result !== 'reserved') return conflict()
  } else if (reservation.result === 'existing' && reservation.tier !== tier) {
    return conflict()
  }

  if (!['reserved', 'existing'].includes(reservation.result ?? '') || !reservation.reservation_id) return fail(503)
  const expiresAt = reservation.expires_at ? Date.parse(reservation.expires_at) : NaN
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() + 30 * 60_000) return conflict()

  const params = baseElementsParams(`${origin}${checkoutReturnPath('subscription', '{CHECKOUT_SESSION_ID}')}`)
  const metadata = { source_instance: source, organization_id: org, account_id: input.account_id, tier, atelier_terms: ATELIER_TERMS_VERSION }
  for (const [field, value] of Object.entries({
    mode: 'subscription', 'line_items[0][price]': price, 'line_items[0][quantity]': '1',
    expires_at: String(Math.floor(expiresAt / 1000)), client_reference_id: org,
    'subscription_data[billing_mode][type]': 'classic',
  })) params.set(field, value)
  for (const [field, value] of Object.entries(metadata)) {
    params.set(`metadata[${field}]`, value)
    params.set(`subscription_data[metadata][${field}]`, value)
  }
  if (subscription.stripe_customer_id) params.set('customer', subscription.stripe_customer_id)
  else if (settings.contact_email) params.set('customer_email', settings.contact_email)

  const idempotencyKey = `checkout-${createHash('sha256').update(JSON.stringify([source, org, reservation.reservation_id])).digest('hex')}`
  const session = await stripeElementsRequest<StripeCheckoutSession>(secretKey, 'checkout/sessions', params, idempotencyKey)
  if (!session || session.livemode !== secretKey.startsWith('sk_live_') || !matchesSubscription(session, input, tier, price)) return fail(502)
  const checkout = elementsPayload(session, publishableKey)
  if (!checkout) return fail(502)
  const attachment = await operator.rpc('attach_subscription_checkout', {
    ...scope, p_reservation_id: reservation.reservation_id, p_checkout_session_id: checkout.sessionId, p_checkout_url: null,
  })
  if (attachment.error || attachment.data !== true) {
    const current = await claim()
    const row = current.data as Reservation | null
    if (current.error || row?.reservation_id !== reservation.reservation_id || row.checkout_session_id !== checkout.sessionId) return fail(502)
  }
  const preference = await operator.from('operator_client_subscriptions').update({ preferred_tier: tier, updated_at: new Date().toISOString() })
    .eq('source_instance', source).eq('organization_id', org)
  return preference.error ? fail(503) : subscriptionReply({ checkout })
}
