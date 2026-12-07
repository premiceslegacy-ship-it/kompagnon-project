import type { SupabaseClient } from '@supabase/supabase-js'
import { roundMoney } from '@/lib/utils/money'

type ChantierBudgetSource = { id?: string; budget_ht: number | null; quote_id: string | null }
type ContractQuote = { id: string; parent_quote_id: string | null; total_ht: number | null; status: string }
export type ChantierContractBudget = { budgetHt: number; quoteIds: string[]; amendmentCount: number; amendmentsHt: number; isContract: boolean }
const AGREED_STATUSES = ['accepted', 'converted', 'fully_invoiced']

/** Le budget manuel reste la référence sans devis accepté. Un devis accepté inclut ses avenants acceptés. */
export async function getChantierContractBudgets(supabase: SupabaseClient, orgId: string, chantiers: ChantierBudgetSource[]) {
  const roots = [...new Set(chantiers.map(c => c.quote_id).filter((id): id is string => Boolean(id)))]
  const quotes = new Map<string, ContractQuote>()
  if (roots.length > 0) {
    const { data, error } = await supabase.from('quotes').select('id,parent_quote_id,total_ht,status')
      .eq('organization_id', orgId).in('id', roots)
    if (error) throw new Error('Impossible de charger les devis du chantier.')
    for (const quote of data ?? []) quotes.set(quote.id, quote)
    let frontier = roots.filter(id => AGREED_STATUSES.includes(quotes.get(id)?.status ?? ''))
    while (frontier.length > 0) {
      const { data: children, error: childrenError } = await supabase.from('quotes')
        .select('id,parent_quote_id,total_ht,status').eq('organization_id', orgId)
        .in('parent_quote_id', frontier).in('status', AGREED_STATUSES)
      if (childrenError) throw new Error('Impossible de charger les avenants acceptés du chantier.')
      frontier = []
      for (const quote of children ?? []) {
        if (quotes.has(quote.id)) continue
        quotes.set(quote.id, quote)
        frontier.push(quote.id)
      }
    }
  }
  const childrenByParent = new Map<string, ContractQuote[]>()
  for (const quote of quotes.values()) {
    if (!quote.parent_quote_id || !AGREED_STATUSES.includes(quote.status)) continue
    const siblings = childrenByParent.get(quote.parent_quote_id) ?? []
    siblings.push(quote)
    childrenByParent.set(quote.parent_quote_id, siblings)
  }
  return chantiers.map(chantier => {
    const root = chantier.quote_id ? quotes.get(chantier.quote_id) : null
    const agreed = root && AGREED_STATUSES.includes(root.status)
    const quoteIds = root ? [root.id] : []
    const visited = new Set(quoteIds)
    let amendmentsCents = 0
    if (agreed) {
      for (let cursor = 0; cursor < quoteIds.length; cursor++) {
        for (const quote of childrenByParent.get(quoteIds[cursor]) ?? []) {
          if (visited.has(quote.id)) continue
          visited.add(quote.id)
          quoteIds.push(quote.id)
          amendmentsCents += Math.round((quote.total_ht ?? 0) * 100)
        }
      }
    }
    return {
      budgetHt: agreed ? roundMoney((root.total_ht ?? 0) + amendmentsCents / 100) : roundMoney(chantier.budget_ht ?? 0),
      quoteIds,
      amendmentCount: Math.max(0, quoteIds.length - 1),
      amendmentsHt: amendmentsCents / 100,
      isContract: Boolean(agreed),
    } satisfies ChantierContractBudget
  })
}

export async function getChantierContractBudget(supabase: SupabaseClient, orgId: string, chantier: ChantierBudgetSource) {
  const [budget] = await getChantierContractBudgets(supabase, orgId, [chantier])
  return budget
}
