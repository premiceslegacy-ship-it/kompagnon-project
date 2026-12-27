import { redirect } from 'next/navigation'
import { CheckoutForm } from '@/components/checkout/CheckoutForm'
import { CheckoutSummary } from '@/components/checkout/CheckoutSummary'
import { AuthLayout } from '@/components/auth/AuthLayout'
import { AuthLink, AuthNotice, AuthSubmit } from '@/components/auth/AuthParts'
import { createClient } from '@/lib/supabase/server'
import { ATELIER_PRICING } from '@/lib/pricing'
import { createAdminClient } from '@/lib/supabase/admin'
import { lookupSingleVerifiedSetupOwner } from '@/lib/setup-purchase'
import { hasSetupOperatorRelay } from '@/lib/operator-setup-relay'
import { SETUP_COPY } from '@/app/activation/activationModel'
import { signOutForSetupPurchase } from '../acces/actions'

const COMMAND_STATES: Record<string, string> = {
  cancelled: 'Paiement interrompu. Vous pouvez reprendre ici.',
  unavailable: 'Paiement indisponible. Réessayez un peu plus tard.',
  'temporary-error': 'Impossible d’ouvrir le paiement. Réessayez dans un instant.',
  'account-mismatch': 'Utilisez le compte qui a commencé la commande.',
  incompatible: 'Cet espace a déjà une formule Atelier.',
  review: 'Votre commande doit être vérifiée. Contactez-nous avant de payer.',
  'owner-required': 'Seul le propriétaire de l’espace peut commander.',
  'owner-ambiguous': 'Ce compte gère plusieurs espaces. Contactez-nous pour choisir le bon.',
  'rate-limited': 'Patientez quelques minutes avant de réessayer.',
}

export default async function SetupOrderPage({
  searchParams,
}: {
  searchParams: Promise<{ state?: string; checkout?: string }>
}) {
  const params = await searchParams
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login?mode=signup&next=%2Fcle-en-main%2Fcommande&source=atelier-setup')

  const next = '/cle-en-main/commande'
  if (!user.email || !user.email_confirmed_at) {
    return (
      <AuthLayout title="Confirmez votre email" subtitle="Ouvrez le lien reçu pour continuer."
        backHref="https://www.atelier-btp.fr/#tarifs" backLabel="Retour aux tarifs">
        <AuthLink href={`/verify-email?email=${encodeURIComponent(user.email ?? '')}&next=${encodeURIComponent(next)}`}>
          Renvoyer l’email de vérification
        </AuthLink>
        <form action={signOutForSetupPurchase}>
          <input type="hidden" name="next" value={next} />
          <AuthSubmit variant="secondary">Se déconnecter</AuthSubmit>
        </form>
      </AuthLayout>
    )
  }

  const owner = await lookupSingleVerifiedSetupOwner(user.id)
  if (owner.error) {
    const message = owner.error === 'unavailable'
      ? 'Impossible de vérifier votre espace. Réessayez plus tard.'
      : owner.error === 'ambiguous'
        ? COMMAND_STATES['owner-ambiguous']
        : COMMAND_STATES['owner-required']
    return (
      <AuthLayout title="Vérifiez votre compte">
        <AuthNotice tone="warning">{message}</AuthNotice>
        <form action={signOutForSetupPurchase}>
          <input type="hidden" name="next" value={next} />
          <AuthSubmit variant="secondary">Se connecter avec un autre compte</AuthSubmit>
        </form>
        <AuthLink href="https://www.atelier-btp.fr/#tarifs">Retour aux tarifs</AuthLink>
      </AuthLayout>
    )
  }

  const { data: entitlement, error: entitlementError } = await createAdminClient()
    .from('organization_entitlements')
    .select('billing_model, access_status, effective_tier')
    .eq('organization_id', owner.organizationId)
    .maybeSingle()
  if (!entitlementError && entitlement?.billing_model === 'setup'
    && entitlement.access_status === 'active' && entitlement.effective_tier === 'setup_only') {
    redirect('/cle-en-main/demarrer')
  }
  const unavailable = Boolean(entitlementError || !hasSetupOperatorRelay())
  const stateKey = unavailable ? 'unavailable' : params.checkout === 'cancelled' ? 'cancelled' : params.state ?? ''
  const message = Object.hasOwn(COMMAND_STATES, stateKey) ? COMMAND_STATES[stateKey] : null
  return (
    <CheckoutSummary
      title={SETUP_COPY.name}
      description={SETUP_COPY.headline}
      amount={ATELIER_PRICING.setup.amountEur}
      cadence="HT, en une fois"
      kind="setup"
      items={SETUP_COPY.benefits}
      account={user.email}
      back={{ href: 'https://www.atelier-btp.fr/#tarifs', label: 'Retour aux tarifs' }}
      terms={`TVA non applicable (art. 293 B du CGI). ${SETUP_COPY.footnote}`}
      notice={message}
    >
      {stateKey === 'account-mismatch' ? (
        <form action={signOutForSetupPurchase}>
          <input type="hidden" name="next" value={next} />
          <AuthSubmit variant="secondary">Se connecter avec un autre compte</AuthSubmit>
        </form>
      ) : unavailable ? (
        <AuthLink href="/cle-en-main/commande">Réessayer</AuthLink>
      ) : stateKey !== 'incompatible' && stateKey !== 'review' && (
        <CheckoutForm kind="setup" amount={ATELIER_PRICING.setup.amountEur} />
      )}
    </CheckoutSummary>
  )
}
