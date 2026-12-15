// @atelier-migrated
'use client'

import { useEffect, useState } from 'react'
import { useFormState } from 'react-dom'
import { AuthLayout } from '@/components/auth/AuthLayout'
import { AuthCenter, AuthError, AuthLink, OtpInput } from '@/components/auth/AuthParts'
import styles from '@/components/auth/Auth.module.css'
import { verifyEmailOtp } from './actions'

const initialState = { error: null as string | null }

export default function VerifyOtpForm({ email, next = '' }: { email: string; next?: string; mode?: 'signup' | 'recovery' }) {
  const loginHref = `/login?mode=signup${next ? `&next=${encodeURIComponent(next)}` : ''}`
  const [state, formAction] = useFormState(verifyEmailOtp, initialState)
  const [code, setCode] = useState('')

  // Un code refusé est effacé : on repart d'une saisie vide.
  useEffect(() => {
    if (state.error) setCode('')
  }, [state])

  return (
    <AuthLayout
      backHref={loginHref}
      title="Confirmez votre email"
      subtitle={
        <>
          Un code de confirmation a été envoyé à
          <br />
          <b>{email}</b>.
        </>
      }
    >
      <form action={formAction} className={styles.form}>
        <input type="hidden" name="email" value={email} />
        <input type="hidden" name="next" value={next} />
        <OtpInput value={code} onChange={setCode} />
        <AuthError>{state.error}</AuthError>
      </form>
      <AuthCenter>
        <AuthLink href={loginHref} quiet>
          Pas reçu le code ? Recommencer l&apos;inscription
        </AuthLink>
      </AuthCenter>
    </AuthLayout>
  )
}
