'use client'

import { useEffect } from 'react'
import { onboardingQuoteStorageKey } from '@/lib/ai/onboarding-quote-storage'

export function OnboardingQuoteClear({ userId }: { userId: string | null }) {
  useEffect(() => {
    if (!userId) return
    try {
      sessionStorage.removeItem(onboardingQuoteStorageKey(userId))
    } catch {
      return
    }
  }, [userId])

  return null
}
