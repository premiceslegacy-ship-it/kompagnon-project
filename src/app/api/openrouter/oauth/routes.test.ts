import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  decryptSecret: vi.fn(),
  encryptSecret: vi.fn(),
  getSetupOwner: vi.fn(),
  setOrganizationOpenRouterKey: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }))
vi.mock('@/lib/crypto/secrets', () => ({ decryptSecret: mocks.decryptSecret, encryptSecret: mocks.encryptSecret }))
vi.mock('@/lib/setup/access', () => ({ getSetupOwner: mocks.getSetupOwner }))
vi.mock('@/lib/ai/openrouter-credentials', () => ({ setOrganizationOpenRouterKey: mocks.setOrganizationOpenRouterKey }))

import { GET as callback } from './callback/route'
import { POST as complete } from './complete/route'
import { POST as start } from './start/route'

const origin = 'http://localhost:3000'
const callbackCookieName = 'openrouter_oauth_callback'

type OAuthAttempt = {
  organization_id: string
  owner_user_id: string
  state_hash: string
  code_verifier_encrypted: string
  expires_at: string
}

const fakeDatabase: { aiBillingMode: 'client_owned' | 'orsayn_shared'; attempt: OAuthAttempt | null } = {
  aiBillingMode: 'client_owned',
  attempt: null,
}

const fakeAdminClient = {
  from(table: string) {
    let operation: 'select' | 'delete' = 'select'
    const filters = new Map<string, unknown>()
    const builder = {
      select() {
        return builder
      },
      delete() {
        operation = 'delete'
        return builder
      },
      eq(column: string, value: unknown) {
        filters.set(column, value)
        return builder
      },
      gt(column: string, value: unknown) {
        filters.set(column, value)
        return builder
      },
      upsert(record: OAuthAttempt) {
        fakeDatabase.attempt = record
        return Promise.resolve({ error: null })
      },
      async maybeSingle() {
        if (table === 'organization_modules') {
          return { data: { ai_billing_mode: fakeDatabase.aiBillingMode }, error: null }
        }

        const attempt = fakeDatabase.attempt
        const matches = attempt
          && filters.get('organization_id') === attempt.organization_id
          && filters.get('owner_user_id') === attempt.owner_user_id
          && filters.get('state_hash') === attempt.state_hash
          && new Date(attempt.expires_at).getTime() > new Date(String(filters.get('expires_at'))).getTime()

        if (!matches) return { data: null, error: null }
        if (operation === 'delete') {
          fakeDatabase.attempt = null
          return { data: { code_verifier_encrypted: attempt.code_verifier_encrypted }, error: null }
        }
        return { data: { state_hash: attempt.state_hash }, error: null }
      },
    }
    return builder
  },
}

function request(url: string, method: 'GET' | 'POST', headers: Record<string, string> = {}) {
  return new NextRequest(url, { method, headers })
}

async function startAuthorization(owner = { organizationId: 'org-a', userId: 'owner-a' }) {
  mocks.getSetupOwner.mockResolvedValue(owner)
  const response = await start(request(`${origin}/api/openrouter/oauth/start`, 'POST', { origin }))
  const payload = await response.json() as { authorizationUrl: string }
  return { response, authorization: new URL(payload.authorizationUrl) }
}

async function callbackFor(authorization: URL) {
  const callbackUrl = new URL(authorization.searchParams.get('callback_url') as string)
  callbackUrl.searchParams.set('code', 'one-use-test-code')
  callbackUrl.searchParams.set('state', authorization.searchParams.get('state') as string)
  return callback(request(callbackUrl.toString(), 'GET'))
}

describe('OpenRouter OAuth routes', () => {
  beforeEach(() => {
    fakeDatabase.aiBillingMode = 'client_owned'
    fakeDatabase.attempt = null
    mocks.createAdminClient.mockReturnValue(fakeAdminClient)
    mocks.getSetupOwner.mockResolvedValue({ organizationId: 'org-a', userId: 'owner-a' })
    mocks.encryptSecret.mockImplementation(async (value: string) => `encrypted:${value}`)
    mocks.decryptSecret.mockImplementation(async (value: string) => value.replace(/^encrypted:/u, ''))
    mocks.setOrganizationOpenRouterKey.mockResolvedValue(undefined)
    vi.stubEnv('ORGANIZATION_AI_CREDENTIALS_ENCRYPTION_KEY', 'test-only-encryption-key')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('rejects cross-origin and non-owner or shared-billing connection attempts', async () => {
    const crossOrigin = await start(request(`${origin}/api/openrouter/oauth/start`, 'POST', { origin: 'https://other.example' }))
    expect(crossOrigin.status).toBe(403)
    expect(mocks.createAdminClient).not.toHaveBeenCalled()

    mocks.getSetupOwner.mockResolvedValueOnce(null)
    const noOwner = await start(request(`${origin}/api/openrouter/oauth/start`, 'POST', { origin }))
    expect(noOwner.status).toBe(403)

    fakeDatabase.aiBillingMode = 'orsayn_shared'
    const sharedBilling = await start(request(`${origin}/api/openrouter/oauth/start`, 'POST', { origin }))
    expect(sharedBilling.status).toBe(403)
    expect(fakeDatabase.attempt).toBeNull()
  })

  it('binds the callback to the initiating owner and leaves the attempt untouched on GET', async () => {
    const { authorization } = await startAuthorization()
    const callbackResponse = await callbackFor(authorization)
    const cookie = callbackResponse.cookies.get(callbackCookieName)

    expect(callbackResponse.status).toBe(303)
    expect(callbackResponse.headers.get('location')).toBe(`${origin}/settings?tab=abonnement&openrouter=complete`)
    expect(cookie?.httpOnly).toBe(true)
    expect(cookie?.sameSite).toBe('lax')
    expect(cookie?.path).toBe('/api/openrouter/oauth/complete')
    expect(fakeDatabase.attempt?.owner_user_id).toBe('owner-a')

    mocks.getSetupOwner.mockResolvedValue({ organizationId: 'org-b', userId: 'owner-b' })
    const wrongOwnerResponse = await callbackFor(authorization)
    expect(wrongOwnerResponse.headers.get('location')).toContain('openrouter=error')
    expect(wrongOwnerResponse.cookies.get(callbackCookieName)?.value).toBe('')
    expect(fakeDatabase.attempt?.owner_user_id).toBe('owner-a')
  })

  it('exchanges once, stores the key server-side, and never returns it to the browser', async () => {
    const { authorization } = await startAuthorization()
    const callbackResponse = await callbackFor(authorization)
    const cookie = callbackResponse.cookies.get(callbackCookieName)
    const apiKey = `sk-or-v1-${'a'.repeat(64)}`
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ key: apiKey }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetch)

    const completeRequest = () => request(`${origin}/api/openrouter/oauth/complete`, 'POST', {
      origin,
      cookie: `${callbackCookieName}=${cookie?.value}`,
    })
    const firstResponse = await complete(completeRequest())
    const firstPayload = await firstResponse.json()

    expect(firstResponse.status).toBe(200)
    expect(firstPayload).toEqual({ connected: true })
    expect(JSON.stringify(firstPayload)).not.toContain(apiKey)
    expect(mocks.setOrganizationOpenRouterKey).toHaveBeenCalledOnce()
    expect(mocks.setOrganizationOpenRouterKey).toHaveBeenCalledWith('org-a', apiKey)
    expect(fakeDatabase.attempt).toBeNull()

    const secondResponse = await complete(completeRequest())
    expect(secondResponse.status).toBe(400)
    expect(await secondResponse.json()).toEqual({ error: 'expired' })
    expect(fetch).toHaveBeenCalledOnce()
    expect(mocks.setOrganizationOpenRouterKey).toHaveBeenCalledOnce()
  })
})
