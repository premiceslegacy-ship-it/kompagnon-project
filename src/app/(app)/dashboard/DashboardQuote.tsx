'use client'
// Accueil : le devis à la demande, ouvert à l'arrivée (`?welcome=`), replié les autres jours.
// Sans droit à l'IA, seule l'arrivée montre la carte de l'atelier, qui mène à l'éditeur.

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import type { AIQuoteResult } from '@/app/api/ai/analyze-quote/route'
import { AtelierReadyCard } from '@/components/auth/AtelierReady'
import { useNavigationAccess } from '@/components/layout/NavigationAccess'
import { QuoteOnDemand } from '@/components/quotes/QuoteOnDemand'
import { LinkPending } from '@/components/ui/Pending'
import { createQuoteFromAIResult } from '@/lib/data/mutations/quotes'
import { isStoredKeptQuote, onboardingQuoteStorageKey, type StoredKeptQuote } from '@/lib/ai/onboarding-quote-storage'
import styles from './DashboardQuote.module.css'

function failureMessage(status: number): string {
  if (status === 402) return 'Ta limite d’IA est atteinte. Tu peux écrire ce devis à la main.'
  if (status === 403) return 'L’IA n’est pas activée. Tu peux faire ce devis à la main.'
  if (status === 413) return 'Le fichier est trop lourd. Choisis-en un plus léger.'
  if (status === 415) return 'Ajoute un PDF ou une photo JPG ou PNG.'
  if (status === 429) return 'Trop de demandes d’un coup. Réessaie dans une minute.'
  if (status >= 500) return 'L’IA est indisponible. Tu peux continuer avec un devis manuel.'
  return 'Demande invalide. Vérifie le texte ou le fichier.'
}

async function generate(input: { text: string; file?: File }, signal: AbortSignal) {
  try {
    const body = input.file ? new FormData() : JSON.stringify({ text: input.text })
    if (input.file && body instanceof FormData) {
      body.append('file', input.file)
      body.append('description', input.text)
    }
    const response = await fetch('/api/ai/analyze-quote', {
      method: 'POST',
      headers: body instanceof FormData ? undefined : { 'Content-Type': 'application/json' },
      body,
      signal,
    })
    if (!response.ok) return { error: failureMessage(response.status) }
    const data = (await response.json()) as { quotes?: AIQuoteResult[] }
    return { quotes: data.quotes ?? [] }
  } catch {
    return { error: 'Pas de réponse. Vérifie ta connexion, puis réessaie.' }
  }
}

async function transcribe(audio: Blob) {
  try {
    const body = new FormData()
    body.append('audio', audio, audio.type.includes('mp4') ? 'recording.m4a' : 'recording.webm')
    const response = await fetch('/api/ai/transcribe-audio', { method: 'POST', body })
    if (!response.ok) return { error: failureMessage(response.status) }
    const data = (await response.json()) as { text?: string }
    return { text: data.text ?? '' }
  } catch {
    return { error: 'La dictée n’est pas passée. Réessaie ou écris ta demande.' }
  }
}

export default function DashboardQuote({
  arriving,
  canDraft,
  canDictate,
  userId,
  onboardingComplete,
}: {
  arriving: boolean
  canDraft: boolean
  canDictate: boolean
  userId: string | null
  onboardingComplete: boolean
}) {
  const router = useRouter()
  const companyName = useNavigationAccess().orgName || 'Ton atelier'
  const [welcomed] = useState(arriving)
  const [dismissed, setDismissed] = useState(false)
  const [recovering, setRecovering] = useState(false)
  const [recoveryError, setRecoveryError] = useState<string | null>(null)
  const recoveryAttempted = useRef(false)
  const storageKey = userId ? onboardingQuoteStorageKey(userId) : null

  useEffect(() => {
    if (welcomed) window.history.replaceState(null, '', window.location.pathname)
  }, [welcomed])

  useEffect(() => {
    const key = storageKey
    if (!key || !onboardingComplete || recoveryAttempted.current) return
    recoveryAttempted.current = true
    let stored: unknown
    try {
      const raw = sessionStorage.getItem(key)
      if (!raw) return
      stored = JSON.parse(raw)
    } catch {
      setRecoveryError('Le devis gardé n’a pas pu être relu. Tu peux le refaire dans l’éditeur.')
      return
    }
    if (!isStoredKeptQuote(stored)) {
      try {
        sessionStorage.removeItem(key)
      } catch {
        // Le stockage reste local à la session.
      }
      setRecoveryError('Le devis gardé n’a pas pu être relu. Tu peux le refaire dans l’éditeur.')
      return
    }

    const pending = stored
    let active = true
    setRecovering(true)
    void createQuoteFromAIResult(pending.quote, { idempotencyKey: pending.idempotencyKey }).then(result => {
      if (!active) return
      setRecovering(false)
      if (result.error || !result.quoteId) {
        setRecoveryError('Le devis est gardé. Ouvre l’éditeur pour le reprendre ou réessaie plus tard.')
        return
      }
      try {
        sessionStorage.removeItem(key)
      } catch {
        // Le devis est déjà créé; la clé stable évite un doublon si la session ne peut pas être nettoyée.
      }
      router.push(`/finances/quote-editor?${new URLSearchParams({ id: result.quoteId, returnTo: '/dashboard', source: 'onboarding' })}`)
    }).catch(() => {
      if (!active) return
      setRecovering(false)
      setRecoveryError('Le devis est gardé. Ouvre l’éditeur pour le reprendre ou réessaie plus tard.')
    })

    return () => { active = false }
  }, [onboardingComplete, router, storageKey])

  async function open(quotes: AIQuoteResult[]) {
    try {
      let firstId: string | null = null
      for (const quote of quotes) {
        const created = await createQuoteFromAIResult(quote)
        if (created.error || !created.quoteId) return 'Le devis n’a pas été créé. Réessaie.'
        firstId ??= created.quoteId
      }
      if (!firstId) return 'Le devis n’a pas été créé. Réessaie.'
      router.push(`/finances/quote-editor?${new URLSearchParams({ id: firstId, returnTo: '/dashboard' })}`)
      return null
    } catch {
      return 'Le devis n’a pas été créé. Tes lignes restent là, réessaie.'
    }
  }

  if (recovering) return <p className={styles.recovering} role="status">Ton devis s’ouvre…</p>

  return (
    <>
      {recoveryError && (
        <p className={styles.recoveryError} role="alert">
          {recoveryError} <Link href="/finances/quote-editor">Ouvrir l’éditeur</Link>
        </p>
      )}
      {canDraft && (
        <QuoteOnDemand
          companyName={companyName}
          generate={generate}
          open={open}
          transcribe={canDictate ? transcribe : undefined}
          startOpen={welcomed}
          manualHref="/finances/quote-editor"
        />
      )}
      {!canDraft && welcomed && !dismissed && (
        <section className={styles.welcome} aria-label="Bienvenue">
          <AtelierReadyCard companyName={companyName} />
          <Link href="/finances/quote-editor" className={styles.later}>
            Préparer mon premier devis
            <LinkPending quiet />
          </Link>
          <button type="button" className={styles.later} onClick={() => setDismissed(true)}>
            Plus tard
          </button>
        </section>
      )}
    </>
  )
}
