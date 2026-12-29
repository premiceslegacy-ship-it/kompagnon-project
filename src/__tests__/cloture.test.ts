import { describe, expect, it } from 'vitest'
import { achatACompleter, controlerCloture, etatEcheance, genererCsvCloture, statutRecoupement } from '@/lib/gestion/cloture'
import { emptyDraft, type Expense, type Pay } from '@/lib/gestion/dossier'
import { calculerLivre, type AchatLivre } from '@/lib/gestion/livre-model'

const mois = '2024-02'
const aujourdhui = '2024-03-01'
const vide = { factures: [], encaissements: [], avoirs: [], originesAvoirs: new Map(), achats: [], alertes: [] }

function facture(id: string, champs: Partial<AchatLivre> = {}): AchatLivre {
  return { id, date: '2024-02-29', libelle: `FAC-${id}`, fournisseur: 'Fournisseur', chantier: null,
    source: 'facture_fournisseur', justificatif: 'present', montantHt: 10, montantTtc: 12, ...champs }
}

function avance(id: string, champs: Partial<Expense> = {}): Expense {
  return { id, date: '2024-02-29', payer: 'Camille', label: 'Quincaillerie', receipt: true, reimbursed: false, cents: 1200, ...champs }
}

function csvTest(contenu: string, rubrique: string, etat: string) {
  return contenu.split('\r\n').find(ligne => ligne.startsWith(`${rubrique};${etat};`))?.split(';')
}

function controleAvec(achats: AchatLivre[], expenses: Expense[]) {
  return controlerCloture(calculerLivre(mois, { ...vide, achats }), { ...emptyDraft(), expenses }, aujourdhui)
}

describe('contrôle de clôture', () => {
  it('ne transforme pas un livre ou un dossier indisponible en mois vide', () => {
    const indisponible = controlerCloture(calculerLivre(mois, { ...vide, achats: null, encaissements: null }), null, aujourdhui)
    expect(indisponible).toMatchObject({ achats: null, avances: null, echeances: null, recoupements: null })
    expect(indisponible.sourcesIndisponibles).toEqual(['Achats et dépenses', 'Règlements clients', 'TVA indicative'])
    const csvAbsent = genererCsvCloture(indisponible, 'Atelier Test')
    expect(csvTest(csvAbsent, 'Frais avancés', 'Indisponibles')?.slice(8, 10)).toEqual(['', ''])
    expect(csvTest(csvAbsent, 'Avances et factures', 'Contrôle indisponible')?.[9]).toBe('')

    const connu = controleAvec([], [])
    expect(connu.sourcesIndisponibles).toEqual([])
    expect(connu.recoupements).toEqual([])
    const csvVide = genererCsvCloture(connu, 'Atelier Test')
    expect(csvTest(csvVide, 'Achats du livre', 'Lus')?.[9]).toBe('0')
    expect(csvTest(csvVide, 'Frais avancés', 'À rembourser')?.slice(8, 11)).toEqual(['0,00', '0', 'EUR'])
    expect(csvTest(csvVide, 'Échéances saisies', 'À traiter')?.[9]).toBe('0')
  })

  it('sépare les pièces absentes, les pièces douteuses et le TTC non disponible par nature', () => {
    const manque = facture('sans-piece', { justificatif: 'manquant', montantHt: 0, montantTtc: 0 })
    const doute = facture('non-verifiee', { justificatif: 'a_verifier', montantHt: null, montantTtc: null })
    const chantier = facture('chantier', { source: 'depense_chantier', montantHt: 12, montantTtc: null })
    const sansHT = facture('sans-ht', { source: 'depense_chantier', montantHt: null, montantTtc: null })
    const controle = controleAvec([manque, doute, chantier, sansHT], [])
    expect(controle.achats).toMatchObject({ nombre: 4, points: [manque, doute, sansHT], piecesManquantes: 1, piecesAVerifier: 1, montantsManquants: 2 })
    expect(achatACompleter(manque)).toBe('Pièce manquante')
    expect(achatACompleter(doute)).toBe('Pièce à vérifier · Montant non vérifié')
    const csv = genererCsvCloture(controle, '')
    expect(csvTest(csv, 'Facture fournisseur', 'Pièce manquante')?.slice(7, 9)).toEqual(['0,00', '0,00'])
    expect(csvTest(csv, 'Facture fournisseur', 'Pièce à vérifier · Montant non vérifié')?.slice(7, 9)).toEqual(['', ''])
    expect(csv).not.toContain('FAC-chantier')
  })

  it('compte seulement les avances ouvertes au centime et garde les pièces des avances remboursées à traiter', () => {
    const regleeSansPiece = avance('reglee', { reimbursed: true, receipt: false })
    const reste1 = avance('petit', { cents: 1 })
    const reste2 = avance('autre', { cents: 29, receipt: false })
    const regleeAvecPiece = avance('close', { reimbursed: true })
    const controle = controleAvec([], [regleeSansPiece, reste1, reste2, regleeAvecPiece])
    expect(controle.avances).toEqual({ nombre: 4, centimesARembourser: 30, aRembourser: 2, sansPiece: 2, points: [regleeSansPiece, reste1, reste2] })
    expect(csvTest(genererCsvCloture(controle, ''), 'Frais à traiter', 'Remboursée · Pièce non signalée')?.slice(5, 11))
      .toEqual(['reglee', '', '', '12,00', '', 'EUR'])
  })

  it('classe au jour de contrôle, avec les dates hors du mois saisies dans le dossier', () => {
    const tasks = [
      { id: 'suivante', label: 'Suivante', due: '2024-03-12', done: false },
      { id: 'aujourdhui', label: 'Jour même', due: aujourdhui, done: false },
      { id: 'terminee', label: 'Terminée', due: '2024-02-01', done: true },
      { id: 'en-retard', label: 'Antérieure', due: '2024-02-29', done: false },
    ]
    const { echeances } = controlerCloture(calculerLivre(mois, vide), { ...emptyDraft(), tasks }, aujourdhui)
    expect(echeances).toEqual({ ouvertes: [tasks[3], tasks[1], tasks[0]], enRetard: 1, ceJour: 1, terminees: 1 })
    expect(echeances?.ouvertes.map(task => etatEcheance(task, aujourdhui))).toEqual(['En retard', 'Aujourd’hui', 'À venir'])
    expect(tasks[0].id).toBe('suivante')
  })

  it('rapproche seulement date et TTC au centime et conserve tous les candidats ambigus, même remboursés', () => {
    const a = facture('a', { montantTtc: 0.29 })
    const b = facture('b', { montantTtc: 0.29 })
    const avanceA = avance('a', { cents: 29 })
    const avanceB = avance('b', { cents: 29, reimbursed: true })
    const controle = controleAvec([a, b,
      facture('seulement-ht', { montantHt: 0.29, montantTtc: null, source: 'depense_chantier' }),
      facture('autre-jour', { montantTtc: 0.29, date: '2024-02-28' }),
      facture('autre-ttc', { montantTtc: 0.28 }),
    ], [avanceA, avanceB])
    expect(controle.recoupements).toEqual([{ date: '2024-02-29', cents: 29, avances: [avanceA, avanceB], achats: [a, b] }])
    expect(controle.recoupements?.map(statutRecoupement)).toEqual(['Plusieurs candidats'])
    expect(controleAvec([a], [avanceA]).recoupements?.map(statutRecoupement)).toEqual(['À confirmer'])
    expect(controle.avances?.centimesARembourser).toBe(29)
    const csv = genererCsvCloture(controle, 'Atelier Test')
    const candidats = csv.split('\r\n').filter(ligne => /^(Facture|Avance) candidate;/.test(ligne))
    expect(candidats.map(ligne => ligne.split(';').slice(5, 7))).toEqual([
      ['a', 'Recoupement 1'], ['b', 'Recoupement 1'], ['a', 'Recoupement 1'], ['b', 'Recoupement 1'],
    ])
  })

  it('repère une référence répétée par fournisseur sans fusionner les lignes ni ignorer les zéros initiaux', () => {
    const a = facture('a', { libelle: ' 001 ', fournisseur: 'OUTILS' })
    const b = facture('b', { libelle: '001', fournisseur: ' outils ', date: '2024-02-01' })
    const controle = controleAvec([a, b,
      facture('autre-fournisseur', { libelle: '001', fournisseur: 'Ailleurs' }),
      facture('autre-reference', { libelle: '1', fournisseur: 'OUTILS' }),
      facture('sans-fournisseur-a', { libelle: '001', fournisseur: null }),
      facture('sans-fournisseur-b', { libelle: '001', fournisseur: null }),
    ], [])
    expect(controle.achats?.referencesRepetees).toEqual([[a, b]])
    expect(controle.achats?.nombre).toBe(6)
  })
})

it('produit un dossier filtrable, neutralise le texte comme formule et exclut la paie même avec l’option nominative', () => {
  const marqueurPaie = 'CONFIDENTIEL_VARIABLE_PAIE'
  const pay: Pay = { id: marqueurPaie, person: null, name: marqueurPaie, notes: marqueurPaie, base: 0, rate: 1, overtime: 0,
    premium: 0, extra: 0, extraPremium: 0, bonus: 0, deduction: 0, absence: 0, leave: 0, expenses: 0, advance: 98765 }
  const conforme = facture('ok', { montantHt: 20, montantTtc: 24 })
  const aVoir = facture('revoir', { libelle: '\t\u200b＠1;"test"\r\nSuite', montantHt: -8.75, montantTtc: -10.5, justificatif: 'manquant' })
  const ledger = calculerLivre(mois, { ...vide, achats: [conforme, aVoir], alertes: [{ source: 'achats', message: '\u2060+1' }] })
  const controle = controlerCloture(ledger, { pay: [pay], expenses: [avance('avance', { label: '=1+2', payer: 'NOM_AUTEUR' })],
    tasks: [{ id: 'tache', label: 'LIBELLE_ECHEANCE', due: aujourdhui, done: false }] }, aujourdhui)
  const csv = genererCsvCloture(controle, ' +2;"Atelier"\r\nTest ')
  expect(csv).toMatch(/^\uFEFFRubrique;État;Date;/)
  expect(csv).toContain(`"'+2;""Atelier"" Test"`)
  expect(csv).toContain(`"' \u200b＠1;""test"" Suite";Fournisseur;revoir;;-8,75;-10,50`)
  expect(csv).toContain(`'\u2060+1`)
  expect(csv.match(/FAC-ok|Encaissement;|Ventilation TVA|NOM_AUTEUR|LIBELLE_ECHEANCE|=1\+2|CONFIDENTIEL_VARIABLE_PAIE|987,65/)?.[0]).toBeUndefined()
  expect(csvTest(csv, 'Échéance', 'Aujourd’hui')?.slice(2, 6)).toEqual([aujourdhui, '', '', 'tache'])
  const avecSaisies = genererCsvCloture(controle, 'Atelier', true)
  expect(avecSaisies).toContain(";'=1+2;NOM_AUTEUR;avance;")
  expect(avecSaisies).toContain(';LIBELLE_ECHEANCE;;tache;')
  expect(avecSaisies).not.toMatch(/CONFIDENTIEL_VARIABLE_PAIE|987,65/)
})
