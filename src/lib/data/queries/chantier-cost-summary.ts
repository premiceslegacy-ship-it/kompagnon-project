import type { ChantierExpenseCategory } from '@/lib/chantier-expense-categories'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getBudgetMargin, type BudgetMargin } from '@/lib/chantier-margin'
import { roundMoney } from '@/lib/utils/money'
import { getChantierContractBudgets } from './chantier-contract-budget'
import { fetchReceivedInvoiceCostRows } from './received-invoice-costs'

type Chantier = { id: string; budget_ht: number | null; quote_id: string | null; target_margin_pct: number | null }
type ExpenseCostRow = { id: string; chantier_id: string; amount_ht: number | null; category: ChantierExpenseCategory; received_invoice_id: string | null }
type PointageCostRow = { id: string; chantier_id: string; hours: number | null; rate_snapshot: number | null }

const COST_PAGE_SIZE = 500

async function fetchExpenseCostRows(supabase: SupabaseClient, orgId: string, ids: string[]): Promise<ExpenseCostRow[]> {
  const rows: ExpenseCostRow[] = []
  let afterId: string | null = null
  while (true) {
    let query = supabase.from('chantier_expenses')
      .select('id,chantier_id,amount_ht,category,received_invoice_id')
      .eq('organization_id', orgId)
      .in('chantier_id', ids)
      .order('id', { ascending: true })
      .limit(COST_PAGE_SIZE)
    if (afterId) query = query.gt('id', afterId)
    const { data, error } = await query
    if (error) throw new Error('Impossible de charger toutes les dépenses des chantiers.')
    const page = (data ?? []) as ExpenseCostRow[]
    rows.push(...page)
    if (page.length < COST_PAGE_SIZE) return rows
    afterId = page[page.length - 1].id
  }
}

async function fetchPointageCostRows(supabase: SupabaseClient, ids: string[]): Promise<PointageCostRow[]> {
  const rows: PointageCostRow[] = []
  let afterId: string | null = null
  while (true) {
    let query = supabase.from('chantier_pointages')
      .select('id,chantier_id,hours,rate_snapshot')
      .in('chantier_id', ids)
      .order('id', { ascending: true })
      .limit(COST_PAGE_SIZE)
    if (afterId) query = query.gt('id', afterId)
    const { data, error } = await query
    if (error) throw new Error('Impossible de charger toutes les heures des chantiers.')
    const page = (data ?? []) as PointageCostRow[]
    rows.push(...page)
    if (page.length < COST_PAGE_SIZE) return rows
    afterId = page[page.length - 1].id
  }
}


/** Même autorité fournisseur pour l'accueil et Sarah, y compris derrière le cache de l'organisation. */
export async function getChantierCostSummaries(supabase: SupabaseClient, orgId: string, chantiers: Chantier[], fallbackHourlyRate: number) {
  const result = new Map<string, { budgetHt: number; costTotal: number; costMaterial: number; costSubcontract: number; costOther: number; margin: BudgetMargin | null }>()
  for (let offset = 0; offset < chantiers.length; offset += 500) {
    const batch = chantiers.slice(offset, offset + 500)
    const ids = batch.map(c => c.id)
    const [expenses, hours, suppliers, budgets] = await Promise.all([
      fetchExpenseCostRows(supabase, orgId, ids),
      fetchPointageCostRows(supabase, ids),
      fetchReceivedInvoiceCostRows(supabase, ids, orgId),
      getChantierContractBudgets(supabase, orgId, batch),
    ])
    const authoritativeInvoices = new Set(suppliers.filter(row => row.exclude_expenses).map(row => row.invoice_id))
    const amounts = new Map(ids.map(id => [id, { total: 0, material: 0, subcontract: 0, other: 0 }]))
    for (const expense of expenses) {
      if (expense.received_invoice_id && authoritativeInvoices.has(expense.received_invoice_id)) continue
      const cost = amounts.get(expense.chantier_id)
      if (!cost) continue
      const value = Number(expense.amount_ht ?? 0)
      cost.total += value
      if (expense.category === 'materiel') cost.material += value
      else if (expense.category === 'sous_traitance') cost.subcontract += value
      else cost.other += value
    }
    for (const supplier of suppliers) {
      if (!supplier.include_cost || !supplier.chantier_id) continue
      const cost = amounts.get(supplier.chantier_id)
      if (!cost) continue
      const value = Number(supplier.amount_ht_cents) / 100
      cost.total += value
      if (supplier.category === 'materiel') cost.material += value
      else if (supplier.category === 'sous_traitance') cost.subcontract += value
      else cost.other += value
    }
    for (const entry of hours) {
      const cost = amounts.get(entry.chantier_id)
      if (cost) cost.total += Number(entry.hours ?? 0) * Number(entry.rate_snapshot ?? fallbackHourlyRate)
    }
    batch.forEach((chantier, index) => {
      const costs = amounts.get(chantier.id)!
      const budgetHt = budgets[index].budgetHt
      const costTotal = roundMoney(costs.total)
      result.set(chantier.id, {
        budgetHt,
        costTotal,
        costMaterial: roundMoney(costs.material),
        costSubcontract: roundMoney(costs.subcontract),
        costOther: roundMoney(costs.other),
        margin: getBudgetMargin(budgetHt, costTotal, chantier.target_margin_pct ?? 30),
      })
    })
  }
  return result
}
