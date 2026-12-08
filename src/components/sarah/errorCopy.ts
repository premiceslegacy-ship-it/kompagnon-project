export type SarahErrorCode =
  | 'module_disabled'
  | 'quota_exceeded'
  | 'openrouter_credits'
  | 'rate_limit'
  | 'server_error'
  | 'unauthenticated'
  | 'permission_denied'
  | 'network'

export type SarahErrorContent = { title: string; body: string; upgrade: boolean }

export function getSarahErrorContent(code: SarahErrorCode): SarahErrorContent {
  switch (code) {
    case 'module_disabled':
      return { title: 'Sarah indisponible', body: 'Vérifiez votre offre ou contactez le support pour activer Sarah dans cet espace.', upgrade: false }
    case 'quota_exceeded':
      return { title: 'Limite du mois atteinte', body: 'Tous les messages de Sarah prévus ce mois-ci ont été utilisés.', upgrade: true }
    case 'openrouter_credits':
      return { title: 'Sarah ne peut pas répondre', body: 'Le crédit du service de Sarah est épuisé. Vérifiez-le dans les réglages.', upgrade: false }
    case 'rate_limit':
      return { title: 'Trop de demandes', body: 'Le service reçoit trop de demandes pour répondre tout de suite.', upgrade: false }
    case 'unauthenticated':
      return { title: 'Session expirée', body: 'Copiez votre demande avant de recharger la page pour vous reconnecter.', upgrade: false }
    case 'permission_denied':
      return { title: 'Accès non autorisé', body: 'Demandez au responsable d’Atelier de vous donner accès à Sarah.', upgrade: false }
    case 'network':
      return { title: 'Problème réseau', body: 'Vérifiez votre connexion puis réessayez.', upgrade: false }
    default:
      return { title: 'Erreur inattendue', body: 'Si le problème persiste, contactez le support.', upgrade: false }
  }
}
