import JSZip from 'jszip'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { createAdminClientMock } = vi.hoisted(() => ({ createAdminClientMock: vi.fn() }))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: createAdminClientMock,
}))

vi.mock('@/lib/pdf/server', () => ({
  InvoiceIssuanceAuthorityError: class InvoiceIssuanceAuthorityError extends Error {},
  renderChantierPdfBufferById: vi.fn(async () => null),
  renderContractPdfBufferById: vi.fn(async () => null),
  renderInvoicePdfBufferById: vi.fn(async () => null),
  renderQuotePdfBufferById: vi.fn(async () => null),
}))

import { buildOrganizationExportBundle, OrganizationExportTooLargeError } from '@/lib/organization-exports/build'

type Row = Record<string, unknown>

class Query {
  private readonly equalities = new Map<string, unknown>()
  private readonly memberships = new Map<string, string[]>()
  private readonly orders: string[] = []
  private from = 0
  private to = 999

  constructor(private readonly rows: Row[]) {}

  select() { return this }
  eq(column: string, value: unknown) { this.equalities.set(column, value); return this }
  in(column: string, values: string[]) { this.memberships.set(column, values); return this }
  order(column: string) { this.orders.push(column); return this }
  overrideTypes() { return this }

  private filteredRows() {
    return this.rows
      .filter((row) => [...this.equalities].every(([column, value]) => row[column] === value))
      .filter((row) => [...this.memberships].every(([column, values]) => values.includes(String(row[column]))))
      .sort((left, right) => {
        for (const column of this.orders) {
          const a = String(left[column] ?? '')
          const b = String(right[column] ?? '')
          if (a !== b) return a.localeCompare(b)
        }
        return 0
      })
  }

  then(resolve: (result: { data: Row[]; error: null }) => unknown) {
    return Promise.resolve({ data: this.filteredRows().slice(this.from, this.to + 1), error: null }).then(resolve)
  }

  range(from: number, to: number) {
    this.from = from
    this.to = to
    return this
  }

  async single() {
    const row = this.filteredRows()[0]
    return row
      ? { data: row, error: null }
      : { data: null, error: { message: 'not found' } }
  }
}

describe('organization export bundle', () => {
  beforeEach(() => createAdminClientMock.mockReset())

  it('exports expense rows beyond the API cap and downloads only tenant-owned receipt paths', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111'
    const chantierId = '22222222-2222-4222-8222-222222222222'
    const foreignOrganizationId = '33333333-3333-4333-8333-333333333333'
    const foreignChantierId = '44444444-4444-4444-8444-444444444444'
    const validReceiptPath = `${organizationId}/receipts/${chantierId}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pdf`
    const expenses: Row[] = Array.from({ length: 1_105 }, (_, index) => ({
      id: `expense-${String(index).padStart(4, '0')}`,
      organization_id: organizationId,
      chantier_id: chantierId,
      expense_date: '2026-12-01',
      label: `Expense ${index}`,
      receipt_storage_path: index === 0
        ? validReceiptPath
        : index === 1
          ? `${foreignOrganizationId}/receipts/${chantierId}/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.pdf`
          : index === 2
            ? `${organizationId}/receipts/${foreignChantierId}/cccccccc-cccc-4ccc-8ccc-cccccccccccc.pdf`
            : null,
    }))
    const tables: Record<string, Row[]> = {
      organizations: [{ id: organizationId, name: 'Test Org', logo_url: null }],
      chantiers: [{ id: chantierId, organization_id: organizationId, created_at: '2026-01-01' }],
      chantier_expenses: [...expenses, {
        id: 'foreign-expense',
        organization_id: foreignOrganizationId,
        chantier_id: foreignChantierId,
        label: 'Foreign tenant expense',
      }],
    }
    const downloadedPaths: string[] = []
    const client = {
      from: (table: string) => new Query(tables[table] ?? []),
      storage: {
        from: () => ({
          download: async (path: string) => {
            downloadedPaths.push(path)
            return { data: new Blob(['receipt contents'], { type: 'application/pdf' }), error: null }
          },
        }),
      },
    }
    createAdminClientMock.mockReturnValue(client)

    const result = await buildOrganizationExportBundle({ organizationId, exportId: 'export-1' })
    const archive = await JSZip.loadAsync(result.buffer)
    const manifest = JSON.parse(await archive.file('manifest.json')!.async('string')) as {
      data_complete: boolean
      warnings: string[]
    }

    expect(result.summary.counts.chantier_expenses).toBe(1_105)
    expect(await archive.file('csv/chantier_expenses.csv')!.async('string')).toContain('Expense 1104')
    expect(await archive.file('csv/chantier_expenses.csv')!.async('string')).not.toContain('Foreign tenant expense')
    expect(downloadedPaths).toEqual([validReceiptPath])
    expect(Object.entries(archive.files).filter(([path, file]) => path.startsWith('files/chantier-expense-receipts/') && !file.dir)).toHaveLength(1)
    expect(manifest.data_complete).toBe(false)
    expect(manifest.warnings.some((warning) => warning.includes('justificatif'))).toBe(true)
  })

  it('refuse explicitement un export qui dépasse le plafond mémoire', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111'
    const client = {
      from: (table: string) => new Query(table === 'organizations' ? [{ id: organizationId, name: 'Test Org', logo_url: null }] : []),
      storage: { from: () => ({ download: async () => ({ data: new Blob(['x']), error: null }) }) },
    }
    createAdminClientMock.mockReturnValue(client)

    await expect(buildOrganizationExportBundle({
      organizationId,
      exportId: 'export-limit',
      maxContentBytes: 5,
    })).rejects.toBeInstanceOf(OrganizationExportTooLargeError)
  })

  it('isole le plafond entre deux exports concurrents avec le client admin singleton', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111'
    const client = {
      from: (table: string) => new Query(table === 'organizations'
        ? [{ id: organizationId, name: 'Test Org', logo_url: null }]
        : table === 'roles'
          ? [{ id: 'role-1', organization_id: organizationId, name: 'Owner' }]
          : []),
      storage: { from: () => ({ download: async () => ({ data: new Blob(['x']), error: null }) }) },
    }
    createAdminClientMock.mockReturnValue(client)

    const results = await Promise.allSettled([
      buildOrganizationExportBundle({
        organizationId,
        exportId: 'export-large-budget',
        maxContentBytes: 10_000,
      }),
      buildOrganizationExportBundle({
        organizationId,
        exportId: 'export-small-budget',
        maxContentBytes: 1,
      }),
    ])

    expect(results[0].status).toBe('fulfilled')
    expect(results[1].status).toBe('rejected')
    if (results[1].status === 'rejected') {
      expect(results[1].reason).toBeInstanceOf(OrganizationExportTooLargeError)
    }
  })

  it('refuse un fichier trop volumineux avant de le recopier en mémoire', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111'
    const chantierId = '22222222-2222-4222-8222-222222222222'
    const largeFile = new Blob([new Uint8Array(2_048)], { type: 'image/jpeg' })
    const arrayBuffer = vi.spyOn(largeFile, 'arrayBuffer')
    const tables: Record<string, Row[]> = {
      organizations: [{ id: organizationId, name: 'Test Org', logo_url: null }],
      chantiers: [{ id: chantierId, organization_id: organizationId }],
      chantier_photos: [{ chantier_id: chantierId, storage_path: 'photo.jpg' }],
    }
    createAdminClientMock.mockReturnValue({
      from: (table: string) => new Query(tables[table] ?? []),
      storage: { from: () => ({ download: async () => ({ data: largeFile, error: null }) }) },
    })

    await expect(buildOrganizationExportBundle({
      organizationId,
      exportId: 'export-large-file',
      maxContentBytes: 1_024,
    })).rejects.toBeInstanceOf(OrganizationExportTooLargeError)

    expect(arrayBuffer).not.toHaveBeenCalled()
  })
})
