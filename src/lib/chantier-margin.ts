import { roundMoney } from '@/lib/utils/money'

export type BudgetMargin = {
  marginEur: number
  marginPct: number
  targetMarginPct: number
  costBudget: number
  atRisk: boolean
}

/** Budget de vente moins coûts déjà saisis, jamais une prévision du coût final. */
export function getBudgetMargin(budgetHt: number, costHt: number, targetMarginPct = 30) {
  if (!Number.isFinite(budgetHt) || budgetHt <= 0 || !Number.isFinite(costHt) || costHt < 0) return null
  const budget = roundMoney(budgetHt)
  if (budget <= 0) return null
  const costs = roundMoney(costHt)
  const target = Number.isFinite(targetMarginPct) && targetMarginPct >= 0 && targetMarginPct <= 99 ? targetMarginPct : 30
  const marginEur = roundMoney(budget - costs)
  const marginPct = marginEur / budget
  return {
    marginEur,
    marginPct,
    targetMarginPct: target,
    costBudget: roundMoney(budget * (1 - target / 100)),
    atRisk: costs > roundMoney(budget * (1 - target / 100)),
  }
}
