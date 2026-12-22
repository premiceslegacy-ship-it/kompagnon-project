// @atelier-migrated
import { ErrorPage } from '@/components/errors/ErrorPage'
import { AuthNotice } from '@/components/auth/AuthParts'
import RequestAccessForm from './RequestAccessForm'

export default async function RequestAccessPage({
  searchParams: searchParamsPromise,
}: {
  searchParams: Promise<{ error?: string }>
}) {
  const searchParams = await searchParamsPromise
  const expired = searchParams.error === 'invalid_token'
  const renewed = searchParams.error === 'expired_renewed'

  return (
    <ErrorPage
      full
      symbol="chain"
      code="Espace intervenant"
      title={expired ? 'Lien expiré ou invalide' : 'Recevoir mon lien d’accès'}
      description={
        renewed
          ? undefined
          : expired
            ? 'Demande-en un nouveau : saisis ton email, tu le recevras dans quelques instants.'
            : 'Saisis l’adresse email que ton entreprise t’a enregistrée. Tu recevras un lien d’accès personnel valable 7 jours.'
      }
    >
      {renewed && <AuthNotice tone="success">Ton lien avait expiré : un nouveau vient de t’être envoyé par email. Vérifie ta boîte de réception.</AuthNotice>}
      <RequestAccessForm />
    </ErrorPage>
  )
}
