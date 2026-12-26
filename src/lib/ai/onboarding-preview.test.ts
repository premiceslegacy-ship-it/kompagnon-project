import { NextResponse } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  rpc: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: mocks.rpc }) }))

import {
  withOnboardingPreviewLimit,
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
    mocks.rpc.mockReset()
  })
  afterEach(() => { vi.restoreAllMocks() })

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

  it.each(['quote', 'dictation'] as const)('refuse sans génération ni débit et propose une suite (%s)', async kind => {
    const alert = vi.spyOn(console, 'error').mockImplementation(() => {})
    const generate = vi.fn()
    const next = kind === 'quote' ? 'devis manuel' : 'Écrivez votre demande'
    for (const reason of ['account', 'ip', 'global']) {
      mocks.rpc.mockResolvedValueOnce({ data: [{ reason, reservation_id: null }], error: null })
      const response = await withOnboardingPreviewLimit(kind, 'user-a', new Request('https://atelier.test'), generate)
      expect(response.status).toBe(429)
      expect((await response.json()).error).toContain(next)
    }
    expect(generate).not.toHaveBeenCalled()
    expect(mocks.rpc).toHaveBeenCalledTimes(3)
    expect(alert).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['quote', 15, 30, 100, 80],
    ['dictation', 30, 60, 200, 160],
  ] as const)('alerte au seuil de 80 %% des tentatives sans divulguer de données (%s)', async (kind, account, ip, limit, threshold) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const request = new Request('https://atelier.test', { headers: { 'cf-connecting-ip': '203.0.113.8' } })
    for (const used of [threshold - 1, threshold, threshold + 1]) {
      mocks.rpc.mockResolvedValueOnce({ data: [{ reason: null, reservation_id: `r${used}`, global_used: used }] })
        .mockResolvedValueOnce({ data: true })
      const result = await withOnboardingPreviewLimit(kind, 'user-a', request, async () => NextResponse.json({ ok: true }))
      expect(result.status).toBe(200)
    }
    expect(mocks.rpc).toHaveBeenCalledWith('reserve_onboarding_preview', expect.objectContaining({
      p_scope: `ai:${kind}_preview`, p_account_limit: account, p_ip_limit: ip, p_global_limit: limit,
      p_account_hash: expect.stringMatching(/^[a-f0-9]{64}$/), p_ip_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    }))
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('plafond global'), { kind, used: threshold, limit })
  })

  it('libère la place si la demande est annulée pendant la génération', async () => {
    const controller = new AbortController()
    const request = new Request('https://atelier.test', { signal: controller.signal })
    mocks.rpc.mockResolvedValueOnce({ data: [{ reason: null, reservation_id: 'r1', global_used: 1 }] })
      .mockResolvedValueOnce({ data: true })
    await expect(withOnboardingPreviewLimit('quote', 'user-a', request, async () => {
      controller.abort()
      return NextResponse.json({ quotes: [] })
    })).rejects.toMatchObject({ name: 'AbortError' })
    expect(mocks.rpc).toHaveBeenLastCalledWith('settle_onboarding_preview', expect.objectContaining({
      p_reservation_id: 'r1', p_success: false,
    }))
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
