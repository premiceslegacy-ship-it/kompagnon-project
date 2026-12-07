import { describe, expect, it } from 'vitest'
import { getBudgetMargin } from '@/lib/chantier-margin'

describe('marge sur budget et coûts saisis', () => {
  it('signale la dérive de 40 % à 23 % avant toute facture client', () => {
    expect(getBudgetMargin(10000, 6000, 30)).toMatchObject({ marginEur: 4000, marginPct: 0.4, atRisk: false })
    expect(getBudgetMargin(10000, 7700, 30)).toMatchObject({ marginEur: 2300, marginPct: 0.23, atRisk: true })
  })

  it('respecte la cible choisie et ne transforme pas un dépassement en zéro de marge', () => {
    expect(getBudgetMargin(10000, 7700, 20)?.atRisk).toBe(false)
    expect(getBudgetMargin(10000, 10500, 30)).toMatchObject({ marginEur: -500, marginPct: -0.05, atRisk: true })
    expect(getBudgetMargin(10000, 7000, 30)?.atRisk).toBe(false)
  })

  it('compare les centimes et refuse de calculer sans budget exploitable', () => {
    expect(getBudgetMargin(100, 70.001, 30)?.atRisk).toBe(false)
    expect(getBudgetMargin(100, 70.01, 30)?.atRisk).toBe(true)
    expect(getBudgetMargin(0, 200)).toBeNull()
    expect(getBudgetMargin(Number.NaN, 200)).toBeNull()
    expect(getBudgetMargin(100, -1)).toBeNull()
  })
})
