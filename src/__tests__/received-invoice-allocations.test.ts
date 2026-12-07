import { describe, expect, it } from 'vitest'
import {
  calculateAllocationVatCents,
  centsToMoney,
  isReceivedInvoiceSourcePath,
  moneyToCents,
  parseMoneyInputToCents,
  receivedInvoiceAllocationsSchema,
  safeReceivedInvoiceSourceName,
  verifiedReceivedInvoiceProviderUrl,
} from '@/lib/received-invoice-allocations'

const organizationId = 'c0a80101-0000-4000-8000-000000000001'
const invoiceId = 'c0a80101-0000-4000-8000-000000000002'
const chantierId = 'c0a80101-0000-4000-8000-000000000003'

const allocation = (amountHt: number, vatRate: number) => ({
  chantierId,
  category: 'sous_traitance' as const,
  label: 'Sous-traitance',
  amountHt,
  vatRate,
})
describe('received invoice allocation model', () => {
  it('converts money through integer cents and accepts only decimal input with at most two places', () => {
    expect(moneyToCents(12.34)).toBe(1234)
    expect(moneyToCents(1.235)).toBe(124)
    expect(moneyToCents(Number.NaN)).toBeNull()
    expect(moneyToCents(-1)).toBeNull()
    expect(centsToMoney(1234)).toBe(12.34)
    expect(parseMoneyInputToCents('12.34')).toBe(1234)
    expect(parseMoneyInputToCents('0')).toBe(0)
    expect(parseMoneyInputToCents('12,34')).toBeNull()
    expect(parseMoneyInputToCents('01.00')).toBeNull()
    expect(parseMoneyInputToCents('-0.01')).toBeNull()
    expect(parseMoneyInputToCents('1.234')).toBeNull()
  })

  it('matches invoice VAT using the same rounded VAT-rate buckets as finance totals', () => {
    expect(calculateAllocationVatCents([allocation(60, 20), allocation(40, 20)])).toBe(2000)
    expect(calculateAllocationVatCents([allocation(100, 10), allocation(100, 20)])).toBe(3000)
    expect(calculateAllocationVatCents([allocation(100, 0)])).toBe(0)
  })

  it('accepts 1–100 positive cent-denominated lines and supported VAT rates only', () => {
    expect(receivedInvoiceAllocationsSchema.safeParse([allocation(0.01, 5.5)]).success).toBe(true)
    expect(receivedInvoiceAllocationsSchema.safeParse([]).success).toBe(false)
    expect(receivedInvoiceAllocationsSchema.safeParse(Array.from({ length: 100 }, () => allocation(1, 20))).success).toBe(true)
    expect(receivedInvoiceAllocationsSchema.safeParse([allocation(1, 21)]).success).toBe(false)
    expect(receivedInvoiceAllocationsSchema.safeParse([allocation(1.001, 20)]).success).toBe(false)
    expect(receivedInvoiceAllocationsSchema.safeParse([allocation(0, 20)]).success).toBe(false)
    expect(receivedInvoiceAllocationsSchema.safeParse(Array.from({ length: 101 }, () => allocation(1, 20))).success).toBe(false)
    expect(receivedInvoiceAllocationsSchema.safeParse([{ ...allocation(1, 20), category: 'inconnu' }]).success).toBe(false)
  })

  it('accepts only scoped private-storage source paths', () => {
    const path = `${organizationId}/received-invoices/${invoiceId}/c0a80101-0000-4000-8000-000000000004.pdf`
    expect(isReceivedInvoiceSourcePath(path, organizationId, invoiceId)).toBe(true)
    expect(isReceivedInvoiceSourcePath(path, organizationId, 'c0a80101-0000-4000-8000-000000000005')).toBe(false)
    expect(isReceivedInvoiceSourcePath(path, 'c0a80101-0000-4000-8000-000000000006', invoiceId)).toBe(false)
    expect(isReceivedInvoiceSourcePath(`${path}.txt`, organizationId, invoiceId)).toBe(false)
  })

  it('accepts provider URLs only on the configured HTTPS origin without userinfo or fragments', () => {
    const endpoint = 'https://pdp.example.invalid/api'
    expect(verifiedReceivedInvoiceProviderUrl('https://pdp.example.invalid/files/1.pdf', endpoint)?.origin)
      .toBe('https://pdp.example.invalid')
    expect(verifiedReceivedInvoiceProviderUrl('http://pdp.example.invalid/files/1.pdf', endpoint)).toBeNull()
    expect(verifiedReceivedInvoiceProviderUrl('https://evil.example.invalid/files/1.pdf', endpoint)).toBeNull()
    expect(verifiedReceivedInvoiceProviderUrl('https://user@pdp.example.invalid/files/1.pdf', endpoint)).toBeNull()
    expect(verifiedReceivedInvoiceProviderUrl('https://@pdp.example.invalid/files/1.pdf', endpoint)).toBeNull()
    expect(verifiedReceivedInvoiceProviderUrl('https://pdp.example.invalid/files/1.pdf#download', endpoint)).toBeNull()
  })

  it('reduces uploaded source names to a safe basename', () => {
    expect(safeReceivedInvoiceSourceName('../folder\\invoice.pdf')).toBe('invoice.pdf')
    expect(safeReceivedInvoiceSourceName('\u0000')).toBeNull()
  })
})
