import type { BusinessActivityId } from '@/lib/catalog-context'
import { normalizeEmail, normalizeSiret, type OrganizationFieldErrors } from '@/lib/validations/organization'

export type OnboardingStep = 0 | 1 | 'join'

export const PRIORITY_FAMILIES: { label: string; description: string; activityIds: BusinessActivityId[] }[] = [
  { label: 'Métallerie, tôlerie, chaudronnerie', description: 'Garde-corps, portails, escaliers, fabrication atelier.', activityIds: ['metallerie', 'tolerie', 'chaudronnerie'] },
  { label: 'Rénovation, entreprise générale', description: "Travaux tous corps d'état et interventions multi-lots.", activityIds: ['renovation'] },
  { label: 'Menuiserie, fermetures, agencement', description: 'Pose, fabrication et finitions bois, alu ou PVC.', activityIds: ['menuiserie'] },
  { label: 'CVC, maintenance technique', description: "Plomberie, sanitaire, chauffage, contrats d'entretien.", activityIds: ['plomberie'] },
  { label: 'Nettoyage', description: 'Entretien régulier, consommables et prestations récurrentes.', activityIds: ['nettoyage_bureaux'] },
]

export const ONBOARDING_ERRORS: Record<string, string> = {
  missing_fields: 'Remplis les champs obligatoires.',
  org_not_found: 'Ton atelier est introuvable. Reconnecte-toi.',
  org_update_failed: 'Ton atelier n’a pas été enregistré. Réessaie.',
  invalid_org_details: 'Corrige les informations de ton entreprise pour continuer.',
  siret_required: 'Ajoute ton SIRET pour activer ton essai gratuit.',
  trial_activation_failed: 'Ton atelier est prêt. Active ton accès pour continuer.',
  kept_quote_invalid: 'Le devis conservé n’a pas pu être vérifié. Réessaie.',
  invalid_code: 'Ce code entreprise n’existe pas. Vérifie-le et réessaie.',
  join_failed: 'La connexion à l’entreprise n’a pas abouti. Réessaie.',
}

const JOIN_ERRORS = new Set(['invalid_code', 'join_failed'])

export function initialStepForError(errorKey: string | null): OnboardingStep {
  if (!errorKey || !(errorKey in ONBOARDING_ERRORS)) return 0
  return JOIN_ERRORS.has(errorKey) ? 'join' : 1
}

export function validateCompany(input: { companyName: string; activity: BusinessActivityId | '' }): OrganizationFieldErrors {
  const errors: OrganizationFieldErrors = {}
  if (!input.companyName.trim()) errors.name = "Le nom de l'entreprise est obligatoire."
  if (!input.activity) errors.name = errors.name ?? 'Choisis ton activité principale.'
  return errors
}

export function validateContact(input: { email: string; siret: string; selfService: boolean }): OrganizationFieldErrors {
  const errors: OrganizationFieldErrors = {}
  const email = normalizeEmail(input.email)
  const siret = normalizeSiret(input.siret)
  if (!input.email.trim()) errors.email = "L'email de contact est obligatoire."
  else if (email.error) errors.email = email.error
  if (input.selfService && !input.siret.trim()) errors.siret = 'Ajoute ton SIRET pour activer ton essai.'
  else if (siret.error) errors.siret = siret.error
  return errors
}

export function hasErrors(errors: OrganizationFieldErrors): boolean {
  return Object.keys(errors).length > 0
}

export const DEFERRED_ORG_FIELDS = {
  phone: '',
  address_line1: '',
  postal_code: '',
  city: '',
  vat_number: '',
  forme_juridique: '',
  capital_social: '',
  rcs: '',
  rcs_ville: '',
  is_vat_subject: 'true',
  default_vat_rate: '20',
  iban: '',
  bic: '',
  bank_name: '',
  payment_terms_days: '30',
  late_penalty_rate: '3',
  court_competent: '',
  logo_url: '',
} as const
