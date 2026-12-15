import { redirect } from 'next/navigation'
import { AuthLayout } from '@/components/auth/AuthLayout'
import { AuthFine, AuthLink, AuthNotice, AuthSubmit } from '@/components/auth/AuthParts'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { lookupSingleVerifiedSetupOwner } from '@/lib/setup-purchase'
import { SetupClaimForm } from './SetupClaimForm'
import { signOutForSetupPurchase } from './actions'

const ACCESS_STATES: Record<string, { title: string; message: string; tone: 'neutral' | 'warning' | 'error'; retry: boolean }> = {
  pending: { title: 'Paiement en cours de traitement', message: 'Votre paiement n’est pas encore confirmé. Votre accès s’ouvrira dès sa confirmation.', tone: 'warning', retry: true },
  activating: { title: 'Activation de votre accès', message: 'Votre paiement est confirmé. Nous vérifions l’activation de votre accès.', tone: 'neutral', retry: true },
  expired: { title: 'Session de paiement expirée', message: 'La session de paiement a expiré. Vous pouvez reprendre votre commande.', tone: 'warning', retry: false },
  'payment-failed': { title: 'Paiement non confirmé', message: 'Votre paiement n’a pas abouti. Vous pouvez reprendre votre commande.', tone: 'warning', retry: false },
  'not-found': { title: 'Aucun achat trouvé', message: 'Aucun achat Atelier clé en main n’est associé au compte connecté.', tone: 'warning', retry: false },
  'temporary-error': { title: 'Statut momentanément indisponible', message: 'Nous ne pouvons pas vérifier votre commande pour le moment. Veuillez réessayer dans quelques instants.', tone: 'warning', retry: true },
  review: { title: 'Vérification nécessaire', message: 'Nous ne pouvons pas confirmer automatiquement l’activation de votre accès.', tone: 'warning', retry: false },
  'rate-limited': { title: 'Veuillez patienter', message: 'Trop de tentatives ont été effectuées. Réessayez dans quelques minutes.', tone: 'warning', retry: true },
}

export default async function SetupAccessPage({
  searchParams,
}: {
  searchParams: Promise<{ state?: string; checkout?: string; attempt?: string }>
}) {
  const params = await searchParams
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login?next=%2Fcle-en-main%2Facces&source=atelier-setup')

  const next = '/cle-en-main/acces'
  if (!user.email || !user.email_confirmed_at) {
    return (
      <AuthLayout title="Vérifiez votre adresse email" subtitle="Reconnectez-vous avec le compte utilisé pour la commande afin de consulter son statut.">
        <AuthNotice tone="warning">Vous devez vérifier votre adresse email avant de retrouver votre achat.</AuthNotice>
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
        ? 'Plusieurs organisations propriétaires sont associées à ce compte. La commande ne peut pas choisir un espace automatiquement.'
        : 'Seul le propriétaire de l’organisation peut finaliser l’accès Atelier clé en main.'
    return (
      <AuthLayout title={owner.error === 'ambiguous' ? 'Vérification nécessaire' : 'Accès réservé au propriétaire'}>
        <AuthNotice tone="warning">{message}</AuthNotice>
        <form action={signOutForSetupPurchase}>
          <input type="hidden" name="next" value={next} />
          <AuthSubmit variant="secondary">Se connecter avec un autre compte</AuthSubmit>
        </form>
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

  const stateKey = params.state ?? ''
  const state = ACCESS_STATES[stateKey]
  const parsedAttempt = params.attempt && /^[0-2]$/.test(params.attempt) ? Number(params.attempt) : 0
  const attempt = stateKey === 'activating' && params.attempt !== undefined && !/^[0-2]$/.test(params.attempt) ? 2 : parsedAttempt
  const autoSubmit = !state || (stateKey === 'activating' && attempt < 2)
  const retryMessage = entitlementError
    ? 'Nous ne pouvons pas lire l’état de votre accès pour le moment. Réessayez dans quelques instants.'
    : state?.message
  return (
    <AuthLayout title={state?.title ?? 'Vérification de votre paiement'} subtitle={state ? undefined : 'Nous activons votre accès. Cela prend quelques instants.'}>
      {(state || entitlementError) && <AuthNotice tone={entitlementError ? 'warning' : state?.tone ?? 'neutral'}>{retryMessage}</AuthNotice>}
      {stateKey === 'not-found' && <AuthFine>Si vous avez commandé avec un autre compte Atelier, connectez-vous avec celui-ci.</AuthFine>}
      {stateKey === 'pending' && <AuthFine>Vous pouvez quitter cette page et revenir plus tard en vous connectant à votre compte.</AuthFine>}
      {state?.retry || entitlementError ? (
        <SetupClaimForm autoSubmit={autoSubmit} attempt={attempt} />
      ) : stateKey === 'not-found' ? (
        <>
          <form action={signOutForSetupPurchase}>
            <input type="hidden" name="next" value={next} />
            <AuthSubmit variant="secondary">Se connecter avec un autre compte</AuthSubmit>
          </form>
          <AuthLink href="/cle-en-main/commande">Commander Atelier clé en main</AuthLink>
        </>
      ) : stateKey === 'expired' || stateKey === 'payment-failed' ? (
        <AuthLink href="/cle-en-main/commande">Reprendre la commande</AuthLink>
      ) : state || entitlementError ? (
        <AuthLink href="/">Revenir à l’accueil</AuthLink>
      ) : (
        <SetupClaimForm autoSubmit attempt={attempt} />
      )}
    </AuthLayout>
  )
}
