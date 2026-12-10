// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BillSheet } from '@/app/(app)/chantiers/[chantierId]/ChantierDetailSheets'
import ArgentSegment from '@/app/(app)/chantiers/[chantierId]/ArgentSegment'
import type { ChantierDetailState } from '@/app/(app)/chantiers/[chantierId]/useChantierDetail'

const mocks = vi.hoisted(() => ({ profitability: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }))
vi.mock('@/lib/data/mutations/chantiers', () => ({ generateSituationInvoice: vi.fn() }))
vi.mock('@/app/(app)/chantiers/[chantierId]/useRentabilite', () => ({ useRentabilite: mocks.profitability }))

function state(overrides: Partial<ChantierDetailState> = {}): ChantierDetailState {
  return {
    chantier: { id: 'chantier', quote_id: 'quote', default_retention_pct: 0 },
    canCreateInvoice: false, canCreateSituation: false, canCreateSolde: false,
    canViewExpenses: false, canCreateExpenses: false, canEditChantier: false,
    billingPeriod: 'none', billingAmount: '', argentView: 'facturation',
    situationsSummary: {
      quoteId: 'quote', quoteHt: 1000, quoteTitle: 'Cuisine', quoteNumber: 'DEV-1',
      situations: [], acomptesHt: 0, billedHt: 0, remainingHt: 1000,
      cumulativePct: 0, fullyInvoiced: false,
    },
    ...overrides,
  } as ChantierDetailState
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.profitability.mockReturnValue({
    profitability: {}, ownExpensesOnly: false, alerts: {}, expenseFilter: 'all',
    budgetHt: 2000, revenueHt: -1000, collectedRevenueHt: 0,
    marginEur: -1120, marginPct: 0, costMaterial: 120, costLabor: 0,
    costSubcontract: 0, costOther: 0, costTotal: 120, linkedInvoices: [],
    availableToLink: [], rateEntry: null, viewingReceiptPath: null,
  })
})
afterEach(cleanup)

describe('facturation indépendante des droits sur les coûts', () => {
  it('ne propose pas de facture libre à un éditeur de chantier sans droit de facturer', () => {
    render(<BillSheet q={state({ canEditChantier: true })} onClose={() => {}} />)
    expect(screen.queryByRole('link', { name: /Facture libre/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Créer la situation/ })).toBeNull()
  })

  it.each([false, true])('rend la création de situation accessible sans lecture des coûts, dépenses propres : %s', canCreateExpenses => {
    render(<BillSheet q={state({ canCreateSituation: true, canCreateExpenses })} onClose={() => {}} />)
    expect(screen.getByRole('button', { name: 'Créer la situation n° 1' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Situations de travaux/ })).toBeNull()
    expect(screen.queryByText(/Marge sur budget/)).toBeNull()
  })

  it('propose le solde autorisé sans exiger la lecture des coûts ni une facture libre', () => {
    const q = state({ canCreateSolde: true })
    q.situationsSummary = { ...q.situationsSummary!, cumulativePct: 90, billedHt: 900, remainingHt: 100 }
    render(<BillSheet q={q} onClose={() => {}} />)
    expect(screen.getByRole('button', { name: 'Créer le solde' })).toBeTruthy()
    expect(screen.queryByRole('link', { name: /Facture libre/ })).toBeNull()
  })

  it('conserve la facture libre pour le rôle qui peut la créer sans voir les coûts', () => {
    render(<BillSheet q={state({ canCreateInvoice: true })} onClose={() => {}} />)
    const href = screen.getByRole('link', { name: /Facture libre/ }).getAttribute('href')!
    const target = new URL(href, 'http://localhost')
    expect(target.searchParams.get('chantier')).toBe('chantier')
    expect(target.searchParams.get('returnTo')).toBe('/chantiers/chantier')
  })
})

describe('marge de facturation', () => {
  it('affiche la marge en euros quand seuls des avoirs ont été émis', () => {
    render(<ArgentSegment q={state({ canViewExpenses: true, situationsSummary: null })} onOpenDetails={() => {}} />)
    expect(screen.getByText(/Marge facturée -1\s*120\s*€/)).toBeTruthy()
    expect(screen.queryByText('Aucune facture émise')).toBeNull()
  })

  it('affiche montant et pourcentage de marge sur un facturé positif', () => {
    const current = mocks.profitability.getMockImplementation()!()
    mocks.profitability.mockReturnValue({ ...current, revenueHt: 1000, marginEur: 880, marginPct: 0.88 })
    render(<ArgentSegment q={state({ canViewExpenses: true, situationsSummary: null })} onOpenDetails={() => {}} />)
    expect(screen.getByText(/Marge facturée 880\s*€ \(88,0\s*%\)/)).toBeTruthy()
  })
})
