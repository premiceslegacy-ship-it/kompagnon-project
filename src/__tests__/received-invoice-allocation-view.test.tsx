// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ReceivedInvoiceAllocation from '@/components/received-invoices/ReceivedInvoiceAllocation'

const mocks = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn(), upload: vi.fn() }))
vi.mock('@/lib/data/mutations/received-invoice-allocations', () => ({
  loadReceivedInvoiceAllocation: mocks.load,
  saveReceivedInvoiceAllocation: mocks.save,
  uploadReceivedInvoiceSource: mocks.upload,
}))

const allocations = [
  { id: 'line-a', chantierId: 'site-a', label: 'Pose cuisine', amountHt: 600, vatRate: 20, category: 'sous_traitance' as const },
  { id: 'line-b', chantierId: 'site-b', label: 'Pose salle de bain', amountHt: 400, vatRate: 20, category: 'sous_traitance' as const },
]
const props = {
  invoiceId: 'invoice-a', totalHt: 1000, totalTva: 200, canEdit: true, onSaved: vi.fn(),
  chantiers: [{ id: 'site-a', title: 'Cuisine - Maison Martin' }, { id: 'site-b', title: 'Salle de bain - Maison Martin' }],
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.load.mockResolvedValue({ allocations, sourceAvailable: true, sourceName: 'plomberie.pdf' })
})
afterEach(cleanup)

describe('contrôle d’une facture ventilée', () => {
  it('montre les chantiers et la pièce enregistrés, puis ouvre la modification à la demande', async () => {
    render(<ReceivedInvoiceAllocation {...props} />)
    const edit = await screen.findByRole('button', { name: 'Modifier la répartition' })
    expect(screen.getByRole('heading', { name: props.chantiers[0].title })).toBeTruthy()
    expect(screen.getByRole('heading', { name: props.chantiers[1].title })).toBeTruthy()
    expect(screen.getByText(/600,00\s*€ HT/)).toBeTruthy()
    expect(screen.getByText(/400,00\s*€ HT/)).toBeTruthy()
    expect(screen.getByRole('link', { name: /Ouvrir la pièce d’origine/ }).getAttribute('href')).toBe('/api/received-invoices/invoice-a/source')
    expect(screen.queryByRole('textbox', { name: 'Montant HT (€)' })).toBeNull()
    fireEvent.click(edit)
    const amounts = screen.getAllByRole('textbox', { name: 'Montant HT (€)' }) as HTMLInputElement[]
    expect(amounts.map(input => Number(input.value.replace(',', '.')))).toEqual([600, 400])
    expect(mocks.save).not.toHaveBeenCalled()
  })

  it('rouvre directement le brouillon non enregistré sans le remplacer par les valeurs en base', async () => {
    render(<ReceivedInvoiceAllocation {...props} initialDraft={{ allocations: allocations.map((line, index) => ({ ...line, clientKey: line.id, amountHt: index === 0 ? 550 : 450 })) }} />)
    await screen.findByRole('button', { name: 'Enregistrer la répartition' })
    const amounts = screen.getAllByRole('textbox', { name: 'Montant HT (€)' }) as HTMLInputElement[]
    expect(amounts.map(input => Number(input.value.replace(',', '.')))).toEqual([550, 450])
    expect(screen.queryByRole('button', { name: 'Modifier la répartition' })).toBeNull()
    expect(screen.getByText('Brouillon non enregistré repris.')).toBeTruthy()
  })

  it('abandonne le brouillon et relit la dernière version enregistrée au lieu de la masquer', async () => {
    const onDraftChange = vi.fn()
    render(<ReceivedInvoiceAllocation {...props} onDraftChange={onDraftChange} initialDraft={{ allocations: allocations.map((line, index) => ({ ...line, clientKey: line.id, amountHt: index === 0 ? 550 : 450 })) }} />)
    await screen.findByRole('button', { name: 'Annuler les modifications' })
    const updated = allocations.map((line, index) => ({ ...line, amountHt: index === 0 ? 700 : 300 }))
    mocks.load.mockResolvedValue({ allocations: updated, sourceAvailable: true, sourceName: 'plomberie.pdf' })
    fireEvent.click(screen.getByRole('button', { name: 'Annuler les modifications' }))
    await screen.findByRole('button', { name: 'Modifier la répartition' })
    expect(onDraftChange).toHaveBeenLastCalledWith(null)
    expect(screen.getByText(/700,00\s*€ HT/)).toBeTruthy()
    expect(screen.getByText(/300,00\s*€ HT/)).toBeTruthy()
    expect(screen.queryByText('Brouillon non enregistré repris.')).toBeNull()
    expect(mocks.save).not.toHaveBeenCalled()
  })

  it('laisse consulter sans proposer ni déclencher une écriture sans permission', async () => {
    render(<ReceivedInvoiceAllocation {...props} canEdit={false} />)
    await screen.findByRole('heading', { name: props.chantiers[0].title })
    expect(screen.getByRole('link', { name: /Ouvrir la pièce d’origine/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Modifier la répartition' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Enregistrer la répartition' })).toBeNull()
    expect(mocks.save).not.toHaveBeenCalled()
    expect(mocks.upload).not.toHaveBeenCalled()
  })
})
