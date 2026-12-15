'use client'

import { useEffect, useState } from 'react'
import { AuthSubmit } from '@/components/auth/AuthParts'

export function CheckoutForm() {
  const [pending, setPending] = useState(false)
  useEffect(() => {
    const restore = () => setPending(false)
    window.addEventListener('pageshow', restore)
    return () => window.removeEventListener('pageshow', restore)
  }, [])

  return (
    <form method="post" action="/api/stripe/setup-checkout-session" onSubmit={event => {
      if (pending) event.preventDefault()
      else setPending(true)
    }}>
      <AuthSubmit pending={pending} pendingLabel="Ouverture du paiement…">Continuer vers le paiement</AuthSubmit>
    </form>
  )
}
