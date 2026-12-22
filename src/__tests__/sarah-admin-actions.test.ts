import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  permissions: new Set<string>(),
}))

vi.mock('@/lib/data/queries/membership', () => ({
  hasPermission: async (key: string) => state.permissions.has(key),
  getCurrentMembershipContext: async () => null,
}))

// Client Supabase minimal : les filtres s'appliquent vraiment, pour que le
// cloisonnement par organisation soit testé et pas seulement supposé.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from(table: string) {
      let rows = [...(state.tables[table] ?? [])]
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => { rows = rows.filter(row => row[column] === value); return query },
        neq: (column: string, value: unknown) => { rows = rows.filter(row => row[column] !== value); return query },
        is: (column: string, value: unknown) => { rows = rows.filter(row => (row[column] ?? null) === value); return query },
        in: (column: string, values: unknown[]) => { rows = rows.filter(row => values.includes(row[column])); return query },
        limit: (count: number) => { rows = rows.slice(0, count); return query },
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        then: (resolve: (value: { data: unknown; error: null }) => unknown) => resolve({ data: rows, error: null }),
      }
      return query
    },
  }),
}))

import { prepareSarahAction, SARAH_PREPARED_ACTION_TYPES, type SarahPreparation } from '@/lib/sarah/proposal-prep'
import { deepLinkForSarahAction, normalizeSarahActionType } from '@/lib/sarah/actions'
import { getSarahSuggestions } from '@/components/sarah/SarahWidget'
import { todayParis } from '@/lib/utils'

const ORG = 'org-1'
const NEW_TYPES = [
  'quote_item_update', 'quote_item_add', 'quote_item_remove', 'credit_note',
  'recurring_invoice_update', 'maintenance_intervention_create', 'maintenance_intervention_bill',
]
const quote = {
  id: 'q1', organization_id: ORG, number: 'DEV-2026-0020', title: 'Cuisine', status: 'draft',
  total_ht: 5000, total_ttc: 6000, client: { company_name: 'Durand' },
}
const douche = { id: 'i1', quote_id: 'q1', designation: 'Douche à l’italienne', quantity: 1, unit: 'u', unit_price: 1200, position: 0, length_m: null, width_m: null, height_m: null, metal_grid_id: null }
const carrelage = { id: 'i2', quote_id: 'q1', designation: 'Carrelage', quantity: 10, unit: 'm²', unit_price: 50, position: 1, length_m: 2, width_m: 5, height_m: null, metal_grid_id: null }
const invoice = { id: 'f1', organization_id: ORG, number: 'FAC-2026-0007', status: 'sent', invoice_type: 'standard', total_ttc: 2400, client: { company_name: 'Durand' } }
const recurring = { id: 'r1', organization_id: ORG, title: 'Entretien chaudière', is_active: true, next_send_date: '2999-01-01', cancelled_at: null, client: { company_name: 'Martin' } }
const contract = { id: 'k1', organization_id: ORG, title: 'Contrat chaudière', status: 'actif', client_id: 'cl1', chantier_id: 'c1', montant_ht: 180, client: { company_name: 'Martin' } }
const intervention = {
  id: 'v1', organization_id: ORG, date_intervention: '2026-01-10', statut: 'réalisée', invoice_id: null, billable_amount_ht: null,
  contract: { id: 'k1', title: 'Contrat chaudière', client_id: 'cl1', chantier_id: 'c1', montant_ht: 180 },
}

const ready = (result: SarahPreparation) => {
  if (!result.ok) throw new Error(result.reply)
  return result
}
const reply = (result: SarahPreparation) => (result.ok ? '' : result.reply)

beforeEach(() => {
  state.tables = {
    quotes: [quote],
    quote_items: [douche, carrelage],
    invoices: [invoice],
    recurring_invoices: [recurring],
    maintenance_contracts: [contract],
    maintenance_interventions: [intervention],
  }
  state.permissions = new Set(['quotes.edit', 'invoices.create_credit', 'invoices.edit', 'invoices.create', 'chantiers.edit'])
})

describe('routage des actions de gestion', () => {
  it('les prépare côté serveur et exige un clic', () => {
    for (const type of NEW_TYPES) expect(SARAH_PREPARED_ACTION_TYPES.has(type)).toBe(true)
  })

  it('reconnaît les alias et pointe vers le bon écran', () => {
    expect(normalizeSarahActionType('avoir')).toBe('credit_note')
    expect(normalizeSarahActionType('update_quote_item')).toBe('quote_item_update')
    expect(normalizeSarahActionType('recurring_pause')).toBe('recurring_invoice_update')
    expect(normalizeSarahActionType('schedule_maintenance')).toBe('maintenance_intervention_create')
    expect(deepLinkForSarahAction('quote_item_add', { quote_id: 'q1' })).toBe('/finances/quote-editor?id=q1')
    expect(deepLinkForSarahAction('credit_note', { invoice_id: 'f1' })).toBe('/finances/invoice-editor?id=f1')
    expect(deepLinkForSarahAction('recurring_invoice_update', {})).toBe('/finances/recurring')
    expect(deepLinkForSarahAction('maintenance_intervention_bill', {})).toBe('/chantiers/entretien')
  })

  it('refuse sans la permission', async () => {
    state.permissions = new Set()
    for (const type of NEW_TYPES) {
      const result = await prepareSarahAction(ORG, type, { quote_id: 'q1', item_id: 'i1', invoice_id: 'f1', recurring_id: 'r1', contract_id: 'k1', intervention_id: 'v1' })
      expect(reply(result)).toMatch(/^Ton rôle/)
    }
  })
})

describe('lignes de devis', () => {
  it('annonce le nouveau total depuis la base', async () => {
    const result = ready(await prepareSarahAction(ORG, 'quote_item_update', { quote_id: 'q1', item_id: 'i1', unit_price: '1 500', total: 1 }))
    expect(result.description).toContain('Douche à l’italienne')
    expect(result.description).toContain('1 200,00 € → 1 500,00 € HT')
    expect(result.description).toContain('passe de 5 000,00 € à environ 5 300,00 €')
    expect(result.payload).toEqual({ quote_id: 'q1', item_id: 'i1', quantity: 1, unit_price: 1500 })
  })

  it('refuse un devis déjà envoyé ou d’une autre organisation', async () => {
    state.tables.quotes = [{ ...quote, status: 'sent' }]
    expect(reply(await prepareSarahAction(ORG, 'quote_item_update', { quote_id: 'q1', item_id: 'i1', unit_price: 1500 }))).toContain('n’est plus un brouillon')
    state.tables.quotes = [quote]
    expect(reply(await prepareSarahAction('org-2', 'quote_item_update', { quote_id: 'q1', item_id: 'i1', unit_price: 1500 }))).toContain('Je ne retrouve pas ce devis')
  })

  it('refuse une ligne inconnue, un prix invalide ou un changement nul', async () => {
    expect(reply(await prepareSarahAction(ORG, 'quote_item_update', { quote_id: 'q1', item_id: 'zzz', unit_price: 10 }))).toContain('ne retrouve pas cette ligne')
    expect(reply(await prepareSarahAction(ORG, 'quote_item_update', { quote_id: 'q1', item_id: 'i1', unit_price: -5 }))).toContain('prix unitaire')
    expect(reply(await prepareSarahAction(ORG, 'quote_item_update', { quote_id: 'q1', item_id: 'i1', unit_price: 1200 }))).toContain('déjà comme ça')
  })

  it('laisse l’éditeur gérer une quantité calculée par dimensions', async () => {
    expect(reply(await prepareSarahAction(ORG, 'quote_item_update', { quote_id: 'q1', item_id: 'i2', quantity: 12 }))).toContain('ses dimensions')
    expect(ready(await prepareSarahAction(ORG, 'quote_item_update', { quote_id: 'q1', item_id: 'i2', unit_price: 55 })).payload.unit_price).toBe(55)
  })

  it('ajoute une ligne seulement avec un prix, et en retire une', async () => {
    expect(reply(await prepareSarahAction(ORG, 'quote_item_add', { quote_id: 'q1', designation: 'Évacuation' }))).toContain('prix unitaire')
    const added = ready(await prepareSarahAction(ORG, 'quote_item_add', { quote_id: 'q1', designation: 'Évacuation', quantity: 2, unit_price: 60 }))
    expect(added.description).toContain('120,00 € HT')
    expect(added.payload).toEqual({ quote_id: 'q1', designation: 'Évacuation', quantity: 2, unit_price: 60 })
    const removed = ready(await prepareSarahAction(ORG, 'quote_item_remove', { quote_id: 'q1', item_id: 'i1' }))
    expect(removed.description).toContain('retrait de « Douche à l’italienne » (1 200,00 € HT)')
    expect(removed.description).toContain('à environ 3 800,00 €')
  })
})

describe('avoir', () => {
  it('demande le motif, puis prépare le brouillon', async () => {
    expect(reply(await prepareSarahAction(ORG, 'credit_note', { invoice_id: 'f1' }))).toContain('motif')
    const result = ready(await prepareSarahAction(ORG, 'credit_note', { invoice_id: 'f1', reason: 'Erreur de prix' }))
    expect(result.description).toContain('FAC-2026-0007 (Durand)')
    expect(result.description).toContain('2 400,00 € TTC')
    expect(result.payload).toEqual({ invoice_id: 'f1', reason: 'Erreur de prix' })
  })

  it('refuse un brouillon, un avoir, une autre organisation, un doublon', async () => {
    const ask = (id = 'f1', org = ORG) => prepareSarahAction(org, 'credit_note', { invoice_id: id, reason: 'Erreur' })
    state.tables.invoices = [{ ...invoice, status: 'draft' }]
    expect(reply(await ask())).toContain('encore un brouillon')
    state.tables.invoices = [{ ...invoice, invoice_type: 'avoir' }]
    expect(reply(await ask())).toContain('déjà un avoir')
    state.tables.invoices = [invoice]
    expect(reply(await ask('f1', 'org-2'))).toContain('Je ne retrouve pas cette facture')
    state.tables.invoices = [invoice, { organization_id: ORG, credit_note_for: 'f1', status: 'draft', number: null }]
    expect(reply(await ask())).toContain('brouillon d’avoir existe déjà')
  })

  it('prévient quand la facture a déjà un avoir émis', async () => {
    state.tables.invoices = [invoice, { organization_id: ORG, credit_note_for: 'f1', status: 'sent', number: 'AV-1' }]
    expect(ready(await prepareSarahAction(ORG, 'credit_note', { invoice_id: 'f1', reason: 'Remise' })).description).toContain('déjà 1 avoir')
  })
})

describe('facturation récurrente', () => {
  const update = (payload: Record<string, unknown>) => prepareSarahAction(ORG, 'recurring_invoice_update', { recurring_id: 'r1', ...payload })

  it('met en pause, une seule fois', async () => {
    expect(ready(await update({ operation: 'pause' })).description).toContain('« Entretien chaudière » (Martin) passe en pause')
    state.tables.recurring_invoices = [{ ...recurring, is_active: false }]
    expect(reply(await update({ operation: 'pause' }))).toContain('déjà en pause')
  })

  it('exige une date quand la prochaine est dépassée', async () => {
    state.tables.recurring_invoices = [{ ...recurring, is_active: false, next_send_date: '2020-01-01' }]
    expect(reply(await update({ operation: 'resume' }))).toContain('À quelle date')
    expect(ready(await update({ operation: 'resume', date: '2999-02-01' })).payload).toEqual({ recurring_id: 'r1', operation: 'resume', date: '2999-02-01' })
  })

  it('décale avec une date valide seulement', async () => {
    expect(reply(await update({ operation: 'postpone' }))).toContain('À quelle date')
    expect(reply(await update({ operation: 'postpone', date: '2020-01-01' }))).toContain('à partir d’aujourd’hui')
    expect(ready(await update({ operation: 'postpone', date: '2999-03-01' })).description).toContain('du 01/01/2999 au 01/03/2999')
    expect(reply(await update({ operation: 'saute' }))).toContain('pause')
  })

  it('ignore une facturation annulée ou d’une autre organisation', async () => {
    state.tables.recurring_invoices = [{ ...recurring, cancelled_at: '2026-01-01' }]
    expect(reply(await update({ operation: 'pause' }))).toContain('Je ne retrouve pas')
    state.tables.recurring_invoices = [recurring]
    expect(reply(await prepareSarahAction('org-2', 'recurring_invoice_update', { recurring_id: 'r1', operation: 'pause' }))).toContain('Je ne retrouve pas')
  })
})

describe('entretien', () => {
  it('planifie une intervention future sur un contrat actif', async () => {
    const result = ready(await prepareSarahAction(ORG, 'maintenance_intervention_create', { contract_id: 'k1', date: '2999-05-12', note: 'Changer le filtre' }))
    expect(result.description).toContain('12/05/2999 sur le contrat « Contrat chaudière » (Martin)')
    expect(result.payload).toEqual({ contract_id: 'k1', date: '2999-05-12', note: 'Changer le filtre' })
    expect(reply(await prepareSarahAction(ORG, 'maintenance_intervention_create', { contract_id: 'k1', date: '2020-05-12' }))).toContain('est passée')
    expect(reply(await prepareSarahAction(ORG, 'maintenance_intervention_create', { contract_id: 'k1' }))).toContain('Quel jour')
    state.tables.maintenance_contracts = [{ ...contract, status: 'suspendu' }]
    expect(reply(await prepareSarahAction(ORG, 'maintenance_intervention_create', { contract_id: 'k1', date: '2999-05-12' }))).toContain('n’est pas actif')
    expect(todayParis() < '2999-05-12').toBe(true)
  })

  it('facture une intervention réalisée avec le montant du contrat', async () => {
    const result = ready(await prepareSarahAction(ORG, 'maintenance_intervention_bill', { intervention_id: 'v1' }))
    expect(result.description).toContain('180,00 € HT')
    expect(result.payload).toEqual({ intervention_id: 'v1' })
  })

  it('refuse une intervention déjà facturée, non réalisée ou sans montant', async () => {
    const bill = () => prepareSarahAction(ORG, 'maintenance_intervention_bill', { intervention_id: 'v1' })
    state.tables.maintenance_interventions = [{ ...intervention, invoice_id: 'f9' }]
    expect(reply(await bill())).toContain('déjà facturée')
    state.tables.maintenance_interventions = [{ ...intervention, statut: 'planifiée' }]
    expect(reply(await bill())).toContain('pas marquée réalisée')
    state.tables.maintenance_interventions = [{ ...intervention, contract: { ...intervention.contract, montant_ht: null } }]
    expect(reply(await bill())).toContain('Aucun montant')
    state.tables.maintenance_interventions = [intervention]
    expect(reply(await prepareSarahAction('org-2', 'maintenance_intervention_bill', { intervention_id: 'v1' }))).toContain('Je ne retrouve pas')
  })
})

describe('suggestions contextuelles', () => {
  const labels = (type: string, permissions: string[], status: string) =>
    getSarahSuggestions({ label: 'Page', context: { type, status } as never }, permissions).map(s => s.label)

  it('propose de changer une ligne seulement sur un brouillon éditable', () => {
    expect(labels('quote', ['quotes.view', 'quotes.edit'], 'brouillon')).toContain('Changer une ligne')
    expect(labels('quote', ['quotes.view', 'quotes.edit'], 'envoyé')).not.toContain('Changer une ligne')
    expect(labels('quote', ['quotes.view'], 'brouillon')).not.toContain('Changer une ligne')
  })

  it('propose l’avoir seulement sur une facture émise, avec la permission', () => {
    expect(labels('invoice', ['invoices.view', 'invoices.create_credit'], 'envoyée')).toContain('Faire un avoir')
    expect(labels('invoice', ['invoices.view', 'invoices.create_credit'], 'brouillon')).not.toContain('Faire un avoir')
    expect(labels('invoice', ['invoices.view'], 'envoyée')).not.toContain('Faire un avoir')
  })
})
