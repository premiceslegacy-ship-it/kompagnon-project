// Lecture des fichiers d'import (CSV, Excel) et téléchargement du modèle CSV.

export function parseCSV(text: string): string[][] {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const sep = lines[0]?.includes(';') ? ';' : ','
  return lines.map(line => {
    const row: string[] = []
    let cur = '', inQ = false
    for (const ch of line) {
      if (ch === '"') { inQ = !inQ }
      else if (ch === sep && !inQ) { row.push(cur.trim()); cur = '' }
      else { cur += ch }
    }
    row.push(cur.trim())
    return row
  }).filter(r => r.some(c => c))
}

export async function parseFileToRows(file: File, limits: { maxRows?: number; maxColumns?: number } = {}): Promise<{ headers: string[]; dataRows: string[][] }> {
  const isExcel = /\.(xlsx|xls)$/i.test(file.name)
  if (isExcel) {
    const XLSX = await import('xlsx')
    const buffer = await file.arrayBuffer()
    const wb = XLSX.read(buffer, { type: 'array', ...(limits.maxRows ? { sheetRows: limits.maxRows } : {}) })
    const ws = wb.Sheets[wb.SheetNames[0]]
    if (limits.maxRows && ws['!fullref'] && XLSX.utils.decode_range(ws['!fullref']).e.r + 1 > limits.maxRows) {
      throw new RangeError('The worksheet exceeds the configured row limit.')
    }
    const rows = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1, defval: '' })
    if (limits.maxColumns && rows.some((row) => row.length > limits.maxColumns!)) {
      throw new RangeError('The worksheet exceeds the configured column limit.')
    }
    if (rows.length < 2) return { headers: [], dataRows: [] }
    return { headers: rows[0].map(String), dataRows: rows.slice(1).map((row) => row.map(String)) }
  }
  const text = await file.text()
  if (limits.maxRows || limits.maxColumns) {
    const normalizedText = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const separator = normalizedText.split('\n', 1)[0]?.includes(';') ? ';' : ','
    let rows = 1
    let columns = 1
    let inQuotes = false
    for (const character of normalizedText) {
      if (character === '\"') inQuotes = !inQuotes
      else if (character === separator && !inQuotes) columns += 1
      else if (character === '\n') {
        rows += 1
        columns = 1
      }
      if ((limits.maxRows && rows > limits.maxRows) || (limits.maxColumns && columns > limits.maxColumns)) {
        throw new RangeError('The CSV exceeds the configured size limits.')
      }
    }
  }
  const rows = parseCSV(text)
  if (limits.maxColumns && rows.some((row) => row.length > limits.maxColumns!)) {
    throw new RangeError('The CSV exceeds the configured column limit.')
  }
  if (rows.length < 2) return { headers: [], dataRows: [] }
  return { headers: rows[0], dataRows: rows.slice(1) }
}

export function downloadCSVTemplate(fields: Array<{ key: string; label: string }>, filename: string, exampleRow: string[]) {
  const headers = fields.map(f => f.label).join(';')
  const example = exampleRow.map(v => (v.includes(';') ? `"${v}"` : v)).join(';')
  const blob = new Blob(['\uFEFF' + headers + '\n' + example + '\n'], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url; a.download = filename; a.click()
  URL.revokeObjectURL(url)
}

