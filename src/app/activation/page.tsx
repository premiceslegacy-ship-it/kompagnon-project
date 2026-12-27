// @atelier-migrated
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getCurrentMembershipContext } from '@/lib/data/queries/membership'
import { getOrganization } from '@/lib/data/queries/organization'
import { getOrganizationEntitlement } from '@/lib/data/queries/subscription-access'
import { getDisplayAccessStatus, hasActiveAccess, isSellableTier } from '@/lib/subscription-access'
import { AuthLayout } from '@/components/auth/AuthLayout'
import { AuthCenter, AuthLink, AuthTextSubmit } from '@/components/auth/AuthParts'
import { ATELIER_PRICING, subscriptionCheckoutPath } from '@/lib/pricing'
import { readSelfServiceCheckout } from '@/lib/data/mutations/subscription-self-service-server'
import { ActivationCheckoutStatus } from './ActivationCheckoutStatus'
import { CheckoutForm } from '@/components/checkout/CheckoutForm'
import { CheckoutSummary } from '@/components/checkout/CheckoutSummary'
import { checkoutAction, exportDataAction, portalAction, startTrialAction } from './actions'
import { getActivationState } from '@/lib/activation-state'
import ActivationView from './ActivationView'
import {
  ACTIVATION_ERRORS,
  CHECKOUT_CANCELLED_NOTICE,
  activationMood,
  exportNotice,
  PLAN_COPY,
  setupWhatsappUrl,
} from './activationModel'

export default async function ActivationPage({ searchParams: searchParamsPromise }: { searchParams: Promise<{ error?: string; checkout?: string; export?: string; offre?: string; session_id?: string }> }) {
  const searchParams = await searchParamsPromise
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const [membership, organization, entitlement] = await Promise.all([
    getCurrentMembershipContext(),
    getOrganization(),
    getOrganizationEntitlement(),
  ])
  if (!membership) redirect('/onboarding')
  if (hasActiveAccess(entitlement)) redirect('/dashboard')
  if (entitlement?.billingModel === 'setup') {
    return (
      <AuthLayout
        title="Ton accès Atelier est suspendu"
        subtitle={`Orsayn doit vérifier l’accès de ${organization?.name || 'ton entreprise'}. Ton achat reste enregistré, il n’y a rien à repayer.`}
      >
        <AuthCenter>
          <AuthLink href="mailto:contact@orsayn.fr">Écrire à Orsayn pour rouvrir mon accès</AuthLink>
        </AuthCenter>
        {membership.roleSlug === 'owner' && (
          <AuthCenter>
            <form action={exportDataAction}>
              <AuthTextSubmit>Exporter toutes mes données</AuthTextSubmit>
            </form>
          </AuthCenter>
        )}
      </AuthLayout>
    )
  }

  const status = entitlement ? getDisplayAccessStatus(entitlement) : 'locked'
  const activationState = getActivationState({
    role: membership.roleSlug,
    status,
    trialStarted: Boolean(entitlement?.trialStartedAt),
    checkout: searchParams?.checkout,
  })
  const isUnpaid = status === 'unpaid'
  const hasConsumedTrial = Boolean(entitlement?.trialStartedAt) && !activationState.canStartTrial
  if (searchParams.checkout === 'retour' && membership.roleSlug === 'owner') {
    const result = await readSelfServiceCheckout(searchParams.session_id)
    if (result.state === 'incomplete' || result.state === 'expired') {
      if ('tier' in result && result.tier) redirect(`${subscriptionCheckoutPath(result.tier)}&checkout=cancelled`)
    }
    return (
      <AuthLayout title={result.state === 'paid' ? 'Paiement confirmé par Stripe' : 'Vérification du paiement'}>
        {result.state === 'unknown' ? (
          <AuthCenter>
            <p>Aucun paiement correspondant n’a été trouvé pour cet espace.</p>
            <AuthLink href="/activation">Retour aux formules</AuthLink>
          </AuthCenter>
        ) : <ActivationCheckoutStatus active={false} />}
      </AuthLayout>
    )
  }
  const companyName = organization?.name || 'mon entreprise'
  const tier = searchParams.offre
  if (activationState.showPlans && !activationState.checkoutPending && isSellableTier(tier)) {
    const plan = PLAN_COPY[tier]
    return (
      <CheckoutSummary
        title={`Atelier ${plan.name}`}
        description={plan.promise}
        amount={plan.price}
        cadence="HT par mois"
        kind="subscription"
        selected={tier}
        items={plan.quotas}
        account={organization?.name}
        back={{ href: '/activation', label: 'Retour aux formules' }}
        terms="Renouvellement mensuel. Résiliation dans Atelier avec 30 jours de préavis. TVA non applicable (art. 293 B du CGI)."
        notice={activationState.checkoutCancelled ? CHECKOUT_CANCELLED_NOTICE : null}
      >
        <CheckoutForm kind="subscription" amount={plan.price} checkoutAction={checkoutAction.bind(null, tier)} />
      </CheckoutSummary>
    )
  }

  return (
    <ActivationView
      mood={activationMood({ isUnpaid, canStartTrial: activationState.canStartTrial, hasConsumedTrial })}
      companyName={organization?.name || 'Ton atelier'}
      isOwner={membership.roleSlug === 'owner'}
      canStartTrial={activationState.canStartTrial}
      showPortal={activationState.showPortal}
      showPlans={activationState.showPlans}
      checkoutPending={activationState.checkoutPending}
      checkoutCancelled={activationState.checkoutCancelled}
      errorMessage={searchParams?.error ? ACTIVATION_ERRORS[searchParams.error] ?? null : null}
      exportMessage={exportNotice(searchParams?.export)}
      cancelledMessage={CHECKOUT_CANCELLED_NOTICE}
      preferredTier={entitlement?.preferredTier ?? 'pro'}
      setupAmount={ATELIER_PRICING.setup.amountEur}
      setupWhatsappUrl={setupWhatsappUrl(process.env.NEXT_PUBLIC_SETUP_WHATSAPP, companyName)}
      startTrialAction={startTrialAction}
      portalAction={portalAction}
      exportDataAction={exportDataAction}
    />
  )
}
