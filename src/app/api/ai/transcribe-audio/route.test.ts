import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { POST } from './route'

const { standard, preview, checkRateLimit } = vi.hoisted(() => ({ standard: vi.fn(), preview: vi.fn(), checkRateLimit: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: () => ({ auth: { getUser: () => ({ data: { user: { id: 'membre' } } }) } }) }))
vi.mock('@/lib/data/queries/membership', () => ({
  hasPermission: (key: string) => key === 'ai.sarah',
  getCurrentMembershipContext: () => ({ organizationId: 'entreprise' }),
}))
vi.mock('@/lib/ai/callAI', () => ({ callAI: standard, callAIForOnboardingPreview: preview, AIRateLimitError: class extends Error {} }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit, getClientIp: () => '203.0.113.8' }))
vi.mock('@/lib/ai/onboarding-preview', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/ai/onboarding-preview')>(),
  resolveOnboardingPreviewAccess: () => ({ allowed: true, organizationId: 'entreprise' }),
}))
beforeEach(() => {
  vi.clearAllMocks()
  checkRateLimit.mockResolvedValue({ allowed: true })
})

const longText = 'Pose de carrelage. '.repeat(250)
function request(onboarding: boolean, audio: Blob) {
  const body = new FormData()
  const mimeType = audio.type.split(';', 1)[0].trim().toLowerCase()
  const filename = mimeType === 'audio/mp4' ? 'dictée.m4a' : 'dictée.webm'
  body.append('audio', new File([audio], filename, { type: audio.type }))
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
it('transmet un enregistrement Safari MP4 sous le nom attendu par le fournisseur', async () => {
  standard.mockResolvedValue({ data: { text: 'Pose de carrelage.' } })
  const audio = new Blob([new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70])], { type: 'audio/mp4' })
  const incomingRequest = request(false, audio)
  const incoming = (await incomingRequest.clone().formData()).get('audio') as File
  expect(incoming.name).toBe('dictée.m4a')
  expect(incoming.type).toBe('audio/mp4')
  const response = await POST(incomingRequest)
  expect(response.status).toBe(200)
  const providerForm = standard.mock.calls[standard.mock.calls.length - 1][0].request.body as FormData
  const file = providerForm.get('file') as File
  expect(file.name).toBe('recording.m4a')
  expect(file.type).toBe('audio/mp4')
})

it('accepte les conteneurs MP4 Safari dans l’aperçu vocal', async () => {
  preview.mockResolvedValue({ data: { text: 'Dépose du carrelage.' } })
  const audio = new Blob([new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70])], { type: 'audio/mp4' })
  const response = await POST(request(true, audio))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ text: 'Dépose du carrelage.' })
  const providerForm = preview.mock.calls[0][0].request.body as FormData
  const file = providerForm.get('file') as File
  expect(file.name).toBe('recording.m4a')
  expect(file.type).toBe('audio/mp4')
})

it('refuse une transcription de plus de 4 000 caractères sur le seul aperçu', async () => {
  preview.mockResolvedValue({ data: { text: longText } })
  const audio = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: 'audio/webm' })
  expect((await POST(request(true, audio))).status).toBe(422)
})

it('garde la dictée ouverte quand les aperçus de devis sont épuisés, et propose d’écrire sinon', async () => {
  preview.mockResolvedValue({ data: { text: 'Pose de carrelage.' } })
  const audio = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: 'audio/webm' })
  checkRateLimit.mockImplementation(async ({ scope }: { scope: string }) => ({ allowed: !scope.startsWith('ai:quote_preview') }))
  expect((await POST(request(true, audio))).status).toBe(200)

  checkRateLimit.mockResolvedValue({ allowed: false })
  const refused = await POST(request(true, audio))
  expect(refused.status).toBe(429)
  expect((await refused.json()).error).toContain('Écris ta demande')
  expect(preview).toHaveBeenCalledTimes(1)
})
