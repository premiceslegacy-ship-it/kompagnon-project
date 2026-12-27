import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { deriveInstanceSecret, OPERATOR_TIMESTAMP_HEADER, signOperatorRequest } from '@/lib/operator'
import { POST } from '@/app/api/stripe/checkout-session/route'
import { ATELIER_TERMS_VERSION, CHECKOUT_ELEMENTS_API_VERSION } from '@/lib/stripe-elements'

type QueryResult = { data: unknown; error: null }
type Query = {
  select(columns: string): Query
  eq(column: string, value: unknown): Query
  maybeSingle(): Promise<QueryResult>
  update(values: Record<string, unknown>): Query
  then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown): Promise<unknown>
}
type Reservation = {
  reservation_id: string
  tier: string
  checkout_session_id: string | null
  checkout_url: string | null
  expires_at: string
}

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  fetch: vi.fn(),
  subscriptionBillingModel: null as string | null,
  writes: [] as string[],
  reservation: null as Reservation | null,
  reservationCounter: 0,
  failNextCreate: false,
  loseAttachResponse: false,
}))
const MASTER = 'd'.repeat(64)
const SOURCE = 'atelier-app'
const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111'
const OWNER = '22222222-2222-4222-8222-222222222222'
const OTHER_OWNER = '33333333-3333-4333-8333-333333333333'
const PUBLIC_KEY = 'pk_test_fixturekey'
const FIRST_SESSION = 'cs_test_fixture1'
const fixtureCheckout = { sessionId: FIRST_SESSION, publishableKey: PUBLIC_KEY, clientSecret: `${FIRST_SESSION}_secret_test` }

vi.mock('@/lib/supabase/operator', () => ({
  createOperatorAdminClient: () => ({
    from: (table: string) => mocks.from(table),
    rpc: async (name: string, args: Record<string, unknown>) => {
      const current = mocks.reservation
      if (name === 'claim_subscription_checkout') {
        if (current && Date.parse(current.expires_at) > Date.now()) {
          return { data: { result: 'existing', ...current }, error: null }
        }
        mocks.reservationCounter += 1
        const reservation = {
          reservation_id: `res-${mocks.reservationCounter}`,
          tier: String(args.p_tier),
          checkout_session_id: null,
          checkout_url: null,
          expires_at: new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString(),
        }
        mocks.reservation = reservation
        return { data: { result: 'reserved', ...reservation }, error: null }
      }
      if (name === 'attach_subscription_checkout') {
        if (!current || current.reservation_id !== args.p_reservation_id || current.checkout_session_id) {
          return { data: false, error: null }
        }
        current.checkout_session_id = String(args.p_checkout_session_id)
        current.checkout_url = typeof args.p_checkout_url === 'string' ? args.p_checkout_url : null
        if (mocks.loseAttachResponse) {
          mocks.loseAttachResponse = false
          return { data: false, error: null }
        }
        return { data: true, error: null }
      }
      if (name === 'replace_subscription_checkout') {
        if (!current || current.tier !== args.p_previous_tier || current.checkout_session_id !== args.p_previous_session_id) {
          return { data: current ? { result: 'existing', ...current } : { result: 'conflict' }, error: null }
        }
        mocks.reservationCounter += 1
        const reservation = {
          reservation_id: `res-${mocks.reservationCounter}`,
          tier: String(args.p_tier),
          checkout_session_id: null,
          checkout_url: null,
          expires_at: new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString(),
        }
        mocks.reservation = reservation
        return { data: { result: 'reserved', ...reservation }, error: null }
      }
      return { data: null, error: null }
    },
  }),
  isOperatorModeEnabled: () => true,
}))

function makeQuery(table: string): Query {
  const filters = new Map<string, unknown>()
  const query: Query = {
    select: () => query,
    eq: (column, value) => { filters.set(column, value); return query },
    maybeSingle: async () => ({
      data: table === 'operator_client_settings'
        ? { app_url: 'https://atelier-test.example', contact_email: 'owner@example.test' }
        : table === 'operator_subscription_checkouts'
          ? mocks.reservation?.checkout_session_id === filters.get('checkout_session_id') ? mocks.reservation : null
          : mocks.subscriptionBillingModel ? { billing_model: mocks.subscriptionBillingModel } : null,
      error: null,
    }),
    update: () => { mocks.writes.push(table); return query },
    then: (resolve, reject) => Promise.resolve({ data: null, error: null }).then(resolve, reject),
  }
  return query
}

function requestFor(tier: string, timestamp: string, fields: Record<string, unknown> = { tier, terms: ATELIER_TERMS_VERSION }): NextRequest {
  const body = JSON.stringify({ source_instance: SOURCE, organization_id: ORGANIZATION_ID, account_id: OWNER, ...fields })
  const { signature } = signOperatorRequest(body, deriveInstanceSecret(MASTER, SOURCE), timestamp)
  return new NextRequest('http://localhost/api/stripe/checkout-session', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-operator-signature': signature,
      [OPERATOR_TIMESTAMP_HEADER]: timestamp,
    },
    body,
  })
}

function signedRequest(timestamp: string): NextRequest {
  return requestFor('pro', timestamp)
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

beforeEach(() => {
  vi.stubEnv('OPERATOR_MODE', 'true')
  vi.stubEnv('OPERATOR_MASTER_SECRET', MASTER)
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local_only')
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_fixture')
  vi.stubEnv('STRIPE_PUBLISHABLE_KEY', PUBLIC_KEY)
  vi.stubEnv('STRIPE_PRICE_PRO', 'price_pro_test')
  vi.stubEnv('STRIPE_PRICE_EXPERT', 'price_expert_test')
  vi.stubEnv('OPERATOR_SELF_SERVICE_SOURCE_INSTANCE', SOURCE)
  mocks.subscriptionBillingModel = 'subscription'
  mocks.writes.length = 0
  mocks.reservation = null
  mocks.reservationCounter = 0
  mocks.failNextCreate = false
  mocks.loseAttachResponse = false
  mocks.from.mockImplementation((table: string) => makeQuery(table))
  mocks.fetch.mockReset()
  const sessions = new Map<string, Record<string, unknown>>()
  mocks.fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
    const method = (init.method ?? 'GET').toUpperCase()
    const { pathname } = new URL(url)
    if (method === 'GET' && pathname.includes('/prices/')) {
      const id = pathname.split('/').pop()!
      return Response.json({ id, active: true, livemode: false, type: 'recurring', currency: 'eur',
        unit_amount: id === 'price_pro_test' ? 6900 : 16900,
        recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } })
    }
    if (pathname.includes('/checkout/sessions/')) {
      const id = pathname.split('/')[4]
      const session = [...sessions.values()].find(item => item.id === id)
      if (!session) return Response.json({}, { status: 404 })
      if (method === 'POST' && pathname.endsWith('/expire')) session.status = 'expired'
      return Response.json(session)
    }
    if (method === 'POST' && pathname.endsWith('/checkout/sessions')) {
      const key = new Headers(init.headers).get('Idempotency-Key')
      if (!key) throw new Error('Stripe request missing idempotency key')
      if (mocks.failNextCreate) {
        mocks.failNextCreate = false
        return Response.json({}, { status: 500 })
      }
      if (!sessions.has(key)) {
        const params = init.body as URLSearchParams
        const id = `cs_test_fixture${sessions.size + 1}`
        const metadata = Object.fromEntries([...params].filter(([field]) => field.startsWith('metadata['))
          .map(([field, value]) => [field.slice(9, -1), value]))
        const priceId = params.get('line_items[0][price]')
        const amount = priceId === 'price_pro_test' ? 6900 : 16900
        sessions.set(key, {
          id, client_secret: `${id}_secret_test`, status: 'open', payment_status: 'unpaid',
          client_reference_id: params.get('client_reference_id'), mode: params.get('mode'), ui_mode: params.get('ui_mode'),
          livemode: false, currency: 'eur', amount_subtotal: amount, amount_total: amount, metadata,
          line_items: { has_more: false, data: [{ quantity: 1, price: { id: priceId } }] },
          automatic_tax: { enabled: false, status: null }, total_details: { amount_tax: 0, amount_discount: 0, amount_shipping: 0 },
        })
      }
      return Response.json(sessions.get(key))
    }
    throw new Error(`Unexpected Stripe request: ${method} ${pathname}`)
  })
  vi.stubGlobal('fetch', mocks.fetch)
})

describe('cockpit checkout replay protection', () => {
  it('rejoue la même réservation Stripe malgré un nouvel HMAC', async () => {
    const now = Date.now()
    const first = await POST(signedRequest(String(now)))
    const replay = await POST(signedRequest(String(now + 1000)))

    expect(first.status).toBe(200)
    expect(replay.status).toBe(200)
    expect(await first.json()).toEqual({ checkout: fixtureCheckout })
    expect(await replay.json()).toEqual({ checkout: fixtureCheckout })
    const creations = mocks.fetch.mock.calls.filter(([url]) => String(url).endsWith('/checkout/sessions'))
    expect(creations).toHaveLength(1)
    expect(new Headers(creations[0][1].headers).get('Idempotency-Key')).toBeTruthy()
    expect(mocks.reservation?.checkout_url).toBeNull()
  })
  it('conserve le placeholder Stripe et synchronise la date d’expiration avec la réservation', async () => {
    const response = await POST(signedRequest(String(Date.now())))
    expect(response.status).toBe(200)
    const creation = mocks.fetch.mock.calls.find(([url, init]) =>
      String(url).endsWith('/checkout/sessions') && (init as RequestInit).method === 'POST')!
    const body = new URLSearchParams(String((creation[1] as RequestInit).body))
    expect(body.get('return_url')).toBe('https://atelier-test.example/activation?checkout=retour&session_id={CHECKOUT_SESSION_ID}')
    expect(body.get('ui_mode')).toBe('elements')
    expect(body.get('allowed_payment_method_types[1]')).toBe('revolut_pay')
    expect(body.get('line_items[0][price]')).toBe('price_pro_test')
    expect(body.has('success_url')).toBe(false)
    expect(body.has('cancel_url')).toBe(false)
    expect(body.get('subscription_data[billing_mode][type]')).toBe('classic')
    expect(new Headers(creation[1].headers).get('Stripe-Version')).toBe(CHECKOUT_ELEMENTS_API_VERSION)
    expect(Number(body.get('expires_at')) * 1000).toBeLessThanOrEqual(Date.parse(mocks.reservation!.expires_at))
    expect(Date.parse(mocks.reservation!.expires_at) - Number(body.get('expires_at')) * 1000).toBeLessThan(1000)
  })

  it('reprend une réservation sans session après une erreur Stripe avec la même clé', async () => {
    mocks.failNextCreate = true
    const first = await POST(signedRequest(String(Date.now())))
    const retry = await POST(signedRequest(String(Date.now() + 1000)))

    expect(first.status).toBe(502)
    expect(retry.status).toBe(200)
    expect(mocks.reservation?.checkout_session_id).toBe(FIRST_SESSION)
    const creations = mocks.fetch.mock.calls.filter(([url, init]) =>
      String(url).endsWith('/checkout/sessions') && (init as RequestInit).method === 'POST')
    expect(creations).toHaveLength(2)
    const keys = creations.map(([, init]) => new Headers((init as RequestInit).headers).get('Idempotency-Key'))
    expect(keys[0]).toBe(keys[1])
  })

  it('confirme le résultat quand une autre requête a déjà rattaché la même session', async () => {
    mocks.loseAttachResponse = true

    const response = await POST(signedRequest(String(Date.now())))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ checkout: fixtureCheckout })
  })

  it('refuse un checkout setup sans appel Stripe ni écriture cockpit', async () => {
    mocks.subscriptionBillingModel = 'setup'

    const response = await POST(signedRequest(String(Date.now())))

    expect(response.status).toBe(409)
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.writes).toEqual([])
  })

  it('refuse un prix Expert non mensuel avant de réserver ou de retourner les champs', async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({
      id: 'price_expert_test', active: true, livemode: false, type: 'recurring', currency: 'eur', unit_amount: 16900,
      recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' },
    }))
    const response = await POST(requestFor('expert', String(Date.now())))
    expect(response.status).toBe(503)
    expect(mocks.reservation).toBeNull()
  })

  it('lie le secret et le retour à l’identité signée et ne recrée pas de session au retour', async () => {
    const now = String(Date.now())
    await POST(signedRequest(now))
    const verified = await POST(requestFor('pro', now, { session_id: FIRST_SESSION }))
    const wrongOwner = await POST(requestFor('pro', now, { session_id: FIRST_SESSION, account_id: OTHER_OWNER }))
    const unknownId = await POST(requestFor('pro', now, { session_id: 'cs_test_notmine' }))
    expect(await verified.json()).toEqual({ state: 'incomplete', tier: 'pro' })
    expect(await wrongOwner.json()).toEqual({ state: 'unknown' })
    expect(await unknownId.json()).toEqual({ state: 'unknown' })
    expect(mocks.fetch.mock.calls.filter(([url]) => String(url).endsWith('/checkout/sessions'))).toHaveLength(1)
  })

  it('ne prépare aucune session sans consentement ni avec une URL de retour fournie', async () => {
    const now = String(Date.now())
    expect((await POST(requestFor('pro', now, { tier: 'pro' }))).status).toBe(400)
    expect((await POST(requestFor('pro', now, { tier: 'pro', terms: ATELIER_TERMS_VERSION, return_url: 'https://other.example.test' }))).status).toBe(400)
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it('remplace l’ancien checkout quand la formule change', async () => {
    const now = Date.now()
    const pro = await POST(requestFor('pro', String(now)))
    const expert = await POST(requestFor('expert', String(now + 1000)))

    expect(pro.status).toBe(200)
    expect(expert.status).toBe(200)
    expect((await expert.json()).checkout.sessionId).not.toBe((await pro.json()).checkout.sessionId)
    const creations = mocks.fetch.mock.calls.filter(([url, init]) =>
      String(url).endsWith('/checkout/sessions') && (init as RequestInit).method === 'POST')
    expect(creations).toHaveLength(2)
    const keys = creations.map(([, init]) => new Headers((init as RequestInit).headers).get('Idempotency-Key'))
    expect(new Set(keys).size).toBe(2)
    expect(mocks.fetch.mock.calls.some(([url, init]) =>
      String(url).endsWith('/expire') && (init as RequestInit).method === 'POST')).toBe(true)
  })
})
