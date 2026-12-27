import { redirect } from 'next/navigation'
import { AuthLayout } from '@/components/auth/AuthLayout'
import { AuthLink, AuthNotice, AuthSubmit } from '@/components/auth/AuthParts'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { lookupSingleVerifiedSetupOwner } from '@/lib/setup-purchase'
import { SetupClaimForm } from './SetupClaimForm'
import { signOutForSetupPurchase } from './actions'
import { stripeSessionId } from '@/lib/stripe-elements'

const ACCESS_STATES: Record<string, { title: string; message: string; tone: 'neutral' | 'warning' | 'error'; retry: boolean }> = {
  pending: { title: 'Paiement en attente', message: 'Vous pouvez fermer cette page. Votre espace s’ouvrira dès confirmation.', tone: 'neutral', retry: true },
  activating: { title: 'Activation en cours', message: 'Nous vérifions l’accès à votre espace. N’effectuez pas un autre paiement.', tone: 'neutral', retry: true },
  expired: { title: 'Session expirée', message: 'Reprenez votre commande pour ouvrir un nouveau paiement.', tone: 'warning', retry: false },
  incomplete: { title: 'Paiement interrompu', message: 'La confirmation du paiement n’a pas abouti. Vous pouvez reprendre la commande.', tone: 'warning', retry: false },
  'payment-failed': { title: 'Paiement non abouti', message: 'Réessayez avec un autre moyen de paiement.', tone: 'warning', retry: false },
  'not-found': { title: 'Aucun achat trouvé', message: 'Connectez-vous avec l’email utilisé pour la commande.', tone: 'warning', retry: false },
  'temporary-error': { title: 'Vérification indisponible', message: 'Réessayez dans un instant.', tone: 'warning', retry: true },
  review: { title: 'Commande à vérifier', message: 'Contactez-nous avant de payer à nouveau.', tone: 'warning', retry: false },
  'rate-limited': { title: 'Un instant', message: 'Réessayez dans quelques minutes.', tone: 'warning', retry: true },
}

export default async function SetupAccessPage({
  searchParams,
}: {
  searchParams: Promise<{ state?: string; attempt?: string; session_id?: string }>
}) {
  const params = await searchParams
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login?next=%2Fcle-en-main%2Facces&source=atelier-setup')

  const next = '/cle-en-main/acces'
  if (!user.email || !user.email_confirmed_at) {
    return (
      <AuthLayout title="Confirmez votre email" subtitle="Ouvrez le lien reçu pour retrouver votre achat.">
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
        ? 'Ce compte gère plusieurs espaces. Contactez-nous pour choisir le bon.'
        : 'Connectez-vous avec le compte propriétaire de cet espace.'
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

  const id = stripeSessionId.safeParse(params.session_id)
  const stateKey = params.session_id !== undefined && !id.success ? 'review' : params.state ?? ''
  const sessionId = id.success ? id.data : undefined
  const state = Object.hasOwn(ACCESS_STATES, stateKey) ? ACCESS_STATES[stateKey] : undefined
  const parsedAttempt = params.attempt && /^[0-2]$/.test(params.attempt) ? Number(params.attempt) : 0
  const attempt = stateKey === 'activating' && params.attempt !== undefined && !/^[0-2]$/.test(params.attempt) ? 2 : parsedAttempt
  const autoSubmit = !state || (stateKey === 'activating' && attempt < 2)
  const retryMessage = entitlementError
    ? 'Impossible de vérifier votre accès. Réessayez dans un instant.'
    : state?.message
  return (
    <AuthLayout title={entitlementError ? 'Accès à vérifier' : state?.title ?? 'Vérification du paiement'}>
      {(state || entitlementError) && <AuthNotice tone={entitlementError ? 'warning' : state?.tone ?? 'neutral'}>{retryMessage}</AuthNotice>}
      {state?.retry || entitlementError ? (
        <SetupClaimForm autoSubmit={autoSubmit} attempt={attempt} sessionId={sessionId} />
      ) : stateKey === 'not-found' ? (
        <>
          <form action={signOutForSetupPurchase}>
            <input type="hidden" name="next" value={next} />
            <AuthSubmit variant="secondary">Se connecter avec un autre compte</AuthSubmit>
          </form>
          <AuthLink href="/cle-en-main/commande">Commander Atelier clé en main</AuthLink>
        </>
      ) : stateKey === 'expired' || stateKey === 'payment-failed' || stateKey === 'incomplete' ? (
        <AuthLink href="/cle-en-main/commande">Reprendre la commande</AuthLink>
      ) : state || entitlementError ? (
        <AuthLink href="/">Revenir à l’accueil</AuthLink>
      ) : (
        <SetupClaimForm autoSubmit attempt={attempt} sessionId={sessionId} />
      )}
    </AuthLayout>
  )
}
