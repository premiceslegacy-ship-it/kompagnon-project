import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  createAdminClient: vi.fn(),
  getCurrentOrganizationId: vi.fn(),
  createQuoteFromAIResult: vi.fn(),
  isSelfServiceMode: vi.fn(),
  trackServerEvent: vi.fn(),
  seedStarterPresetsIfNeeded: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }))
vi.mock('@/lib/data/queries/clients', () => ({ getCurrentOrganizationId: mocks.getCurrentOrganizationId }))
vi.mock('@/lib/data/mutations/quotes', () => ({ createQuoteFromAIResult: mocks.createQuoteFromAIResult }))
vi.mock('@/lib/data/queries/subscription-access', () => ({
  getOrganizationEntitlementAdmin: vi.fn(),
  isSelfServiceMode: mocks.isSelfServiceMode,
}))
vi.mock('@/lib/analytics-server', () => ({ trackServerEvent: mocks.trackServerEvent }))
vi.mock('@/lib/catalog-context', () => ({
  getBusinessActivityById: () => ({ id: 'renovation' }),
  normalizeSecondaryActivityIds: () => [],
  resolveBusinessSelection: () => ({
    activity: { id: 'renovation' },
    businessProfile: 'btp',
    sectorLabel: 'Rénovation',
    profileConfig: { businessProfile: 'btp', labelSet: {}, unitSet: [], defaultCategories: {}, starterPresets: [] },
  }),
}))
vi.mock('@/lib/vertical-packs', () => ({ getEligibleVerticalPack: () => null }))

import { skipInvites } from './actions'

const KEY = '11111111-1111-4111-8111-111111111111'
const QUOTE = { title: 'Peinture salon', sections: [{ title: 'Peinture', items: [{ designation: 'Peinture murale', quantity: 10, unit: 'm²', unit_price: 20 }] }] }

function form(quote: unknown = QUOTE) {
  const data = new FormData()
  data.set('onboarding_destination', 'first-quote')
  data.set('kept_quote_idempotency_key', KEY)
  data.set('kept_quote_json', JSON.stringify(quote))
  data.set('company_name', 'Dupont Rénovation')
  data.set('business_activity', 'renovation')
  data.set('business_profile', 'btp')
  data.set('sector', 'Rénovation')
  data.set('secondary_activity_ids', '[]')
  data.set('email', 'demo@example.test')
  data.set('siret', '73282932000074')
  return data
}

describe('kept onboarding quote', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.createClient.mockResolvedValue({
      auth: { getUser: async () => ({ data: { user: { id: 'user-a', email: 'demo@example.test', user_metadata: {} } } }) },
      from: () => ({ update: () => ({ eq: async () => ({ error: null }) }) }),
    })
    mocks.createAdminClient.mockReturnValue({})
    mocks.getCurrentOrganizationId.mockResolvedValue('org-a')
    mocks.createQuoteFromAIResult.mockResolvedValue({ quoteId: KEY, clientId: null, error: null })
    mocks.isSelfServiceMode.mockReturnValue(false)
    mocks.seedStarterPresetsIfNeeded.mockResolvedValue(undefined)
    mocks.trackServerEvent.mockResolvedValue(undefined)
  })

  it('rejects a tampered price before updating the organization or creating a quote', async () => {
    const tampered = { ...QUOTE, sections: [{ ...QUOTE.sections[0], items: [{ ...QUOTE.sections[0].items[0], unit_price: -1 }] }] }
    await expect(skipInvites(form(tampered))).rejects.toThrow('REDIRECT:/onboarding?error=kept_quote_invalid')
    expect(mocks.getCurrentOrganizationId).not.toHaveBeenCalled()
    expect(mocks.createQuoteFromAIResult).not.toHaveBeenCalled()
  })

  it('opens the manual editor after activation without creating an AI quote', async () => {
    const data = form()
    data.set('onboarding_destination', 'manual-quote')
    data.delete('kept_quote_idempotency_key')
    data.delete('kept_quote_json')
    await expect(skipInvites(data)).rejects.toThrow('REDIRECT:/finances/quote-editor')
    expect(mocks.createQuoteFromAIResult).not.toHaveBeenCalled()
  })

  it('reuses the same idempotency key on a double form submission', async () => {
    const first = skipInvites(form())
    const second = skipInvites(form())
    await expect(first).rejects.toThrow(`REDIRECT:/finances/quote-editor?id=${KEY}&source=onboarding`)
    await expect(second).rejects.toThrow(`REDIRECT:/finances/quote-editor?id=${KEY}&source=onboarding`)
    expect(mocks.createQuoteFromAIResult).toHaveBeenNthCalledWith(1, expect.any(Object), { idempotencyKey: KEY })
    expect(mocks.createQuoteFromAIResult).toHaveBeenNthCalledWith(2, expect.any(Object), { idempotencyKey: KEY })
  })
})
