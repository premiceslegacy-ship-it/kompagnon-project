import { redirect } from 'next/navigation'
import { CheckoutForm } from './CheckoutForm'
import { AuthLayout } from '@/components/auth/AuthLayout'
import { AuthFine, AuthLink, AuthNotice, AuthSection, AuthSubmit } from '@/components/auth/AuthParts'
import { createClient } from '@/lib/supabase/server'
import { ATELIER_PRICING } from '@/lib/pricing'
import { createAdminClient } from '@/lib/supabase/admin'
import { lookupSingleVerifiedSetupOwner } from '@/lib/setup-purchase'
import { hasSetupOperatorRelay } from '@/lib/operator-setup-relay'
import { signOutForSetupPurchase } from '../acces/actions'

const COMMAND_STATES: Record<string, { title: string; message: string; tone: 'neutral' | 'warning' | 'error' }> = {
  cancelled: { title: 'Commande non finalisée', message: 'Vous pouvez reprendre le paiement lorsque vous le souhaitez.', tone: 'warning' },
  unavailable: { title: 'Paiement momentanément indisponible', message: 'Le paiement n’a pas pu être ouvert. Veuillez réessayer plus tard.', tone: 'warning' },
  'temporary-error': { title: 'Le paiement n’a pas pu être ouvert', message: 'Une erreur est survenue avant l’ouverture du paiement. Réessayez.', tone: 'warning' },
  'account-mismatch': { title: 'Commande indisponible pour ce compte', message: 'Connectez-vous avec le compte Atelier utilisé pour cette commande.', tone: 'warning' },
  incompatible: { title: 'Commande indisponible', message: 'Une formule Atelier existe déjà sur cet espace. Cette commande n’a pas été lancée.', tone: 'warning' },
  review: { title: 'Vérification nécessaire', message: 'Nous ne pouvons pas ouvrir une nouvelle commande pour cet espace pour le moment.', tone: 'warning' },
  'owner-required': { title: 'Commande indisponible pour ce compte', message: 'Seul le propriétaire de l’organisation peut commander Atelier clé en main.', tone: 'warning' },
  'owner-ambiguous': { title: 'Vérification nécessaire', message: 'Plusieurs organisations propriétaires sont associées à ce compte. La commande ne peut pas choisir un espace automatiquement.', tone: 'warning' },
  'rate-limited': { title: 'Veuillez patienter', message: 'Trop de tentatives ont été effectuées. Réessayez dans quelques minutes.', tone: 'warning' },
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
      <AuthLayout title="Vérifiez votre adresse email" subtitle="Vous devez vérifier votre adresse email avant de passer commande.">
        <AuthNotice tone="warning">Une commande Atelier clé en main est rattachée à votre compte Atelier.</AuthNotice>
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
      ? 'Nous ne pouvons pas vérifier l’organisation associée à ce compte pour le moment.'
      : owner.error === 'ambiguous'
        ? COMMAND_STATES['owner-ambiguous'].message
        : COMMAND_STATES['owner-required'].message
    return (
      <AuthLayout title="Commande indisponible pour ce compte">
        <AuthNotice tone="warning">{message}</AuthNotice>
        <form action={signOutForSetupPurchase}>
          <input type="hidden" name="next" value={next} />
          <AuthSubmit variant="secondary">Se connecter avec un autre compte</AuthSubmit>
        </form>
        <AuthLink href="/">Revenir à l’accueil</AuthLink>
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
  if (entitlementError || !hasSetupOperatorRelay()) {
    return (
      <AuthLayout title="Paiement momentanément indisponible">
        <AuthNotice tone="warning">Le paiement n’est pas disponible pour le moment. Veuillez réessayer plus tard.</AuthNotice>
        <AuthLink href="/">Revenir à l’accueil</AuthLink>
      </AuthLayout>
    )
  }

  const stateKey = params.checkout === 'cancelled' ? 'cancelled' : params.state ?? ''
  const state = COMMAND_STATES[stateKey]
  return (
    <AuthLayout title="Finaliser votre commande" subtitle="Vérifiez avant de payer.">
      {state && <AuthNotice tone={state.tone}><strong>{state.title}</strong><br />{state.message}</AuthNotice>}
      <AuthSection title="Atelier clé en main">
        <p><strong>{ATELIER_PRICING.setup.amountEur.toLocaleString('fr-FR')} € à payer</strong></p>
        <AuthFine>Une seule fois, sans abonnement Atelier. TVA non applicable (art. 293 B du CGI).</AuthFine>
        <AuthFine>Vous réglez votre consommation d’IA séparément auprès d’OpenRouter.</AuthFine>
      </AuthSection>
      <AuthNotice>Commande associée au compte : {user.email}</AuthNotice>
      <AuthFine>Après le paiement, vous pourrez importer vos fichiers ou commencer sans.</AuthFine>
      <CheckoutForm />
      <AuthLink href="/">Revenir à l’accueil</AuthLink>
    </AuthLayout>
  )
}
