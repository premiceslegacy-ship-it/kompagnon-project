import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  callAI: vi.fn(),
  callAIForOnboardingPreview: vi.fn(),
  consumeOnboardingPreviewLimit: vi.fn(),
  resolveOnboardingPreviewAccess: vi.fn(),
  parseBoundedQuotePreviewRequest: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))
vi.mock('@/lib/ai/callAI', () => ({
  AIModuleDisabledError: class AIModuleDisabledError extends Error {},
  AIProviderCreditError: class AIProviderCreditError extends Error {},
  AIRateLimitError: class AIRateLimitError extends Error {},
  callAI: mocks.callAI,
  callAIForOnboardingPreview: mocks.callAIForOnboardingPreview,
}))
vi.mock('@/lib/ai/onboarding-preview', () => ({
  consumeOnboardingPreviewLimit: mocks.consumeOnboardingPreviewLimit,
  matchesImageSignature: vi.fn(() => true),
  parseBoundedQuotePreviewRequest: mocks.parseBoundedQuotePreviewRequest,
  resolveOnboardingPreviewAccess: mocks.resolveOnboardingPreviewAccess,
  supportedQuoteFileType: vi.fn(() => true),
}))

import { POST } from './route'

function request() {
  return new NextRequest('http://localhost/api/ai/analyze-quote?preview=onboarding', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Peindre un salon' }),
  })
}

describe('onboarding quote preview route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.createClient.mockResolvedValue({ auth: { getUser: async () => ({ data: { user: null } }) } })
    mocks.consumeOnboardingPreviewLimit.mockResolvedValue({ allowed: true })
    mocks.resolveOnboardingPreviewAccess.mockResolvedValue({ allowed: true, organizationId: 'org-a' })
    mocks.parseBoundedQuotePreviewRequest.mockResolvedValue({ ok: true, input: { kind: 'text', text: 'Peindre un salon' } })
  })

  it('refuse une requête sans session', async () => {
    const response = await POST(request())
    expect(response.status).toBe(401)
    expect(mocks.resolveOnboardingPreviewAccess).not.toHaveBeenCalled()
  })

  it('masque la panne du fournisseur sans exposer de contenu de prompt', async () => {
    mocks.createClient.mockResolvedValue({
      auth: { getUser: async () => ({ data: { user: { id: 'user-a', email_confirmed_at: '2026-05-01T00:00:00Z' } } }) },
    })
    mocks.callAIForOnboardingPreview.mockRejectedValue(new Error('private prompt and file content'))

    const response = await POST(request())
    const body = await response.json() as { error?: string }
    expect(response.status).toBe(503)
    expect(body.error).toContain('devis manuel')
    expect(JSON.stringify(body)).not.toContain('private prompt')
    expect(mocks.callAIForOnboardingPreview).toHaveBeenCalledTimes(2)
    expect(mocks.callAI).not.toHaveBeenCalled()
  })
})
