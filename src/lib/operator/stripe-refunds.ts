import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'
import { createOperatorAdminClient } from '@/lib/supabase/operator'
import { stripeElementsRequest } from '@/lib/stripe-elements-server'
import { sha256Hex, STRIPE_SETUP_OFFER_KEY } from '@/lib/stripe-setup'

type StripeObject = Record<string, unknown>
type StripeList = { object: 'list'; data: StripeObject[]; has_more: boolean }
type RefundEvent = {
  id: string
  type: string
  created?: number
  livemode?: boolean
  account?: unknown
  data: { object: StripeObject }
}

const refundEvents = ['refund.created', 'refund.updated', 'refund.failed']
const refundStatuses = ['pending', 'requires_action', 'succeeded', 'failed', 'canceled']
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const chargeIdPattern = /^(?:ch|py)_[A-Za-z0-9_]{1,190}$/

export function isStripeRefundEvent(type: string) {
  return refundEvents.includes(type)
}

function object(value: unknown): StripeObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as StripeObject : null
}

function stripeId(value: unknown, pattern: RegExp): string | null {
  const id = typeof value === 'string' ? value : object(value)?.id
  return typeof id === 'string' && pattern.test(id) ? id : null
}

function stripeDate(value: unknown): string {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > 253402300799) {
    throw new Error('Invalid Stripe refund timestamp')
  }
  return new Date(value * 1000).toISOString()
}

async function stripeObject(key: string, path: string, kind: string, id: string) {
  const resource = await stripeElementsRequest<StripeObject>(key, `${path}/${id}`)
  if (resource?.object !== kind || resource.id !== id) throw new Error('Stripe refund evidence unavailable')
  return resource
}

async function stripeList(key: string, path: string, params: URLSearchParams) {
  const page = await stripeElementsRequest<StripeList>(key, `${path}?${params}`)
  if (page?.object !== 'list' || !Array.isArray(page.data) || typeof page.has_more !== 'boolean'
    || page.data.some(item => !object(item))) throw new Error('Stripe refund list unavailable')
  return page
}

async function readChargeRefunds(key: string, chargeId: string, intentId: string, captured: number) {
  const params = new URLSearchParams({ charge: chargeId, limit: '100' })
  const refunds = new Map<string, { stripe_refund_id: string; amount_cents: number; status: string; stripe_created_at: string; failure_reason: string | null }>()
  for (let pageIndex = 0; pageIndex < 10; pageIndex++) {
    const page = await stripeList(key, 'refunds', params)
    let lastId: string | null = null
    for (const refund of page.data) {
      const id = stripeId(refund.id, /^re_[A-Za-z0-9_]{1,190}$/)
      if (refund.object !== 'refund' || !id || refunds.has(id)
        || stripeId(refund.charge, chargeIdPattern) !== chargeId
        || stripeId(refund.payment_intent, /^pi_[A-Za-z0-9_]{1,190}$/) !== intentId
        || refund.currency !== 'eur' || typeof refund.amount !== 'number' || !Number.isSafeInteger(refund.amount)
        || refund.amount <= 0 || refund.amount > captured
        || typeof refund.status !== 'string' || !refundStatuses.includes(refund.status)) {
        throw new Error('Inconsistent Stripe refund list')
      }
      refunds.set(id, {
        stripe_refund_id: id,
        amount_cents: refund.amount,
        status: refund.status,
        stripe_created_at: stripeDate(refund.created),
        failure_reason: refund.status === 'failed' && typeof refund.failure_reason === 'string'
          ? refund.failure_reason.slice(0, 100) : null,
      })
      lastId = id
    }
    if (!page.has_more) return refunds
    if (!lastId) break
    params.set('starting_after', lastId)
  }
  throw new Error('Incomplete Stripe refund list')
}

async function findSubscriptionInvoice(key: string, intentId: string, charge: StripeObject, livemode: boolean) {
  // Modern Stripe links payments through Invoice Payments. Neither an invoice ID nor a customer identifies a debit.
  const invoices = await stripeList(key, 'invoice_payments', new URLSearchParams({
    'payment[type]': 'payment_intent', 'payment[payment_intent]': intentId, status: 'paid', limit: '2',
  }))
  if (!invoices.data.length && !invoices.has_more) return null
  if (invoices.has_more || invoices.data.length !== 1) throw new Error('Ambiguous Stripe invoice payment')
  const payment = invoices.data[0]
  const invoiceId = stripeId(payment.invoice, /^in_[A-Za-z0-9_]{1,190}$/)
  const reference = object(payment.payment)
  if (payment.object !== 'invoice_payment' || payment.status !== 'paid' || payment.livemode !== livemode || !invoiceId
    || reference?.type !== 'payment_intent' || stripeId(reference.payment_intent, /^pi_[A-Za-z0-9_]{1,190}$/) !== intentId) {
    throw new Error('Invalid Stripe invoice payment link')
  }
  const invoice = await stripeObject(key, 'invoices', 'invoice', invoiceId)
  const parent = object(invoice.parent)
  if (parent?.type !== 'subscription_details') return null
  const subscriptionId = stripeId(object(parent.subscription_details)?.subscription, /^sub_[A-Za-z0-9_]{1,190}$/)
  const customerId = stripeId(charge.customer, /^cus_[A-Za-z0-9_]{1,190}$/)
  if (!subscriptionId || !customerId || stripeId(invoice.customer, /^cus_[A-Za-z0-9_]{1,190}$/) !== customerId
    || invoice.livemode !== livemode || invoice.currency !== charge.currency || payment.currency !== charge.currency
    || payment.amount_paid !== charge.amount_captured) throw new Error('Inconsistent Stripe subscription payment')
  return { stripe_invoice_id: invoiceId, stripe_subscription_id: subscriptionId, stripe_customer_id: customerId }
}

async function findSubscriptionCheckout(key: string, subscriptionId: string, customerId: string, livemode: boolean) {
  const page = await stripeList(key, 'checkout/sessions', new URLSearchParams({ subscription: subscriptionId, status: 'complete', limit: '2' }))
  if (!page.data.length && !page.has_more) return null
  if (page.has_more || page.data.length !== 1) throw new Error('Ambiguous Stripe subscription Checkout')
  const session = page.data[0]
  if (session.object !== 'checkout.session' || session.livemode !== livemode || session.mode !== 'subscription'
    || stripeId(session.subscription, /^sub_[A-Za-z0-9_]{1,190}$/) !== subscriptionId
    || stripeId(session.customer, /^cus_[A-Za-z0-9_]{1,190}$/) !== customerId) throw new Error('Invalid Stripe subscription Checkout')
  if (session.status !== 'complete' || session.payment_status !== 'paid') return null
  return {
    id: stripeId(session.id, livemode ? /^cs_live_[A-Za-z0-9_]{1,190}$/ : /^cs_test_[A-Za-z0-9_]{1,190}$/),
    atelier: typeof object(session.metadata)?.atelier_terms === 'string',
  }
}

async function setupPaymentExists(operator: SupabaseClient, intentId: string, charge: StripeObject) {
  const { data: paid, error } = await operator.from('operator_setup_orders').select('id').eq('payment_intent_id', intentId).maybeSingle()
  if (error) throw new Error('Unable to inspect Stripe setup payment')
  if (paid) return true
  // A refund can arrive before application of the paid Checkout webhook. Metadata is only a reason
  // to retry a locally reserved order, never proof that a charge belongs to that order.
  const metadata = object(charge.metadata)
  const orderId = metadata?.setup_order_id
  if (metadata?.offer_key === STRIPE_SETUP_OFFER_KEY && typeof orderId === 'string' && uuid.test(orderId)) {
    const { data: order, error: lookupError } = await operator.from('operator_setup_orders')
      .select('source_instance,organization_id,account_id,status').eq('id', orderId).maybeSingle()
    if (lookupError) throw new Error('Unable to inspect pending Stripe setup payment')
    if (order && order.source_instance === metadata.source_instance && order.organization_id === metadata.organization_id
      && order.account_id === metadata.account_id && ['creating', 'checkout_pending', 'paid'].includes(order.status)) {
      throw new Error('Stripe setup payment proof not yet available')
    }
  }
  return false
}

export async function reconcileStripeRefund(event: RefundEvent, rawBody: string): Promise<'recorded' | 'duplicate' | 'ignored'> {
  if (event.account != null) return 'ignored' // No Stripe Connect account is an Atelier seller.
  const key = process.env.STRIPE_SECRET_KEY?.trim()
  if (!key || !/^(sk|rk)_(live|test)_/.test(key)) throw new Error('Stripe refund configuration unavailable')
  const livemode = /^(sk|rk)_live_/.test(key)
  const refundId = stripeId(event.data.object.id, /^re_[A-Za-z0-9_]{1,190}$/)
  if (!isStripeRefundEvent(event.type) || event.data.object.object !== 'refund' || !refundId || event.livemode !== livemode
    || !/^evt_[A-Za-z0-9_]{1,190}$/.test(event.id)) throw new Error('Invalid Stripe refund event')
  const eventCreatedAt = stripeDate(event.created)
  const operator = createOperatorAdminClient()
  const { data: receipt, error: eventError } = await operator.from('operator_stripe_refund_events')
    .select('event_type,stripe_refund_id,livemode').eq('event_id', event.id).maybeSingle()
  if (eventError) throw new Error('Unable to inspect the Stripe refund journal')
  if (receipt) {
    if (receipt.event_type !== event.type || receipt.stripe_refund_id !== refundId || receipt.livemode !== livemode) {
      throw new Error('Conflicting Stripe refund event identity')
    }
    return 'duplicate'
  }

  let chargeId = stripeId(event.data.object.charge, chargeIdPattern)
  if (!chargeId) {
    const currentRefund = await stripeObject(key, 'refunds', 'refund', refundId)
    chargeId = stripeId(currentRefund.charge, chargeIdPattern)
    if (currentRefund.charge === null && currentRefund.payment_intent === null) return 'ignored'
    if (!chargeId) throw new Error('Stripe has not yet linked the refund to a charge')
  }
  const { data: head, error: headError } = await operator.from('operator_stripe_refund_payments')
    .select('revision,stripe_invoice_id,stripe_subscription_id,stripe_customer_id').eq('stripe_charge_id', chargeId).maybeSingle()
  if (headError) throw new Error('Unable to inspect Stripe refund payment state')

  const charge = await stripeObject(key, 'charges', 'charge', chargeId)
  if (charge.livemode !== livemode) throw new Error('Inconsistent Stripe charge mode')
  const intentId = stripeId(charge.payment_intent, /^pi_[A-Za-z0-9_]{1,190}$/)
  if (charge.currency !== 'eur' || (intentId === null && charge.payment_intent === null)) return 'ignored'
  if (!intentId || charge.paid !== true || charge.captured !== true || charge.status !== 'succeeded'
    || typeof charge.amount_captured !== 'number' || !Number.isSafeInteger(charge.amount_captured)
    || charge.amount_captured <= 0) {
    if (charge.captured === false && charge.amount_captured === 0) return 'ignored' // Voided authorisation, not a collected payment.
    throw new Error('Invalid captured Stripe charge')
  }
  const isSetup = !head && await setupPaymentExists(operator, intentId, charge)
  const invoice = head ?? (isSetup ? null : await findSubscriptionInvoice(key, intentId, charge, livemode))
  if (!invoice && !isSetup) return 'ignored'

  const refunds = await readChargeRefunds(key, chargeId, intentId, charge.amount_captured)
  if (!refunds.has(refundId)) throw new Error('Stripe refund absent from its charge')
  const args = {
    p_event_id: event.id,
    p_event_type: event.type,
    p_event_created_at: eventCreatedAt,
    p_payload_digest: await sha256Hex(rawBody),
    p_trigger_refund_id: refundId,
    p_expected_revision: head?.revision ?? 0,
    p_payment: {
      stripe_charge_id: chargeId,
      stripe_payment_intent_id: intentId,
      livemode,
      currency: 'eur',
      captured_amount_cents: charge.amount_captured,
      stripe_invoice_id: invoice?.stripe_invoice_id ?? null,
      stripe_subscription_id: invoice?.stripe_subscription_id ?? null,
      stripe_customer_id: invoice?.stripe_customer_id ?? null,
    },
    p_refunds: [...refunds.values()],
  }
  const apply = async (checkoutSessionId: string | null = null) => {
    const { data, error } = await operator.rpc('apply_operator_stripe_refund_event', {
      ...args, p_checkout_session_id: checkoutSessionId,
    })
    if (error || (data !== 'recorded' && data !== 'duplicate' && data !== 'unmatched')) {
      throw new Error('Unable to commit Stripe refund evidence')
    }
    return data
  }
  const applied = await apply()
  if (applied !== 'unmatched') return applied
  if (!invoice?.stripe_subscription_id || !invoice.stripe_customer_id) throw new Error('Stripe setup payment proof conflict')

  // On reversed deliveries the invoice can already be paid without any local subscription projection.
  // Only an exact server-attached Checkout can establish ownership in that case.
  const checkout = await findSubscriptionCheckout(key, invoice.stripe_subscription_id, invoice.stripe_customer_id, livemode)
  if (checkout?.id) {
    const recovered = await apply(checkout.id)
    if (recovered !== 'unmatched') return recovered
  }
  if (checkout?.atelier) throw new Error('Stripe subscription payment proof not yet available')
  return 'ignored'
}
