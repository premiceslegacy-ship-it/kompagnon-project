import { EXPENSE_CATEGORIES, type ChantierExpenseCategory } from '@/lib/chantier-expense-categories'
import { z } from 'zod'
import { calculateMonetaryTotals, roundMoney } from '@/lib/utils/money'

export type ReceivedInvoiceAllocation = {
  id?: string
  chantierId: string
  category: ChantierExpenseCategory
  label: string
  amountHt: number
  vatRate: number
}

export type LoadedReceivedInvoiceAllocation = Omit<ReceivedInvoiceAllocation, 'vatRate'> & {
  vatRate: number | null
}

export const RECEIVED_INVOICE_MAX_LINES = 100
export const RECEIVED_INVOICE_MAX_HT_CENTS = 9_999_999_999
export const RECEIVED_INVOICE_SOURCE_BUCKET = 'received-invoice-sources'
export const RECEIVED_INVOICE_SOURCE_MAX_BYTES = 10 * 1024 * 1024

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const receivedInvoiceAllocationSchema: z.ZodType<ReceivedInvoiceAllocation> = z.object({
  id: z.string().uuid().optional(),
  chantierId: z.string().uuid(),
  category: z.custom<ChantierExpenseCategory>((value) =>
    EXPENSE_CATEGORIES.some((expenseCategory) => expenseCategory.value === value),
  ),
  label: z.string().trim().min(1).max(200),
  amountHt: z.number().finite().positive().max(RECEIVED_INVOICE_MAX_HT_CENTS / 100)
    .refine((value) => roundMoney(value) === value),
  vatRate: z.union([z.literal(0), z.literal(5.5), z.literal(10), z.literal(20)]),
}).strict()

export const receivedInvoiceAllocationsSchema = z.array(receivedInvoiceAllocationSchema)
  .min(1)
  .max(RECEIVED_INVOICE_MAX_LINES)

export function moneyToCents(value: number): number | null {
  if (!Number.isFinite(value) || value < 0) return null
  const cents = Math.round(roundMoney(value) * 100)
  return Number.isSafeInteger(cents) && cents <= RECEIVED_INVOICE_MAX_HT_CENTS ? cents : null
}
export function calculateAllocationVatCents(allocations: readonly Pick<ReceivedInvoiceAllocation, 'amountHt' | 'vatRate'>[]): number | null {
  const vat = calculateMonetaryTotals(allocations.map((allocation) => ({
    quantity: 1,
    unit_price: allocation.amountHt,
    vat_rate: allocation.vatRate,
  }))).totalTva
  return moneyToCents(vat)
}

export function centsToMoney(cents: number): number {
  return cents / 100
}

export function parseMoneyInputToCents(value: string): number | null {
  const normalized = value.trim()
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(normalized)) return null
  return moneyToCents(Number(normalized))
}

export function isReceivedInvoiceSourcePath(path: string, organizationId: string, invoiceId: string): boolean {
  if (!UUID_PATTERN.test(organizationId) || !UUID_PATTERN.test(invoiceId)) return false
  return new RegExp(`^${organizationId}/received-invoices/${invoiceId}/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}[.]pdf$`, 'i').test(path)
}

export function verifiedReceivedInvoiceProviderUrl(raw: string | null | undefined, providerEndpoint: string | null | undefined): URL | null {
  if (!raw || !providerEndpoint) return null
  try {
    const source = new URL(raw)
    const provider = new URL(providerEndpoint)
    const hasUserInfo = (value: string) => /^https:\/\/[^/?#]*@/i.test(value)
    if (source.protocol !== 'https:' || provider.protocol !== 'https:') return null
    if (
      hasUserInfo(raw) || hasUserInfo(providerEndpoint)
      || source.origin !== provider.origin || source.username || source.password || source.hash
    ) return null
    return source
  } catch {
    return null
  }
}

export function safeReceivedInvoiceSourceName(raw: string | null | undefined): string | null {
  if (!raw) return null
  const basename = raw.split(/[\\/]/).pop()?.replace(/[\u0000-\u001f\u007f]/g, '').trim() ?? ''
  if (!basename || basename === '.' || basename === '..') return null
  return basename.slice(0, 180)
}

export function providerReceivedInvoiceSourceName(raw: string | null | undefined, providerEndpoint: string | null | undefined): string | null {
  const url = verifiedReceivedInvoiceProviderUrl(raw, providerEndpoint)
  if (!url) return null
  let basename = url.pathname.split('/').pop() ?? ''
  try {
    basename = decodeURIComponent(basename)
  } catch {
    return null
  }
  return safeReceivedInvoiceSourceName(basename)
}
