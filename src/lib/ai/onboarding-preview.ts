import 'server-only'

import { NextResponse } from 'next/server'
import { ONBOARDING_PREVIEW_QUOTAS } from '@/lib/quota-catalog'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { getClientIp, hashRateLimitIdentifier } from '@/lib/rate-limit'

/** Dicter puis écrire un devis sont deux appels : chacun a ses compteurs, la dictée n'entame pas les aperçus. */
const PREVIEW_LIMITS = {
  quote: { scope: 'ai:quote_preview', account: ONBOARDING_PREVIEW_QUOTAS.quote, ip: 30, global: 100 },
  dictation: { scope: 'ai:dictation_preview', account: ONBOARDING_PREVIEW_QUOTAS.dictation, ip: 60, global: 200 },
} as const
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

/** Une réservation couvre tout l'aperçu, y compris le second modèle du devis. */
export async function withOnboardingPreviewLimit(
  kind: OnboardingPreviewKind,
  userId: string,
  request: Request,
  generate: () => Promise<NextResponse>,
): Promise<NextResponse> {
  const limits = PREVIEW_LIMITS[kind]
  const admin = createAdminClient()
  const account = { p_scope: limits.scope, p_account_hash: hashRateLimitIdentifier(userId) }
  request.signal.throwIfAborted()
  const { data, error } = await admin.rpc('reserve_onboarding_preview', {
    ...account,
    p_ip_hash: hashRateLimitIdentifier(getClientIp(request.headers)),
    p_global_hash: hashRateLimitIdentifier('global'),
    p_account_limit: limits.account,
    p_ip_limit: limits.ip,
    p_global_limit: limits.global,
  })
  const row = Array.isArray(data) && data.length === 1 ? data[0] : null
  const reason: unknown = row?.reason
  if (!error && (reason === 'account' || reason === 'ip' || reason === 'global')) {
    if (reason === 'global') console.error('[onboarding-preview] plafond global atteint', { kind, limit: limits.global })
    return NextResponse.json({ error: LIMIT_MESSAGES[kind][reason] }, { status: 429 })
  }
  if (error || reason !== null || typeof row?.reservation_id !== 'string' || !row.reservation_id
    || !Number.isInteger(row.global_used) || row.global_used < 1 || row.global_used > limits.global) {
    console.error('[onboarding-preview] réservation indisponible', { kind })
    throw new Error('Preview reservation unavailable')
  }
  // Le compteur renvoyé sous verrou franchit le seuil une seule fois par jour.
  if (row.global_used === Math.ceil(limits.global * 0.8)) {
    console.warn('[onboarding-preview] plafond global proche', { kind, used: row.global_used, limit: limits.global })
  }

  let response: NextResponse | undefined
  let settled: boolean
  try {
    request.signal.throwIfAborted()
    response = await generate()
    request.signal.throwIfAborted()
  } finally {
    const result = await admin.rpc('settle_onboarding_preview', {
      ...account,
      p_reservation_id: row.reservation_id,
      p_success: response?.ok === true && !request.signal.aborted,
    })
    settled = !result.error && result.data === true
    if (!settled) console.error('[onboarding-preview] clôture indisponible', { kind })
  }
  if (!settled && response.ok) throw new Error('Preview reservation not confirmed')
  return response
}

const LIMIT_MESSAGES: Record<OnboardingPreviewKind, Record<LimitReason, string>> = {
  quote: {
    account: `Vous avez utilisé vos ${PREVIEW_LIMITS.quote.account} aperçus sur 7 jours. Vous pouvez continuer avec un devis manuel.`,
    ip: 'Ce réseau a atteint sa limite d’aperçus. Réessayez demain ou continuez avec un devis manuel.',
    global: 'Les aperçus sont indisponibles aujourd’hui. Réessayez demain ou continuez avec un devis manuel.',
  },
  dictation: {
    account: `Vous avez utilisé vos ${PREVIEW_LIMITS.dictation.account} dictées sur 7 jours. Écrivez votre demande pour continuer.`,
    ip: 'Ce réseau a atteint sa limite de dictées. Écrivez votre demande pour continuer.',
    global: 'La dictée est indisponible aujourd’hui. Écrivez votre demande pour continuer.',
  },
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
