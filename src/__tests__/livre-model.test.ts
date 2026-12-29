import { describe, expect, it } from 'vitest'
import type { InvoiceForExport } from '@/lib/data/queries/invoices'
import { calculerLivre, genererCsvLivre, periodeLivre } from '@/lib/gestion/livre-model'

const mois = '2024-02'
const base: InvoiceForExport = {
  id: 'facture', number: 'FAC-1', invoice_type: 'standard', credit_note_for: null,
  vat_breakdown: null, applied_acompte_ht: null, issue_date: '2024-01-20', paid_at: null,
  total_ht: 100, total_tva: 20, total_ttc: 120, total_paid: 0, credited_ttc: 0,
  status: 'partial', chantier_id: null, is_vat_subject: true, is_reverse_charge: false,
  tva_sur_debits: false, business_profile: 'btp', seller_siren: '123456789', seller_vat_number: null,
  client: null, items: [{ unit_price: 100, quantity: 1, vat_rate: 20 }], pa_message_id: null, chantier_title: null,
}
const vide = { factures: [], encaissements: [], avoirs: [], originesAvoirs: new Map(), achats: [], alertes: [] }

function paiement(id: string, invoice: InvoiceForExport, amount: number, prior_paid_amount: number, devise = 'EUR') {
  return { id, invoice, amount, prior_paid_amount, payment_date: '2024-02-14', reference: 'Règlement chantier', mode: 'virement', devise }
}

it('se borne au mois civil demandé et refuse les entrées hors contrat', () => {
  expect(periodeLivre(mois)).toEqual({ debut: '2024-02-01', fin: '2024-02-29' })
  expect(periodeLivre('2025-12').fin).toBe('2025-12-31')
  expect(periodeLivre('0099-02').fin).toBe('0099-02-28')
  for (const invalide of ['2024-2', '2024-02\n', '2024-00', '2024-13', '0000-02', '2024-02-01']) {
    expect(() => periodeLivre(invalide)).toThrow(RangeError)
  }
})

describe('TVA collectée indicative', () => {
  it('impute le reliquat des encaissements au bon mois et conserve les centimes par taux', () => {
    const mixte = {
      ...base, total_ht: 200, total_tva: 25.5, total_ttc: 225.5,
      vat_breakdown: [{ rate: 20, taxable_basis: 100, tax_amount: 20 }, { rate: 5.5, taxable_basis: 100, tax_amount: 5.5 }],
      items: [...base.items, { unit_price: 100, quantity: 1, vat_rate: 5.5 }],
    }
    const recettes = [paiement('p1', mixte, 60, 75.17), paiement('p2', mixte, 90.33, 135.17)]
    const livre = calculerLivre(mois, { ...vide, encaissements: recettes })
    expect(livre.encaissements?.map(r => [r.id, r.date, r.numeroFacture, r.montantTtc, r.mode])).toEqual([
      ['p1', '2024-02-14', 'FAC-1', 60, 'virement'], ['p2', '2024-02-14', 'FAC-1', 90.33, 'virement'],
    ])
    expect(livre.totalEncaissementsTtc).toBe(150.33)
    expect(livre.tvaCollectee).toEqual({ total: 17, parTaux: [
      { taux: 20, baseHt: 66.67, montantTva: 13.33 }, { taux: 5.5, baseHt: 66.67, montantTva: 3.67 },
    ] })
  })

  it('compte les débits à l’émission une fois, sans recalcul sur paiement ni TVA sur franchise et autoliquidation', () => {
    const debit = { ...base, id: 'debit', issue_date: '2024-02-03', tva_sur_debits: true }
    const franchise = { ...base, id: 'franchise', is_vat_subject: false, total_ttc: 100, total_tva: 0 }
    const autoliquidation = { ...franchise, id: 'autoliquidation', is_vat_subject: true, is_reverse_charge: true }
    const livre = calculerLivre(mois, {
      ...vide, factures: [debit, franchise, autoliquidation].map(facture => ({ facture, devise: 'EUR' })),
      encaissements: [paiement('d', debit, 80, 0), paiement('f', franchise, 100, 0), paiement('a', autoliquidation, 100, 0)],
    })
    expect(livre.tvaCollectee).toEqual({ total: 20, parTaux: [{ taux: 20, baseHt: 100, montantTva: 20 }] })
    expect(livre.encaissements?.map(ligne => ligne.regimeTva)).toEqual(['debits', 'franchise', 'autoliquidation'])
    expect(livre.totalEncaissementsTtc).toBe(280)
  })

  it('neutralise seulement la part encaissée de l’avoir en utilisant le régime de la facture d’origine', () => {
    const avoir = { ...base, id: 'avoir', number: 'AV-1', invoice_type: 'avoir', credit_note_for: base.id, issue_date: '2024-02-09', tva_sur_debits: true }
    const livre = calculerLivre(mois, {
      ...vide, avoirs: [{ facture: avoir, devise: 'EUR' }],
      originesAvoirs: new Map([[avoir.id, { facture: base, encaisseAvantAvoir: 60 }]]),
    })
    expect(livre.tvaCollectee).toEqual({ total: -10, parTaux: [{ taux: 20, baseHt: -50, montantTva: -10 }] })
    expect(livre.avoirs?.[0]).toMatchObject({ date: '2024-02-09', factureOrigine: 'FAC-1', montantTtc: -120, regimeTva: 'encaissements' })
    expect(livre.totalEncaissementsTtc).toBe(0)
  })

  it('décompte un avoir partiel sur débits mais ne devine pas sa ventilation sur des encaissements incomplets', () => {
    const avoir = { ...base, id: 'partiel', number: 'AV-2', invoice_type: 'avoir', issue_date: '2024-02-07', total_ht: 40, total_tva: 8, total_ttc: 48, items: [{ ...base.items[0], unit_price: 40 }] }
    const sources = { ...vide, avoirs: [{ facture: avoir, devise: 'EUR' }] }
    const originesAvoirs = new Map([[avoir.id, { facture: base, encaisseAvantAvoir: 60 }]])
    const incertain = calculerLivre(mois, { ...sources, originesAvoirs })
    expect(incertain.tvaCollectee).toBeNull()
    expect(incertain.alertes[0].message).toContain('avoir partiel')
    expect(incertain.avoirs?.[0].montantTtc).toBe(-48)
    const certain = calculerLivre(mois, { ...sources, originesAvoirs: new Map([[avoir.id, { facture: { ...base, tva_sur_debits: true }, encaisseAvantAvoir: 0 }]]) })
    expect(certain.tvaCollectee).toEqual({ total: -8, parTaux: [{ taux: 20, baseHt: -40, montantTva: -8 }] })
  })

  it('distingue un registre indisponible d’un mois vide et garde une devise étrangère par ligne', () => {
    const manquant = calculerLivre(mois, { ...vide, encaissements: null })
    expect(manquant.totalEncaissementsTtc).toBeNull()
    expect(manquant.tvaCollectee).toBeNull()
    expect(calculerLivre(mois, vide).tvaCollectee).toEqual({ total: 0, parTaux: [] })
    const autreDevise = calculerLivre(mois, { ...vide, encaissements: [paiement('d', base, 120, 0, 'CHF')] })
    expect(autreDevise.encaissements?.[0]).toMatchObject({ devise: 'CHF', montantTtc: 120 })
    expect(autreDevise.totalEncaissementsTtc).toBeNull()
    expect(autreDevise.tvaCollectee).toBeNull()
  })
})

it('exporte les chiffres et les indisponibilités sans produire de cellule formule', () => {
  const livre = calculerLivre(mois, {
    ...vide, factures: null,
    encaissements: [{ ...paiement('p', { ...base, chantier_title: '\t=1+1;"test"\r\nSuite' }, 12.34, 0), reference: '\u200b＠Finances' }],
    achats: [{ id: 'x', date: '2024-02-05', source: 'depense_chantier', libelle: '+danger', fournisseur: null, chantier: null, montantHt: 1.01, montantTtc: null, justificatif: 'manquant' }],
  })
  const csv = genererCsvLivre(livre)
  expect(csv.startsWith('\uFEFFRubrique;Date;Pièce;')).toBe(true)
  expect(csv).toContain('Encaissement;14/02/2024;FAC-1;;"\' =1+1;""test"" Suite";\'\u200b＠Finances;virement;Encaissements;;;12,34;;EUR;')
  expect(csv).toContain('Dépense de chantier;05/02/2024;\'+danger;;;;;;;1,01;;;;Manquant')
  expect(csv).toContain('Total TVA collectée indicative;;;;;;;;;;;;;Indisponible')
  expect(csv).toContain('aucune TVA sur achats déduite')
  expect(livre.justificatifsManquants?.map(achat => achat.id)).toEqual(['x'])
})
