import { createHmac } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from '@/app/api/webhooks/stripe/route'

type Row = Record<string, unknown>
const h = vi.hoisted(() => ({
  data: {} as Record<string, Row[]>,
  readError: null as string | null,
  rpc: vi.fn(),
  from: vi.fn((name: string) => {
    const filters = new Map<string, unknown>()
    const query = {
      select: () => query,
      eq: (column: string, value: unknown) => { filters.set(column, value); return query },
      maybeSingle: async () => ({
        data: h.data[name]?.find(row => [...filters].every(([column, value]) => row[column] === value)) ?? null,
        error: name === h.readError ? { message: 'Unavailable' } : null,
      }),
    }
    if (!['operator_setup_orders', 'operator_stripe_refund_events', 'operator_stripe_refund_payments'].includes(name)) {
      throw new Error(`Unexpected webhook path: ${name}`)
    }
    return query
  }),
}))
vi.mock('@/lib/supabase/operator', () => ({ createOperatorAdminClient: () => ({ from: h.from, rpc: h.rpc }) }))

const secret = 'whsec_refund_test'
const now = Math.floor(Date.now() / 1000)
const orderId = 'c77dbabd-d73b-48fc-884e-ca2f47268f83'
const orgId = 'e971725c-3973-4f4a-9bb4-48eacaa79999'
const accountId = 'aed17469-65f7-4a56-a8b8-8b67480a84e6'
const charge = {
  id: 'ch_checkout', object: 'charge', currency: 'eur', payment_intent: 'pi_checkout',
  customer: 'cus_shared', livemode: false, paid: true, captured: true, status: 'succeeded',
  amount_captured: 250000,
}
const order = {
  id: orderId, source_instance: 'atelier-app', organization_id: orgId, account_id: accountId,
  status: 'paid', payment_intent_id: charge.payment_intent,
}
const target = { object: 'refund', id: 're_recent', charge: charge.id, currency: 'eur', payment_intent: charge.payment_intent, created: now }
const invoice = {
  id: 'in_cycle', object: 'invoice', livemode: false, customer: charge.customer, currency: 'eur',
  parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_atelier' } },
  amount_paid: 300000, // Invoice amount is not charge amount.
}
const linkedPayment = {
  object: 'invoice_payment', invoice: invoice.id, status: 'paid', livemode: false, currency: 'eur',
  amount_paid: charge.amount_captured, payment: { type: 'payment_intent', payment_intent: charge.payment_intent },
}
const checkout = {
  id: 'cs_test_reserved', object: 'checkout.session', livemode: false, customer: charge.customer,
  subscription: 'sub_atelier', mode: 'subscription', status: 'complete', payment_status: 'paid',
}
const list = (data: Row[] = [], has_more = false) => ({ object: 'list', data, has_more })
let routes: Record<string, (url: URL) => Row | Response>
const fetchStripe = vi.fn(async (input: string, init?: RequestInit) => {
  const url = new URL(input)
  if (url.origin !== 'https://api.stripe.com' || (init?.method ?? 'GET') !== 'GET' || !routes[url.pathname]) {
    throw new Error(`Unexpected provider call: ${init?.method} ${url.pathname}`)
  }
  const response = routes[url.pathname](url)
  return response instanceof Response ? response : Response.json(response)
})

async function send(options: Row = {}, signatureSecret = secret) {
  const body = JSON.stringify({
    id: 'evt_refund_test', type: 'refund.created', created: now, livemode: false,
    data: { object: { ...target, status: 'pending', amount: 1 } }, ...options,
  })
  const timestamp = Math.floor(Date.now() / 1000)
  const signature = createHmac('sha256', signatureSecret).update(`${timestamp}.${body}`).digest('hex')
  const response = await POST(new NextRequest('https://operator.test.invalid/api/webhooks/stripe', {
    method: 'POST', body, headers: { 'stripe-signature': `t=${timestamp},v1=${signature}` },
  }))
  return [response.status, await response.json()]
}

beforeEach(() => {
  vi.stubEnv('OPERATOR_MODE', 'true')
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', secret)
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_refund_fixture')
  vi.stubGlobal('fetch', fetchStripe)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  fetchStripe.mockClear()
  h.from.mockClear()
  h.rpc.mockReset().mockResolvedValue({ data: 'recorded', error: null })
  h.data = { operator_setup_orders: [order] }
  h.readError = null
  routes = {
    '/v1/charges/ch_checkout': () => charge,
    '/v1/refunds': () => list([{ ...target, status: 'succeeded', amount: 50000 }]),
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('Atelier Stripe refund webhook', () => {
  it('does not look up unsigned deliveries, other connected accounts or the wrong Stripe mode', async () => {
    expect((await send({}, 'wrong'))[0]).toBe(400)
    expect(await send({ account: 'acct_other' })).toEqual([200, { received: true, refund: 'ignored' }])
    expect((await send({ livemode: true }))[0]).toBe(500)
    expect(fetchStripe).not.toHaveBeenCalled()
    expect(h.from).not.toHaveBeenCalled()
  })

  it('re-reads every refund on a verified setup charge, not the historical signed amounts or statuses', async () => {
    routes['/v1/refunds'] = url => url.searchParams.get('starting_after') === target.id
      ? list([{ ...target, id: 're_older', status: 'succeeded', amount: 200000 }])
      : list([
        { ...target, id: 're_canceled', status: 'canceled', amount: 30000 },
        { ...target, id: 're_failed', status: 'failed', amount: 10000, failure_reason: 'declined' },
        { ...target, id: 're_action', status: 'requires_action', amount: 20000 },
        { ...target, status: 'succeeded', amount: 50000 },
      ], true)
    expect(await send()).toEqual([200, { received: true, refund: 'recorded' }])
    const [[name, evidence]] = h.rpc.mock.calls
    expect(name).toBe('apply_operator_stripe_refund_event')
    expect(evidence.p_payment).toMatchObject({ stripe_charge_id: charge.id, stripe_payment_intent_id: charge.payment_intent,
      stripe_invoice_id: null, captured_amount_cents: 250000 })
    expect(evidence.p_refunds.map((refund: Row) => [refund.stripe_refund_id, refund.status, refund.amount_cents])).toEqual([
      ['re_canceled', 'canceled', 30000], ['re_failed', 'failed', 10000], ['re_action', 'requires_action', 20000],
      ['re_recent', 'succeeded', 50000], ['re_older', 'succeeded', 200000],
    ])
    expect(evidence.p_refunds[1].failure_reason).toBe('declined')
  })

  it('looks up subscription invoices through the actual PaymentIntent, not invoice data supplied with the refund', async () => {
    h.data.operator_setup_orders = []
    routes['/v1/invoice_payments'] = url => url.searchParams.get('payment[payment_intent]') === charge.payment_intent
      && url.searchParams.get('payment[type]') === 'payment_intent' && url.searchParams.get('status') === 'paid'
      ? list([linkedPayment]) : new Response(null, { status: 400 })
    routes['/v1/invoices/in_cycle'] = () => invoice
    expect((await send({ data: { object: { ...target, invoice: 'in_unrelated' } } }))[0]).toBe(200)
    expect(h.rpc.mock.calls[0][1].p_payment).toMatchObject({ stripe_charge_id: charge.id,
      stripe_invoice_id: 'in_cycle', stripe_subscription_id: 'sub_atelier', captured_amount_cents: 250000 })
    routes['/v1/invoice_payments'] = () => list([{ ...linkedPayment, payment: { type: 'payment_intent', payment_intent: 'pi_other' } }])
    expect((await send({ id: 'evt_wrong_payment' }))[0]).toBe(500)
    expect(h.rpc).toHaveBeenCalledTimes(1)
  })

  it('ignores a foreign subscription on the same Stripe account without a server binding', async () => {
    h.data.operator_setup_orders = []
    h.rpc.mockResolvedValue({ data: 'unmatched', error: null })
    routes['/v1/invoice_payments'] = () => list([linkedPayment])
    routes['/v1/invoices/in_cycle'] = () => invoice
    routes['/v1/checkout/sessions'] = () => list([{ ...checkout, id: 'cs_test_foreign', metadata: { organization_id: orgId } }])
    expect(await send()).toEqual([200, { received: true, refund: 'ignored' }])
    routes['/v1/invoices/in_cycle'] = () => ({ ...invoice, parent: { type: 'quote_details' } })
    expect(await send({ id: 'evt_foreign_oneoff' })).toEqual([200, { received: true, refund: 'ignored' }])
    expect(h.rpc).toHaveBeenCalledTimes(2) // Both subscription attempts found no cockpit proof; one-off never attempts a write.
  })

  it('accepts a paid server-attached subscription Checkout before its subscription webhook is applied', async () => {
    h.data.operator_setup_orders = []
    h.rpc.mockResolvedValueOnce({ data: 'unmatched', error: null })
    routes['/v1/invoice_payments'] = () => list([linkedPayment])
    routes['/v1/invoices/in_cycle'] = () => invoice
    routes['/v1/checkout/sessions'] = url => url.searchParams.get('subscription') === 'sub_atelier' ? list([checkout]) : list()
    expect(await send()).toEqual([200, { received: true, refund: 'recorded' }])
    expect(h.rpc.mock.calls[1][1].p_checkout_session_id).toBe(checkout.id)
  })

  it('keeps reversed setup deliveries replayable until the purchase is verified', async () => {
    h.data.operator_setup_orders = [{ ...order, status: 'checkout_pending', payment_intent_id: null }]
    routes['/v1/charges/ch_checkout'] = () => ({ ...charge, metadata: { offer_key: 'setup_2500', setup_order_id: orderId,
      source_instance: 'atelier-app', organization_id: orgId, account_id: accountId } })
    expect((await send())[0]).toBe(500)
    expect(h.rpc).not.toHaveBeenCalled()
    h.data.operator_setup_orders = [order]
    expect(await send()).toEqual([200, { received: true, refund: 'recorded' }])
  })

  it('retries upstream outages or a stale DB revision; committed duplicates no longer depend on Stripe', async () => {
    h.readError = 'operator_stripe_refund_events'
    expect((await send())[0]).toBe(500)
    expect(fetchStripe).not.toHaveBeenCalled()
    h.readError = null
    routes['/v1/refunds'] = () => new Response(null, { status: 503 })
    expect((await send())[0]).toBe(500)
    expect(h.rpc).not.toHaveBeenCalled()
    routes['/v1/refunds'] = () => list([{ ...target, status: 'failed', amount: 50000 }])
    h.rpc.mockResolvedValueOnce({ data: null, error: { code: '40001' } })
    expect((await send({ type: 'refund.failed' }))[0]).toBe(500)
    h.data.operator_stripe_refund_payments = [{ stripe_charge_id: charge.id, revision: 1 }]
    expect(await send({ type: 'refund.failed' })).toEqual([200, { received: true, refund: 'recorded' }])
    expect(h.rpc.mock.calls[1][1].p_expected_revision).toBe(1)
    h.data.operator_stripe_refund_events = [{ event_id: 'evt_refund_test', stripe_refund_id: target.id, event_type: 'refund.failed', livemode: false }]
    fetchStripe.mockClear()
    expect(await send({ type: 'refund.failed', pending_webhooks: 1 })).toEqual([200, { received: true, refund: 'duplicate' }])
    expect(fetchStripe).not.toHaveBeenCalled()
  })
})
