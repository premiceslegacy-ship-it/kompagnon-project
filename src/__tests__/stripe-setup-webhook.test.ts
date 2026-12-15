import { createHmac } from 'crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { POST } from '@/app/api/webhooks/stripe/route'

type Row = Record<string, unknown>
type Query = {
  select(): Query
  eq(column: string, value: unknown): Query
  maybeSingle(): Promise<{ data: Row | null; error: null }>
}

const h = vi.hoisted(() => ({
  orders: [] as Row[],
  currentSession: {} as Row,
  rpc: vi.fn(async (_name: string, _args: Row) => ({ data: 'activated', error: null })),
  sync: vi.fn(async (_organizationId: string) => 'synced' as const),
}))

function from(name: string) {
  const filters: Array<[string, unknown]> = []
  const matching = () => (name === 'operator_setup_orders' ? h.orders : []).filter((row) =>
    filters.every(([column, value]) => row[column] === value),
  )
  const query: Query = {
    select: () => query,
    eq: (column, value) => { filters.push([column, value]); return query },
    maybeSingle: async () => ({ data: matching()[0] ? { ...matching()[0] } : null, error: null }),
  }
  return { select: () => query.select() }
}

vi.mock('@/lib/supabase/operator', () => ({
  createOperatorAdminClient: () => ({ from, rpc: h.rpc }),
}))
vi.mock('@/lib/operator/setup-stripe', () => ({ syncActiveStripeSetupToApp: h.sync }))

const SECRET = 'whsec_test'
const ORDER_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = 'cs_test_setup_synthetic'
const ORDER: Row = {
  id: ORDER_ID,
  source_instance: 'atelier-app',
  organization_id: ORG_ID,
  account_id: ACCOUNT_ID,
  offer_key: 'setup_2500',
  price_id: 'price_setup_2500',
  consent_version: 'setup_2500_v1',
  status: 'checkout_pending',
  checkout_session_id: SESSION_ID,
  idempotency_key: 'setup_synthetic_key',
  app_url: 'https://app.example.invalid',
}

function stripeSession(overrides: Row = {}): Row {
  return {
    id: SESSION_ID,
    livemode: false,
    status: 'complete',
    payment_status: 'paid',
    mode: 'payment',
    currency: 'eur',
    amount_subtotal: 250000,
    amount_total: 250000,
    client_reference_id: ORDER_ID,
    payment_intent: 'pi_test_synthetic',
    metadata: {
      setup_order_id: ORDER_ID,
      source_instance: 'atelier-app',
      organization_id: ORG_ID,
      account_id: ACCOUNT_ID,
      offer_key: 'setup_2500',
      consent_version: 'setup_2500_v1',
    },
    line_items: { has_more: false, data: [{ quantity: 1, price: { id: 'price_setup_2500' } }] },
    automatic_tax: { enabled: false, status: null },
    total_details: { amount_tax: 0, amount_discount: 0, amount_shipping: 0 },
    consent: { terms_of_service: 'accepted' },
    ...overrides,
  }
}

let eventCounter = 0
async function send(type: string, session: Row) {
  h.currentSession = session
  const body = JSON.stringify({ id: `evt_setup_test_${++eventCounter}`, type, data: { object: session } })
  const timestamp = Math.floor(Date.now() / 1000)
  const signature = createHmac('sha256', SECRET).update(`${timestamp}.${body}`).digest('hex')
  return POST(new NextRequest('http://localhost/api/webhooks/stripe', {
    method: 'POST',
    headers: { 'stripe-signature': `t=${timestamp},v1=${signature}` },
    body,
  }))
}

process.env.OPERATOR_MODE = 'true'
process.env.OPERATOR_SUPABASE_URL = 'https://operator.test.invalid'
process.env.OPERATOR_SUPABASE_SERVICE_ROLE_KEY = 'synthetic-test-only'
process.env.STRIPE_WEBHOOK_SECRET = SECRET
process.env.STRIPE_SECRET_KEY = 'sk_test_synthetic'


describe('Stripe setup webhook proof', () => {
  beforeEach(() => {
    h.orders.splice(0, h.orders.length, { ...ORDER })
    h.currentSession = stripeSession()
    h.rpc.mockReset()
    h.rpc.mockResolvedValue({ data: 'activated', error: null })
    h.sync.mockReset()
    h.sync.mockResolvedValue('synced')
    eventCounter = 0
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(h.currentSession), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })))
  })

  it.each(['invoice.paid', 'invoice.payment_failed'])('ne traite pas la facture unique %s comme un abonnement', async type => {
    const response = await send(type, {
      id: 'in_setup', object: 'invoice', subscription: null,
      metadata: { setup_order_id: ORDER_ID, offer_key: ORDER.offer_key },
    })
    expect(response.status).toBe(200)
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.sync).not.toHaveBeenCalled()
  })

  it('activates only after Stripe confirms the exact paid setup proof, then syncs the app entitlement', async () => {
    const response = await send('checkout.session.completed', stripeSession())
    expect(response.status).toBe(200)
    expect(h.rpc).toHaveBeenCalledWith('apply_stripe_setup_payment', expect.objectContaining({
      p_order_id: ORDER_ID,
      p_checkout_session_id: SESSION_ID,
      p_amount_subtotal: 250000,
      p_amount_tax: 0,
      p_amount_total: 250000,
      p_automatic_tax_enabled: false,
      p_automatic_tax_status: null,
      p_evidence_source: 'stripe_webhook',
      p_event_type: 'checkout.session.completed',
    }))
    expect(h.sync).toHaveBeenCalledWith(ORG_ID)
  })

  it('records an unpaid Checkout completion without granting access', async () => {
    h.rpc.mockResolvedValue({ data: 'unpaid', error: null })
    const response = await send('checkout.session.completed', stripeSession({ payment_status: 'unpaid' }))
    expect(response.status).toBe(200)
    expect(h.rpc).toHaveBeenCalledWith('record_stripe_setup_webhook_state', expect.objectContaining({
      p_order_id: ORDER_ID,
      p_state: 'unpaid',
    }))
    expect(h.rpc).not.toHaveBeenCalledWith('apply_stripe_setup_payment', expect.anything())
    expect(h.sync).not.toHaveBeenCalled()
  })

  it.each([
    { amount_total: 250001 },
    { automatic_tax: { enabled: true, status: 'complete' } },
    { amount_total: 300000, total_details: { amount_tax: 50000, amount_discount: 0, amount_shipping: 0 }, automatic_tax: { enabled: true, status: 'complete' } },
  ])('refuse la TVA ou un total différent du prix annoncé : %j', async changes => {
    h.rpc.mockResolvedValue({ data: 'rejected', error: null })
    const response = await send('checkout.session.completed', stripeSession(changes))
    expect(response.status).toBe(200)
    expect(h.rpc).toHaveBeenCalledWith('record_stripe_setup_webhook_state', expect.objectContaining({
      p_order_id: ORDER_ID,
      p_state: 'rejected',
    }))
    expect(h.rpc).not.toHaveBeenCalledWith('apply_stripe_setup_payment', expect.anything())
    expect(h.sync).not.toHaveBeenCalled()
  })
})
