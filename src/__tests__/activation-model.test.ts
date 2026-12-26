import { describe, expect, it } from 'vitest'
import {
  activationHeading,
  activationMood,
  exportNotice,
  featuredTier,
  planAction,
  planBadge,
  planCtaLabel,
  planFootnote,
  setupComparison,
  setupWhatsappUrl,
  PLAN_COPY,
} from '@/app/activation/activationModel'

describe('activationModel', () => {
  it("choisit l'ambiance de l'écran selon l'état de l'abonnement", () => {
    expect(activationMood({ isUnpaid: true, canStartTrial: false, hasConsumedTrial: true })).toBe('unpaid')
    expect(activationMood({ isUnpaid: false, canStartTrial: true, hasConsumedTrial: false })).toBe('trial')
    expect(activationMood({ isUnpaid: false, canStartTrial: false, hasConsumedTrial: true })).toBe('ended')
    expect(activationMood({ isUnpaid: false, canStartTrial: false, hasConsumedTrial: false })).toBe('choose')
  })

  it('explique la situation et la décision à prendre à chaque étape', () => {
    expect(activationHeading('trial').title).toContain('7 jours')
    expect(activationHeading('ended').description).toContain('en pause')
    expect(activationHeading('unpaid').description).toContain('moyen de paiement')
    expect(activationHeading('choose').description).toContain('dictées')
  })

  it("met Pro en avant pendant l'essai, sinon la formule déjà choisie", () => {
    expect(featuredTier(true, 'expert')).toBe('pro')
    expect(featuredTier(false, 'expert')).toBe('expert')
    expect(planBadge('pro', true, 'expert')).toBe('7 jours offerts')
    expect(planBadge('expert', true, 'expert')).toBeNull()
    expect(planBadge('expert', false, 'expert')).toBe('Recommandé pour reprendre')
  })

  it("lance l'essai seulement depuis Pro et seulement s'il est offert", () => {
    expect(planAction('pro', true)).toBe('trial')
    expect(planAction('expert', true)).toBe('checkout')
    expect(planAction('pro', false)).toBe('checkout')
    expect(planCtaLabel('pro', true)).toBe('Essayer Pro gratuitement')
    expect(planCtaLabel('expert', true)).toBe('Choisir Expert')
    expect(planCtaLabel('pro', false)).toBe('Reprendre avec Pro')
    expect(planFootnote('pro', true)).toContain('aucune carte')
    expect(planFootnote('expert', true)).toContain('Paiement sécurisé')
  })

  it("chiffre l'amortissement de la mise en place face à Expert", () => {
    const c = setupComparison(3000, 169)
    expect(c.monthlyTotal).toBe(6084)
    expect(c.breakEvenMonths).toBe(18)
    expect(c.savings).toBe(3084)
    expect(c.setupShare).toBe(49)
    // (6084 - 3000) / 36 = 85,67 : sous 85 € d'IA par mois, la mise en place reste gagnante.
    expect(c.maxAiPerMonth).toBe(85)
    expect(setupComparison(3000, 69).breakEvenMonths).toBe(44)
    expect(setupComparison(3000, 69, 12).maxAiPerMonth).toBe(0)
  })

  it('reprend les prix du catalogue', () => {
    expect(PLAN_COPY.pro.price).toBe(69)
    expect(PLAN_COPY.expert.price).toBe(169)
  })

  it('distingue la dictée des échanges et des analyses avant activation', () => {
    expect(PLAN_COPY.pro.quotas).toContain('120 dictées par mois')
    expect(PLAN_COPY.expert.quotas).toContain('Dictées illimitées')
  })

  it("annonce l'export demandé", () => {
    expect(exportNotice(undefined)).toBeNull()
    expect(exportNotice('failed')).toContain('pas pu')
    expect(exportNotice('started')).toContain('préparation')
  })

  it('prépare le lien WhatsApp seulement si son adresse est valide', () => {
    expect(setupWhatsappUrl(undefined, 'Dupont')).toBeNull()
    expect(setupWhatsappUrl('pas une url', 'Dupont')).toBeNull()
    const url = setupWhatsappUrl('https://wa.me/33600000000', 'Dupont')
    expect(url).toContain('text=')
    expect(decodeURIComponent(url ?? '')).toContain('Dupont')
  })
})
