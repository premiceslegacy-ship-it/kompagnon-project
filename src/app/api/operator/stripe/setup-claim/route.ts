import { NextRequest, NextResponse } from 'next/server'
import { setupClaimRelaySchema, readSignedSetupPayload } from '@/lib/operator/setup-request'
import { syncActiveStripeSetupToApp } from '@/lib/operator/setup-stripe'
import { createOperatorAdminClient, isOperatorModeEnabled } from '@/lib/supabase/operator'
import {
  getSetupStripeCredentials,
  retrieveSetupStripeSession,
  sha256Hex,
  validateSetupStripePayment,
  type StripeSetupOrder,
} from '@/lib/stripe-setup'
import { hasOperatorMasterSecret } from '@/lib/operator'

export const runtime = 'nodejs'

function reply(outcome: string, status = 200) {
  return NextResponse.json({ outcome }, { status, headers: { 'Cache-Control': 'no-store' } })
}

async function syncReply(organizationId: string) {
  const result = await syncActiveStripeSetupToApp(organizationId)
  return result === 'synced' ? reply('active') : reply('activating', 202)
}

async function rejectOrder(operator: ReturnType<typeof createOperatorAdminClient>, order: StripeSetupOrder, code: string) {
  await operator.rpc('reject_stripe_setup_order', {
    p_order_id: order.id,
    p_checkout_session_id: order.checkout_session_id,
    p_rejection_code: code,
  })
}

export async function POST(request: NextRequest) {
  if (!isOperatorModeEnabled() || !hasOperatorMasterSecret()) return reply('unavailable', 404)
  const parsed = await readSignedSetupPayload(request, setupClaimRelaySchema)
  if (!parsed.ok) return reply('unavailable', parsed.status)
  const payload = parsed.value
  const operator = createOperatorAdminClient()
  const { data: rawOrder, error } = await operator.from('operator_setup_orders')
    .select('id,source_instance,organization_id,account_id,offer_key,price_id,consent_version,status,checkout_session_id,idempotency_key,app_url')
    .eq('source_instance', 'atelier-app')
    .eq('organization_id', payload.organization_id)
    .eq('account_id', payload.account_id)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) return reply('temporary-error', 503)
  if (!rawOrder) return reply('not-found')
  if (rawOrder.app_url !== payload.app_url) return reply('review')
  const order = rawOrder as StripeSetupOrder
  if (order.status === 'paid') return syncReply(payload.organization_id)
  if (order.status === 'expired') return reply('expired')
  if (order.status === 'payment_failed') return reply('payment-failed')
  if (order.status === 'rejected') return reply('review')
  if (order.status !== 'checkout_pending' || !order.checkout_session_id) return reply('pending', 202)

  const config = getSetupStripeCredentials(payload.app_url)
  if (!config) return reply('unavailable')

  const session = await retrieveSetupStripeSession(config, order.checkout_session_id)
  if (!session) return reply('temporary-error', 503)
  if (session.status === 'expired') {
    const { error: expireError } = await operator.rpc('expire_stripe_setup_checkout', {
      p_order_id: order.id,
      p_checkout_session_id: order.checkout_session_id,
      p_terminal_status: 'expired',
    })
    return expireError ? reply('temporary-error', 503) : reply('expired')
  }
  if (session.status === 'complete' && session.payment_status === 'paid') {
    const proof = validateSetupStripePayment(session, order, config.livemode)
    if (!proof.ok) {
      await rejectOrder(operator, order, proof.reason)
      return reply('review')
    }
    const digest = await sha256Hex(JSON.stringify(session))
    const { data: applied, error: applyError } = await operator.rpc('apply_stripe_setup_payment', {
      p_order_id: order.id,
      p_checkout_session_id: order.checkout_session_id,
      p_payment_intent_id: proof.paymentIntentId,
      p_currency: 'eur',
      p_amount_subtotal: 250000,
      p_amount_tax: proof.taxAmount,
      p_amount_total: proof.totalAmount,
      p_automatic_tax_enabled: true,
      p_automatic_tax_status: 'complete',
      p_terms_accepted: true,
      p_evidence_source: 'stripe_api_recovery',
      p_evidence_id: order.checkout_session_id,
      p_event_id: null,
      p_event_type: null,
      p_evidence_digest: digest,
    })
    if (applyError || !['activated', 'duplicate'].includes(String(applied))) return reply('review')
    return syncReply(payload.organization_id)
  }
  if (session.status === 'complete') return reply('pending', 202)
  return reply('pending', 202)
}
