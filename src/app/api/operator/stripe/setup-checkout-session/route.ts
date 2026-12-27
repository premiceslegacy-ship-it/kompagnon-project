import { NextRequest, NextResponse } from 'next/server'
import { setupCheckoutRelaySchema, readSignedSetupPayload } from '@/lib/operator/setup-request'
import { syncActiveStripeSetupToApp } from '@/lib/operator/setup-stripe'
import { createOperatorAdminClient, isOperatorModeEnabled } from '@/lib/supabase/operator'
import {
  createSetupStripeCheckoutSession,
  getSetupCheckoutConfig,
  matchesOpenSetupElements,
  retrieveSetupStripePrice,
  retrieveSetupStripeSession,
  sha256Hex,
  validateSetupStripePayment,
  type StripeSetupOrder,
} from '@/lib/stripe-setup'
import { hasOperatorMasterSecret } from '@/lib/operator'
import { elementsPayload, elementsPublishableKey, expireCheckoutSession } from '@/lib/stripe-elements-server'
import type { ElementsSession } from '@/lib/stripe-elements'

export const runtime = 'nodejs'

function reply(outcome: string, status = 200) {
  return NextResponse.json({ outcome }, { status, headers: { 'Cache-Control': 'no-store' } })
}

function checkoutReply(checkout: ElementsSession) {
  return NextResponse.json({ outcome: 'checkout', checkout }, { headers: { 'Cache-Control': 'no-store' } })
}

async function syncReply(organizationId: string) {
  const result = await syncActiveStripeSetupToApp(organizationId)
  return result === 'synced' ? reply('active') : reply('activating', 202)
}

export async function POST(request: NextRequest) {
  if (!isOperatorModeEnabled() || !hasOperatorMasterSecret()) return reply('unavailable', 404)
  const parsed = await readSignedSetupPayload(request, setupCheckoutRelaySchema)
  if (!parsed.ok) return reply('unavailable', parsed.status)
  const payload = parsed.value
  const config = getSetupCheckoutConfig(payload.app_url)
  const publishableKey = config && elementsPublishableKey(config.secretKey)
  if (!config || !publishableKey) return reply('unavailable')
  if (!await retrieveSetupStripePrice(config)) return reply('temporary-error', 503)

  const operator = createOperatorAdminClient()
  const { data: reservation, error: reserveError } = await operator.rpc('reserve_stripe_setup_order', {
    p_organization_id: payload.organization_id,
    p_account_id: payload.account_id,
    p_account_email: payload.account_email,
    p_price_id: config.priceId,
    p_app_url: payload.app_url,
  })
  if (reserveError || !reservation || typeof reservation !== 'object') return reply('temporary-error', 503)
  const reserved = reservation as Record<string, unknown>
  const result = reserved.result
  if (result === 'incompatible_subscription') return reply('incompatible')
  if (result === 'account_conflict') return reply('account-mismatch')
  if (result === 'app_origin_mismatch' || result === 'rejected') return reply('review')
  if (result === 'already_active' || result === 'setup_reconciliation_required') return syncReply(payload.organization_id)
  if (result !== 'reserved' && result !== 'already_paid') return reply('temporary-error', 503)
  if (typeof reserved.order_id !== 'string') return reply('temporary-error', 503)

  const { data: rawOrder, error: orderError } = await operator.from('operator_setup_orders')
    .select('id,source_instance,organization_id,account_id,offer_key,price_id,consent_version,status,checkout_session_id,idempotency_key,app_url')
    .eq('id', reserved.order_id)
    .maybeSingle()
  if (orderError || !rawOrder || rawOrder.source_instance !== 'atelier-app'
    || rawOrder.organization_id !== payload.organization_id || rawOrder.account_id !== payload.account_id
    || rawOrder.app_url !== payload.app_url || rawOrder.price_id !== config.priceId) return reply('review')
  const order = rawOrder as StripeSetupOrder
  if (order.status === 'paid') return syncReply(payload.organization_id)
  if (order.status === 'rejected') return reply('review')

  if (order.checkout_session_id) {
    const session = await retrieveSetupStripeSession(config, order.checkout_session_id)
    if (!session) return reply('temporary-error', 503)
    if (session.status === 'complete' && session.payment_status === 'paid') {
      const proof = validateSetupStripePayment(session, order, config.livemode)
      if (!proof.ok) {
        await operator.rpc('reject_stripe_setup_order', {
          p_order_id: order.id,
          p_checkout_session_id: order.checkout_session_id,
          p_rejection_code: proof.reason,
        })
        return reply('review')
      }
      const digest = await sha256Hex(JSON.stringify(session))
      const { data: applied, error: applyError } = await operator.rpc('apply_stripe_setup_payment', {
        p_order_id: order.id,
        p_checkout_session_id: order.checkout_session_id,
        ...proof.payment,
        p_evidence_source: 'stripe_api_recovery',
        p_evidence_id: order.checkout_session_id,
        p_event_id: null,
        p_event_type: null,
        p_evidence_digest: digest,
      })
      if (applyError || !['activated', 'duplicate'].includes(String(applied))) return reply('review')
      return syncReply(payload.organization_id)
    }
    // Close still-open hosted sessions before allowing a new Elements session.
    // If payment won the race, Stripe refuses expiry and recovery re-reads it.
    if (session.status === 'expired' || (session.status === 'open' && session.ui_mode !== 'elements')) {
      if (session.status === 'open' && !await expireCheckoutSession(config.secretKey, order.checkout_session_id)) {
        return reply('temporary-error', 503)
      }
      const { error } = await operator.rpc('expire_stripe_setup_checkout', {
        p_order_id: order.id,
        p_checkout_session_id: order.checkout_session_id,
        p_terminal_status: 'expired',
      })
      return error ? reply('temporary-error', 503) : reply('expired')
    }
    if (session.status === 'complete') return reply('pending', 202)
    if (!matchesOpenSetupElements(session, order)) return reply('review')
    const checkout = elementsPayload(session, publishableKey)
    return checkout ? checkoutReply(checkout) : reply('temporary-error', 503)
  }

  if (order.status !== 'creating') return reply('pending', 202)
  const session = await createSetupStripeCheckoutSession(config, order, payload.account_email)
  const checkout = session && matchesOpenSetupElements(session, order) && elementsPayload(session, publishableKey)
  if (!checkout) return reply('temporary-error', 503)
  const { data: attached, error: attachError } = await operator.rpc('attach_stripe_setup_checkout', {
    p_order_id: order.id,
    p_checkout_session_id: checkout.sessionId,
  })
  if (attachError || attached !== true) return reply('temporary-error', 503)
  return checkoutReply(checkout)
}
