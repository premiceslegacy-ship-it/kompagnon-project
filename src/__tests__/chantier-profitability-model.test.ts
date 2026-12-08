import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { selectIssuedProfitabilityInvoices, signedProfitabilityInvoiceHt, sumSupplierCostsByCategory } from '@/lib/chantier-profitability-model'

const queryMocks = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  createClient: vi.fn(),
  getCurrentOrganizationId: vi.fn(),
  hasPermission: vi.fn(),
  canManageLaborRates: vi.fn(),
  fetchReceivedInvoiceCostRows: vi.fn(),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: queryMocks.createAdminClient }))
vi.mock('@/lib/supabase/server', () => ({ createClient: queryMocks.createClient }))
vi.mock('@/lib/data/queries/clients', () => ({ getCurrentOrganizationId: queryMocks.getCurrentOrganizationId }))
vi.mock('@/lib/data/queries/membership', () => ({ hasPermission: queryMocks.hasPermission, canManageLaborRates: queryMocks.canManageLaborRates }))
vi.mock('@/lib/data/queries/received-invoice-costs', () => ({
  fetchReceivedInvoiceCostRows: queryMocks.fetchReceivedInvoiceCostRows,
}))

import { getChantierProfitability } from '@/lib/data/queries/chantier-profitability'

const invoice = (overrides: Partial<{
  id: string
  status: string
  invoice_type: string | null
  is_credit_note: boolean | null
  total_ht: number | null
}> = {}) => ({
  id: 'invoice-1',
  status: 'sent',
  invoice_type: 'standard',
  is_credit_note: false,
  total_ht: 100,
  ...overrides,
})

describe('chantier issued revenue model', () => {
  it('excludes drafts and cancelled documents while retaining issued statuses', () => {
    const issued = selectIssuedProfitabilityInvoices([
      invoice({ id: 'draft', status: 'draft' }),
      invoice({ id: 'cancelled', status: 'cancelled' }),
      invoice({ id: 'sent', status: 'sent' }),
      invoice({ id: 'viewed', status: 'viewed' }),
      invoice({ id: 'partial', status: 'partial' }),
      invoice({ id: 'paid', status: 'paid' }),
      invoice({ id: 'overdue', status: 'overdue' }),
    ])
    expect(issued.map(({ id }) => id)).toEqual(['sent', 'viewed', 'partial', 'paid', 'overdue'])
  })

  it('deduplicates duplicate invoice rows without losing the first result', () => {
    const duplicate = invoice({ id: 'same', total_ht: 100 })
    expect(selectIssuedProfitabilityInvoices([duplicate, { ...duplicate, total_ht: 200 }])).toEqual([duplicate])
  })

  it('subtracts issued credit notes and never counts a draft as revenue', () => {
    expect(signedProfitabilityInvoiceHt(invoice({ status: 'draft', total_ht: 100 }))).toBe(0)
    expect(signedProfitabilityInvoiceHt(invoice({ status: 'sent', invoice_type: 'avoir', total_ht: 100 }))).toBe(-100)
    expect(signedProfitabilityInvoiceHt(invoice({ status: 'paid', is_credit_note: true, total_ht: -45 }))).toBe(-45)
    expect(signedProfitabilityInvoiceHt(invoice({ status: 'sent', total_ht: null }))).toBe(0)
  })
})

describe('supplier invoice allocation categories', () => {
  it('keeps mixed supplier invoice allocations in their selected cost categories', () => {
    expect(sumSupplierCostsByCategory([
      { category: 'materiel', amountHt: 80.25 },
      { category: 'sous_traitance', amountHt: 125 },
      { category: 'location', amountHt: 20 },
      { category: 'transport', amountHt: 4.75 },
      { category: 'autre', amountHt: 10 },
    ])).toEqual({
      materiel: 80.25,
      sous_traitance: 125,
      location: 20,
      transport: 4.75,
      autre: 10,
    })
  })
})

describe('chantier profitability query aggregation', () => {
  it('includes all quote costs and issued root/amendment invoices beyond response caps without double-counting', async () => {
    type TestRow = Record<string, unknown>
    const makeId = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
    const orgId = makeId(1)
    const chantierId = makeId(2)
    const rootQuoteId = makeId(3)
    const amendmentIds = Array.from({ length: 105 }, (_, index) => makeId(index + 10))
    const quoteIds = [rootQuoteId, ...amendmentIds]
    const quoteRows: TestRow[] = [
      { id: rootQuoteId, parent_quote_id: null, total_ht: 1000, status: 'accepted', organization_id: orgId },
      ...amendmentIds.map(id => ({ id, parent_quote_id: rootQuoteId, total_ht: 10, status: 'accepted', organization_id: orgId })),
    ]
    const quoteItems: TestRow[] = Array.from({ length: 1001 }, (_, index) => ({
      id: makeId(index + 1000),
      quote_id: quoteIds[index % quoteIds.length],
      type: 'material',
      quantity: 1,
      unit_cost_ht: 1,
    }))
    const invoices: TestRow[] = Array.from({ length: 1001 }, (_, index) => ({
      id: makeId(index + 5000),
      organization_id: orgId,
      chantier_id: index === 0 ? chantierId : null,
      quote_id: quoteIds[index % quoteIds.length],
      status: 'sent',
      invoice_type: 'standard',
      is_credit_note: false,
      total_ht: 1,
      total_ttc: 1,
      total_paid: 0,
      issue_date: '2026-11-01',
    }))
    const tableRows: Record<string, TestRow[]> = {
      chantiers: [{ id: chantierId, organization_id: orgId, budget_ht: 0, quote_id: rootQuoteId }],
      quotes: quoteRows,
      quote_items: quoteItems,
      organizations: [{ id: orgId, default_labor_cost_per_hour: null, default_hourly_rate: null }],
      invoices,
      chantier_pointages: [{ id: makeId(9002), chantier_id: chantierId, user_id: makeId(9000), member_id: null, hours: 16, rate_snapshot: 24, date: '2026-11-01' }],
      memberships: [{ id: makeId(9001), organization_id: orgId, user_id: makeId(9000), is_active: true, labor_cost_per_hour: 45 }],
      profiles: [{ id: makeId(9000), full_name: 'Marc' }],
      chantier_equipe_chantiers: [{ chantier_id: chantierId, equipe: { membres: [{ profile_id: makeId(9000), taux_horaire: 30 }] } }],
    }

    const testClient = {
      from(table: string) {
        const equalities = new Map<string, unknown>()
        const inclusions = new Map<string, readonly unknown[]>()
        const excludedNulls = new Set<string>()
        let order: { column: string; ascending: boolean } | null = null
        let requestedRange: [number, number] | null = null
        let orFilter: string | null = null
        const rows = () => {
          let source = tableRows[table] ?? []
          if (table === 'invoices' && orFilter) {
            const quoteFilter = /quote_id\.in\.\(([^)]+)\)/.exec(orFilter)?.[1]
            const orQuoteIds = new Set(quoteFilter?.split(',') ?? [])
            source = source.filter(row => row.chantier_id === chantierId || orQuoteIds.has(String(row.quote_id)))
          }
          const filtered = source.filter(row => {
            for (const [column, value] of equalities) {
              if (row[column] !== value) return false
            }
            for (const [column, values] of inclusions) {
              if (!values.includes(row[column])) return false
            }
            for (const column of excludedNulls) {
              if (row[column] == null) return false
            }
            return true
          })
          if (order) {
            filtered.sort((left, right) => {
              const result = String(left[order!.column] ?? '').localeCompare(String(right[order!.column] ?? ''))
              return order!.ascending ? result : -result
            })
          }
          return filtered
        }
        const query = {
          select(_columns?: string) { return this },
          eq(column: string, value: unknown) { equalities.set(column, value); return this },
          in(column: string, values: readonly unknown[]) { inclusions.set(column, values); return this },
          not(column: string, operator: string, value: unknown) {
            if (operator === 'is' && value === null) excludedNulls.add(column)
            return this
          },
          order(column: string, options?: { ascending?: boolean }) {
            order = { column, ascending: options?.ascending !== false }
            return this
          },
          range(from: number, to: number) { requestedRange = [from, to]; return this },
          or(filters: string) { orFilter = filters; return this },
          single() { return Promise.resolve({ data: rows()[0] ?? null, error: null }) },
          then(resolve?: (result: { data: TestRow[]; error: null }) => unknown) {
            const allRows = rows()
            const data = requestedRange
              ? allRows.slice(requestedRange[0], requestedRange[1] + 1)
              : allRows.slice(0, 1000)
            return Promise.resolve({ data, error: null }).then(resolve)
          },
        }
        return query
      },
      auth: { getUser: async () => ({ data: { user: { id: makeId(9000) } }, error: null }) },
    } as unknown as SupabaseClient

    queryMocks.createClient.mockResolvedValue(testClient)
    queryMocks.createAdminClient.mockReturnValue(testClient)
    queryMocks.getCurrentOrganizationId.mockResolvedValue(orgId)
    queryMocks.hasPermission.mockResolvedValue(true)
    queryMocks.canManageLaborRates.mockResolvedValue(true)
    queryMocks.fetchReceivedInvoiceCostRows.mockResolvedValue([])

    const profitability = await getChantierProfitability(chantierId)

    expect(profitability).toMatchObject({ budgetCostTotal: 1001, revenueHt: 1001 })
    expect(profitability?.laborByMember[0]).toMatchObject({ ratePerHour: 30, cost: 384, rateEdit: { membershipRatePerHour: 45, teamRatePerHour: 30, organizationRatePerHour: null } })
    queryMocks.canManageLaborRates.mockResolvedValue(false)
    expect((await getChantierProfitability(chantierId))?.laborByMember[0].rateEdit).toBeNull()
    queryMocks.canManageLaborRates.mockResolvedValue(true)
    tableRows.memberships[0].labor_cost_per_hour = null
    tableRows.organizations[0].default_labor_cost_per_hour = 24
    tableRows.chantier_equipe_chantiers = []
    expect((await getChantierProfitability(chantierId))?.laborByMember[0]).toMatchObject({ ratePerHour: 24, cost: 384, rateEdit: { membershipRatePerHour: null, teamRatePerHour: null, organizationRatePerHour: 24 } })
  })
})
