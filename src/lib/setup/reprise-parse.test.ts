import { describe, expect, it } from 'vitest'
import { buildDeterministicRecords, type RepriseSourceDescriptor } from './reprise-parse'
import type { RepriseStoredRecord } from './reprise-types'

const CSV_MIME = 'text/csv'
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

function source(filename: string, mimeType: string): RepriseSourceDescriptor {
  return {
    id: '550e8400-e29b-41d4-a716-446655440000',
    filename,
    sha256: 'a'.repeat(64),
    mimeType,
    kindHint: 'clients',
  }
}

function clientSourceRows(records: RepriseStoredRecord[]) {
  return records.map((record) => record.kind === 'client' ? [record.data.company_name, record.source.location.row] : null)
}

describe('reprise parser', () => {
  it('refuse le CSV entier et indique la ligne si une fiche mixte échoue au schéma', async () => {
    const csv = `company_name\nAtelier Nord\n${'x'.repeat(256)}\nAtelier Sud\n`
    const file = new File([csv], 'clients.csv', { type: CSV_MIME })

    await expect(buildDeterministicRecords(file, source(file.name, CSV_MIME))).resolves.toEqual({
      ok: false,
      code: 'invalid_record',
      row: 3,
    })
  })

  it('conserve la provenance des fiches CSV valides', async () => {
    const file = new File(['company_name\nAtelier Nord\nAtelier Sud'], 'clients.csv', { type: CSV_MIME })
    const result = await buildDeterministicRecords(file, source(file.name, CSV_MIME))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(clientSourceRows(result.records)).toEqual([
      ['Atelier Nord', 2],
      ['Atelier Sud', 3],
    ])
  })

  it('lit un XLSX valide depuis une vraie feuille', async () => {
    const XLSX = await import('xlsx')
    const workbook = XLSX.utils.book_new()
    const sheet = XLSX.utils.aoa_to_sheet([
      ['company_name', 'email'],
      ['Atelier Nord', 'nord@example.test'],
      ['Atelier Sud', 'sud@example.test'],
    ])
    XLSX.utils.book_append_sheet(workbook, sheet, 'Clients')
    const bytes = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer
    const file = new File([bytes], 'clients.xlsx', { type: XLSX_MIME })

    const result = await buildDeterministicRecords(file, source(file.name, XLSX_MIME))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(clientSourceRows(result.records)).toEqual([
      ['Atelier Nord', 2],
      ['Atelier Sud', 3],
    ])
  })
})
