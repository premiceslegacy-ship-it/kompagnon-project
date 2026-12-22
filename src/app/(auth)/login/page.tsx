// @atelier-migrated
'use client'

import { useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { AuthLayout } from '@/components/auth/AuthLayout'
import { AuthFooterLine, AuthLinkButton, AuthNotice } from '@/components/auth/AuthParts'
import LoginForm from './LoginForm'
import SignupForm from './SignupForm'

export default function AuthPage() {
  const searchParams = useSearchParams()
  const [mode, setMode] = useState<'login' | 'signup'>(() => (searchParams.get('mode') === 'signup' ? 'signup' : 'login'))

  return (
    <AuthLayout
      title={mode === 'login' ? 'Bon retour' : 'Crée ton compte'}
      subtitle={mode === 'login' ? 'Tes devis et tes chantiers t’attendent.' : 'Juste après, tu prépares ton premier devis.'}
    >
      {mode === 'login' && searchParams.get('session') === 'expired' && (
        <AuthNotice tone="warning">Ta session a expiré. Reconnecte-toi pour reprendre.</AuthNotice>
      )}
      {mode === 'login' ? <LoginForm /> : <SignupForm />}
      <AuthFooterLine>
        {mode === 'login' ? (
          <>
            Pas encore de compte ? <AuthLinkButton onClick={() => setMode('signup')}>Créer un compte</AuthLinkButton>
          </>
        ) : (
          <>
            Déjà un compte ? <AuthLinkButton onClick={() => setMode('login')}>Se connecter</AuthLinkButton>
          </>
        )}
      </AuthFooterLine>
    </AuthLayout>
  )
}
