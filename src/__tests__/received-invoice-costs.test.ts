import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchReceivedInvoiceCostRows } from '@/lib/data/queries/received-invoice-costs'

const rows = Array.from({ length: 1_201 }, (_, index) => ({
  chantier_id: 'chantier-1',
  invoice_id: `invoice-${Math.floor(index / 100)}`,
  invoice_number: `F-${Math.floor(index / 100)}`,
  supplier_name: 'Supplier',
  invoice_date: '2026-01-01',
  label: `Line ${index}`,
  category: 'materiel' as const,
  allocation_id: `allocation-${index}`,
  allocation_position: index % 100,
  amount_ht_cents: (index + 1) * 100,
  vat_rate: 20,
  source_available: false,
  include_cost: true,
  exclude_expenses: true,
}))

describe('received invoice cost paging', () => {
  it('retains all cost rows beyond PostgREST’s 1,000-row cap', async () => {
    class Query {
      order() { return this }
      async range(from: number, to: number) {
        return { data: rows.slice(from, to + 1), error: null }
      }
    }
    const client = { rpc: () => new Query() } as unknown as SupabaseClient

    const result = await fetchReceivedInvoiceCostRows(client, ['chantier-1'], 'org-1')

    expect(result.reduce((total, row) => total + Number(row.amount_ht_cents), 0)).toBe(72_180_100)
  })
})
