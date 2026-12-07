import type { ChantierExpenseCategory } from '@/lib/chantier-expense-categories'

export type ProfitabilityInvoice = {
  id: string
  status: string
  invoice_type: string | null
  is_credit_note?: boolean | null
  total_ht: number | null
}

const ISSUED_INVOICE_STATUSES: Record<string, true> = {
  sent: true,
  viewed: true,
  partial: true,
  paid: true,
  overdue: true,
}

export function selectIssuedProfitabilityInvoices<T extends ProfitabilityInvoice>(invoices: readonly T[]): T[] {
  const seen = new Set<string>()
  const issued: T[] = []
  for (const invoice of invoices) {
    if (ISSUED_INVOICE_STATUSES[invoice.status] !== true || seen.has(invoice.id)) continue
    seen.add(invoice.id)
    issued.push(invoice)
  }
  return issued
}

export function signedProfitabilityInvoiceHt(invoice: ProfitabilityInvoice): number {
  if (ISSUED_INVOICE_STATUSES[invoice.status] !== true) return 0
  const totalHt = invoice.total_ht ?? 0
  return invoice.invoice_type === 'avoir' || invoice.is_credit_note ? -Math.abs(totalHt) : totalHt
}

export function sumSupplierCostsByCategory(
  costs: readonly { category: ChantierExpenseCategory; amountHt: number }[],
): Record<ChantierExpenseCategory, number> {
  const cents: Record<ChantierExpenseCategory, number> = {
    materiel: 0,
    sous_traitance: 0,
    location: 0,
    transport: 0,
    autre: 0,
  }
  for (const cost of costs) cents[cost.category] += Math.round(cost.amountHt * 100)
  return {
    materiel: cents.materiel / 100,
    sous_traitance: cents.sous_traitance / 100,
    location: cents.location / 100,
    transport: cents.transport / 100,
    autre: cents.autre / 100,
  }
}
