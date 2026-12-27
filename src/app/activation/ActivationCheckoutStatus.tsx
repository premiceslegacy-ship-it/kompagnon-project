'use client'
// @atelier-migrated

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { AuthLink, AuthLinkButton, AuthNotice } from '@/components/auth/AuthParts'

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
    <>
      <AuthNotice tone="neutral">
        Nous vérifions votre abonnement. Votre espace s’ouvrira dès confirmation.
        {attempts >= 8 && (
          <>
            {' '}
            <AuthLinkButton onClick={() => router.refresh()}>Vérifier à nouveau</AuthLinkButton>
          </>
        )}
      </AuthNotice>
      <AuthLink href="mailto:contact@orsayn.fr">Besoin d’aide ?</AuthLink>
      {attempts >= 8 && <AuthLink href="/activation" quiet>Retour aux formules</AuthLink>}
    </>
  )
}
