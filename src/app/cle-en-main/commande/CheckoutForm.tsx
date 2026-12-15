'use client'

import { useEffect, useState } from 'react'
import { AuthError } from '@/components/auth/AuthParts'
import { Button } from '@/components/ui/Button'
import styles from './Checkout.module.css'

export function CheckoutForm({ price }: { price: string }) {
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const restore = () => setPending(false)
    window.addEventListener('pageshow', restore)
    return () => window.removeEventListener('pageshow', restore)
  }, [])

  async function openCheckout() {
    if (pending) return
    setPending(true)
    setFailed(false)
    try {
      const response = await fetch('/api/stripe/setup-checkout-session', {
        method: 'POST', body: new URLSearchParams(), redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) throw new Error('Checkout unavailable')
      const { url } = await response.json()
      window.location.assign(url)
    } catch {
      setPending(false)
      setFailed(true)
    }
  }

  return (
    <>
      {failed && <AuthError>Impossible d’ouvrir Stripe. Réessayez.</AuthError>}
      <Button className={styles.pay} size="lg" onClick={openCheckout} loading={pending} loadingText="Ouverture de Stripe">
        {failed ? 'Réessayer' : `Payer ${price}`}
      </Button>
    </>
  )
}
