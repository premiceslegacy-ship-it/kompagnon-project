import type { AccountingPaymentForExport } from '@/lib/data/queries/accounting-payments'
import type { InvoiceForExport } from '@/lib/data/queries/invoices'
import { AccountingExportAuthorityError, computeVatBreakdowns, fmtAmount, round2, type VatBreakdown } from '@/lib/exports/vat-rules'

export type RegimeTvaLivre = 'debits' | 'encaissements' | 'franchise' | 'autoliquidation'

type DocumentJournal = {
  id: string
  date: string
  numeroFacture: string
  client: string | null
  chantier: string | null
  montantTtc: number
  devise: string
  regimeTva: RegimeTvaLivre
}

export type EncaissementLivre = DocumentJournal & { reference: string | null; mode: string | null }
export type AvoirLivre = Omit<DocumentJournal, 'regimeTva'> & {
  factureOrigine: string | null
  regimeTva: RegimeTvaLivre | null
}

export type AchatLivre = {
  id: string
  date: string
  source: 'facture_fournisseur' | 'depense_chantier'
  libelle: string
  fournisseur: string | null
  chantier: string | null
  montantHt: number | null
  montantTtc: number | null
  justificatif: 'present' | 'manquant' | 'a_verifier'
}

export type AlerteLivre = {
  source: 'factures' | 'encaissements' | 'avoirs' | 'achats' | 'depenses' | 'tva'
  message: string
}

type TauxLivre = { taux: number; baseHt: number; montantTva: number }

export type Livre = {
  mois: string
  debut: string
  fin: string
  encaissements: EncaissementLivre[] | null
  totalEncaissementsTtc: number | null
  avoirs: AvoirLivre[] | null
  achats: AchatLivre[] | null
  justificatifsManquants: AchatLivre[] | null
  tvaCollectee: { total: number; parTaux: TauxLivre[] } | null
  alertes: AlerteLivre[]
}

type DocumentEmis = { facture: InvoiceForExport; devise: string }
type Reglement = AccountingPaymentForExport & { devise: string; mode: string | null }
type OrigineAvoir = { facture: InvoiceForExport; encaisseAvantAvoir: number }
type SourcesLivre = {
  factures: DocumentEmis[] | null
  avoirs: DocumentEmis[] | null
  originesAvoirs: ReadonlyMap<string, OrigineAvoir> | null
  encaissements: Reglement[] | null
  achats: AchatLivre[] | null
  alertes: AlerteLivre[]
}

export function periodeLivre(mois: string): { debut: string; fin: string } {
  if (mois.length !== 7 || !/^\d{4}-(0[1-9]|1[0-2])$/.test(mois) || mois.startsWith('0000-')) {
    throw new RangeError('Mois invalide (format AAAA-MM attendu).')
  }
  // ISO UTC also preserves the years 0001–0099 (unlike Date.UTC with numeric years).
  const date = new Date(`${mois}-01T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + 1, 0)
  return { debut: `${mois}-01`, fin: `${mois}-${date.getUTCDate()}` }
}

function regime(facture: InvoiceForExport): RegimeTvaLivre {
  if (!facture.is_vat_subject) return 'franchise'
  if (facture.is_reverse_charge) return 'autoliquidation'
  return facture.tva_sur_debits ? 'debits' : 'encaissements'
}

function ventilation(facture: InvoiceForExport) {
  if (round2(facture.total_ht + facture.total_tva) !== facture.total_ttc) throw new AccountingExportAuthorityError()
  return computeVatBreakdowns(facture.items, {
    isVatSubject: facture.is_vat_subject, isReverseCharge: facture.is_reverse_charge,
    issuedBreakdown: facture.vat_breakdown, issuedTotalHt: facture.total_ht, issuedTotalVat: facture.total_tva,
  })
}

function tvaIndicative(
  factures: readonly DocumentEmis[],
  encaissements: readonly Reglement[],
  avoirs: readonly DocumentEmis[],
  origines: ReadonlyMap<string, OrigineAvoir>,
): NonNullable<Livre['tvaCollectee']> {
  const taux = new Map<number, TauxLivre>()
  const ventilations = new Map<string, VatBreakdown[]>()
  function ventiler(facture: InvoiceForExport) {
    let lignes = ventilations.get(facture.id)
    if (!lignes) {
      lignes = ventilation(facture)
      ventilations.set(facture.id, lignes)
    }
    return lignes
  }
  function appliquer(facture: InvoiceForExport, avant: number, apres: number, signe = 1) {
    const lignes = ventiler(facture)
    for (const ligne of lignes) {
      // The accounting export allocates cumulative receipts, then subtracts the
      // previously recognised cents. Rounding each instalment independently loses cents.
      const part = (montant: number) => round2(round2(montant * apres) - round2(montant * avant))
      const base = part(ligne.baseHt)
      const tva = part(ligne.vatAmount)
      if (base === 0 && tva === 0) continue
      const cumul = taux.get(ligne.rate)
      if (cumul) {
        cumul.baseHt = round2(cumul.baseHt + signe * base)
        cumul.montantTva = round2(cumul.montantTva + signe * tva)
      } else {
        taux.set(ligne.rate, { taux: ligne.rate, baseHt: signe * base, montantTva: signe * tva })
      }
    }
  }

  for (const { facture, devise } of factures) {
    if (!facture.is_vat_subject || facture.is_reverse_charge) {
      ventiler(facture)
      continue
    }
    if (regime(facture) !== 'debits') continue
    if (devise !== 'EUR') throw new AccountingExportAuthorityError('TVA en devise étrangère : conversion à faire vérifier.')
    appliquer(facture, 0, 1)
  }
  for (const paiement of encaissements) {
    const facture = paiement.invoice
    if (!facture.is_vat_subject || facture.is_reverse_charge) {
      ventiler(facture)
      continue
    }
    if (regime(facture) !== 'encaissements') continue
    if (paiement.devise !== 'EUR') throw new AccountingExportAuthorityError('TVA en devise étrangère : conversion à faire vérifier.')
    if (facture.total_ttc <= 0) throw new AccountingExportAuthorityError()
    appliquer(facture,
      Math.min(paiement.prior_paid_amount / facture.total_ttc, 1),
      Math.min(round2(paiement.prior_paid_amount + paiement.amount) / facture.total_ttc, 1))
  }
  for (const { facture, devise } of avoirs) {
    const origine = origines.get(facture.id)
    if (!origine) throw new AccountingExportAuthorityError('Facture d’origine d’un avoir non vérifiée.')
    const regimeOrigine = regime(origine.facture)
    if (origine.facture.is_vat_subject !== facture.is_vat_subject || origine.facture.is_reverse_charge !== facture.is_reverse_charge) {
      throw new AccountingExportAuthorityError('L’application de la TVA diffère entre un avoir et sa facture d’origine : décompte à vérifier.')
    }
    if (regimeOrigine === 'franchise' || regimeOrigine === 'autoliquidation') {
      ventiler(facture)
      continue
    }
    if (devise !== 'EUR') throw new AccountingExportAuthorityError('TVA en devise étrangère : conversion à faire vérifier.')
    if (facture.total_ttc <= 0 || facture.total_ttc > origine.facture.total_ttc) throw new AccountingExportAuthorityError()
    const tauxOrigine = ventiler(origine.facture)
    if (ventiler(facture).some(ligne => !tauxOrigine.some(source =>
      source.rate === ligne.rate && source.baseHt >= ligne.baseHt && source.vatAmount >= ligne.vatAmount))) {
      throw new AccountingExportAuthorityError('La ventilation d’un avoir ne concorde pas avec celle de sa facture d’origine.')
    }
    const creditIntegral = facture.total_ht === origine.facture.total_ht && facture.total_tva === origine.facture.total_tva
    const partEncaissee = Math.min(origine.encaisseAvantAvoir / origine.facture.total_ttc, 1)
    if (regimeOrigine === 'encaissements' && !creditIntegral && partEncaissee > 0 && partEncaissee < 1) {
      throw new AccountingExportAuthorityError('Ventilation d’un avoir partiel sur une facture partiellement encaissée à vérifier.')
    }
    const part = regimeOrigine === 'debits' ? 1 : partEncaissee
    appliquer(facture, 0, part, -1)
  }
  const parTaux = [...taux.values()].sort((a, b) => b.taux - a.taux)
  return { total: round2(parTaux.reduce((total, ligne) => total + ligne.montantTva, 0)), parTaux }
}

function identite(facture: InvoiceForExport) {
  const { client } = facture
  return {
    numeroFacture: facture.number!,
    client: client ? (client.company_name || client.contact_name || [client.first_name, client.last_name].filter(Boolean).join(' ') || null) : null,
    chantier: facture.chantier_title,
  }
}

export function calculerLivre(mois: string, sources: SourcesLivre): Livre {
  const alertes = [...sources.alertes]
  const encaissements = sources.encaissements?.map(paiement => ({
    ...identite(paiement.invoice), id: paiement.id, date: paiement.payment_date,
    montantTtc: paiement.amount, devise: paiement.devise, regimeTva: regime(paiement.invoice),
    reference: paiement.reference, mode: paiement.mode,
  })) ?? null
  const avoirs = sources.avoirs?.map(({ facture, devise }) => {
    const origine = sources.originesAvoirs?.get(facture.id)?.facture
    return {
      ...identite(facture), id: facture.id, date: facture.issue_date!, montantTtc: -facture.total_ttc, devise,
      factureOrigine: origine?.number ?? null, regimeTva: origine ? regime(origine) : null,
    }
  }) ?? null
  let totalEncaissementsTtc: number | null = null
  if (encaissements?.some(ligne => ligne.devise !== 'EUR')) {
    alertes.push({ source: 'encaissements', message: 'Des règlements ne sont pas en euros. Les devises sont indiquées par ligne ; aucun total converti n’est fourni.' })
  } else if (encaissements) {
    totalEncaissementsTtc = round2(encaissements.reduce((total, ligne) => total + ligne.montantTtc, 0))
  }
  let tvaCollectee: Livre['tvaCollectee'] = null
  if (sources.factures && sources.encaissements && sources.avoirs && sources.originesAvoirs) {
    try {
      tvaCollectee = tvaIndicative(sources.factures, sources.encaissements, sources.avoirs, sources.originesAvoirs)
    } catch (error) {
      if (!(error instanceof AccountingExportAuthorityError)) throw error
      alertes.push({ source: 'tva', message: error.message })
    }
  } else {
    alertes.push({ source: 'tva', message: 'TVA non calculée : les factures, règlements ou avoirs n’ont pas tous pu être vérifiés.' })
  }
  return {
    mois, ...periodeLivre(mois), encaissements, totalEncaissementsTtc, avoirs,
    achats: sources.achats, justificatifsManquants: sources.achats?.filter(ligne => ligne.justificatif !== 'present') ?? null,
    tvaCollectee, alertes,
  }
}

const REGIMES: Record<RegimeTvaLivre, string> = {
  debits: 'Débits', encaissements: 'Encaissements', franchise: 'Franchise TVA', autoliquidation: 'Autoliquidation',
}
const JUSTIFICATIFS: Record<AchatLivre['justificatif'], string> = {
  present: 'Rattaché', manquant: 'Manquant', a_verifier: 'À vérifier',
}
const SOURCES: Record<AlerteLivre['source'], string> = {
  factures: 'Factures émises', encaissements: 'Encaissements', avoirs: 'Avoirs', achats: 'Achats', depenses: 'Dépenses de chantier', tva: 'TVA collectée indicative',
}

// Numbers come only from the computed ledger; formula-like TEXT must not run in Excel.
function celluleCsv(valeur: string | number | null = null): string {
  if (valeur === null) return ''
  if (typeof valeur === 'number') return fmtAmount(valeur)
  // Do not let control characters create additional cells or lines.
  // eslint-disable-next-line no-control-regex
  const texte = valeur.replace(/[\u0000-\u001f\u007f]+/g, ' ')
  const protege = /^[\s\u200b-\u200f\u202a-\u202e\u2060-\u206f]*[=+\-@＝＋－＠]/u.test(texte) ? `'${texte}` : texte
  return /[;"]/.test(protege) ? `"${protege.replace(/"/g, '""')}"` : protege
}

function dateCsv(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`
}

export function genererCsvLivre(livre: Livre): string {
  const lignes: string[] = []
  const ajouter = (...cellules: (string | number | null)[]) => {
    lignes.push(Array.from({ length: 14 }, (_, i) => celluleCsv(cellules[i])).join(';'))
  }
  ajouter('Rubrique', 'Date', 'Pièce', 'Client ou fournisseur', 'Chantier', 'Référence', 'Mode de règlement', 'Régime TVA', 'Taux TVA (%)', 'Montant HT', 'Montant TTC', 'TVA collectée indicative', 'Devise', 'État ou précision')
  ajouter('Période', null, null, null, null, null, null, null, null, null, null, null, null, `Du ${dateCsv(livre.debut)} au ${dateCsv(livre.fin)}. Estimation, non déclarative ; aucune TVA sur achats déduite.`)
  for (const ligne of livre.encaissements ?? []) {
    ajouter('Encaissement', dateCsv(ligne.date), ligne.numeroFacture, ligne.client, ligne.chantier, ligne.reference, ligne.mode, REGIMES[ligne.regimeTva], null, null, ligne.montantTtc, null, ligne.devise)
  }
  ajouter('Total des encaissements', null, null, null, null, null, null, null, null, null, livre.totalEncaissementsTtc, null, livre.totalEncaissementsTtc === null ? null : 'EUR', livre.totalEncaissementsTtc === null ? 'Indisponible' : null)
  for (const ligne of livre.avoirs ?? []) {
    ajouter('Avoir émis', dateCsv(ligne.date), ligne.numeroFacture, ligne.client, ligne.chantier, ligne.factureOrigine, null, ligne.regimeTva ? REGIMES[ligne.regimeTva] : null, null, null, ligne.montantTtc, null, ligne.devise, 'Document émis, pas un décaissement')
  }
  for (const ligne of livre.achats ?? []) {
    ajouter(ligne.source === 'facture_fournisseur' ? 'Facture fournisseur' : 'Dépense de chantier', dateCsv(ligne.date), ligne.libelle, ligne.fournisseur, ligne.chantier, null, null, null, null, ligne.montantHt, ligne.montantTtc, null, null, JUSTIFICATIFS[ligne.justificatif])
  }
  for (const ligne of livre.tvaCollectee?.parTaux ?? []) {
    ajouter('Ventilation TVA', null, null, null, null, null, null, null, ligne.taux, ligne.baseHt, null, ligne.montantTva, 'EUR')
  }
  ajouter('Total TVA collectée indicative', null, null, null, null, null, null, null, null, null, null, livre.tvaCollectee?.total ?? null, livre.tvaCollectee ? 'EUR' : null, livre.tvaCollectee ? null : 'Indisponible')
  for (const alerte of livre.alertes) {
    ajouter('À vérifier', null, SOURCES[alerte.source], null, null, null, null, null, null, null, null, null, null, alerte.message)
  }
  return '\uFEFF' + lignes.join('\r\n')
}
