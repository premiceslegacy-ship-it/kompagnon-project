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
      return { title: 'Sarah indisponible', body: 'Vérifie ton offre ou contacte le support pour activer Sarah dans cet espace.', upgrade: false }
    case 'quota_exceeded':
      return { title: 'Limite du mois atteinte', body: 'Tous les messages de Sarah prévus ce mois-ci ont été utilisés.', upgrade: true }
    case 'openrouter_credits':
      return { title: 'Sarah ne peut pas répondre', body: 'Le crédit du service de Sarah est épuisé. Regarde dans les réglages.', upgrade: false }
    case 'rate_limit':
      return { title: 'Trop de demandes', body: 'Le service est débordé pour le moment. Réessaie dans un instant.', upgrade: false }
    case 'unauthenticated':
      return { title: 'Session expirée', body: 'Copie ta demande, puis recharge la page pour te reconnecter.', upgrade: false }
    case 'permission_denied':
      return { title: 'Accès non autorisé', body: 'Demande au responsable d’Atelier de t’ouvrir l’accès à Sarah.', upgrade: false }
    case 'network':
      return { title: 'Problème réseau', body: 'Vérifie ta connexion puis réessaie.', upgrade: false }
    default:
      return { title: 'Erreur inattendue', body: 'Ta demande n’a pas abouti. Si ça recommence, contacte le support.', upgrade: false }
  }
}
