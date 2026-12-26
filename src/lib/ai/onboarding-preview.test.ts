import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  getClientIp: vi.fn(() => '203.0.113.8'),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit, getClientIp: mocks.getClientIp }))

import {
  consumeOnboardingPreviewLimit,
  getOnboardingPreviewLimitMessage,
  parseBoundedQuotePreviewRequest,
  resolveOnboardingPreviewAccess,
} from './onboarding-preview'

function setAccountState(profile: { onboarding_done: boolean } | null, membership: { organization_id: string; roles: { slug: string } } | null) {
  mocks.createClient.mockResolvedValue({
    from: (table: string) => ({
      select: () => {
        const requete = {
          eq: () => requete,
          maybeSingle: async () => ({ data: table === 'profiles' ? profile : membership, error: null }),
        }
        return requete
      },
    }),
  })
}

describe('onboarding preview capability', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getClientIp.mockReturnValue('203.0.113.8')
    mocks.checkRateLimit.mockResolvedValue({ allowed: true })
  })

  it('refuse unverified email without reading the organization', async () => {
    const result = await resolveOnboardingPreviewAccess({ id: 'user-a', email_confirmed_at: null })
    expect(result).toEqual({ allowed: false, reason: 'email_unverified' })
    expect(mocks.createClient).not.toHaveBeenCalled()
  })

  it('refuse a user who already completed onboarding', async () => {
    setAccountState({ onboarding_done: true }, { organization_id: 'org-a', roles: { slug: 'owner' } })
    const result = await resolveOnboardingPreviewAccess({ id: 'user-a', email_confirmed_at: '2026-05-01T00:00:00Z' })
    expect(result).toEqual({ allowed: false, reason: 'onboarding_done' })
  })

  it('refuse a non-owner membership', async () => {
    setAccountState({ onboarding_done: false }, { organization_id: 'org-a', roles: { slug: 'collaborateur' } })
    const result = await resolveOnboardingPreviewAccess({ id: 'user-a', email_confirmed_at: '2026-05-01T00:00:00Z' })
    expect(result).toEqual({ allowed: false, reason: 'not_owner' })
  })

  it('grants the narrow preview only to a verified owner before onboarding', async () => {
    setAccountState({ onboarding_done: false }, { organization_id: 'org-a', roles: { slug: 'owner' } })
    await expect(resolveOnboardingPreviewAccess({ id: 'user-a', email_confirmed_at: '2026-05-01T00:00:00Z' }))
      .resolves.toEqual({ allowed: true, organizationId: 'org-a' })
  })

  it('compte les devis et les dictées à part, avec leurs propres limites', async () => {
    const used = new Map<string, number>()
    mocks.checkRateLimit.mockImplementation(async ({ scope, identifier, limit }: { scope: string; identifier: string; limit: number }) => {
      const key = `${scope}|${identifier}`
      used.set(key, (used.get(key) ?? 0) + 1)
      return { allowed: used.get(key)! <= limit }
    })

    for (let index = 0; index < 15; index++) {
      await expect(consumeOnboardingPreviewLimit('dictation', 'user-a', new Headers())).resolves.toEqual({ allowed: true })
      await expect(consumeOnboardingPreviewLimit('quote', 'user-a', new Headers())).resolves.toEqual({ allowed: true })
    }
    await expect(consumeOnboardingPreviewLimit('quote', 'user-a', new Headers())).resolves.toEqual({ allowed: false, reason: 'account' })
    await expect(consumeOnboardingPreviewLimit('dictation', 'user-a', new Headers())).resolves.toEqual({ allowed: true })
  })

  it.each(['quote', 'dictation'] as const)('nomme la limite atteinte et donne une suite (%s)', async kind => {
    const alert = vi.spyOn(console, 'error').mockImplementation(() => {})
    const next = kind === 'quote' ? 'devis manuel' : 'Écris ta demande'
    for (const [suffix, reason] of [['user', 'account'], ['ip', 'ip'], ['global', 'global']] as const) {
      mocks.checkRateLimit.mockImplementation(async ({ scope }: { scope: string }) => ({ allowed: !scope.endsWith(`:${suffix}`) }))
      await expect(consumeOnboardingPreviewLimit(kind, 'user-a', new Headers())).resolves.toEqual({ allowed: false, reason })
      expect(getOnboardingPreviewLimitMessage(kind, reason)).toContain(next)
    }
    expect(alert).toHaveBeenCalledTimes(1)
    alert.mockRestore()
  })

  it('rejects oversized text before any model request', async () => {
    const request = new Request('https://atelier.test/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(4_001) }),
    })
    await expect(parseBoundedQuotePreviewRequest(request)).resolves.toEqual({ ok: false, status: 400 })
  })

  it('rejects oversized and mismatched files', async () => {
    const oversized = new FormData()
    oversized.append('file', new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'plan.pdf', { type: 'application/pdf' }))
    const oversizedRequest = new Request('https://atelier.test/preview', { method: 'POST', body: oversized })
    await expect(parseBoundedQuotePreviewRequest(oversizedRequest)).resolves.toEqual({ ok: false, status: 413 })

    const wrongType = new FormData()
    wrongType.append('file', new File(['not a plan'], 'plan.exe', { type: 'application/octet-stream' }))
    const wrongTypeRequest = new Request('https://atelier.test/preview', { method: 'POST', body: wrongType })
    await expect(parseBoundedQuotePreviewRequest(wrongTypeRequest)).resolves.toEqual({ ok: false, status: 415 })
  })
})
