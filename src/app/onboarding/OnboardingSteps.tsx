'use client'

import { useState } from 'react'
import { Field } from '@/components/ui/Field'
import { AuthLayout } from '@/components/auth/AuthLayout'
import { AuthError, AuthFields, AuthLinkButton, AuthSubmit, AuthCenter } from '@/components/auth/AuthParts'
import { QUOTE_REQUEST_TITLE, QuoteOnDemand } from '@/components/quotes/QuoteOnDemand'
import type { AIQuoteResult } from '@/app/api/ai/analyze-quote/route'
import { formatJoinCode, JOB_TITLE_SUGGESTIONS } from '@/lib/auth-ui'
import { ONBOARDING_PREVIEW_QUOTAS } from '@/lib/quota-catalog'
import formStyles from '@/components/auth/Auth.module.css'
import { joinViaCode, skipInvites } from './actions'
import ActivityPicker from './ActivityPicker'
import { CompanyFields } from './OnboardingFields'
import type { OnboardingState } from './useOnboarding'

const EXAMPLE_JOBS = [
  'Salle de bain : douche à l’italienne et faïence, 6 m²',
  'Repeindre un salon de 25 m², murs et plafond',
  'Remplacer un tableau électrique, 3 rangées',
] as const

async function generatePreview(input: { text: string; file?: File }, signal: AbortSignal) {
  try {
    const body = input.file ? new FormData() : JSON.stringify({ text: input.text })
    if (input.file && body instanceof FormData) {
      body.append('file', input.file)
      body.append('description', input.text)
    }
    const response = await fetch('/api/ai/analyze-quote?preview=onboarding', {
      method: 'POST',
      headers: body instanceof FormData ? undefined : { 'Content-Type': 'application/json' },
      body,
      signal,
    })
    const result = await response.json() as { quotes?: AIQuoteResult[]; error?: string }
    if (!response.ok) return { error: result.error ?? 'L’aperçu est indisponible. Vous pouvez continuer avec un devis manuel.' }
    return { quotes: result.quotes ?? [] }
  } catch {
    return { error: 'Pas de réponse. Vérifiez votre connexion, puis réessayez.' }
  }
}

async function transcribePreview(audio: Blob) {
  try {
    const body = new FormData()
    body.append('audio', audio, audio.type.includes('mp4') ? 'recording.m4a' : 'recording.webm')
    const response = await fetch('/api/ai/transcribe-audio?preview=onboarding', { method: 'POST', body })
    const result = await response.json() as { text?: string; error?: string }
    if (!response.ok) return { error: result.error ?? 'La dictée est indisponible. Vous pouvez écrire votre demande.' }
    return { text: result.text ?? '' }
  } catch {
    return { error: 'La dictée est indisponible. Vous pouvez écrire votre demande.' }
  }
}

export const PREVIEW_SUBTITLE = `Découverte : jusqu’à ${ONBOARDING_PREVIEW_QUOTAS.quote} aperçus de devis et ${ONBOARDING_PREVIEW_QUOTAS.dictation} dictées sur 7 jours.`

export function FirstQuoteStep({
  q,
  onKeep,
  onManual,
}: {
  q: OnboardingState
  onKeep: (quote: AIQuoteResult) => string | null
  onManual: () => void
}) {
  const [title, setTitle] = useState(QUOTE_REQUEST_TITLE)

  return (
    <AuthLayout hideLogo size="wide" title={title} subtitle={PREVIEW_SUBTITLE}>
      <QuoteOnDemand
        companyName="Votre atelier"
        generate={generatePreview}
        keep={quotes => quotes[0] ? onKeep(quotes[0]) : 'Aucune ligne à garder.'}
        transcribe={transcribePreview}
        startOpen
        hideHeading
        examples={EXAMPLE_JOBS}
        writeAfterDictation
        onTitleChange={setTitle}
        onManual={onManual}
      />
      <AuthCenter>
        <AuthLinkButton quiet onClick={() => q.setStep('join')}>
          Rejoindre une équipe
        </AuthLinkButton>
      </AuthCenter>
    </AuthLayout>
  )
}

export function CompanyStep({
  q,
  keptQuote,
  idempotencyKey,
}: {
  q: OnboardingState
  keptQuote?: AIQuoteResult
  idempotencyKey?: string
}) {
  return (
    <AuthLayout onBack={() => q.setStep(0)} title="Ton entreprise">
      <form
        action={skipInvites}
        className={formStyles.form}
        onSubmit={event => {
          if (!q.validateProfile()) event.preventDefault()
        }}
      >
        <AuthFields>
          <Field
            type="text"
            label="Nom de l’entreprise"
            required
            autoComplete="organization"
            placeholder="Dupont Rénovation"
            value={q.companyName}
            onChange={event => q.changeCompanyName(event.target.value)}
          />
        </AuthFields>
        <AuthError>{q.fieldErrors.name}</AuthError>
        <div style={{ marginBottom: 16 }}><ActivityPicker q={q} /></div>
        <AuthFields>
          <Field
            type="text"
            label="SIRET"
            required={q.selfService}
            inputMode="numeric"
            autoComplete="off"
            placeholder="123 456 789 00012"
            value={q.siret}
            error={q.fieldErrors.siret}
            onChange={event => q.changeSiret(event.target.value)}
          />
        </AuthFields>
        <AuthError>{q.fieldErrors.email ?? q.errorMsg}</AuthError>
        <CompanyFields q={q} />
        {keptQuote && <>
          <input type="hidden" name="kept_quote_json" value={JSON.stringify(keptQuote)} />
          <input type="hidden" name="kept_quote_idempotency_key" value={idempotencyKey} />
        </>}
        <AuthSubmit name="onboarding_destination" value={keptQuote ? 'first-quote' : 'manual-quote'} pendingLabel="Ouverture du devis">
          {keptQuote ? 'Créer mon devis' : 'Ouvrir l’éditeur'}
        </AuthSubmit>
      </form>
    </AuthLayout>
  )
}

export function JoinStep({ q }: { q: OnboardingState }) {
  return (
    <AuthLayout onBack={() => q.setStep(0)} title="Rejoins ton équipe">
      <form action={joinViaCode} className={formStyles.form}>
        <AuthFields>
          <Field
            type="text"
            label="Code"
            name="join_code"
            required
            maxLength={8}
            autoComplete="off"
            autoCapitalize="characters"
            placeholder="EX : FTR-28K4"
            value={q.codeInput}
            onChange={event => q.setCodeInput(formatJoinCode(event.target.value))}
          />
          <Field
            type="text"
            label="Poste (facultatif)"
            name="job_title"
            list="join-job-titles"
            placeholder="Ex : Chef de chantier"
          />
        </AuthFields>
        <datalist id="join-job-titles">
          {JOB_TITLE_SUGGESTIONS.map(titleOption => <option key={titleOption} value={titleOption} />)}
        </datalist>
        <AuthError>{q.errorMsg}</AuthError>
        <AuthSubmit pendingLabel="Connexion en cours">Rejoindre l’équipe</AuthSubmit>
      </form>
    </AuthLayout>
  )
}
