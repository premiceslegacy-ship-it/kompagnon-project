import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChantierExpenseCategory } from '@/lib/chantier-expense-categories'

const PAGE_SIZE = 500

export type ReceivedInvoiceCostRow = {
  chantier_id: string | null
  invoice_id: string
  invoice_number: string
  supplier_name: string
  invoice_date: string
  label: string | null
  category: ChantierExpenseCategory
  allocation_id: string | null
  allocation_position: number
  amount_ht_cents: number | string
  vat_rate: number | string | null
  source_available: boolean
  include_cost: boolean
  exclude_expenses: boolean
}

/** Read every tenant-scoped RPC row in a deterministic order for PostgREST paging. */
export async function fetchReceivedInvoiceCostRows(
  supabase: SupabaseClient,
  chantierIds: string[],
  organizationId: string,
): Promise<ReceivedInvoiceCostRow[]> {
  if (chantierIds.length === 0) return []
  if (chantierIds.length > 500) throw new Error('La liste de chantiers dépasse la limite de lecture fournisseur.')

  const rows: ReceivedInvoiceCostRow[] = []
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await supabase.rpc('get_received_invoice_costs_for_chantiers', {
      p_chantier_ids: chantierIds,
      p_organization_id: organizationId,
    })
      .order('invoice_id', { ascending: true })
      .order('include_cost', { ascending: true })
      .order('allocation_position', { ascending: true })
      .order('allocation_id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) {
      console.error('[fetchReceivedInvoiceCostRows]', { code: error.code })
      throw new Error('Impossible de charger toutes les lignes de coûts fournisseurs.')
    }

    const page = (data ?? []) as ReceivedInvoiceCostRow[]
    rows.push(...page)
    if (page.length < PAGE_SIZE) return rows
  }
}
