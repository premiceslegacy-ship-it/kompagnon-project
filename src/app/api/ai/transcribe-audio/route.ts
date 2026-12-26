import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { AIRateLimitError, callAI, callAIForOnboardingPreview } from '@/lib/ai/callAI'
import { AIQuotaExceededError } from '@/lib/quota'
import { getCurrentMembershipContext, hasPermission } from '@/lib/data/queries/membership'
import {
  withOnboardingPreviewLimit,
  parseBoundedAudioRequest,
  resolveOnboardingPreviewAccess,
} from '@/lib/ai/onboarding-preview'

const TRANSCRIPTION_MODEL = 'mistralai/voxtral-mini-transcribe'
const MAX_PREVIEW_TRANSCRIPTION_CHARS = 4_000

export async function POST(req: NextRequest) {
  const previewModes = req.nextUrl.searchParams.getAll('preview')
  if (previewModes.length > 1 || (previewModes.length === 1 && previewModes[0] !== 'onboarding')) {
    return NextResponse.json({ error: 'Requête invalide.' }, { status: 400 })
  }
  const isPreview = previewModes[0] === 'onboarding'

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Non authentifié' }, { status: 401 })

  let organizationId: string
  let audio: Blob
  if (isPreview) {
    const access = await resolveOnboardingPreviewAccess(user)
    if (!access.allowed) {
      return NextResponse.json({ error: 'Aperçu indisponible.', code: access.reason }, { status: 403 })
    }
    organizationId = access.organizationId
    const parsed = await parseBoundedAudioRequest(req)
    if (!parsed.ok) {
      const error = parsed.status === 413
        ? 'Enregistrement trop volumineux.'
        : parsed.status === 415
          ? 'Format audio non pris en charge.'
          : 'Enregistrement invalide.'
      return NextResponse.json({ error }, { status: parsed.status })
    }
    audio = parsed.audio
  } else {
    const [terrainAllowed, sarahAllowed] = await Promise.all([
      hasPermission('ai.terrain'),
      hasPermission('ai.sarah'),
    ])
    if (!terrainAllowed && !sarahAllowed) {
      return NextResponse.json({ error: 'permission_denied', code: 'permission_denied' }, { status: 403 })
    }
    const membership = await getCurrentMembershipContext()
    if (!membership?.organizationId) {
      return NextResponse.json({ error: 'Organisation introuvable.' }, { status: 403 })
    }
    organizationId = membership.organizationId
    const recording = (await req.formData()).get('audio')
    if (!(recording instanceof Blob) || !recording.size) {
      return NextResponse.json({ error: 'Fichier audio requis' }, { status: 400 })
    }
    audio = recording
  }

  const transcriptionForm = new FormData()
  const rawMimeType = audio.type.split(';', 1)[0]?.trim().toLowerCase()
  const audioName = 'name' in audio && typeof audio.name === 'string' ? audio.name.toLowerCase() : ''
  const isMp4 = rawMimeType === 'audio/mp4' || audioName.endsWith('.m4a') || audioName.endsWith('.mp4')
  const mimeType = isMp4 ? 'audio/mp4' : rawMimeType
  const filename = mimeType === 'audio/mp4' ? 'recording.m4a'
    : mimeType === 'audio/wav' || mimeType === 'audio/x-wav' ? 'recording.wav'
      : mimeType === 'audio/ogg' ? 'recording.ogg'
        : mimeType === 'audio/mpeg' ? 'recording.mp3'
          : mimeType === 'audio/aac' ? 'recording.aac'
            : 'recording.webm'
  const normalizedAudio = mimeType === 'audio/mp4' && audio.type !== 'audio/mp4'
    ? new Blob([audio], { type: 'audio/mp4' })
    : audio
  transcriptionForm.append('file', normalizedAudio, filename)
  transcriptionForm.append('model', TRANSCRIPTION_MODEL)
  transcriptionForm.append('language', 'fr')

  async function transcribe() {
    const params = {
      organizationId,
      provider: 'openrouter' as const,
      feature: 'voice_transcription' as const,
      model: TRANSCRIPTION_MODEL,
      inputKind: 'audio' as const,
      request: { body: transcriptionForm, timeoutMs: 30_000 },
      metadata: { route: 'api/ai/transcribe-audio', onboarding_preview: isPreview },
    }
    const result = isPreview
      ? await callAIForOnboardingPreview<{ text?: string }>(params)
      : await callAI<{ text?: string }>(params)
    const text = typeof result.data.text === 'string' ? result.data.text : ''
    if (isPreview && !text.trim()) {
      return NextResponse.json({ error: 'Aucune parole détectée. Réessayez ou écrivez votre demande.' }, { status: 422 })
    }
    if (isPreview && text.length > MAX_PREVIEW_TRANSCRIPTION_CHARS) {
      return NextResponse.json({ error: 'La dictée est trop longue. Raccourcissez-la pour continuer.' }, { status: 422 })
    }
    return NextResponse.json({ text: isPreview ? text.trim() : text })
  }

  try {
    return isPreview
      ? await withOnboardingPreviewLimit('dictation', user.id, req, transcribe)
      : await transcribe()
  } catch (error: unknown) {
    if (isPreview) {
      return NextResponse.json({ error: 'La dictée est indisponible. Vous pouvez écrire votre demande.' }, { status: 503 })
    }
    if (error instanceof AIRateLimitError) {
      return NextResponse.json({ error: error.message }, { status: 429 })
    }
    if (error instanceof AIQuotaExceededError) {
      return NextResponse.json({ error: 'Quota mensuel de saisie vocale atteint.' }, { status: 402 })
    }
    const message = error instanceof Error ? error.message : 'Erreur transcription'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
