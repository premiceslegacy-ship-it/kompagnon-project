import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { getCurrentOrganizationId } from '@/lib/data/queries/clients'
import { getAccountingPaymentData } from '@/lib/data/queries/accounting-payments'
import { getInvoiceExportRecordsByIds, type InvoiceForExport } from '@/lib/data/queries/invoices'
import { round2 } from '@/lib/exports/vat-rules'
import { isReceivedInvoiceSourcePath, verifiedReceivedInvoiceProviderUrl } from '@/lib/received-invoice-allocations'
import { calculerLivre, periodeLivre, type AchatLivre, type AlerteLivre, type Livre } from './livre-model'

const PAGE = 200
const LOT = 100
const FACTURES_EMISES = 'status.in.(sent,viewed,partial,paid,overdue),and(status.eq.cancelled,unissued_cancelled_at.is.null)'

type Periode = { debut: string; fin: string }
type BaseLivre = { db: SupabaseClient; organisationId: string; periode: Periode }
type ResultatLecture<T> = PromiseLike<{ data: T[] | null; error: unknown }>
type EnteteFacture = { id: string; issue_date: string | null; invoice_type: string; total_ttc: number | null; currency: string }
type SituationAvoir = { id: string; source_invoice_id: string | null; issue_date: string | null; paid_amount_before_credit: number }
type AchatFacture = {
  id: string
  status: string
  invoice_number: string
  invoice_date: string
  supplier_name: string
  total_ht: number | null
  total_tva: number | null
  total_ttc: number | null
  original_source_storage_path: string | null
  facturx_url: string | null
  chantier: { title: string; organization_id: string } | null
}
type Depense = {
  id: string
  expense_date: string
  label: string
  supplier_name: string | null
  amount_ht: number | null
  received_invoice_id: string | null
  receipt_storage_path: string | null
  chantier_id: string
  chantier: { title: string; organization_id: string } | null
}

async function parPages<T extends { id: string }>(lire: (apres: string | null) => ResultatLecture<T>): Promise<T[]> {
  const lignes: T[] = []
  let apres: string | null = null
  for (;;) {
    const { data, error } = await lire(apres)
    if (error || !data) throw new Error('Données comptables indisponibles.')
    for (const ligne of data) lignes.push(ligne)
    if (data.length < PAGE) return lignes
    apres = data[data.length - 1].id
  }
}

async function parLots<T extends { id: string }>(ids: Iterable<string>, lire: (lot: string[]) => ResultatLecture<T>): Promise<Map<string, T>> {
  const lignes = new Map<string, T>()
  const identifiants = [...new Set(ids)]
  for (let i = 0; i < identifiants.length; i += LOT) {
    const { data, error } = await lire(identifiants.slice(i, i + LOT))
    if (error || !data) throw new Error('Rattachement comptable indisponible.')
    for (const ligne of data) lignes.set(ligne.id, ligne)
  }
  return lignes
}

async function lireFactures({ db, organisationId, periode }: BaseLivre, avoirs: boolean) {
  const entetes = await parPages<EnteteFacture>(apres => {
    let query = db.from('invoices').select('id, issue_date, invoice_type, total_ttc, currency')
      .eq('organization_id', organisationId).or(FACTURES_EMISES)
      .or(`issue_date.is.null,and(issue_date.gte.${periode.debut},issue_date.lte.${periode.fin})`)
      .order('id').limit(PAGE)
    query = avoirs ? query.eq('invoice_type', 'avoir') : query.neq('invoice_type', 'avoir')
    return apres ? query.gt('id', apres) : query
  })
  const documents: { facture: InvoiceForExport; devise: string }[] = []
  for (let i = 0; i < entetes.length; i += LOT) {
    const lot = entetes.slice(i, i + LOT)
    const factures = await getInvoiceExportRecordsByIds(lot.map(ligne => ligne.id))
    for (const [j, ligne] of lot.entries()) {
      const facture = factures[j]
      if (!facture?.number || facture.id !== ligne.id || !facture.issue_date || facture.issue_date !== ligne.issue_date
          || facture.invoice_type !== ligne.invoice_type || facture.total_ttc !== ligne.total_ttc || !/^[A-Z]{3}$/.test(ligne.currency)) {
        throw new Error('Facture sans autorité d’émission concordante.')
      }
      documents.push({ facture, devise: ligne.currency })
    }
  }
  return documents.sort((a, b) => a.facture.issue_date!.localeCompare(b.facture.issue_date!) || a.facture.id.localeCompare(b.facture.id))
}

async function lireEncaissements({ db, organisationId, periode }: BaseLivre) {
  const { payments } = await getAccountingPaymentData(periode.debut, periode.fin, { includePayments: true, creditNotes: [] })
  const [reglements, devises] = await Promise.all([
    parLots<{ id: string; invoice_id: string; method: string | null }>(payments.map(p => p.id), lot => db.from('payments')
      .select('id, invoice_id, method').eq('organization_id', organisationId).in('id', lot)),
    parLots<{ id: string; currency: string }>(payments.map(p => p.invoice.id), lot => db.from('invoices')
      .select('id, currency').eq('organization_id', organisationId).in('id', lot)),
  ])
  // Preserve the ledger's order, including for instalments on the same day.
  return payments.map(paiement => {
    const reglement = reglements.get(paiement.id)
    const devise = devises.get(paiement.invoice.id)?.currency
    if (!paiement.invoice.number || !reglement || reglement.invoice_id !== paiement.invoice.id || !devise || !/^[A-Z]{3}$/.test(devise)) {
      throw new Error('Règlement sans rattachement comptable vérifié.')
    }
    return { ...paiement, devise, mode: reglement.method }
  })
}

async function lireOriginesAvoirs({ db, organisationId, periode }: BaseLivre, avoirs: readonly { facture: InvoiceForExport; devise: string }[]) {
  const origines = new Map<string, { facture: InvoiceForExport; encaisseAvantAvoir: number }>()
  for (let i = 0; i < avoirs.length; i += LOT) {
    const lot = avoirs.slice(i, i + LOT)
    const idsOrigine = new Set<string>()
    for (const { facture } of lot) {
      if (!facture.credit_note_for) throw new Error('Facture d’origine d’un avoir absente.')
      idsOrigine.add(facture.credit_note_for)
    }
    // Same role-gated, historical authority as FEC. The FEC projection rejects
    // partial credits; here confirmed debits can still be shown when unambiguous.
    const { data, error } = await db.rpc('get_accounting_payment_ledger', {
      p_from: periode.debut, p_to: periode.fin, p_credit_note_ids: lot.map(x => x.facture.id), p_include_payments: false,
    })
    if (error || !Array.isArray(data?.credit_notes) || data.credit_notes.length !== lot.length) {
      throw new Error('Décompte historique des avoirs indisponible.')
    }
    const situations = new Map((data.credit_notes as SituationAvoir[]).map(ligne => [ligne.id, ligne]))
    const [facturesOrigine, devises] = await Promise.all([
      getInvoiceExportRecordsByIds([...idsOrigine]),
      parLots<{ id: string; currency: string }>(idsOrigine, ids => db.from('invoices')
        .select('id, currency').eq('organization_id', organisationId).in('id', ids)),
    ])
    const parId = new Map(facturesOrigine.map(facture => [facture.id, facture]))
    for (const { facture: avoir, devise } of lot) {
      const ligne = situations.get(avoir.id)
      const sourceId = avoir.credit_note_for!
      const facture = parId.get(sourceId)
      const paye = ligne?.paid_amount_before_credit
      if (!ligne || ligne.source_invoice_id !== sourceId || ligne.issue_date !== avoir.issue_date
          || !facture?.number || facture.invoice_type === 'avoir' || devise !== devises.get(sourceId)?.currency
          || typeof paye !== 'number' || !Number.isFinite(paye) || paye < 0) {
        throw new Error('Facture d’origine d’un avoir non vérifiée.')
      }
      origines.set(avoir.id, { facture, encaisseAvantAvoir: paye })
    }
  }
  return origines
}

async function lireFacturesFournisseur({ db, organisationId, periode }: BaseLivre) {
  return parPages<AchatFacture>(apres => {
    const query = db.from('received_invoices')
      .select('id, status, invoice_number, invoice_date, supplier_name, total_ht, total_tva, total_ttc, original_source_storage_path, facturx_url, chantier:chantiers(title, organization_id)')
      .eq('organization_id', organisationId).neq('status', 'rejected')
      .gte('invoice_date', periode.debut).lte('invoice_date', periode.fin).order('id').limit(PAGE)
    return (apres ? query.gt('id', apres) : query).overrideTypes<AchatFacture[], { merge: false }>()
  })
}

async function lireDepenses({ db, organisationId, periode }: BaseLivre) {
  return parPages<Depense>(apres => {
    const query = db.from('chantier_expenses')
      .select('id, expense_date, label, supplier_name, amount_ht, received_invoice_id, receipt_storage_path, chantier_id, chantier:chantiers!inner(title, organization_id)')
      .eq('organization_id', organisationId).eq('chantier.organization_id', organisationId)
      .gte('expense_date', periode.debut).lte('expense_date', periode.fin).order('id').limit(PAGE)
    return (apres ? query.gt('id', apres) : query).overrideTypes<Depense[], { merge: false }>()
  })
}

async function consoliderAchats({ db, organisationId }: BaseLivre, factures: AchatFacture[], depenses: Depense[], alertes: AlerteLivre[]): Promise<AchatLivre[]> {
  const idsFactures = new Set(factures.map(achat => achat.id))
  const liensHorsPeriode = new Set<string>()
  for (const depense of depenses) {
    if (depense.received_invoice_id && !idsFactures.has(depense.received_invoice_id)) liensHorsPeriode.add(depense.received_invoice_id)
  }
  const autresFactures = await parLots<{ id: string; status: string }>(liensHorsPeriode, lot => db.from('received_invoices')
    .select('id, status').eq('organization_id', organisationId).in('id', lot))
  const endpoint = process.env.SUPER_PDP_API_ENDPOINT?.trim()
  let achatsNonVerifies = 0
  let depensesSansMontant = 0
  const achats = factures.map((facture): AchatLivre => {
    const { total_ht: ht, total_tva: tva, total_ttc: ttc } = facture
    const valide = (facture.status === 'verified' || facture.status === 'accounted')
      && ht !== null && tva !== null && ttc !== null && Number.isFinite(ht) && Number.isFinite(tva) && Number.isFinite(ttc)
      && round2(ht + tva) === ttc
    if (!valide) achatsNonVerifies++
    const stockage = facture.original_source_storage_path
    const sourceDeclaree = !!(stockage || facture.facturx_url)
    const sourceValide = stockage !== null
      ? isReceivedInvoiceSourcePath(stockage, organisationId, facture.id)
      : verifiedReceivedInvoiceProviderUrl(facture.facturx_url, endpoint) !== null
    return {
      id: facture.id, date: facture.invoice_date, source: 'facture_fournisseur', libelle: facture.invoice_number,
      fournisseur: facture.supplier_name, chantier: facture.chantier?.organization_id === organisationId ? facture.chantier.title : null,
      montantHt: valide ? ht : null, montantTtc: valide ? ttc : null,
      justificatif: !sourceDeclaree ? 'manquant' : sourceValide && valide ? 'present' : 'a_verifier',
    }
  })
  for (const depense of depenses) {
    const lien = depense.received_invoice_id
    const autre = lien ? autresFactures.get(lien) : null
    // The supplier bill is the single purchase, on its own invoice date, even
    // when it is split across sites or posted as a separate site expense later.
    if (lien && (idsFactures.has(lien) || (autre && autre.status !== 'rejected'))) continue
    const chemin = depense.receipt_storage_path
    const dossier = `${organisationId}/receipts/${depense.chantier_id}/`
    const justificatifValide = chemin?.startsWith(dossier)
      // Same path boundary as the organization export; no storage fetch.
      // eslint-disable-next-line no-control-regex
      && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:\.[^/\\\u0000-\u001f]{0,215})?$/i.test(chemin.slice(dossier.length))
    const montantHt = depense.amount_ht !== null && Number.isFinite(depense.amount_ht) ? depense.amount_ht : null
    if (montantHt === null) depensesSansMontant++
    achats.push({
      id: depense.id, date: depense.expense_date, source: 'depense_chantier', libelle: depense.label,
      fournisseur: depense.supplier_name, chantier: depense.chantier?.title ?? null, montantHt, montantTtc: null,
      justificatif: justificatifValide ? 'present' : chemin || lien ? 'a_verifier' : 'manquant',
    })
  }
  if (achatsNonVerifies) alertes.push({ source: 'achats', message: `${achatsNonVerifies} facture(s) fournisseur à vérifier : montants non repris.` })
  if (depensesSansMontant) alertes.push({ source: 'depenses', message: `${depensesSansMontant} dépense(s) sans montant HT vérifiable.` })
  return achats.sort((a, b) => a.date.localeCompare(b.date) || a.source.localeCompare(b.source) || a.id.localeCompare(b.id))
}

const ERREURS_SOURCE: Record<Exclude<AlerteLivre['source'], 'tva'>, string> = {
  factures: 'Factures émises du mois non vérifiées.', encaissements: 'Registre des règlements indisponible ou incomplet.',
  avoirs: 'Avoirs du mois non vérifiés.', achats: 'Factures fournisseur indisponibles.', depenses: 'Dépenses de chantier indisponibles.',
}

export async function chargerLivre(mois: string, organisationId: string): Promise<Livre> {
  const periode = periodeLivre(mois)
  const db = await createClient()
  const { data: { user }, error: erreurSession } = await db.auth.getUser()
  if (erreurSession || !user || !organisationId || await getCurrentOrganizationId() !== organisationId) {
    throw new Error('Accès au livre comptable non autorisé.')
  }
  const { data: membre, error } = await db.from('memberships').select('id, roles!inner(slug, organization_id)')
    .eq('user_id', user.id).eq('organization_id', organisationId).eq('is_active', true)
    .eq('roles.organization_id', organisationId).in('roles.slug', ['owner', 'admin']).single()
  if (error || !membre) throw new Error('Accès au livre comptable réservé aux administrateurs.')

  const base = { db, organisationId, periode }
  const alertes: AlerteLivre[] = []
  async function source<T>(lecture: Promise<T>, section: keyof typeof ERREURS_SOURCE, message = ERREURS_SOURCE[section]) {
    try {
      return await lecture
    } catch {
      alertes.push({ source: section, message })
      return null
    }
  }
  const avoirsPromise = source(lireFactures(base, true), 'avoirs')
  const achatsPromise = Promise.all([
    source(lireFacturesFournisseur(base), 'achats'), source(lireDepenses(base), 'depenses'),
  ]).then(([factures, depenses]) => factures && depenses ? source(consoliderAchats(base, factures, depenses, alertes), 'achats', 'Rapprochement des factures et dépenses indisponible.') : null)
  const [factures, encaissements, avoirs, originesAvoirs, achats] = await Promise.all([
    source(lireFactures(base, false), 'factures'),
    source(lireEncaissements(base), 'encaissements'),
    avoirsPromise,
    avoirsPromise.then(avoirsEmis => avoirsEmis ? source(lireOriginesAvoirs(base, avoirsEmis), 'avoirs', 'Origine ou règlements historiques d’un avoir non vérifiés.') : null),
    achatsPromise,
  ])
  alertes.sort((a, b) => a.source.localeCompare(b.source))
  return calculerLivre(mois, { factures, encaissements, avoirs, originesAvoirs, achats, alertes })
}
