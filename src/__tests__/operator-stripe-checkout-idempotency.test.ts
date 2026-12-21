import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { deriveInstanceSecret, OPERATOR_TIMESTAMP_HEADER, signOperatorRequest } from '@/lib/operator'
import { POST } from '@/app/api/stripe/checkout-session/route'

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
const RETURN_URL = 'https://atelier-test.example/activation?checkout=success'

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
        current.checkout_url = String(args.p_checkout_url)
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
  const query: Query = {
    select: () => query,
    eq: () => query,
    maybeSingle: async () => ({
      data: table === 'operator_client_settings'
        ? { app_url: 'https://atelier-test.example', contact_email: 'owner@example.test' }
        : mocks.subscriptionBillingModel ? { billing_model: mocks.subscriptionBillingModel } : null,
      error: null,
    }),
    update: () => { mocks.writes.push(table); return query },
    then: (resolve, reject) => Promise.resolve({ data: null, error: null }).then(resolve, reject),
  }
  return query
}

function requestFor(tier: string, timestamp: string): NextRequest {
  const body = JSON.stringify({
    source_instance: SOURCE,
    organization_id: ORGANIZATION_ID,
    tier,
    return_url: RETURN_URL,
  })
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
  const sessions = new Map<string, { id: string; url: string }>()
  mocks.fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
    const method = (init.method ?? 'GET').toUpperCase()
    const target = String(url)
    if (method === 'GET' && target.includes('/checkout/sessions/')) {
      const id = decodeURIComponent(target.split('/').pop() ?? '')
      const session = [...sessions.values()].find((item) => item.id === id)
      return session
        ? { ok: true, json: async () => ({ id: session.id, status: 'open' }) }
        : { ok: false, json: async () => ({}) }
    }
    if (method === 'POST' && target.endsWith('/expire')) {
      return { ok: true, json: async () => ({ status: 'expired' }) }
    }
    if (method === 'POST' && target.endsWith('/checkout/sessions')) {
      const headers = new Headers(init.headers)
      const key = headers.get('Idempotency-Key')
      if (!key) throw new Error('Stripe request missing idempotency key')
      if (mocks.failNextCreate) {
        mocks.failNextCreate = false
        return { ok: false, json: async () => ({ error: { message: 'temporary Stripe failure' } }) }
      }
      if (!sessions.has(key)) {
        sessions.set(key, {
          id: `cs_local_${sessions.size + 1}`,
          url: `https://checkout.example/session-${sessions.size + 1}`,
        })
      }
      return { ok: true, json: async () => sessions.get(key) }
    }
    throw new Error(`Unexpected Stripe request: ${method} ${target}`)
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
    expect(await first.json()).toEqual({ url: 'https://checkout.example/session-1' })
    expect(await replay.json()).toEqual({ url: 'https://checkout.example/session-1' })
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    const firstInit = mocks.fetch.mock.calls[0][1] as RequestInit
    expect(String(firstInit.body)).toContain('line_items%5B0%5D%5Bprice%5D=price_pro_test')
    expect(new Headers(firstInit.headers).get('Idempotency-Key')).toBeTruthy()
  })
  it('conserve le placeholder Stripe et synchronise la date d’expiration avec la réservation', async () => {
    const response = await POST(signedRequest(String(Date.now())))
    expect(response.status).toBe(200)
    const creation = mocks.fetch.mock.calls.find(([url, init]) =>
      String(url).endsWith('/checkout/sessions') && (init as RequestInit).method === 'POST')!
    const body = new URLSearchParams(String((creation[1] as RequestInit).body))
    expect(body.get('success_url')).toBe('https://atelier-test.example/activation?checkout=success&session_id={CHECKOUT_SESSION_ID}')
    expect(Number(body.get('expires_at')) * 1000).toBeLessThanOrEqual(Date.parse(mocks.reservation!.expires_at))
    expect(Date.parse(mocks.reservation!.expires_at) - Number(body.get('expires_at')) * 1000).toBeLessThan(1000)
  })

  it('reprend une réservation sans session après une erreur Stripe avec la même clé', async () => {
    mocks.failNextCreate = true
    const first = await POST(signedRequest(String(Date.now())))
    const retry = await POST(signedRequest(String(Date.now() + 1000)))

    expect(first.status).toBe(502)
    expect(retry.status).toBe(200)
    expect(mocks.reservation?.checkout_session_id).toBe('cs_local_1')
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
    expect(await response.json()).toEqual({ url: 'https://checkout.example/session-1' })
  })

  it('refuse un checkout setup sans appel Stripe ni écriture cockpit', async () => {
    mocks.subscriptionBillingModel = 'setup'

    const response = await POST(signedRequest(String(Date.now())))

    expect(response.status).toBe(409)
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.writes).toEqual([])
  })

  it('remplace l’ancien checkout quand la formule change', async () => {
    const now = Date.now()
    const pro = await POST(requestFor('pro', String(now)))
    const expert = await POST(requestFor('expert', String(now + 1000)))

    expect(pro.status).toBe(200)
    expect(expert.status).toBe(200)
    const proUrl = (await pro.json()).url as string
    const expertUrl = (await expert.json()).url as string
    expect(expertUrl).not.toBe(proUrl)
    const creations = mocks.fetch.mock.calls.filter(([url, init]) =>
      String(url).endsWith('/checkout/sessions') && (init as RequestInit).method === 'POST')
    expect(creations).toHaveLength(2)
    const keys = creations.map(([, init]) => new Headers((init as RequestInit).headers).get('Idempotency-Key'))
    expect(new Set(keys).size).toBe(2)
    expect(mocks.fetch.mock.calls.some(([url, init]) =>
      String(url).endsWith('/expire') && (init as RequestInit).method === 'POST')).toBe(true)
  })
})
