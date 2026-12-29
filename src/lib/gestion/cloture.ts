import { fmtAmount } from '@/lib/exports/vat-rules'
import type { Draft, Expense, Task } from './dossier'
import type { AchatLivre, AlerteLivre, Livre } from './livre-model'

const ETAT_PIECE = {
  present: 'Pièce rattachée', manquant: 'Pièce manquante', a_verifier: 'Pièce à vérifier',
} satisfies Record<AchatLivre['justificatif'], string>

const SOURCE_LIVRE = {
  factures: 'Factures émises', encaissements: 'Règlements clients', avoirs: 'Avoirs',
  achats: 'Factures fournisseur', depenses: 'Dépenses de chantier', tva: 'TVA indicative',
} satisfies Record<AlerteLivre['source'], string>

const BANQUE = 'Rapprocher les règlements du livre avec le relevé bancaire.'

type ControleAchats = {
  nombre: number; points: AchatLivre[]; piecesManquantes: number; piecesAVerifier: number;
  montantsManquants: number; referencesRepetees: AchatLivre[][];
}
type ControleAvances = {
  nombre: number; centimesARembourser: number; aRembourser: number; sansPiece: number; points: Expense[];
}
type ControleEcheances = { ouvertes: Task[]; terminees: number; enRetard: number; ceJour: number }
type Recoupement = { date: string; cents: number; avances: Expense[]; achats: AchatLivre[] }

export type ClotureMensuelle = {
  debut: string; fin: string; aujourdhui: string;
  achats: ControleAchats | null; avances: ControleAvances | null; echeances: ControleEcheances | null;
  recoupements: Recoupement[] | null; sourcesIndisponibles: string[];
  alertes: { source: string; message: string }[];
}

function montantManquant(achat: AchatLivre): boolean {
  return achat.montantHt === null || (achat.source === 'facture_fournisseur' && achat.montantTtc === null)
}

export function achatACompleter(achat: AchatLivre): string {
  return [
    achat.justificatif !== 'present' && ETAT_PIECE[achat.justificatif],
    montantManquant(achat) && 'Montant non vérifié',
  ].filter(Boolean).join(' · ')
}

function controleAchats(achats: AchatLivre[]): ControleAchats {
  const points: AchatLivre[] = []
  let piecesManquantes = 0
  let piecesAVerifier = 0
  let montantsManquants = 0
  const parFacture = new Map<string, AchatLivre[]>()
  for (const achat of achats) {
    if (achat.justificatif === 'manquant') piecesManquantes++
    if (achat.justificatif === 'a_verifier') piecesAVerifier++
    const sansMontant = montantManquant(achat)
    if (sansMontant) montantsManquants++
    if (sansMontant || achat.justificatif !== 'present') points.push(achat)
    if (achat.source !== 'facture_fournisseur') continue
    const fournisseur = achat.fournisseur?.trim().toLocaleLowerCase('fr-FR')
    const reference = achat.libelle.trim().toLocaleLowerCase('fr-FR')
    if (!fournisseur || !reference) continue
    const cle = JSON.stringify([fournisseur, reference])
    const lignes = parFacture.get(cle)
    if (lignes) lignes.push(achat)
    else parFacture.set(cle, [achat])
  }
  return {
    nombre: achats.length, points, piecesManquantes, piecesAVerifier, montantsManquants,
    referencesRepetees: [...parFacture.values()].filter(lignes => lignes.length > 1),
  }
}

function controleAvances(expenses: Expense[]): ControleAvances {
  let centimesARembourser = 0
  let aRembourser = 0
  let sansPiece = 0
  const points: Expense[] = []
  for (const expense of expenses) {
    if (!expense.reimbursed) {
      centimesARembourser += expense.cents
      aRembourser++
    }
    if (!expense.receipt) sansPiece++
    if (!expense.reimbursed || !expense.receipt) points.push(expense)
  }
  return { nombre: expenses.length, centimesARembourser, aRembourser, sansPiece, points }
}

export function etatAvance(avance: Expense): string {
  return (avance.reimbursed ? 'Remboursée' : 'À rembourser') + (avance.receipt ? ' · Pièce déclarée conservée' : ' · Pièce non signalée')
}

export function etatEcheance(echeance: Task, aujourdhui: string): string {
  return echeance.due < aujourdhui ? 'En retard' : echeance.due === aujourdhui ? 'Aujourd’hui' : 'À venir'
}

function controleEcheances(tasks: Task[], aujourdhui: string): ControleEcheances {
  const ouvertes = tasks.filter(task => !task.done).sort((a, b) => a.due.localeCompare(b.due))
  let enRetard = 0
  let ceJour = 0
  for (const task of ouvertes) {
    if (task.due < aujourdhui) enRetard++
    else if (task.due === aujourdhui) ceJour++
  }
  return { ouvertes, enRetard, ceJour, terminees: tasks.length - ouvertes.length }
}

// Une date et un TTC identiques signalent des candidats, jamais un rattachement.
// Aucun TTC n'est reconstitué à partir du HT des dépenses de chantier.
function recouperAvances(achats: AchatLivre[], expenses: Expense[]): Recoupement[] {
  const groupes = new Map<string, Recoupement>()
  for (const avance of expenses) {
    const cle = `${avance.date}:${avance.cents}`
    const groupe = groupes.get(cle)
    if (groupe) groupe.avances.push(avance)
    else groupes.set(cle, { date: avance.date, cents: avance.cents, avances: [avance], achats: [] })
  }
  for (const achat of achats) {
    if (achat.source !== 'facture_fournisseur' || achat.montantTtc === null) continue
    groupes.get(`${achat.date}:${Math.round(achat.montantTtc * 100)}`)?.achats.push(achat)
  }
  return [...groupes.values()].filter(groupe => groupe.achats.length > 0)
    .sort((a, b) => a.date.localeCompare(b.date) || a.cents - b.cents)
}

export function controlerCloture(livre: Livre, draft: Draft | null, aujourdhui: string): ClotureMensuelle {
  const achats = livre.achats && controleAchats(livre.achats)
  const avances = draft && controleAvances(draft.expenses)
  const echeances = draft && controleEcheances(draft.tasks, aujourdhui)
  const recoupements = livre.achats && draft
    ? (draft.expenses.length > 0 ? recouperAvances(livre.achats, draft.expenses) : []) : null
  const sourcesIndisponibles = (['achats', 'encaissements', 'avoirs', 'tvaCollectee'] as const)
    .filter(source => livre[source] === null)
    .map(source => source === 'achats' ? 'Achats et dépenses' : SOURCE_LIVRE[source === 'tvaCollectee' ? 'tva' : source])
  const alertes = livre.alertes.map(alerte => ({ source: SOURCE_LIVRE[alerte.source], message: alerte.message }))
  return { debut: livre.debut, fin: livre.fin, aujourdhui, achats, avances, echeances, recoupements, sourcesIndisponibles, alertes }
}

export function achatTitre(achat: AchatLivre): string {
  return achat.source === 'facture_fournisseur' ? 'Facture fournisseur' : 'Dépense de chantier'
}

export function statutRecoupement(groupe: Recoupement): string {
  return groupe.avances.length === 1 && groupe.achats.length === 1 ? 'À confirmer' : 'Plusieurs candidats'
}

type Cellule = string | number | null

function celluleCsv(valeur: Cellule): string {
  if (valeur === null) return ''
  if (typeof valeur === 'number') return fmtAmount(valeur)
  // Neutralise les formules même après espaces/contrôles et variantes pleine chasse.
  // eslint-disable-next-line no-control-regex
  const texte = valeur.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, ' ')
  const protege = /^[\s\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f]*[=+@-]/u.test(texte.normalize('NFKC')) ? `'${texte}` : texte
  return /[;"]/.test(protege) ? `"${protege.replaceAll('"', '""')}"` : protege
}

/** Export des points de travail uniquement, sans écritures ni lecture de Draft.pay. */
export function genererCsvCloture(controle: ClotureMensuelle, entreprise: string, inclureSaisies = false): string {
  const { debut, fin, aujourdhui, achats, avances, echeances, recoupements, sourcesIndisponibles, alertes } = controle
  const lignes = ['Rubrique;État;Date;Référence ou libellé;Tiers;Identifiant Atelier;Groupe de contrôle;Montant HT;Montant TTC;Nombre;Devise;Suite ou précision;Chantier']
  function ajouter(rubrique: string, etat: string, detail: {
    date?: string; reference?: string; tiers?: string | null; identifiant?: string; groupe?: string;
    ht?: number | null; ttc?: number | null; nombre?: number; devise?: string; suite?: string; chantier?: string | null;
  } = {}) {
    const cellules: Cellule[] = [rubrique, etat, detail.date ?? null, detail.reference ?? null, detail.tiers ?? null,
      detail.identifiant ?? null, detail.groupe ?? null, detail.ht ?? null, detail.ttc ?? null,
      detail.nombre === undefined ? null : String(detail.nombre), detail.devise ?? null, detail.suite ?? null, detail.chantier ?? null]
    lignes.push(cellules.map(celluleCsv).join(';'))
  }
  ajouter('Dossier de clôture', 'Document de travail', { date: aujourdhui, reference: entreprise.trim() || 'Entreprise non renseignée',
    suite: `Du ${debut} au ${fin}. À joindre au livre et aux pièces. Sans écritures, déclaration ni variables de paie.` })
  ajouter('Confidentialité', inclureSaisies ? 'Noms et libellés de frais et d’échéances inclus' : 'Noms et libellés de frais et d’échéances masqués')
  ajouter('Rapprochement bancaire', 'À faire hors Atelier', { suite: BANQUE })
  ajouter('Sources du livre', sourcesIndisponibles.length ? 'Données indisponibles' : 'Données lues', {
    suite: sourcesIndisponibles.length ? sourcesIndisponibles.join(' · ') : undefined,
  })
  for (const alerte of alertes) ajouter('Signalement du livre', 'À relire', { reference: alerte.source, suite: alerte.message })

  function ajouterAchat(rubrique: string, etat: string, achat: AchatLivre, groupe?: string, suite?: string) {
    ajouter(rubrique, etat, { date: achat.date, reference: achat.libelle, tiers: achat.fournisseur, identifiant: achat.id,
      groupe, ht: achat.montantHt, ttc: achat.montantTtc, chantier: achat.chantier, suite })
  }
  function ajouterAvance(rubrique: string, avance: Expense, groupe?: string) {
    ajouter(rubrique, etatAvance(avance), { date: avance.date, reference: inclureSaisies ? avance.label : undefined,
      tiers: inclureSaisies ? avance.payer : undefined, identifiant: avance.id, groupe, ttc: avance.cents / 100, devise: 'EUR',
      suite: !avance.receipt ? 'Retrouver la pièce et vérifier le remboursement.' : !avance.reimbursed ? 'Vérifier le remboursement.' : undefined })
  }
  ajouter('Achats du livre', achats ? 'Lus' : 'Indisponibles', { nombre: achats?.nombre })
  if (achats) {
    ajouter('Achats du livre', 'Pièces manquantes', { nombre: achats.piecesManquantes })
    ajouter('Achats du livre', 'Pièces à vérifier', { nombre: achats.piecesAVerifier })
    ajouter('Achats du livre', 'Montants non vérifiés', { nombre: achats.montantsManquants })
    for (const achat of achats.points) ajouterAchat(achatTitre(achat), achatACompleter(achat), achat, undefined,
      'Vérifier la pièce et les montants dans le livre.')
    achats.referencesRepetees.forEach((groupe, i) => {
      for (const achat of groupe) ajouterAchat('Référence fournisseur répétée', 'À vérifier', achat, `Référence ${i + 1}`,
        'Même fournisseur et même référence. Vérifier les originaux avant toute correction.')
    })
  }
  ajouter('Frais avancés', avances ? 'Lus' : 'Indisponibles', { nombre: avances?.nombre, suite: 'Non additionnés aux achats du livre.' })
  if (avances) {
    ajouter('Frais avancés', 'À rembourser', { ttc: avances.centimesARembourser / 100, nombre: avances.aRembourser, devise: 'EUR' })
    ajouter('Frais avancés', 'Pièces non signalées', { nombre: avances.sansPiece })
    for (const avance of avances.points) ajouterAvance('Frais à traiter', avance)
  }
  ajouter('Avances et factures', recoupements ? 'Candidats relevés' : 'Contrôle indisponible', { nombre: recoupements?.length,
    suite: 'Date et TTC saisi identiques uniquement. Les dépenses HT, montants inconnus et dates différentes ne sont pas comparés.' })
  recoupements?.forEach((recoupement, i) => {
    const groupe = `Recoupement ${i + 1}`
    ajouter('Avances et factures', statutRecoupement(recoupement), { date: recoupement.date, ttc: recoupement.cents / 100, groupe,
      suite: 'Comparer les justificatifs. Aucun rapprochement ni doublon confirmé.' })
    for (const achat of recoupement.achats) ajouterAchat('Facture candidate', ETAT_PIECE[achat.justificatif], achat, groupe)
    for (const avance of recoupement.avances) ajouterAvance('Avance candidate', avance, groupe)
  })
  ajouter('Échéances saisies', echeances ? 'À traiter' : 'Indisponibles', { nombre: echeances?.ouvertes.length,
    suite: 'Dates saisies dans ce dossier, pas un calendrier officiel.' })
  if (echeances) {
    ajouter('Échéances saisies', 'Terminées', { nombre: echeances.terminees })
    for (const task of echeances.ouvertes) ajouter('Échéance', etatEcheance(task, aujourdhui), { date: task.due,
      reference: inclureSaisies ? task.label : undefined, identifiant: task.id, suite: 'Vérifier la date sur l’avis d’origine.' })
  }
  return '\uFEFF' + lignes.join('\r\n')
}
