import { expect, it, vi } from 'vitest'
import { createQuoteFromAIResult } from './quotes'

const { quoteId, persistLine } = vi.hoisted(() => ({ quoteId: '11111111-1111-4111-8111-111111111111', persistLine: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/data/queries/membership', () => ({ hasPermission: () => true }))
vi.mock('@/lib/data/queries/clients', () => ({ getCurrentOrganizationId: () => 'exemple' }))
vi.mock('@/lib/data/mutations/document-memory', () => ({ syncQuoteMemoryEntry: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({
    auth: { getUser: () => ({ data: { user: { id: 'membre' } } }) },
    from: (table: string) => ({
      insert() { return this },
      upsert(row: unknown) { if (table === 'quote_items') persistLine(row); return this },
      select() { return this },
      eq() { return this },
      single() { return { data: { id: quoteId, quote_id: quoteId, is_vat_subject: true }, error: null } },
    }),
  }),
}))

it('garde la ligne de l’assistant avec un métré partiel mais refuse ce même brouillon à l’arrivée', async () => {
  const draft = { sections: [{ items: [{ description: 'Peinture', quantity: 18, unit_price: 9, measurement_metadata: { formula: 'A × B' } }] }] }
  const result = await createQuoteFromAIResult(draft)
  expect(result).toMatchObject({ quoteId, error: null })
  expect(persistLine).toHaveBeenCalledWith(expect.objectContaining({ description: 'Peinture', total_ht: 162, measurement_metadata: null }))
  const preview = await createQuoteFromAIResult(draft, { idempotencyKey: quoteId })
  expect(preview.quoteId).toBeNull()
  expect(preview.error).toContain('invalide')
  expect(persistLine).toHaveBeenCalledTimes(1)
})
