import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { POST } from './route'

const { standard, preview, rpc } = vi.hoisted(() => ({ standard: vi.fn(), preview: vi.fn(), rpc: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: () => ({ auth: { getUser: () => ({ data: { user: { id: 'membre' } } }) } }) }))
vi.mock('@/lib/data/queries/membership', () => ({
  hasPermission: (key: string) => key === 'ai.sarah',
  getCurrentMembershipContext: () => ({ organizationId: 'entreprise' }),
}))
vi.mock('@/lib/ai/callAI', () => ({ callAI: standard, callAIForOnboardingPreview: preview, AIRateLimitError: class extends Error {} }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc }) }))
vi.mock('@/lib/ai/onboarding-preview', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/ai/onboarding-preview')>(),
  resolveOnboardingPreviewAccess: () => ({ allowed: true, organizationId: 'entreprise' }),
}))
beforeEach(() => {
  vi.clearAllMocks()
  rpc.mockReset().mockImplementation(async (name: string) => ({
    data: name === 'reserve_onboarding_preview' ? [{ reason: null, reservation_id: 'd1', global_used: 1 }] : true,
  }))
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
  expect(rpc).not.toHaveBeenCalled()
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
  expect(rpc).toHaveBeenLastCalledWith('settle_onboarding_preview', expect.objectContaining({
    p_scope: 'ai:dictation_preview', p_reservation_id: 'd1', p_success: true,
  }))
})

it('refuse une transcription de plus de 4 000 caractères sur le seul aperçu', async () => {
  preview.mockResolvedValue({ data: { text: longText } })
  const audio = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: 'audio/webm' })
  expect((await POST(request(true, audio))).status).toBe(422)
  expect(rpc).toHaveBeenLastCalledWith('settle_onboarding_preview', expect.objectContaining({ p_success: false }))
})

it.each(['account', 'ip', 'global'])('refuse la dictée sans la décompter si la limite %s est atteinte', async reason => {
  preview.mockResolvedValue({ data: { text: 'Pose de carrelage.' } })
  const audio = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: 'audio/webm' })
  rpc.mockResolvedValueOnce({ data: [{ reason, reservation_id: null }] })
  const refused = await POST(request(true, audio))
  expect(refused.status).toBe(429)
  expect((await refused.json()).error).toContain('Écrivez votre demande')
  expect(preview).not.toHaveBeenCalled()
  expect(rpc).toHaveBeenCalledTimes(1)
})

it.each([422, 503])('libère la place si la dictée est vide ou échoue (%s)', async status => {
  if (status === 422) preview.mockResolvedValueOnce({ data: { text: '   ' } })
  else preview.mockRejectedValueOnce(new Error('timeout'))
  const audio = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: 'audio/webm' })
  expect((await POST(request(true, audio))).status).toBe(status)
  expect(rpc).toHaveBeenLastCalledWith('settle_onboarding_preview', expect.objectContaining({
    p_reservation_id: 'd1', p_success: false,
  }))
})

it('ne soumet pas un enregistrement vide sur le parcours abonné', async () => {
  expect((await POST(request(false, new Blob([], { type: 'audio/webm' })))).status).toBe(400)
  expect(standard).not.toHaveBeenCalled()
})
