'use client'

import { useEffect, useRef, useState } from 'react'
import { isStoredKeptQuote, onboardingQuoteStorageKey, type StoredKeptQuote } from '@/lib/ai/onboarding-quote-storage'
import { CompanyStep, FirstQuoteStep, JoinStep } from './OnboardingSteps'
import { useOnboarding } from './useOnboarding'

type Props = { userId: string; initialEmail: string | null; selfService: boolean }

export default function OnboardingClient(props: Props) {
  const q = useOnboarding(props)
  const storageKey = onboardingQuoteStorageKey(props.userId)
  const [kept, setKept] = useState<StoredKeptQuote | null>(null)
  const restored = useRef(false)

  useEffect(() => {
    if (restored.current) return
    restored.current = true
    try {
      const raw = sessionStorage.getItem(storageKey)
      if (!raw) return
      const parsed: unknown = JSON.parse(raw)
      if (!isStoredKeptQuote(parsed)) {
        sessionStorage.removeItem(storageKey)
        return
      }
      setKept(parsed)
      if (q.step === 0) q.setStep(1)
    } catch {
      return
    }
  }, [q.step, q.setStep, storageKey])

  useEffect(() => {
    if (q.step !== 'join') return
    setKept(null)
    try {
      sessionStorage.removeItem(storageKey)
    } catch {
      return
    }
  }, [q.step, storageKey])

  function keepQuote(quote: StoredKeptQuote['quote']): string | null {
    const next = { quote, idempotencyKey: crypto.randomUUID() }
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(next))
    } catch {
      return 'Le devis ne peut pas être gardé sur cet appareil. Réessaie.'
    }
    setKept(next)
    q.setStep(1)
    return null
  }

  if (q.step === 'join') return <JoinStep q={q} />
  if (q.step === 1) {
    return <CompanyStep q={q} keptQuote={kept?.quote} idempotencyKey={kept?.idempotencyKey} />
  }

  return <FirstQuoteStep q={q} onKeep={keepQuote} onManual={() => {
    if (kept) sessionStorage.removeItem(storageKey)
    setKept(null)
    q.setStep(1)
  }} />
}
