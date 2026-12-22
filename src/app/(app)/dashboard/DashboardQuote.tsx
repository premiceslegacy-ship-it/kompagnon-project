'use client'
// Accueil : le devis à la demande, ouvert à l'arrivée (`?welcome=`), replié les autres jours.
// Sans droit à l'IA, seule l'arrivée montre la carte de l'atelier, qui mène à l'éditeur.

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import type { AIQuoteResult } from '@/app/api/ai/analyze-quote/route'
import { AtelierReadyCard } from '@/components/auth/AtelierReady'
import { useNavigationAccess } from '@/components/layout/NavigationAccess'
import { QuoteOnDemand } from '@/components/quotes/QuoteOnDemand'
import { LinkPending } from '@/components/ui/Pending'
import { createQuoteFromAIResult } from '@/lib/data/mutations/quotes'
import styles from './DashboardQuote.module.css'

function failureMessage(status: number): string {
  if (status === 402) return 'Ta limite d’IA est atteinte. Tu peux écrire ce devis à la main.'
  if (status === 429) return 'Trop de demandes d’un coup. Réessaie dans une minute.'
  return 'Ça n’a pas abouti. Réessaie.'
}

async function generate(text: string, signal: AbortSignal) {
  try {
    const response = await fetch('/api/ai/analyze-quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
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
    body.append('audio', audio, 'recording.webm')
    const response = await fetch('/api/ai/transcribe-audio', { method: 'POST', body })
    if (!response.ok) return { error: failureMessage(response.status) }
    const data = (await response.json()) as { text?: string }
    return { text: data.text ?? '' }
  } catch {
    return { error: 'La dictée n’est pas passée. Réessaie ou écris ta demande.' }
  }
}

export default function DashboardQuote({ arriving, canDraft, canDictate }: { arriving: boolean; canDraft: boolean; canDictate: boolean }) {
  const router = useRouter()
  const companyName = useNavigationAccess().orgName || 'Ton atelier'
  // Lu une seule fois : l'adresse est nettoyée ensuite, la scène reste ouverte.
  const [welcomed] = useState(arriving)
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    if (welcomed) window.history.replaceState(null, '', window.location.pathname)
  }, [welcomed])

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

  if (canDraft) {
    return (
      <QuoteOnDemand
        companyName={companyName}
        generate={generate}
        open={open}
        transcribe={canDictate ? transcribe : undefined}
        startOpen={welcomed}
      />
    )
  }

  if (!welcomed || dismissed) return null

  return (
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
  )
}
