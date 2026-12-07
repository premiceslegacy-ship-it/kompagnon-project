import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getChantierContractBudgets } from '@/lib/data/queries/chantier-contract-budget'

type QuoteRow = { id: string; organization_id: string; parent_quote_id: string | null; total_ht: number; status: string }
function clientFor(rows: QuoteRow[], fail = false) {
  return {
    from() {
      let selected = rows
      const query = {
        select() { return query },
        eq(field: keyof QuoteRow, value: string) { selected = selected.filter(row => row[field] === value); return query },
        in(field: keyof QuoteRow, values: string[]) { selected = selected.filter(row => values.includes(String(row[field]))); return query },
        then(resolve: (result: { data: QuoteRow[]; error: object | null }) => unknown) {
          return Promise.resolve(resolve({ data: selected, error: fail ? { message: 'unavailable' } : null }))
        },
      }
      return query
    },
  } as unknown as SupabaseClient
}

const rows: QuoteRow[] = [
  { id: 'initial', organization_id: 'a', parent_quote_id: null, total_ht: 10000, status: 'converted' },
  { id: 'accepted', organization_id: 'a', parent_quote_id: 'initial', total_ht: 500.01, status: 'accepted' },
  { id: 'nested', organization_id: 'a', parent_quote_id: 'accepted', total_ht: 99.99, status: 'fully_invoiced' },
  { id: 'draft', organization_id: 'a', parent_quote_id: 'initial', total_ht: 900, status: 'draft' },
  { id: 'refused', organization_id: 'a', parent_quote_id: 'initial', total_ht: 800, status: 'refused' },
  { id: 'foreign', organization_id: 'b', parent_quote_id: 'initial', total_ht: 100000, status: 'accepted' },
]

describe('référence contractuelle du chantier', () => {
  it('inclut seulement les avenants acceptés, y compris les descendants, sans mélanger les organisations', async () => {
    const [contract, manual] = await getChantierContractBudgets(clientFor(rows), 'a', [
      { quote_id: 'initial', budget_ht: 10000 },
      { quote_id: null, budget_ht: 700 },
    ])
    expect(contract).toEqual({ budgetHt: 10600, quoteIds: ['initial', 'accepted', 'nested'], amendmentCount: 2, amendmentsHt: 600, isContract: true })
    expect(manual).toEqual({ budgetHt: 700, quoteIds: [], amendmentCount: 0, amendmentsHt: 0, isContract: false })
  })

  it('conserve le budget manuel quand le devis lié n’est pas accepté et ne le modifie pas en base', async () => {
    const [budget] = await getChantierContractBudgets(clientFor(rows), 'a', [{ quote_id: 'draft', budget_ht: 650 }])
    expect(budget).toEqual({ budgetHt: 650, quoteIds: ['draft'], amendmentCount: 0, amendmentsHt: 0, isContract: false })
  })

  it('ne présente pas une panne de lecture comme un budget fiable', async () => {
    await expect(getChantierContractBudgets(clientFor(rows, true), 'a', [{ quote_id: 'initial', budget_ht: 10000 }])).rejects.toThrow('Impossible de charger les devis du chantier.')
  })
})
