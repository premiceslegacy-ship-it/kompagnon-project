import { beforeEach, expect, it, vi } from 'vitest'
import type { InvoiceForExport } from '@/lib/data/queries/invoices'
import { chargerLivre } from '@/lib/gestion/livre'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(), getCurrentOrganizationId: vi.fn(), getInvoiceExportRecordsByIds: vi.fn(),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))
vi.mock('@/lib/data/queries/clients', () => ({ getCurrentOrganizationId: mocks.getCurrentOrganizationId }))
vi.mock('@/lib/data/queries/invoices', () => ({ getInvoiceExportRecordsByIds: mocks.getInvoiceExportRecordsByIds }))

const org = '2a73dde1-d18a-4173-a28b-9a166c05940a'
const tiers = 'taille-different-tenant'
const chantierId = 'c'
const mois = '2024-02'
const date = '2024-02-14'
type Donnees = Record<string, unknown> & { id: string }
const facture: InvoiceForExport = {
  id: 'f', issue_date: date, number: 'FAC-F', invoice_type: 'standard', credit_note_for: null,
  vat_breakdown: null, applied_acompte_ht: null, paid_at: null, total_ht: 100, total_tva: 20, total_ttc: 120,
  total_paid: 20, credited_ttc: 0, status: 'partial', chantier_id: chantierId, is_vat_subject: true, is_reverse_charge: false,
  tva_sur_debits: true, business_profile: 'btp', seller_siren: null, seller_vat_number: null, client: null,
  items: [{ unit_price: 100, quantity: 1, vat_rate: 20 }], pa_message_id: null, chantier_title: 'Rénovation',
}

function baseLocale(options: {
  role?: string
  tables?: Record<string, Donnees[]>
  echec?: string
  paiement?: boolean
} = {}) {
  const { role = 'owner', tables = {}, echec, paiement } = options
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: 'u' } }, error: null }) },
    rpc: vi.fn(async (_: string, args: { p_include_payments: boolean }) => ({
      data: {
        payments: paiement && args.p_include_payments ? [
          { id: 'p', invoice_id: facture.id, amount: 20, payment_date: date, reference: 'R-20', prior_paid_amount: 0 },
        ] : [],
        credit_notes: [],
      },
      error: null,
    })),
    from: vi.fn((table: string) => {
      let lignes = table === 'memberships' ? [{ id: 'm', organization_id: org, user_id: 'u', is_active: true, roles: { slug: role, organization_id: org } }] as Donnees[] : tables[table] ?? []
      let limite = Infinity
      const valeur = (ligne: Donnees, champ: string) => champ.includes('.')
        ? (ligne[champ.split('.')[0]] as Record<string, unknown> | null)?.[champ.split('.')[1]] : ligne[champ]
      const query = {
        select() { return this },
        eq(c: string, v: unknown) { lignes = lignes.filter(x => valeur(x, c) === v); return this },
        neq(c: string, v: unknown) { lignes = lignes.filter(x => valeur(x, c) !== v); return this },
        gte(c: string, v: string) { lignes = lignes.filter(x => String(x[c]) >= v); return this },
        lte(c: string, v: string) { lignes = lignes.filter(x => String(x[c]) <= v); return this },
        gt(c: string, v: string) { lignes = lignes.filter(x => String(x[c]) > v); return this },
        in(c: string, v: unknown[]) { lignes = lignes.filter(x => v.includes(valeur(x, c))); return this },
        order() { lignes = [...lignes].sort((a, b) => a.id.localeCompare(b.id)); return this },
        limit(n: number) { limite = n; return this },
        overrideTypes() { return this },
        or(expression: string) {
          if (expression.startsWith('issue_date.is.null')) {
            const dates = expression.match(/\d{4}-\d{2}-\d{2}/g)!
            lignes = lignes.filter(x => x.issue_date === null || (String(x.issue_date) >= dates[0] && String(x.issue_date) <= dates[1]))
          }
          else lignes = lignes.filter(x => ['sent', 'viewed', 'partial', 'paid', 'overdue'].includes(String(x.status)) || (x.status === 'cancelled' && x.unissued_cancelled_at === null))
          return this
        },
        async single() {
          return { data: lignes.length === 1 ? lignes[0] : null, error: null }
        },
        then(ok: (value: { data: Donnees[] | null; error: Error | null }) => void) {
          ok(echec === table ? { data: null, error: new Error('Source indisponible') } : { data: lignes.slice(0, limite), error: null })
        },
      }
      return query
    }),
  }
  mocks.createClient.mockResolvedValue(db)
  return db
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.getCurrentOrganizationId.mockResolvedValue(org)
  mocks.getInvoiceExportRecordsByIds.mockImplementation(async (ids: string[]) => ids.map(id => {
    if (id !== facture.id) throw new Error('Document sans autorité d’émission')
    return facture
  }))
})

it('refuse le rôle non comptable et le changement de tenant', async () => {
  const db = baseLocale({ role: 'manager' })
  await expect(chargerLivre(mois, org)).rejects.toThrow('réservé aux administrateurs')
  await expect(chargerLivre(mois, tiers)).rejects.toThrow('non autorisé')
  expect(db.from.mock.calls).toEqual([['memberships']])
  expect(db.rpc).not.toHaveBeenCalled()
})

it('rattache le règlement au document historique archivé, sans reprendre les autres organisations', async () => {
  baseLocale({ paiement: true, tables: {
    invoices: [
      { id: facture.id, status: facture.status, issue_date: date, invoice_type: 'standard', total_ttc: 120, currency: 'EUR', organization_id: org, is_archived: true },
      { id: 'faux', status: 'sent', issue_date: date, invoice_type: 'standard', total_ttc: 10000, currency: 'EUR', organization_id: tiers },
      { id: 'brouillon-annule', status: 'cancelled', unissued_cancelled_at: date, issue_date: date, invoice_type: 'standard', organization_id: org },
    ],
    payments: [{ id: 'p', invoice_id: facture.id, method: 'virement', organization_id: org }],
  } })
  const livre = await chargerLivre(mois, org)
  expect(livre.encaissements).toEqual([expect.objectContaining({ id: 'p', numeroFacture: 'FAC-F', montantTtc: 20, mode: 'virement', reference: 'R-20' })])
  expect(livre.tvaCollectee?.total).toBe(20)
})

it('rapproche les dépenses avec leur facture, y compris hors période, sans compter les factures non vérifiées', async () => {
  const achat = { invoice_date: date, invoice_number: 'FOUR-1', supplier_name: 'Négoce BTP', status: 'verified', total_ht: 100, total_tva: 20, total_ttc: 120, original_source_storage_path: null, facturx_url: null, organization_id: org }
  const depense = { organization_id: org, chantier_id: chantierId, chantier: { title: 'Rénovation', organization_id: org }, expense_date: date, label: 'Matériel', amount_ht: 40, supplier_name: null, receipt_storage_path: null }
  baseLocale({ tables: {
    received_invoices: [
      { ...achat, id: 'a1' }, { ...achat, id: 'a2', status: 'received' },
      { ...achat, id: 'avant', invoice_date: '2024-01-31', status: 'accounted' },
      { ...achat, id: 'rejetee', status: 'rejected' }, { ...achat, id: 'tiers', organization_id: tiers },
    ],
    chantier_expenses: [
      { ...depense, id: 'doublon', received_invoice_id: 'a1' },
      { ...depense, id: 'decalage', received_invoice_id: 'avant' },
      { ...depense, id: 'preuve', received_invoice_id: null, receipt_storage_path: `${org}/receipts/${chantierId}/2a73dde1-d18a-4173-a28b-9a166c05940a.pdf` },
      { ...depense, id: 'attente', received_invoice_id: 'rejetee' },
      { ...depense, id: 'mauvais-dossier', received_invoice_id: 'tiers', receipt_storage_path: `${tiers}/receipts/${chantierId}/2a73dde1-d18a-4173-a28b-9a166c05940a.pdf` },
    ],
  } })
  const livre = await chargerLivre(mois, org)
  expect(livre.achats?.map(achat => [achat.id, achat.montantHt, achat.justificatif])).toEqual([
    ['attente', 40, 'a_verifier'], ['mauvais-dossier', 40, 'a_verifier'], ['preuve', 40, 'present'],
    ['a1', 100, 'manquant'], ['a2', null, 'manquant'],
  ])
  expect(livre.justificatifsManquants?.map(achat => achat.id)).toEqual(['attente', 'mauvais-dossier', 'a1', 'a2'])
  expect(livre.tvaCollectee?.total).toBe(0)
})

it('ne transforme pas une lecture échouée en liste vide de justificatifs', async () => {
  baseLocale({ echec: 'received_invoices' })
  const livre = await chargerLivre(mois, org)
  expect(livre.achats).toBeNull()
  expect(livre.justificatifsManquants).toBeNull()
  expect(livre.alertes).toEqual([expect.objectContaining({ source: 'achats' })])
})

it('conserve les achats et justificatifs après la première page, sans doublon', async () => {
  const lignes = Array.from({ length: 205 }, (_, i) => ({
    id: `achat-${String(i).padStart(3, '0')}`, organization_id: org, status: 'accounted',
    invoice_number: `FOUR-${i}`, invoice_date: date, supplier_name: 'Négoce BTP', total_ht: 10,
    total_tva: 2, total_ttc: 12, original_source_storage_path: null, facturx_url: null,
  }))
  baseLocale({ tables: { received_invoices: lignes } })
  expect((await chargerLivre(mois, org)).justificatifsManquants?.map(achat => achat.id)).toEqual(lignes.map(achat => achat.id))
})
