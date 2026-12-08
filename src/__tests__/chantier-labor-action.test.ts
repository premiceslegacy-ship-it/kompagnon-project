import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reloadChantierCosts } from '@/lib/data/mutations/chantier-expenses'

const mocks = vi.hoisted(() => ({ permission: vi.fn(), profitability: vi.fn() }))
vi.mock('@/lib/data/queries/membership', () => ({ hasPermission: mocks.permission }))
vi.mock('@/lib/data/queries/chantier-profitability', () => ({ getChantierProfitability: mocks.profitability }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/data/queries/clients', () => ({ getCurrentOrganizationId: vi.fn() }))
vi.mock('@/lib/push', () => ({ sendPushToOrg: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const chantierId = 'b53d799a-ff40-4897-a53c-663320e94388'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.permission.mockResolvedValue(true)
})

describe('lecture des coûts et périodes autorisés', () => {
  it('refuse sans permission chantier avant toute lecture de coûts', async () => {
    mocks.permission.mockResolvedValue(false)
    expect(await reloadChantierCosts(chantierId)).toMatchObject({ data: null, error: expect.any(String) })
    expect(mocks.profitability).not.toHaveBeenCalled()
  })

  it('refuse un identifiant non UUID avant la lecture', async () => {
    expect(await reloadChantierCosts('not-a-uuid')).toMatchObject({ data: null, error: expect.any(String) })
    expect(mocks.profitability).not.toHaveBeenCalled()
  })

  it('ne transmet que les coûts horaires et périodes de la requête financière déjà scopée', async () => {
    const labor = [{ hours: 16, cost: 384 }]
    const periods = [{ period: '2026-12', hoursLogged: 16, costTotal: 2584 }]
    mocks.profitability.mockResolvedValue({ laborByMember: labor, periods, supplierInvoiceCosts: [{ private: 'not-needed' }] })
    expect(await reloadChantierCosts(chantierId)).toEqual({ data: { laborByMember: labor, periods }, error: null })
    expect(mocks.profitability).toHaveBeenCalledWith(chantierId)
  })

  it('ne transforme pas un refus de portée ou une panne en liste vide valide', async () => {
    mocks.profitability.mockResolvedValue(null)
    expect(await reloadChantierCosts(chantierId)).toMatchObject({ data: null, error: expect.any(String) })
    mocks.profitability.mockRejectedValue(new Error('Internal database detail'))
    const result = await reloadChantierCosts(chantierId)
    expect(result).toMatchObject({ data: null, error: expect.any(String) })
    expect(result.error).not.toContain('Internal database detail')
  })
})
