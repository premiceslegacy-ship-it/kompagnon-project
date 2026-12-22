// @atelier-migrated
'use client'

import { useFormState } from 'react-dom'
import { Field } from '@/components/ui/Field'
import { AuthLayout } from '@/components/auth/AuthLayout'
import { AuthCenter, AuthError, AuthFields, AuthLink, AuthSubmit, AuthSuccessMark } from '@/components/auth/AuthParts'
import styles from '@/components/auth/Auth.module.css'
import { forgotPassword, type ForgotPasswordState } from './actions'

const initialState: ForgotPasswordState = { error: null, success: false }

export default function ForgotPasswordPage() {
  const [state, action] = useFormState(forgotPassword, initialState)

  if (state.success) {
    return (
      <AuthLayout
        title="Regarde tes emails"
        subtitle="Si un compte existe pour cette adresse, un code arrive dans quelques minutes. Pense aux spams."
      >
        <AuthSuccessMark />
        <AuthCenter>
          <AuthLink href="/login">Retour à la connexion</AuthLink>
        </AuthCenter>
      </AuthLayout>
    )
  }

  return (
    <AuthLayout
      backHref="/login"
      backLabel="Connexion"
      title="Mot de passe oublié"
      subtitle="Saisis ton email pour recevoir un code et changer de mot de passe."
    >
      <form action={action} className={styles.form}>
        <AuthFields>
          <Field type="text" inputType="email" label="Email" name="email" required autoFocus autoComplete="email" placeholder="toi@entreprise.fr" />
        </AuthFields>
        <AuthError>{state.error}</AuthError>
        <AuthSubmit pendingLabel="Envoi en cours">Recevoir mon code</AuthSubmit>
      </form>
    </AuthLayout>
  )
}
