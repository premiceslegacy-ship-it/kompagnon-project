'use server'

import { redirect } from 'next/navigation'
import {
  activateTrialForCurrentOrganization,
  createSelfServiceCheckout,
} from '@/lib/data/mutations/subscription-self-service-server'
import { createOrganizationExport } from '@/lib/data/mutations/organization-exports'
import { createStripePortalSession } from '@/lib/data/mutations/stripe-portal'
import { isSellableTier } from '@/lib/subscription-access'
import type { CheckoutStart } from '@/lib/stripe-elements'

export async function startTrialAction() {
  const result = await activateTrialForCurrentOrganization()
  if ('error' in result) {
    const code = result.error === 'trial_already_used'
      ? result.reason === 'siret' ? 'trial_siret_already_used' : 'trial_email_already_used'
      : 'trial_activation_failed'
    redirect(`/activation?error=${code}`)
  }
  redirect('/dashboard?welcome=trial')
}

export async function checkoutAction(tier: string, terms: string): Promise<CheckoutStart> {
  if (!isSellableTier(tier)) return { error: 'Cette formule n’est plus proposée. Choisissez une autre formule.' }
  return createSelfServiceCheckout(tier, terms)
}

export async function portalAction() {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'
  const result = await createStripePortalSession(`${appUrl}/activation?portal=return`)
  if ('error' in result) redirect(`/activation?error=portal_failed`)
  redirect(result.url)
}

export async function exportDataAction() {
  const result = await createOrganizationExport()
  redirect(`/activation?export=${result.error ? 'failed' : result.warning ? 'warning' : 'started'}`)
}
