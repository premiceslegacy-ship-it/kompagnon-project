import { NextRequest } from 'next/server'
import { expect, it, vi } from 'vitest'
import { POST } from './route'

const { standard, preview } = vi.hoisted(() => ({ standard: vi.fn(), preview: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: () => ({ auth: { getUser: () => ({ data: { user: { id: 'membre' } } }) } }) }))
vi.mock('@/lib/data/queries/membership', () => ({
  hasPermission: (key: string) => key === 'ai.sarah',
  getCurrentMembershipContext: () => ({ organizationId: 'entreprise' }),
}))
vi.mock('@/lib/ai/callAI', () => ({ callAI: standard, callAIForOnboardingPreview: preview, AIRateLimitError: class extends Error {} }))
vi.mock('@/lib/ai/onboarding-preview', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/ai/onboarding-preview')>(),
  consumeOnboardingPreviewLimit: () => true,
  resolveOnboardingPreviewAccess: () => ({ allowed: true, organizationId: 'entreprise' }),
}))

const longText = 'Pose de carrelage. '.repeat(250)
function request(onboarding: boolean, audio: Blob) {
  const body = new FormData()
  body.append('audio', audio, 'dictée.webm')
  return new NextRequest('http://localhost/api/ai/transcribe-audio' + (onboarding ? '?preview=onboarding' : ''), { method: 'POST', body })
}

it('conserve la longue dictée Sarah même avec un flux sans signature WebM', async () => {
  standard.mockResolvedValue({ data: { text: longText } })
  const audio = new Blob(['fragment'], { type: 'audio/webm' })
  const response = await POST(request(false, audio))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ text: longText })
  expect((await POST(request(true, audio))).status).toBe(415)
  expect(preview).not.toHaveBeenCalled()
})

it('refuse une transcription de plus de 4 000 caractères sur le seul aperçu', async () => {
  preview.mockResolvedValue({ data: { text: longText } })
  const audio = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: 'audio/webm' })
  expect((await POST(request(true, audio))).status).toBe(422)
})
