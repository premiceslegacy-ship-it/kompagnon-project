import { beforeEach, describe, expect, it, vi } from 'vitest'

const { state, mutation } = vi.hoisted(() => {
  const state = {
    tables: {} as Record<string, Array<Record<string, unknown>>>,
    calls: [] as Array<{ name: string; args: unknown[] }>,
  }
  const mutation = (name: string, result: unknown) =>
    vi.fn(async (...args: unknown[]) => { state.calls.push({ name, args }); return result })
  return { state, mutation }
})

vi.mock('@/lib/data/queries/membership', () => ({
  hasPermission: async () => true,
  getCurrentMembershipContext: async () => null,
}))
vi.mock('@/lib/data/queries/clients', () => ({
  getCurrentOrganizationId: async () => 'org-1',
  getClientById: async () => null,
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from(table: string) {
      let rows = [...(state.tables[table] ?? [])]
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => { rows = rows.filter(row => row[column] === value); return query },
        neq: (column: string, value: unknown) => { rows = rows.filter(row => row[column] !== value); return query },
        is: (column: string, value: unknown) => { rows = rows.filter(row => (row[column] ?? null) === value); return query },
        order: (column: string, options?: { ascending?: boolean }) => {
          rows = [...rows].sort((a, b) => (Number(a[column]) - Number(b[column])) * (options?.ascending === false ? -1 : 1))
          return query
        },
        limit: (count: number) => { rows = rows.slice(0, count); return query },
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        then: (resolve: (value: { data: unknown; error: null }) => unknown) => resolve({ data: rows, error: null }),
      }
      return query
    },
  }),
}))
vi.mock('@/lib/data/mutations/quotes', () => ({
  createQuote: vi.fn(), upsertQuoteSection: vi.fn(), markQuoteAccepted: vi.fn(), sendQuote: vi.fn(), duplicateQuote: vi.fn(), archiveQuote: vi.fn(),
  upsertQuoteItem: mutation('upsertQuoteItem', { itemId: 'i9', error: null }),
  deleteQuoteItem: mutation('deleteQuoteItem', { error: null }),
}))
vi.mock('@/lib/data/mutations/invoice-adjustments', () => ({
  createQuoteBalanceInvoice: vi.fn(),
  createInvoiceCreditNote: mutation('createInvoiceCreditNote', { invoiceId: 'a1', error: null }),
}))
vi.mock('@/lib/data/mutations/recurring', () => ({
  toggleRecurringActive: mutation('toggleRecurringActive', { error: null }),
  postponeNextSendDate: mutation('postponeNextSendDate', { error: null }),
}))
vi.mock('@/lib/data/mutations/maintenance', () => ({
  createIntervention: mutation('createIntervention', { id: 'v9', error: null }),
  billMaintenanceIntervention: mutation('billMaintenanceIntervention', { invoiceId: 'f9', error: null }),
}))

import { executeSarahActionPayload } from '@/lib/sarah/actions'

const calls = (name: string) => state.calls.filter(call => call.name === name).map(call => call.args)

beforeEach(() => {
  state.calls = []
  state.tables = {
    quotes: [{ id: 'q1', organization_id: 'org-1', number: 'DEV-1', title: 'Cuisine', status: 'draft', total_ht: 5000, total_ttc: 6000 }],
    quote_items: [
      { id: 'i1', quote_id: 'q1', section_id: 's1', type: 'material', material_id: 'mat1', labor_rate_id: null, designation: 'Douche', details: 'Receveur extra-plat', description: 'Douche\nReceveur extra-plat', quantity: 1, unit: 'u', unit_price: 1200, vat_rate: 10, position: 3, length_m: null, width_m: null, height_m: null, metal_grid_id: null },
    ],
    invoices: [{ id: 'f1', organization_id: 'org-1', number: 'FAC-1', status: 'sent', invoice_type: 'standard', total_ttc: 2400 }],
    recurring_invoices: [{ id: 'r1', organization_id: 'org-1', title: 'Chaudière', is_active: false, next_send_date: '2020-01-01', cancelled_at: null }],
    maintenance_contracts: [{ id: 'k1', organization_id: 'org-1', title: 'Contrat', status: 'actif' }],
    maintenance_interventions: [{
      id: 'v1', organization_id: 'org-1', date_intervention: '2026-01-10', statut: 'réalisée', invoice_id: null, billable_amount_ht: 200,
      contract: { id: 'k1', title: 'Contrat', client_id: 'cl1', chantier_id: 'c1', montant_ht: 180 },
    }],
  }
})

describe('exécution des actions de gestion', () => {
  it('modifie une ligne en gardant ses autres champs', async () => {
    const result = await executeSarahActionPayload('quote_item_update', { quote_id: 'q1', item_id: 'i1', unit_price: 1500 })
    expect(result.ok).toBe(true)
    expect(result.deepLink).toBe('/finances/quote-editor?id=q1')
    expect(calls('upsertQuoteItem')[0][0]).toMatchObject({
      id: 'i1', quote_id: 'q1', section_id: 's1', type: 'material', material_id: 'mat1',
      designation: 'Douche', description: 'Douche\nReceveur extra-plat', quantity: 1, unit_price: 1500, vat_rate: 10, position: 3,
    })
  })

  it('reconstruit la description quand le libellé change', async () => {
    await executeSarahActionPayload('quote_item_update', { quote_id: 'q1', item_id: 'i1', designation: 'Douche italienne' })
    const sent = calls('upsertQuoteItem')[0][0] as Record<string, unknown>
    expect(sent.designation).toBe('Douche italienne')
    expect(sent.description).toBeUndefined()
  })

  it('ajoute une ligne à la suite, avec la TVA de la dernière', async () => {
    const result = await executeSarahActionPayload('quote_item_add', { quote_id: 'q1', designation: 'Évacuation', quantity: 2, unit_price: 60 })
    expect(result.ok).toBe(true)
    expect(calls('upsertQuoteItem')[0][0]).toMatchObject({ quote_id: 'q1', type: 'custom', designation: 'Évacuation', quantity: 2, unit_price: 60, vat_rate: 10, position: 4, section_id: 's1' })
  })

  it('retire une ligne', async () => {
    expect((await executeSarahActionPayload('quote_item_remove', { quote_id: 'q1', item_id: 'i1' })).ok).toBe(true)
    expect(calls('deleteQuoteItem')).toEqual([['i1', 'q1']])
  })

  it('ne touche pas à un devis envoyé, même si la carte était valide avant', async () => {
    state.tables.quotes = [{ ...state.tables.quotes[0], status: 'sent' }]
    const result = await executeSarahActionPayload('quote_item_remove', { quote_id: 'q1', item_id: 'i1' })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('n’est plus un brouillon')
    expect(calls('deleteQuoteItem')).toEqual([])
  })

  it('crée l’avoir et ouvre son brouillon', async () => {
    const result = await executeSarahActionPayload('credit_note', { invoice_id: 'f1', reason: 'Erreur de prix' })
    expect(result).toMatchObject({ ok: true, deepLink: '/finances/invoice-editor?id=a1' })
    expect(calls('createInvoiceCreditNote')).toEqual([['f1', 'Erreur de prix']])
  })

  it('reprend une facturation avec sa nouvelle date', async () => {
    const result = await executeSarahActionPayload('recurring_invoice_update', { recurring_id: 'r1', operation: 'resume', date: '2999-02-01' })
    expect(result.ok).toBe(true)
    expect(calls('toggleRecurringActive')).toEqual([['r1', true]])
    expect(calls('postponeNextSendDate')).toEqual([['r1', '2999-02-01']])
  })

  it('met en pause et décale', async () => {
    state.tables.recurring_invoices = [{ ...state.tables.recurring_invoices[0], is_active: true, next_send_date: '2999-01-01' }]
    await executeSarahActionPayload('recurring_invoice_update', { recurring_id: 'r1', operation: 'pause' })
    await executeSarahActionPayload('recurring_invoice_update', { recurring_id: 'r1', operation: 'postpone', date: '2999-03-01' })
    expect(calls('toggleRecurringActive')).toEqual([['r1', false]])
    expect(calls('postponeNextSendDate')).toEqual([['r1', '2999-03-01']])
  })

  it('planifie et facture une intervention d’entretien', async () => {
    const planned = await executeSarahActionPayload('maintenance_intervention_create', { contract_id: 'k1', date: '2999-05-12', note: 'Filtre' })
    expect(planned.ok).toBe(true)
    expect(calls('createIntervention')[0]).toEqual(['k1', { date_intervention: '2999-05-12', statut: 'planifiée', observations: 'Filtre' }])
    const billed = await executeSarahActionPayload('maintenance_intervention_bill', { intervention_id: 'v1' })
    expect(billed).toMatchObject({ ok: true, deepLink: '/finances/invoice-editor?id=f9' })
    expect(calls('billMaintenanceIntervention')).toEqual([['v1']])
  })
})
