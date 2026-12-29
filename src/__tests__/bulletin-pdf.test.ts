import { PDFPage } from 'pdf-lib'
import { describe, expect, it, vi } from 'vitest'
import type { Bulletin } from '@/lib/gestion/bulletin'
import { renderBulletin } from '@/lib/pdf/documents/bulletin'
import { PAGE } from '@/lib/pdf/engine/theme'

const bulletin: Bulletin = {
  month: '2028-02',
  pay: {
    id: '00000000-0000-4000-8000-000000000001', name: 'Camille Dupont', person: null,
    base: 16000, rate: 1250, overtime: 0, premium: 25, extra: 0, extraPremium: 50,
    bonus: 0, deduction: 0, absence: 0, leave: 0, expenses: 0, advance: 0, notes: '',
  },
  details: {
    profile: { contract: 'CDI', time: 'plein', role: 'ouvrier', regime: 'general', fund: 'entreprise', health: 'mutuelle', overtimeRule: 'legal', retirement: 't1', minimum: 1250, ordinaryMonth: true },
    employer: 'Menuiserie des Alpes', address: '12 rue du Test, Grenoble', siret: '12345678901237', ape: '4399C',
    agreement: 'Bâtiment · ouvriers', job: 'Menuisière', classification: 'Niveau II', employeeCode: 'EX-001',
    start: '2028-02-01', end: '2028-02-29', paymentDate: '2028-03-05',
    bonusLabel: '', deductionLabel: '', leaveDates: '', leaveIncluded: 0, expenseLabel: '',
    lines: [{ code: 'maladie', base: 200000, rate: 0, employee: 0, employer: 6200 }],
    reliefEmployee: 0, reliefEmployer: 0, netSocial: 187211, taxable: 187211, exempt: 0,
    pasBase: 187211, pasRate: 2500, priorTaxable: 0, priorExempt: 0, priorPas: 0, gain: 0,
  },
  totals: {
    gross: 200000, employee: 12789, employer: 6200, optionalEmployee: 0, optionalEmployer: 0,
    beforeTax: 187211, withheld: 4680, net: 182531, cost: 206200, annualTaxable: 187211, annualExempt: 0, annualPas: 4680,
  },
}

// Observe the text laid out with the real embedded fonts; pdf-lib does not extract strings from a saved page.
async function laidOut(input: Bulletin, version: number) {
  const draw = vi.spyOn(PDFPage.prototype, 'drawText')
  try {
    await renderBulletin({ bulletin: input, version })
    return draw.mock.calls.map(([text, options], i) => ({ text, options, page: draw.mock.contexts[i] }))
  } finally {
    draw.mockRestore()
  }
}

describe('PDF : bulletin de paie', () => {
  it('imprime une seule fois les indemnités et une absence neutre sans motif médical', async () => {
    const output = await laidOut({...bulletin,pay:{...bulletin.pay,absence:700,deduction:12300},details:{
      ...bulletin.details, profile:{...bulletin.details.profile,ordinaryMonth:false,contract:'CDD'},
      events:{
        interruption:{start:'2028-02-01',end:'2028-02-02',payment:'subrogation',benefits:3512,supplement:8000,checked:true},
        ending:{premium:{mode:'standard',base:500000},notice:0,unusedLeave:35000,severance:0,outsideGross:0,checked:true},
      },
    }},2)
    const values = output.map(entry=>entry.text)
    expect(values).toContain('Absence du 01/02/2028 au 02/02/2028')
    expect(values.filter(text=>text==='Indemnité de fin de CDD')).toHaveLength(1)
    expect(values[values.indexOf('Indemnité de fin de CDD')+1]).toBe('500,00')
    expect(values[values.indexOf('IJSS subrogées nettes avant impôt')+1]).toBe('+35,12')
    expect(values.join(' ')).not.toMatch(/arrêt maladie|diagnostic/i)
  })
  it('imprime les primes avant le brut et les régularisations signées avant le net archivé', async () => {
    const output = await laidOut({
      ...bulletin,
      details: {
        ...bulletin.details,
        earnings: [{ label: 'Prime de chantier', cents: 3417 }, { label: 'Prime outillage', cents: 2006 }],
        adjustments: [
          { label: 'Remboursement tenues', cents: 1234, kind: 'plus' },
          { label: 'Acompte complémentaire', cents: 4567, kind: 'minus' },
        ],
      },
      totals: { ...bulletin.totals, gross: 205423, beforeTax: 189301, withheld: 5000, net: 184301, cost: 211623 },
    }, 1)
    const text = output.map(entry => entry.text)
    const from = text.indexOf('Salaire de base')
    expect(from).toBeGreaterThan(-1)
    expect(text.slice(from + 4, from + 10)).toEqual([
      'Prime de chantier', '34,17', 'Prime outillage', '20,06', 'Montant brut', '2 054,23',
    ])
    const adjustments = text.indexOf('Remboursement tenues')
    expect(adjustments).toBeGreaterThan(text.indexOf('Remboursements et déductions diverses'))
    expect(text.slice(adjustments, adjustments + 6)).toEqual([
      'Remboursement tenues', '+12,34', 'Acompte complémentaire', '-45,67', 'Net à payer avant impôt sur le revenu', '1 893,01 €',
    ])
    const net = text.indexOf('Montant net à payer au salarié')
    expect(net).toBeGreaterThan(adjustments)
    expect(text[net + 1]).toBe('1 843,01 €')
    expect(text.filter(value => value === '1 843,01 €')).toHaveLength(1)
    expect(text).toContain('Original · Version 1')
    expect(text.filter(value => value === bulletin.details.employer)).toHaveLength(1)
    expect(text).toContain('Conservez ce bulletin de paie sans limitation de durée.')
  })

  it('conserve chaque ligne longue entière sous sa légende, avec les montants dans les marges', async () => {
    const earnings = Array.from({ length: 16 }, (_, i) => ({
      label: `Prime ${i + 1} ${'W'.repeat(100)} Fin${i + 1}`,
      cents: 123_456_789 + i,
    }))
    const gross = 200000 + earnings.reduce((sum, item) => sum + item.cents, 0)
    const output = await laidOut({
      ...bulletin,
      pay: { ...bulletin.pay, name: 'W'.repeat(120) },
      details: { ...bulletin.details, employer: 'W'.repeat(120), address: 'W'.repeat(350), earnings },
      totals: { ...bulletin.totals, gross, net: gross - 17469 },
    }, 2)
    expect(new Set(output.map(entry => entry.page)).size).toBeGreaterThan(1)
    const net = output.find(entry=>entry.text==='Montant net à payer au salarié')
    expect(net).toBeDefined()
    for (const label of ['Net à payer avant impôt sur le revenu','Montant net imposable','Impôt sur le revenu prélevé à la source','Total versé par l’employeur']) {
      expect(output.find(entry=>entry.text===label)?.page).toBe(net?.page)
    }
    expect(output.some(entry => entry.text === 'Rectificatif · Version 2')).toBe(true)
    for (let i = 0; i < earnings.length; i++) {
      const start = output.findIndex(entry => entry.text === `Prime ${i + 1}`)
      expect(start).toBeGreaterThan(-1)
      const end = output.findIndex(entry => entry.text.endsWith(`Fin${i + 1}`))
      expect(end).toBeGreaterThan(start)
      expect(output[end].page).toBe(output[start].page)
      expect(output.slice(0, start).some(entry => (
        entry.page === output[start].page && entry.text === 'Rémunération en euros'
      ))).toBe(true)
    }
    expect(output.some(entry => entry.text === '1 234 567,89')).toBe(true)
    for (const { text, options } of output) {
      const { x, y, font, size } = options!
      expect(x!).toBeGreaterThanOrEqual(PAGE.margin - 0.01)
      expect(x! + font!.widthOfTextAtSize(text, size!)).toBeLessThanOrEqual(PAGE.width - PAGE.margin + 0.01)
      if (!text.startsWith('Conservez ce bulletin') && !text.startsWith('Bulletin de paie : www.')) {
        expect(y!).toBeGreaterThanOrEqual(PAGE.footerHeight)
      }
    }
  })
})
