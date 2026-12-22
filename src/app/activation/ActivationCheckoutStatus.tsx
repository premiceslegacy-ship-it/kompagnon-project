'use client'
// @atelier-migrated

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { AuthLinkButton, AuthNotice } from '@/components/auth/AuthParts'

export function ActivationCheckoutStatus({ active }: { active: boolean }) {
  const router = useRouter()
  const [attempts, setAttempts] = useState(0)

  useEffect(() => {
    if (active || attempts >= 8) return
    const timer = window.setTimeout(() => {
      setAttempts((current) => current + 1)
      router.refresh()
    }, 1800)
    return () => window.clearTimeout(timer)
  }, [active, attempts, router])

  if (active) return null

  return (
    <AuthNotice tone="warning">
      On vérifie ton abonnement. Ton atelier s’ouvre dès que c’est confirmé. Rien ne bouge ? Écris à contact@orsayn.fr.
      {attempts >= 8 && (
        <>
          {' '}
          <AuthLinkButton onClick={() => router.refresh()}>Vérifier à nouveau</AuthLinkButton>
        </>
      )}
    </AuthNotice>
  )
}
