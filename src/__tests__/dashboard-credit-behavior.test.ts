import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { dateParis, todayParis } from '@/lib/utils'

const mocks = vi.hoisted(() => ({ getIssuedInvoiceCreditTotals: vi.fn() }))
vi.mock('@/lib/data/queries/invoices', () => ({ getIssuedInvoiceCreditTotals: mocks.getIssuedInvoiceCreditTotals }))

import { getDashboardStats } from '@/lib/data/queries/dashboard'

type InvoiceRow = {
  id: string
  issue_date?: string
  invoice_type: string
  total_ttc: number
  total_paid: number
  status: string
  number?: string | null
  title?: string | null
  due_date?: string | null
  sent_at?: string | null
  client_id?: string | null
}

type QueryResult = { data: unknown; error: { code: string } | null }
type DashboardFixtures = {
  pointages?: Array<Record<string, unknown>>
  plannings?: Array<Record<string, unknown>>
  pointageErrorAtOffset?: number
}

function dashboardClient(
  monthInvoices: InvoiceRow[],
  overdueInvoices: InvoiceRow[],
  fixtures: DashboardFixtures = {},
): SupabaseClient {
  const makeQuery = (table: string) => {
    const filters = new Map<string, unknown>()
    const orders: Array<{ column: string; ascending: boolean }> = []
    let range: [number, number] | null = null
    let limit: number | null = null
    const readValue = (row: Record<string, unknown>, path: string) =>
      path.split('.').reduce((value: unknown, key: string) => {
        return value !== null && typeof value === 'object' ? Reflect.get(value, key) : undefined
      }, row)
    const rows = () => {
      if (table === 'invoices') {
        const start = filters.get('gte:issue_date')
        const end = filters.get('lt:issue_date')
        if (typeof start === 'string' && typeof end === 'string') {
          return monthInvoices.filter(invoice => invoice.issue_date != null && invoice.issue_date >= start && invoice.issue_date < end)
        }
        if (filters.get('eq:invoice_type') === 'acompte') return []
        return overdueInvoices
      }

      const source = table === 'chantier_pointages'
        ? fixtures.pointages ?? []
        : table === 'chantier_plannings'
          ? fixtures.plannings ?? []
          : []
      const filtered = source.filter(row => {
        for (const [key, expected] of filters) {
          const separator = key.indexOf(':')
          const operator = key.slice(0, separator)
          const column = key.slice(separator + 1)
          const value = readValue(row, column)
          if (operator === 'eq' && value !== expected) return false
          if (operator === 'gte' && String(value) < String(expected)) return false
          if (operator === 'lt' && String(value) >= String(expected)) return false
        }
        return true
      })
      if (orders.length > 0) {
        filtered.sort((left, right) => {
          for (const order of orders) {
            const a = readValue(left, order.column)
            const b = readValue(right, order.column)
            const result = String(a ?? '').localeCompare(String(b ?? ''))
            if (result !== 0) return order.ascending ? result : -result
          }
          return 0
        })
      }
      return filtered
    }
    const query = {
      select(_columns?: string) { return this },
      eq(column: string, value: unknown) { filters.set(`eq:${column}`, value); return this },
      gte(column: string, value: unknown) { filters.set(`gte:${column}`, value); return this },
      lt(column: string, value: unknown) { filters.set(`lt:${column}`, value); return this },
      in(_column: string, _values: readonly unknown[]) { return this },
      or(_filters: string) { return this },
      order(column: string, options?: { ascending?: boolean }) {
        orders.push({ column, ascending: options?.ascending !== false })
        return this
      },
      range(from: number, to: number) { range = [from, to]; return this },
      limit(count: number) { limit = count; return this },
      not(_column: string, _operator: string, _value: unknown) { return this },
      lte(_column: string, _value: unknown) { return this },
      is(_column: string, _value: unknown) { return this },
      gt(_column: string, _value: unknown) { return this },
      single() { return Promise.resolve({ data: rows()[0] ?? null, error: null }) },
      then(resolve?: (result: QueryResult) => unknown) {
        const allRows = rows()
        const data = range
          ? allRows.slice(range[0], range[1] + 1)
          : allRows.slice(0, Math.min(limit ?? 1000, 1000))
        const error = table === 'chantier_pointages' && range?.[0] === fixtures.pointageErrorAtOffset
          ? { code: 'timeout' }
          : null
        return Promise.resolve({ data, error } satisfies QueryResult).then(resolve)
      },
    }
    return query
  }

  return { from: makeQuery } as unknown as SupabaseClient
}

beforeEach(() => {
  mocks.getIssuedInvoiceCreditTotals.mockReset().mockResolvedValue(new Map([
    ['fully-credited', 322.55],
    ['partially-credited', 300],
  ]))
})

describe('chiffres de facturation du tableau de bord', () => {
  it('signe les avoirs à leur date d’émission et limite les relances au reste dû réel', async () => {
    const client = dashboardClient([
      { id: 'nov-issued', issue_date: '2026-11-01', invoice_type: 'standard', total_ttc: 120, total_paid: 120, status: 'paid' },
      { id: 'nov-credit', issue_date: '2026-11-30', invoice_type: 'avoir', total_ttc: 40, total_paid: 40, status: 'paid' },
      { id: 'oct-last-day', issue_date: '2026-10-31', invoice_type: 'standard', total_ttc: 240, total_paid: 0, status: 'sent' },
    ], [
      { id: 'fully-credited', invoice_type: 'standard', total_ttc: 422.55, total_paid: 100, status: 'overdue', due_date: '2000-01-01' },
      { id: 'partially-credited', invoice_type: 'standard', total_ttc: 422.55, total_paid: 100, status: 'overdue', due_date: '2000-01-01' },
      { id: 'credit-note', invoice_type: 'avoir', total_ttc: 322.55, total_paid: 0, status: 'overdue', due_date: '2000-01-01' },
    ])

    const stats = await getDashboardStats('2026-11', {
      client,
      orgId: 'dashboard-test-org',
      canViewChantierRisks: false,
    })

    expect(stats.caMois).toBe(80)
    expect(stats.encaisseMois).toBe(120)
    expect(stats.facturesEnRetard).toBe(1)
    expect(stats.urgentItems.filter(item => item.type === 'overdue_invoice').map(({ id, amount }) => ({ id, amount })))
      .toEqual([{ id: 'partially-credited', amount: 22.55 }])
  })

  it('propage un échec de vérification des avoirs au lieu de retourner des chiffres financiers à zéro', async () => {
    const unavailableCredits = new Error('Impossible de vérifier les avoirs émis pour ces factures.')
    mocks.getIssuedInvoiceCreditTotals.mockRejectedValueOnce(unavailableCredits)
    const client = dashboardClient([], [
      { id: 'unverified-invoice', invoice_type: 'standard', total_ttc: 120, total_paid: 0, status: 'overdue', due_date: '2000-01-01' },
    ])

    await expect(getDashboardStats('2026-11', {
      client,
      orgId: 'dashboard-test-org',
      canViewChantierRisks: false,
    })).rejects.toBe(unavailableCredits)
  })
  it('uses tenant-scoped pointages beyond the response cap for today and missing-work alerts', async () => {
    const orgId = 'dashboard-test-org'
    const today = todayParis()
    const yesterday = dateParis(Date.now() - 24 * 60 * 60 * 1000)
    const foreignToday = Array.from({ length: 1000 }, (_, index) => ({
      id: `a-today-${String(index).padStart(4, '0')}`,
      chantier_planning_id: null,
      chantier_id: 'foreign-site',
      date: today,
      member_id: null,
      user_id: null,
      chantier: { organization_id: 'other-org' },
    }))
    const foreignPast = Array.from({ length: 1000 }, (_, index) => ({
      id: `a-past-${String(index).padStart(4, '0')}`,
      chantier_id: 'foreign-site',
      date: yesterday,
      member_id: null,
      chantier: { organization_id: 'other-org' },
    }))
    const ownToday = {
      id: 'z-own-today',
      chantier_planning_id: 'today-slot',
      chantier_id: 'own-site',
      date: today,
      member_id: 'member-1',
      user_id: null,
      chantier: { organization_id: orgId },
    }
    const ownPast = {
      id: 'z-own-past',
      chantier_id: 'own-site',
      date: yesterday,
      member_id: 'member-1',
      chantier: { organization_id: orgId },
    }
    const chantier = { id: 'own-site', title: 'Own chantier', organization_id: orgId, is_archived: false, status: 'en_cours' }
    const stats = await getDashboardStats('2026-11', {
      client: dashboardClient([], [], {
        pointages: [...foreignToday, ...foreignPast, ownToday, ownPast],
        plannings: [
          { id: 'today-slot', chantier_id: 'own-site', planned_date: today, member_id: 'member-1', label: 'Today', start_time: '08:00', chantier },
          { id: 'past-slot', chantier_id: 'own-site', planned_date: yesterday, member_id: 'member-1', label: 'Past', chantier },
        ],
      }),
      orgId,
      canViewChantierRisks: false,
    })

    expect(stats.urgentItems.some(item => item.id === 'planning-today-slot')).toBe(false)
    expect(stats.urgentItems.some(item => item.id === 'missing-pointage-past-slot')).toBe(false)
  })
  it('rejects pointage aggregation when a later tenant page fails instead of returning partial alerts', async () => {
    const orgId = 'dashboard-test-org'
    const today = todayParis()
    const pointages = Array.from({ length: 501 }, (_, index) => ({
      id: `own-${String(index).padStart(4, '0')}`,
      chantier_planning_id: null,
      chantier_id: 'own-site',
      date: today,
      member_id: null,
      user_id: null,
      chantier: { organization_id: orgId },
    }))

    await expect(getDashboardStats('2026-11', {
      client: dashboardClient([], [], { pointages, pointageErrorAtOffset: 500 }),
      orgId,
      canViewChantierRisks: false,
    })).rejects.toThrow('Impossible de charger les pointages du tableau de bord.')
  })
})
