import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  callAI: vi.fn(),
  callAIForOnboardingPreview: vi.fn(),
  rpc: vi.fn(),
  resolveOnboardingPreviewAccess: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: mocks.rpc }) }))
vi.mock('@/lib/ai/callAI', () => ({
  AIModuleDisabledError: class AIModuleDisabledError extends Error {},
  AIProviderCreditError: class AIProviderCreditError extends Error {},
  AIRateLimitError: class AIRateLimitError extends Error {},
  callAI: mocks.callAI,
  callAIForOnboardingPreview: mocks.callAIForOnboardingPreview,
}))
vi.mock(import('@/lib/ai/onboarding-preview'), async importOriginal => ({
  ...await importOriginal(),
  resolveOnboardingPreviewAccess: mocks.resolveOnboardingPreviewAccess,
}))

import { POST } from './route'

function request(text = 'Peindre un salon') {
  return new NextRequest('http://localhost/api/ai/analyze-quote?preview=onboarding', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  })
}

function providerQuote(internal = false) {
  const item = { designation: 'Peinture', quantity: 10, unit: 'm²', unit_price: 25, is_internal: internal }
  const content = JSON.stringify({ title: 'Salon', sections: [{ title: 'Murs', items: [item] }] })
  return { data: { choices: [{ message: { content } }] } }
}

describe('onboarding quote preview route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.createClient.mockResolvedValue({ auth: { getUser: async () => ({ data: { user: { id: 'user-a' } } }) } })
    mocks.rpc.mockReset().mockImplementation(async (name: string) => ({
      data: name === 'reserve_onboarding_preview' ? [{ reason: null, reservation_id: 'q1', global_used: 1 }] : true,
    }))
    mocks.callAIForOnboardingPreview.mockReset()
    mocks.resolveOnboardingPreviewAccess.mockResolvedValue({ allowed: true, organizationId: 'org-a' })
  })

  it('refuse une requête sans session', async () => {
    mocks.createClient.mockResolvedValueOnce({ auth: { getUser: async () => ({ data: { user: null } }) } })
    const response = await POST(request())
    expect(response.status).toBe(401)
    expect(mocks.resolveOnboardingPreviewAccess).not.toHaveBeenCalled()
  })

  it('rejette le texte et les PDF invalides avant la réservation', async () => {
    expect((await POST(request('  abc '))).status).toBe(400)
    const body = new FormData()
    body.append('file', new File(['pas un PDF'], 'plan.pdf', { type: 'application/pdf' }))
    expect((await POST(new NextRequest(request().url, { method: 'POST', body }))).status).toBe(400)
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(mocks.callAIForOnboardingPreview).not.toHaveBeenCalled()
  })

  it.each(['ip', 'global'])('ne lance pas le modèle en cas de refus %s', async reason => {
    mocks.rpc.mockResolvedValueOnce({ data: [{ reason, reservation_id: null }] })
    const response = await POST(request())
    expect(response.status).toBe(429)
    expect((await response.json()).error).toContain('devis manuel')
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
    expect(mocks.callAIForOnboardingPreview).not.toHaveBeenCalled()
  })

  it.each([
    { data: null, error: { message: 'down' } },
    { data: [{ reason: null, reservation_id: null, global_used: 1 }] },
    { data: [{ reason: null, reservation_id: 'q1', global_used: 101 }] },
  ])('échoue fermé sans réservation valide', async failure => {
    mocks.rpc.mockResolvedValueOnce(failure)
    expect((await POST(request())).status).toBe(503)
    expect(mocks.callAIForOnboardingPreview).not.toHaveBeenCalled()
  })

  it('décompte un seul devis exploitable après deux appels au modèle', async () => {
    mocks.callAIForOnboardingPreview.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(providerQuote())
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect((await response.json()).quotes[0].sections[0].items[0].unit_price).toBe(25)
    expect(mocks.callAIForOnboardingPreview).toHaveBeenCalledTimes(2)
    expect(mocks.rpc).toHaveBeenCalledTimes(2)
    expect(mocks.rpc).toHaveBeenLastCalledWith('settle_onboarding_preview', expect.objectContaining({
      p_scope: 'ai:quote_preview', p_reservation_id: 'q1', p_success: true,
    }))
  })

  it('ne décompte pas un devis sans ligne visible', async () => {
    mocks.callAIForOnboardingPreview.mockResolvedValue(providerQuote(true))
    expect((await POST(request())).status).toBe(422)
    expect(mocks.rpc).toHaveBeenLastCalledWith('settle_onboarding_preview', expect.objectContaining({ p_success: false }))
  })

  it('ne livre pas un devis après expiration de la place', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: [{ reason: null, reservation_id: 'q1', global_used: 1 }] })
      .mockResolvedValueOnce({ data: false })
    mocks.callAIForOnboardingPreview.mockResolvedValue(providerQuote())
    expect((await POST(request())).status).toBe(503)
  })

  it('masque la panne du fournisseur sans exposer de contenu de prompt', async () => {
    mocks.callAIForOnboardingPreview.mockRejectedValue(new Error('private prompt and file content'))

    const response = await POST(request())
    const body = await response.json() as { error?: string }
    expect(response.status).toBe(503)
    expect(body.error).toContain('devis manuel')
    expect(JSON.stringify(body)).not.toContain('private prompt')
    expect(mocks.callAIForOnboardingPreview).toHaveBeenCalledTimes(2)
    expect(mocks.callAI).not.toHaveBeenCalled()
    expect(mocks.rpc).toHaveBeenLastCalledWith('settle_onboarding_preview', expect.objectContaining({
      p_reservation_id: 'q1', p_success: false,
    }))
  })
})
