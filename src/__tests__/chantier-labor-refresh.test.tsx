// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRentabilite, type RentabiliteProps } from '@/app/(app)/chantiers/[chantierId]/useRentabilite'
import type { ChantierProfitability, ChantierProfitabilityPeriod, LaborByMemberEntry } from '@/lib/data/queries/chantier-profitability'

const mocks = vi.hoisted(() => ({ reload: vi.fn(), updateRate: vi.fn() }))
vi.mock('@/lib/data/mutations/chantier-expenses', () => ({ reloadChantierCosts: mocks.reload, deleteChantierExpense: vi.fn(), uploadExpenseReceipt: vi.fn(), getReceiptSignedUrl: vi.fn() }))
vi.mock('@/lib/data/mutations/team', () => ({ updateMemberLaborRate: mocks.updateRate }))
vi.mock('@/lib/data/mutations/invoices', () => ({ linkInvoiceToChantier: vi.fn() }))
vi.mock('@/lib/data/mutations/chantiers', () => ({ updateChantier: vi.fn() }))

const entry: LaborByMemberEntry = { user_id: 'u', member_id: null, membership_id: 'm', full_name: 'Marc', hours: 16, ratePerHour: 24, cost: 384, rateEdit: { membershipRatePerHour: 24, teamRatePerHour: null, organizationRatePerHour: 24 } }
const period = (hours: number, cost: number): ChantierProfitabilityPeriod => ({ period: '2026-12', label: 'Décembre 2026', revenueHt: 0, collectedRevenueHt: 0, expensesHt: cost - hours * 24, laborCost: hours * 24, costTotal: cost, marginEur: -cost, marginPct: 0, hoursLogged: hours })
const initial = {
  budgetHt: 4250, revenueHt: 0, expenses: [{ id: 'material', category: 'materiel', amount_ht: 1800 }],
  laborByMember: [entry], costMaterial: 1800, costSubcontract: 400, costOther: 0, costLabor: 384, costTotal: 2584,
  marginEur: -2584, marginPct: 0, hoursLogged: 16,
  supplierInvoiceCosts: [{ invoiceId: 'supplier', category: 'sous_traitance', amountHt: 400 }],
  periods: [period(16, 2584)],
} as unknown as ChantierProfitability
const props: RentabiliteProps = {
  chantierId: 'b53d799a-ff40-4897-a53c-663320e94388', initialProfitability: initial,
  permissions: { canCreateExpenses: true, canEditExpenses: true, canDeleteExpenses: true, canEditRates: true, canEditChantier: true },
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.updateRate.mockResolvedValue({ error: null })
})
afterEach(cleanup)

describe('coûts historiques du chantier', () => {
  it('ne revalorise pas les heures déjà tarifées au nouveau taux courant', async () => {
    mocks.reload.mockResolvedValue({ data: { laborByMember: [{ ...entry, ratePerHour: 45, rateEdit: { ...entry.rateEdit, membershipRatePerHour: 45 } }], periods: [period(16, 2584)] }, error: null })
    const { result } = renderHook(() => useRentabilite(props))
    act(() => result.current.handleEditRate(entry))
    act(() => result.current.setRateInputValue('45'))
    await act(async () => { expect(await result.current.handleSaveRate('m')).toBe(true) })
    expect(mocks.reload).toHaveBeenCalledWith(props.chantierId)
    expect(result.current.laborByMember[0]).toMatchObject({ ratePerHour: 45, cost: 384 })
    expect(result.current.costTotal).toBe(2584)
    expect(result.current.costSubcontract).toBe(400)
    expect(result.current.periods[0].costTotal).toBe(result.current.costTotal)
  })

  it('reprend le coût réel des heures restantes après suppression, pas le taux courant multiplié par les heures', async () => {
    mocks.reload.mockResolvedValue({ data: { laborByMember: [{ ...entry, ratePerHour: 45, hours: 8, cost: 192 }], periods: [period(8, 2392)] }, error: null })
    const { result, rerender } = renderHook((value: RentabiliteProps) => useRentabilite(value), { initialProps: props })
    rerender({ ...props, deletedPointages: [{ id: 'removed', userId: 'u', memberId: null, hours: 8 }] })
    await waitFor(() => expect(result.current.hoursLogged).toBe(8))
    expect(result.current.costLabor).toBe(192)
    expect(result.current.costTotal).toBe(2392)
    expect(result.current.costSubcontract).toBe(400)
    expect(result.current.periods[0]).toMatchObject({ hoursLogged: 8, costTotal: 2392 })
  })

  it('signale une lecture impossible sans inventer des coûts nuls après une écriture réussie', async () => {
    mocks.reload.mockResolvedValue({ data: null, error: 'Lecture indisponible' })
    const { result } = renderHook(() => useRentabilite(props))
    act(() => result.current.handleEditRate(entry))
    act(() => result.current.setRateInputValue('45'))
    await act(async () => { expect(await result.current.handleSaveRate('m')).toBe(true) })
    expect(result.current.actionError).toBeTruthy()
    expect(result.current.costTotal).toBe(2584)
    expect(result.current.rateSaving).toBe(false)
  })

  it('édite le taux général enregistré, pas un taux d’équipe prioritaire ou le défaut d’entreprise', () => {
    const { result } = renderHook(() => useRentabilite(props))
    act(() => result.current.handleEditRate({ ...entry, ratePerHour: 30, rateEdit: { membershipRatePerHour: 45, teamRatePerHour: 30, organizationRatePerHour: 24 } }))
    expect(result.current.rateInputValue).toBe('45')
    act(() => result.current.handleEditRate({ ...entry, ratePerHour: 24, rateEdit: { membershipRatePerHour: null, teamRatePerHour: null, organizationRatePerHour: 24 } }))
    expect(result.current.rateInputValue).toBe('')
  })

  it('retire un taux général sans remplacer le défaut d’entreprise par zéro', async () => {
    mocks.reload.mockResolvedValue({ data: { laborByMember: [{ ...entry, rateEdit: { ...entry.rateEdit, membershipRatePerHour: null } }], periods: [period(16, 2584)] }, error: null })
    const { result } = renderHook(() => useRentabilite(props))
    act(() => result.current.handleEditRate(entry))
    act(() => result.current.setRateInputValue(''))
    await act(async () => { await result.current.handleSaveRate('m') })
    expect(mocks.updateRate).toHaveBeenCalledWith('m', null)
    expect(result.current.laborByMember[0].cost).toBe(384)
  })

  it('actualise le mois après modification d’une dépense, sans perdre les coûts fournisseurs', async () => {
    mocks.reload.mockResolvedValue({ data: { laborByMember: [entry], periods: [period(16, 2784)] }, error: null })
    const { result } = renderHook(() => useRentabilite(props))
    act(() => result.current.handleExpenseSaved({ ...initial.expenses[0], amount_ht: 2000 }))
    await waitFor(() => expect(result.current.periods[0].costTotal).toBe(2784))
    expect(result.current.costTotal).toBe(2784)
    expect(result.current.costSubcontract).toBe(400)
  })
})
