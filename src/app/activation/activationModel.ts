// Activation : textes et règles de présentation (sans React). Les droits d'accès,
// l'essai et le paiement restent décidés côté serveur (page.tsx, actions.ts).

import { ATELIER_PRICING } from '@/lib/pricing'

export type Tier = 'pro' | 'expert'
export const PLAN_ORDER: Tier[] = ['pro', 'expert']

export const ACTIVATION_ERRORS: Record<string, string> = {
  trial_already_used: 'L’essai gratuit a déjà servi pour cet email ou ce SIRET.',
  trial_email_already_used: 'Cet email a déjà eu son essai gratuit.',
  trial_siret_already_used: 'Ce SIRET a déjà un atelier. Demande à la personne qui l’a créé de t’inviter (Réglages, puis Équipe).',
  trial_activation_failed: 'Ton atelier est prêt, mais l’essai ne s’est pas activé. Réessaie.',
  checkout_failed: 'Le paiement ne répond pas pour le moment. Rien n’a été débité.',
  portal_failed: 'La facturation ne répond pas. Réessaie ou écris à contact@orsayn.fr.',
  invalid_tier: 'Cette formule n’est plus proposée. Choisis-en une ci-dessous.',
  checkout_cancelled: 'Paiement annulé. Ton accès n’a pas changé.',
}

export const CHECKOUT_CANCELLED_NOTICE = 'Paiement annulé. Ton accès n’a pas changé.'

export function exportNotice(value: string | undefined): string | null {
  if (!value) return null
  return value === 'failed'
    ? 'L’export n’a pas pu démarrer. Réessaie.'
    : 'Ton export est en préparation. Le lien sécurisé arrive par email.'
}

export type ActivationMood = 'unpaid' | 'trial' | 'ended' | 'choose'

/** Quel écran afficher : régularisation, essai offert, essai terminé, ou simple choix. */
export function activationMood(input: { isUnpaid: boolean; canStartTrial: boolean; hasConsumedTrial: boolean }): ActivationMood {
  if (input.isUnpaid) return 'unpaid'
  if (input.canStartTrial) return 'trial'
  if (input.hasConsumedTrial) return 'ended'
  return 'choose'
}

export function activationHeading(mood: ActivationMood): { title: string; description: string } {
  switch (mood) {
    case 'unpaid':
      return {
        title: 'Régularise ton abonnement',
        description: 'Mets à jour ton moyen de paiement pour rouvrir ton atelier.',
      }
    case 'trial':
      return {
        title: 'Essaie Pro pendant 7 jours',
        description: 'Prépare tes devis avec Sarah, puis décide.',
      }
    case 'ended':
      return {
        title: 'Récupère tes soirées',
        description: 'Ton accès est en pause. Tes clients et tes devis sont toujours là.',
      }
    case 'choose':
      return {
        title: 'Choisis ta formule',
        description: 'Deux formules, selon la place que Sarah prend dans tes journées.',
      }
  }
}

export const PLAN_COPY: Record<Tier, {
  name: string
  price: number
  promise: string
  audience: string
  benefits: string[]
  quotas: string[]
}> = {
  pro: {
    name: 'Pro',
    price: ATELIER_PRICING.pro.amountEur,
    promise: 'Sarah prépare tes devis avec toi.',
    audience: 'Pour l’artisan actif et les petites équipes.',
    benefits: [
      'Sarah retrouve tes clients, tes chantiers et ton planning',
      'Devis préparés depuis ta voix, un texte ou un plan',
      'Tu lui parles à la voix, même en direct au téléphone',
    ],
    quotas: ['120 échanges par mois', '60 analyses de devis par mois', '60 min de voix en direct par mois'],
  },
  expert: {
    name: 'Expert',
    price: ATELIER_PRICING.expert.amountEur,
    promise: 'Sarah sans compteur pour les devis et les relances.',
    audience: 'Pour les équipes qui s’en servent tous les jours.',
    benefits: [
      'Tout Pro, sans compteur à surveiller',
      'Devis, relances et analyses sans quota',
      '5 fois plus de voix en direct qu’en Pro',
    ],
    quotas: ['Échanges et analyses illimités', '300 min de voix en direct par mois', 'Imports de catalogue illimités'],
  },
}

export const SETUP_COPY = {
  name: 'Atelier clé en main',
  headline: 'Un seul paiement, sans abonnement.',
  benefits: [
    'Reprise de tes clients, devis et tarifs',
    '30 jours d’aide, dont 14 en priorité',
  ],
  footnote: 'Tu paies l’IA à part, selon ton utilisation.',
  cta: 'Voir ma commande',
} as const

export const SETUP_COMPARISON_MONTHS = 36

/**
 * L'argument d'amortissement : une mise en place payée une fois contre Expert payé
 * chaque mois. `maxAiPerMonth` est la consommation IA mensuelle sous laquelle la
 * mise en place reste moins chère qu'Expert sur la période.
 */
export function setupComparison(setupAmount: number, monthlyAmount: number, months: number = SETUP_COMPARISON_MONTHS) {
  const monthlyTotal = monthlyAmount * months
  return {
    months,
    monthlyTotal,
    savings: Math.max(0, monthlyTotal - setupAmount),
    /** Part de la mise en place dans le coût d'Expert sur la période, en pourcentage (pour une barre). */
    setupShare: Math.min(100, Math.round((setupAmount / monthlyTotal) * 100)),
    breakEvenMonths: Math.ceil(setupAmount / monthlyAmount),
    maxAiPerMonth: Math.max(0, Math.floor((monthlyTotal - setupAmount) / months)),
  }
}

/** La formule mise en avant : Pro pendant l'essai offert, sinon celle déjà choisie. */
export function featuredTier(trialAvailable: boolean, preferred: Tier): Tier {
  return trialAvailable ? 'pro' : preferred
}

export function planAction(tier: Tier, trialAvailable: boolean): 'trial' | 'checkout' {
  return trialAvailable && tier === 'pro' ? 'trial' : 'checkout'
}

export function planCtaLabel(tier: Tier, trialAvailable: boolean): string {
  if (planAction(tier, trialAvailable) === 'trial') return 'Essayer Pro gratuitement'
  return trialAvailable ? `Choisir ${PLAN_COPY[tier].name}` : `Reprendre avec ${PLAN_COPY[tier].name}`
}

export function planFootnote(tier: Tier, trialAvailable: boolean): string {
  return planAction(tier, trialAvailable) === 'trial'
    ? 'Pro offert 7 jours, aucune carte demandée.'
    : 'Paiement sécurisé, abonnement mensuel.'
}

export function planBadge(tier: Tier, trialAvailable: boolean, preferred: Tier): string | null {
  if (featuredTier(trialAvailable, preferred) !== tier) return null
  return trialAvailable ? '7 jours offerts' : 'Recommandé pour reprendre'
}

export function setupWhatsappUrl(baseUrl: string | undefined, companyName: string): string | null {
  if (!baseUrl?.trim()) return null
  try {
    const url = new URL(baseUrl.trim())
    url.searchParams.set('text', `Bonjour, je souhaite en savoir plus sur l’installation d’Atelier pour ${companyName}.`)
    return url.toString()
  } catch {
    return null
  }
}

export function formatEuros(amount: number): string {
  return `${amount.toLocaleString('fr-FR')} €`
}
