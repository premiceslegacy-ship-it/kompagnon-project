import { describe, expect, it } from 'vitest'
import { calculBulletin, type Bulletin, type Details } from '@/lib/gestion/bulletin'
import type { Pay } from '@/lib/gestion/dossier'
import { copiedPay, mayCarryAmounts } from '@/lib/gestion/reprise-paie'

const newId = '00000000-0000-4000-8000-000000000003'
const pay: Pay = {
  id: '00000000-0000-4000-8000-000000000001', person: 'member:00000000-0000-4000-8000-000000000002',
  name: 'Lou Martin', base: 15167, rate: 1520, overtime: 0, premium: 0, extra: 0, extraPremium: 0,
  bonus: 0, deduction: 0, absence: 0, leave: 0, expenses: 0, advance: 0, notes: '',
}
const details: Details = {
  profile: { contract: 'CDI', time: 'plein', role: 'ouvrier', regime: 'general', fund: 'entreprise', health: 'mutuelle',
    overtimeRule: 'legal', retirement: 't1', minimum: 1200, ordinaryMonth: true },
  employer: 'Atelier exemple', address: '1 rue du Test', siret: '12345678901237', ape: '4399C',
  agreement: 'Convention de la fixture', job: 'Maçonne', classification: 'Niveau II', employeeCode: 'EX-001',
  start: '2027-03-01', end: '2027-03-31', paymentDate: '2027-04-04', bonusLabel: '', deductionLabel: '',
  leaveDates: '', leaveIncluded: 0, expenseLabel: '', earnings: [], adjustments: [], lines: [],
  reliefEmployee: 0, reliefEmployer: 0, netSocial: 180000, taxable: 180000, exempt: 0, pasBase: 180000,
  pasRate: 4700, priorTaxable: 360000, priorExempt: 0, priorPas: 16920, gain: 0,
}
const source: Bulletin = { month: '2027-03', pay, details, totals: calculBulletin(pay, details) }
const target = { ...pay, id: newId }
const month = '2027-04'

it('copie l’identité et le salaire de base sans importer les variables ni les précisions', () => {
  const withVariables = Object.freeze({ ...pay, overtime: 300, premium: 25, extra: 100, extraPremium: 50,
    bonus: 4500, deduction: 2000, absence: 200, leave: 3, expenses: 1200, advance: 5000,
    notes: 'Information réservée au mois source', pasRate: 4700 })
  expect(copiedPay(withVariables, newId)).toStrictEqual({ ...pay, id: newId })
})

describe('Proposition de reprise des cotisations', () => {
  it('s’appuie sur l’identifiant du salarié, pas sur l’orthographe du nom', () => {
    expect(mayCarryAmounts(source, { ...target, name: 'Lou Martin-Durand' }, month)).toBe(true)
    expect(mayCarryAmounts(source, { ...target, person: 'member:00000000-0000-4000-8000-000000000009' }, month, pay.id)).toBe(false)
    expect(mayCarryAmounts(source, { ...target, person: null }, month, pay.id)).toBe(false)
  })

  it('exige la sélection du bulletin exact pour une saisie manuelle et refuse un changement d’identité', () => {
    const manual = { ...source, pay: { ...pay, person: null } }
    const copy = copiedPay(manual.pay, newId)
    expect(copy.person).toBeNull()
    expect(mayCarryAmounts(manual, copy, month, manual.pay.id)).toBe(true)
    expect(mayCarryAmounts(manual, copy, month)).toBe(false)
    expect(mayCarryAmounts(manual, copy, month, newId)).toBe(false)
    expect(mayCarryAmounts(manual, { ...copy, name: 'Autre salariée' }, month, manual.pay.id)).toBe(false)
    expect(mayCarryAmounts(manual, target, month, manual.pay.id)).toBe(false)
  })

  it.each(['2027-02', '2027-03', '2027-05', '2027-13', '2027-4'])('refuse la période %s', invalidMonth => {
    expect(mayCarryAmounts(source, target, invalidMonth)).toBe(false)
  })

  it('ne reprend pas les cotisations de décembre en janvier', () => {
    expect(mayCarryAmounts({ ...source, month: '2027-12' }, target, '2028-01')).toBe(false)
  })

  it.each(['base', 'rate'] as const)('refuse un changement de %s', key => {
    expect(mayCarryAmounts(source, { ...target, [key]: target[key] + 1 }, month)).toBe(false)
  })

  it.each(['overtime', 'premium', 'extra', 'extraPremium', 'bonus', 'deduction', 'absence', 'leave', 'expenses', 'advance'] as const)
    ('écarte la variable %s du mois source comme du mois cible', key => {
      expect(mayCarryAmounts({ ...source, pay: { ...pay, [key]: 1 } }, target, month)).toBe(false)
      expect(mayCarryAmounts(source, { ...target, [key]: 1 }, month)).toBe(false)
    })

  const additions: Record<string, Partial<Details>> = {
    prime: { earnings: [{ label: 'Prime de chantier', cents: 1000 }] },
    ajustement: { adjustments: [{ kind: 'minus', label: 'Retenue hors brut', cents: 1000 }] },
    interruption: { events: { interruption: { start: '2027-03-10', end: '2027-03-12', supplement: 0, payment: 'none', benefits: 0, checked: true } } },
    sortie: { events: { ending: { notice: 0, unusedLeave: 0, severance: 0, outsideGross: 0, checked: true } } },
  }
  it.each(Object.entries(additions))('écarte le bulletin source avec %s', (_label, patch) => {
    expect(mayCarryAmounts({ ...source, details: { ...details, ...patch } }, target, month)).toBe(false)
  })
})
