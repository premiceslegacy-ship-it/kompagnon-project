import 'server-only'

import { createClient } from '@/lib/supabase/server'
import { checkRateLimit, getClientIp } from '@/lib/rate-limit'

/** Dicter puis écrire un devis sont deux appels : chacun a ses compteurs, la dictée n'entame pas les aperçus. */
const PREVIEW_LIMITS = {
  quote: { scope: 'ai:quote_preview', account: 15, ip: 30, global: 100 },
  dictation: { scope: 'ai:dictation_preview', account: 30, ip: 60, global: 200 },
} as const
const TRIAL_WINDOW_SECONDS = 7 * 24 * 60 * 60
const DAILY_WINDOW_SECONDS = 24 * 60 * 60
export const ONBOARDING_PREVIEW_MAX_TEXT_CHARS = 4_000
export const ONBOARDING_PREVIEW_MAX_DESCRIPTION_CHARS = 2_000
export const ONBOARDING_PREVIEW_MAX_FILE_BYTES = 10 * 1024 * 1024
export const ONBOARDING_PREVIEW_MAX_AUDIO_BYTES = 8 * 1024 * 1024

export type OnboardingPreviewUser = {
  id: string
  email_confirmed_at?: string | null
}

export type PreviewAccess =
  | { allowed: true; organizationId: string }
  | { allowed: false; reason: 'email_unverified' | 'onboarding_done' | 'not_owner' | 'lookup_failed' }

export async function resolveOnboardingPreviewAccess(user: OnboardingPreviewUser): Promise<PreviewAccess> {
  if (!user.email_confirmed_at) return { allowed: false, reason: 'email_unverified' }

  const supabase = await createClient()
  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('onboarding_done')
    .eq('id', user.id)
    .maybeSingle()

  if (profileError || !profile) return { allowed: false, reason: 'lookup_failed' }
  if (profile.onboarding_done !== false) return { allowed: false, reason: 'onboarding_done' }

  const { data: membership, error: membershipError } = await supabase
    .from('memberships')
    .select('organization_id, roles(slug)')
    .eq('user_id', user.id)
    .eq('is_active', true)
    .maybeSingle()

  if (membershipError) return { allowed: false, reason: 'lookup_failed' }
  const role = Array.isArray(membership?.roles) ? membership.roles[0] : membership?.roles
  if (!membership?.organization_id || role?.slug !== 'owner') {
    return { allowed: false, reason: 'not_owner' }
  }

  return { allowed: true, organizationId: membership.organization_id }
}

export type OnboardingPreviewKind = keyof typeof PREVIEW_LIMITS
type LimitReason = 'account' | 'ip' | 'global'

export async function consumeOnboardingPreviewLimit(
  kind: OnboardingPreviewKind,
  userId: string,
  headers: Headers,
): Promise<{ allowed: true } | { allowed: false; reason: LimitReason }> {
  const limits = PREVIEW_LIMITS[kind]
  const accountLimit = await checkRateLimit({
    scope: `${limits.scope}:user`,
    identifier: userId,
    limit: limits.account,
    windowSeconds: TRIAL_WINDOW_SECONDS,
  })
  if (!accountLimit.allowed) return { allowed: false, reason: 'account' }

  const ipLimit = await checkRateLimit({
    scope: `${limits.scope}:ip`,
    identifier: getClientIp(headers),
    limit: limits.ip,
    windowSeconds: DAILY_WINDOW_SECONDS,
  })
  if (!ipLimit.allowed) return { allowed: false, reason: 'ip' }

  const globalLimit = await checkRateLimit({
    scope: `${limits.scope}:global`,
    identifier: 'global',
    limit: limits.global,
    windowSeconds: DAILY_WINDOW_SECONDS,
  })
  if (globalLimit.allowed) return { allowed: true }
  console.error('[onboarding-preview] plafond global du jour atteint, essai fermé aux nouveaux inscrits', { kind, limit: limits.global })
  return { allowed: false, reason: 'global' }
}

const LIMIT_MESSAGES: Record<OnboardingPreviewKind, Record<LimitReason, string>> = {
  quote: {
    account: `Tu as utilisé tes ${PREVIEW_LIMITS.quote.account} aperçus prévus pendant l’essai de 7 jours. Continue avec un devis manuel.`,
    ip: 'La limite d’aperçus de ce réseau est atteinte aujourd’hui. Réessaie demain ou continue avec un devis manuel.',
    global: 'Les aperçus sont indisponibles pour aujourd’hui. Réessaie demain ou continue avec un devis manuel.',
  },
  dictation: {
    account: `Tu as utilisé tes ${PREVIEW_LIMITS.dictation.account} dictées prévues pendant l’essai de 7 jours. Écris ta demande pour continuer.`,
    ip: 'La limite de dictées de ce réseau est atteinte aujourd’hui. Écris ta demande pour continuer.',
    global: 'La dictée est indisponible pour aujourd’hui. Écris ta demande pour continuer.',
  },
}

export function getOnboardingPreviewLimitMessage(kind: OnboardingPreviewKind, reason: LimitReason): string {
  return LIMIT_MESSAGES[kind][reason]
}

export type BoundedBodyResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; status: 400 | 413 }

export async function readBoundedRequestBody(request: Request, maxBytes: number): Promise<BoundedBodyResult> {
  const declaredLength = request.headers.get('content-length')
  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength) || Number(declaredLength) > maxBytes) {
      return { ok: false, status: 413 }
    }
  }
  if (!request.body) return { ok: false, status: 400 }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maxBytes) {
        await reader.cancel()
        return { ok: false, status: 413 }
      }
      chunks.push(value)
    }
  } catch {
    return { ok: false, status: 400 }
  }

  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, bytes }
}

export type QuotePreviewInput =
  | { kind: 'text'; text: string }
  | { kind: 'file'; file: File; description: string }

export type PreviewInputResult =
  | { ok: true; input: QuotePreviewInput }
  | { ok: false; status: 400 | 413 | 415 }

const ALLOWED_QUOTE_FILE_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg'])
const ALLOWED_AUDIO_TYPES = new Set([
  'audio/webm', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/ogg', 'audio/aac',
])

function isPng(bytes: Uint8Array): boolean {
  return bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
}

export function matchesImageSignature(mimeType: string, bytes: Uint8Array): boolean {
  const normalizedType = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (normalizedType === 'image/png') return isPng(bytes)
  if (normalizedType === 'image/jpeg') return isJpeg(bytes)
  return false
}

export function supportedQuoteFileType(mimeType: string): boolean {
  const normalizedType = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return ALLOWED_QUOTE_FILE_TYPES.has(normalizedType)
}

export function supportedAudioFileType(mimeType: string): boolean {
  const normalizedType = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return ALLOWED_AUDIO_TYPES.has(normalizedType)
}

export function matchesAudioSignature(mimeType: string, bytes: Uint8Array): boolean {
  const normalizedType = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (normalizedType === 'audio/webm') return bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3
  if (normalizedType === 'audio/mp4') return bytes.length >= 8 && String.fromCharCode(...bytes.slice(4, 8)) === 'ftyp'
  if (normalizedType === 'audio/wav' || normalizedType === 'audio/x-wav') {
    return bytes.length >= 12
      && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
      && String.fromCharCode(...bytes.slice(8, 12)) === 'WAVE'
  }
  if (normalizedType === 'audio/ogg') return bytes.length >= 4 && String.fromCharCode(...bytes.slice(0, 4)) === 'OggS'
  if (normalizedType === 'audio/mpeg') return bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0
  if (normalizedType === 'audio/aac') return bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0
  return false
}

export async function parseBoundedQuotePreviewRequest(request: Request): Promise<PreviewInputResult> {
  const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType === 'application/json') {
    const body = await readBoundedRequestBody(request, 20 * 1024)
    if (!body.ok) return body
    let parsed: unknown
    try {
      parsed = JSON.parse(new TextDecoder().decode(body.bytes))
    } catch {
      return { ok: false, status: 400 }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, status: 400 }
    const record = parsed as Record<string, unknown>
    if (Object.keys(record).some(key => key !== 'text') || typeof record.text !== 'string') return { ok: false, status: 400 }
    const text = record.text.trim()
    if (text.length < 5 || text.length > ONBOARDING_PREVIEW_MAX_TEXT_CHARS) return { ok: false, status: 400 }
    return { ok: true, input: { kind: 'text', text } }
  }

  if (contentType !== 'multipart/form-data') return { ok: false, status: 415 }
  const body = await readBoundedRequestBody(request, ONBOARDING_PREVIEW_MAX_FILE_BYTES + 64 * 1024)
  if (!body.ok) return body

  let formData: FormData
  try {
    formData = await new Response(body.bytes, { headers: { 'content-type': request.headers.get('content-type') ?? '' } }).formData()
  } catch {
    return { ok: false, status: 400 }
  }
  if ([...formData.keys()].some(key => key !== 'file' && key !== 'description')) return { ok: false, status: 400 }
  if (formData.getAll('file').length !== 1 || formData.getAll('description').length > 1) return { ok: false, status: 400 }

  const file = formData.get('file')
  const descriptionValue = formData.get('description')
  if (!(file instanceof File) || file.size === 0) return { ok: false, status: 400 }
  if (file.size > ONBOARDING_PREVIEW_MAX_FILE_BYTES) return { ok: false, status: 413 }
  if (descriptionValue !== null && typeof descriptionValue !== 'string') return { ok: false, status: 400 }
  const description = typeof descriptionValue === 'string' ? descriptionValue.trim() : ''
  if (description.length > ONBOARDING_PREVIEW_MAX_DESCRIPTION_CHARS) return { ok: false, status: 400 }
  if (!supportedQuoteFileType(file.type)) return { ok: false, status: 415 }
  if (file.type !== 'application/pdf' && !matchesImageSignature(file.type, new Uint8Array(await file.slice(0, 16).arrayBuffer()))) {
    return { ok: false, status: 415 }
  }

  return { ok: true, input: { kind: 'file', file, description } }
}

export async function parseBoundedAudioRequest(request: Request): Promise<{ ok: true; audio: File } | { ok: false; status: 400 | 413 | 415 }> {
  const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'multipart/form-data') return { ok: false, status: 415 }
  const body = await readBoundedRequestBody(request, ONBOARDING_PREVIEW_MAX_AUDIO_BYTES + 64 * 1024)
  if (!body.ok) return body
  let formData: FormData
  try {
    formData = await new Response(body.bytes, { headers: { 'content-type': request.headers.get('content-type') ?? '' } }).formData()
  } catch {
    return { ok: false, status: 400 }
  }
  if ([...formData.keys()].some(key => key !== 'audio') || formData.getAll('audio').length !== 1) return { ok: false, status: 400 }
  const audio = formData.get('audio')
  if (!(audio instanceof File) || audio.size === 0) return { ok: false, status: 400 }
  if (audio.size > ONBOARDING_PREVIEW_MAX_AUDIO_BYTES) return { ok: false, status: 413 }
  if (!supportedAudioFileType(audio.type) || !matchesAudioSignature(audio.type, new Uint8Array(await audio.slice(0, 16).arrayBuffer()))) {
    return { ok: false, status: 415 }
  }
  return { ok: true, audio }
}
