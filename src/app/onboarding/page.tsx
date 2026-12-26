import { Suspense } from 'react'
import { redirect } from 'next/navigation'
import { getCurrentUserProfile } from '@/lib/data/queries/user'
import OnboardingClient from './OnboardingClient'
import { isSelfServiceMode } from '@/lib/data/queries/subscription-access'

export default async function OnboardingPage() {
  const profile = await getCurrentUserProfile()

  if (!profile) redirect('/login')
  if (profile.onboarding_done) redirect('/dashboard')

  return (
    <Suspense>
      <OnboardingClient
        userId={profile.id}
        initialEmail={profile.email ?? null}
        selfService={isSelfServiceMode()}
      />
    </Suspense>
  )
}
