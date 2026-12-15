import { randomUUID } from 'node:crypto'
import { CSV_FIELDS, autoMapColumns as autoMapClientColumns, buildImportRows } from '@/app/(app)/clients/clientsModel'
import { parseFileToRows } from '@/app/(app)/catalog/catalogImport'
import {
  autoMapColumns as autoMapCatalogColumns,
  getLaborImportConfig,
  getMaterialImportConfig,
  mapImportRows,
  type ImportField,
} from '@/app/(app)/catalog/catalogModel'
import { getBusinessProfileConfig } from '@/lib/catalog-context'
import {
  MAX_REPRISE_RECORDS,
  repriseLocationSchema,
  repriseStoredRecordSchema,
  type RepriseRecordKind,
  type RepriseSourceKind,
  type RepriseStoredRecord,
} from './reprise-types'

export type RepriseSourceDescriptor = {
  id: string
  filename: string
  sha256: string
  mimeType: string
  kindHint: RepriseSourceKind
}

export type ParseFailureCode = 'unsupported_file' | 'invalid_utf8' | 'empty_file' | 'unreadable_file' | 'no_rows' | 'limit_exceeded' | 'invalid_record'

export type DeterministicParseResult =
  | { ok: true; records: RepriseStoredRecord[] }
  | { ok: false; code: 'invalid_record'; row: number }
  | { ok: false; code: Exclude<ParseFailureCode, 'invalid_record'> }

const clientAliases: Record<string, string[]> = {
  company_name: ['entreprise', 'societe', 'raisonsociale'],
  contact_name: ['contactreferent', 'contact', 'interlocuteur'],
  first_name: ['prenom'],
  last_name: ['nom', 'nomclient'],
  email: ['email', 'courriel', 'mail'],
  phone: ['telephone', 'tel', 'mobile'],
  address_line1: ['adresse', 'adresse1', 'address'],
  postal_code: ['codepostal', 'cp'],
  city: ['ville', 'commune'],
  siret: ['siret'],
  siren: ['siren'],
  vat_number: ['tvaintracommunautaire', 'numerotva', 'vatnumber'],
  payment_terms_days: ['delaipaiementjours', 'paiementjours', 'paymenttermsdays'],
  source: ['source', 'origine'],
  status: ['statut', 'status'],
  notes: ['notes', 'commentaires'],
}

const quoteFields: ImportField[] = [
  { key: 'numero', label: 'Numéro de devis' },
  { key: 'date_emission', label: 'Date d’émission' },
  { key: 'date_validite', label: 'Date de validité' },
  { key: 'titre_projet', label: 'Titre du devis' },
  { key: 'client_nom', label: 'Nom du client' },
  { key: 'client_type', label: 'Type de client' },
  { key: 'client_email', label: 'Email du client' },
  { key: 'client_telephone', label: 'Téléphone du client' },
  { key: 'client_siret', label: 'SIRET du client' },
  { key: 'client_adresse', label: 'Adresse du client' },
  { key: 'designation', label: 'Désignation de la ligne' },
  { key: 'quantite', label: 'Quantité' },
  { key: 'unite', label: 'Unité' },
  { key: 'prix_unitaire_ht', label: 'Prix unitaire HT' },
  { key: 'tva', label: 'TVA' },
  { key: 'statut', label: 'Statut du devis' },
  { key: 'notes', label: 'Notes' },
]

const quoteAliases: Record<string, string[]> = {
  numero: ['numero', 'numerodevis', 'reference', 'number'],
  date_emission: ['dateemission', 'datedevis', 'datecreation', 'issuedate'],
  date_validite: ['datevalidite', 'validejusquau', 'validuntil'],
  titre_projet: ['titre', 'titreprojet', 'objet', 'project'],
  client_nom: ['client', 'clientnom', 'nomclient', 'raisonsociale'],
  client_type: ['typeclient', 'clienttype'],
  client_email: ['clientemail', 'emailclient', 'email'],
  client_telephone: ['clienttelephone', 'telephoneclient', 'telephone', 'tel'],
  client_siret: ['clientsiret', 'siretclient', 'siret'],
  client_adresse: ['clientadresse', 'adresseclient', 'adresse'],
  designation: ['designation', 'libelle', 'description', 'article'],
  quantite: ['quantite', 'qte', 'quantity'],
  unite: ['unite', 'unit'],
  prix_unitaire_ht: ['prixunitaireht', 'prixht', 'puht', 'unitprice'],
  tva: ['tva', 'taux tva', 'vatrate'],
  statut: ['statut', 'status'],
  notes: ['notes', 'remarques'],
}

function normalizeHeader(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

function aliasMapping(fields: ImportField[], headers: string[], current: Record<string, string>, aliases: Record<string, string[]> = {}): Record<string, string> {
  const mapping = { ...current }
  const normalizedHeaders = headers.map(normalizeHeader)
  for (const { key } of fields) {
    if (mapping[key] !== undefined) continue
    const candidates = (aliases[key] ?? []).map(normalizeHeader)
    const index = normalizedHeaders.findIndex((header) => candidates.some((candidate) => header === candidate))
    if (index >= 0) mapping[key] = String(index)
  }
  return mapping
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return value == null ? null : String(value).trim() || null
  return value.trim() || null
}

export function parseImportedNumber(raw: string | null | undefined): number | null {
  const value = raw?.trim()
  if (!value) return null
  let normalized = value.replace(/[\s\u00a0]/g, '').replace(/[€%]$/, '')
  const comma = normalized.lastIndexOf(',')
  const dot = normalized.lastIndexOf('.')
  if (comma >= 0 && dot >= 0) {
    normalized = comma > dot ? normalized.replace(/\./g, '').replace(',', '.') : normalized.replace(/,/g, '')
  } else if (comma >= 0) {
    normalized = normalized.replace(',', '.')
  }
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(normalized)) return null
  const valueNumber = Number(normalized)
  return Number.isFinite(valueNumber) ? valueNumber : null
}

function parseDate(raw: string | null): string | null {
  if (!raw) return null
  const value = raw.trim()
  const match = value.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/)
  const iso = value.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  const normalized = match
    ? `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`
    : iso ? value : null
  if (!normalized) return null
  const [year, month, day] = normalized.split('-').map(Number)
  const check = new Date(0)
  check.setUTCFullYear(year, month - 1, day)
  check.setUTCHours(0, 0, 0, 0)
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day
    ? normalized
    : null
}

function normalizeClientStatus(raw: string | null): string | null {
  const value = normalizeHeader(raw ?? '')
  const statuses: Record<string, string> = {
    active: 'active', client: 'active', prospect: 'prospect', leadhot: 'lead_hot', leadfroid: 'lead_cold',
    leadcold: 'lead_cold', sousraitant: 'subcontractor', subcontractor: 'subcontractor', inactive: 'inactive', inactif: 'inactive',
  }
  return statuses[value] ?? null
}

function normalizeQuoteStatus(raw: string | null): string | null {
  const value = normalizeHeader(raw ?? '')
  const statuses: Record<string, string> = {
    draft: 'draft', brouillon: 'draft', sent: 'sent', envoye: 'sent', accepted: 'accepted', accepte: 'accepted', refused: 'refused', refuse: 'refused',
  }
  return statuses[value] ?? null
}

class InvalidRepriseRecordError extends Error {
  constructor(readonly row: number) {
    super('A source row does not match the reprise record schema.')
  }
}

function parseStoredRecord(record: unknown, sourceRow: number): RepriseStoredRecord {
  const parsed = repriseStoredRecordSchema.safeParse(record)
  if (!parsed.success) throw new InvalidRepriseRecordError(sourceRow)
  return parsed.data
}

function question(fieldPath: string, value: string, allowBlank = false): RepriseStoredRecord['questions'][number] {
  return { id: randomUUID(), fieldPath, question: value, resolved: false, ...(allowBlank ? { allowBlank: true } : {}) }
}

function recordSource(source: RepriseSourceDescriptor, row: number, rowEnd: number, excerpt: string) {
  return {
    sourceId: source.id,
    sourceName: source.filename,
    sourceSha256: source.sha256,
    location: repriseLocationSchema.parse({ row, ...(rowEnd > row ? { rowEnd } : {}) }),
    excerpt: excerpt.slice(0, 500) || source.filename,
  }
}

function sourceCellExcerpt(row: string[]): string {
  return row.map((cell) => cell.trim()).filter(Boolean).join(' | ').slice(0, 500)
}

function clientRecords(source: RepriseSourceDescriptor, headers: string[], dataRows: string[][]): RepriseStoredRecord[] {
  const current = autoMapClientColumns(headers)
  const mapping = aliasMapping(CSV_FIELDS.map(({ key, label }) => ({ key, label })), headers, current, clientAliases)
  const rows = buildImportRows(dataRows, mapping, false)
  return rows.flatMap((row, index) => {
    const company = text(row.company_name)
    const first = text(row.first_name)
    const last = text(row.last_name)
    const questions = []
    if (!company && !first && !last) questions.push(question('company_name', 'Le nom du client manque dans cette ligne. Complétez-le ou excluez l’enregistrement.'))
    const rawStatus = text(row.status)
    const status = normalizeClientStatus(rawStatus)
    if (rawStatus && !status) questions.push(question('status', 'Le statut ne correspond pas à une valeur reconnue. Choisissez un statut ou laissez-le vide.', true))
    const paymentTerms = text(row.payment_terms_days)
    const paymentTermsDays = paymentTerms ? parseImportedNumber(paymentTerms) : null
    if (paymentTerms && (paymentTermsDays === null || !Number.isInteger(paymentTermsDays) || paymentTermsDays < 0 || paymentTermsDays > 365)) {
      questions.push(question('payment_terms_days', 'Le délai de paiement ne peut pas être lu comme un nombre de jours. Corrigez-le ou laissez-le vide.', true))
    }
    const data = {
      company_name: company,
      contact_name: text(row.contact_name),
      first_name: first,
      last_name: last,
      email: text(row.email),
      phone: text(row.phone),
      address_line1: text(row.address_line1),
      postal_code: text(row.postal_code),
      city: text(row.city),
      siret: text(row.siret)?.replace(/\s/g, '') ?? null,
      siren: text(row.siren)?.replace(/\s/g, '') ?? null,
      vat_number: text(row.vat_number),
      payment_terms_days: paymentTermsDays,
      source: text(row.source),
      status,
      notes: text(row.notes),
    }
    const record = {
      id: randomUUID(), kind: 'client' as const,
      source: recordSource(source, index + 2, index + 2, sourceCellExcerpt(dataRows[index] ?? [])),
      confidence: 1, questions, data, excluded: false, edited: false,
    }
    return [parseStoredRecord(record, index + 2)]
  })
}

function quoteRecords(source: RepriseSourceDescriptor, headers: string[], dataRows: string[][]): RepriseStoredRecord[] {
  const mapping = aliasMapping(quoteFields, headers, autoMapCatalogColumns(quoteFields, headers), quoteAliases)
  const rows = mapImportRows(quoteFields, dataRows, mapping)
  const groups = new Map<string, Array<{ row: Record<string, string>; index: number }>>()
  rows.forEach((row, index) => {
    const number = text(row.numero)
    const client = text(row.client_nom)
    const date = text(row.date_emission)
    const title = text(row.titre_projet)
    const key = number || `${client ?? ''}_${date ?? ''}_${title ?? ''}`
    groups.set(key, [...(groups.get(key) ?? []), { row, index }])
  })

  return [...groups.values()].flatMap((group) => {
    const first = group[0].row
    const rawRows = group.map(({ index }) => dataRows[index] ?? [])
    const questions = []
    const number = text(first.numero)
    const issueDate = parseDate(text(first.date_emission))
    const clientName = text(first.client_nom)
    const status = normalizeQuoteStatus(text(first.statut))
    const title = text(first.titre_projet)
    if (!number) questions.push(question('number', 'Le numéro d’origine du devis manque. Renseignez-le depuis le document ou excluez le devis.'))
    if (!issueDate) questions.push(question('issue_date', 'La date d’émission du devis manque ou n’est pas lisible. Renseignez-la depuis la source ou excluez le devis.'))
    if (!clientName) questions.push(question('client.name', 'Le nom du client manque dans la source. Renseignez-le ou excluez le devis.'))
    if (!status) questions.push(question('status', 'Le statut historique du devis n’est pas établi. Choisissez-le depuis la source ou excluez le devis.'))
    if (!title) questions.push(question('title', 'Le titre du devis manque dans la source. Renseignez-le ou excluez le devis.'))
    const items = group.map(({ row }, itemIndex) => {
      const description = text(row.designation)
      const quantity = parseImportedNumber(text(row.quantite))
      const unit = text(row.unite)
      const unitPrice = parseImportedNumber(text(row.prix_unitaire_ht))
      const itemVat = parseImportedNumber(text(row.tva))
      if (!description) questions.push(question(`items.${itemIndex}.description`, 'La désignation de cette ligne manque. Renseignez-la ou excluez le devis.'))
      if (quantity === null || quantity <= 0) questions.push(question(`items.${itemIndex}.quantity`, 'La quantité de cette ligne manque ou n’est pas lisible. Renseignez-la ou excluez le devis.'))
      if (!unit) questions.push(question(`items.${itemIndex}.unit`, 'L’unité de cette ligne manque. Renseignez-la depuis la source ou excluez le devis.'))
      if (unitPrice === null) questions.push(question(`items.${itemIndex}.unit_price`, 'Le prix unitaire HT manque. N’inventez pas de prix : renseignez la valeur d’origine ou excluez le devis.'))
      if (itemVat === null || itemVat < 0 || itemVat > 100) questions.push(question(`items.${itemIndex}.vat_rate`, 'Le taux de TVA manque ou n’est pas lisible. Renseignez-le depuis la source ou excluez le devis.'))
      return { description, quantity, unit, unit_price: unitPrice, vat_rate: itemVat }
    })
    const validUntil = text(first.date_validite) ? parseDate(text(first.date_validite)) : null
    if (text(first.date_validite) && !validUntil) questions.push(question('valid_until', 'La date de validité n’est pas lisible. Corrigez-la ou laissez-la vide.', true))
    const clientType = normalizeHeader(text(first.client_type) ?? '')
    const clientKind = ['particulier', 'individual', 'personnephysique'].includes(clientType)
      ? 'individual'
      : ['professionnel', 'company', 'entreprise', 'societe'].includes(clientType) ? 'company' : null
    if (text(first.client_type) && !clientKind) questions.push(question('client.type', 'Le type de client n’est pas reconnu. Choisissez entreprise ou particulier.'))
    if (!text(first.client_type)) questions.push(question('client.type', 'Le type de client manque dans la source. Choisissez entreprise ou particulier.'))
    const data = {
      number,
      title,
      issue_date: issueDate,
      valid_until: validUntil,
      status,
      client: {
        name: clientName,
        email: text(first.client_email),
        phone: text(first.client_telephone),
        siret: text(first.client_siret)?.replace(/\s/g, '') ?? null,
        address_line1: text(first.client_adresse),
        type: clientKind,
      },
      items,
      notes: text(first.notes),
    }
    const firstRow = group[0].index + 2
    const lastRow = group[group.length - 1].index + 2
    const record = {
      id: randomUUID(), kind: 'quote' as const,
      source: recordSource(source, firstRow, lastRow, rawRows.map(sourceCellExcerpt).join(' / ')),
      confidence: 1, questions, data, excluded: false, edited: false,
    }
    return [parseStoredRecord(record, firstRow)]
  })
}

function catalogRecords(source: RepriseSourceDescriptor, headers: string[], dataRows: string[][]): RepriseStoredRecord[] {
  const profile = getBusinessProfileConfig('btp')
  const labor = source.kindHint === 'catalog_labor'
  const fields = labor ? getLaborImportConfig(profile).fields : getMaterialImportConfig(profile).fields
  const aliases: Record<string, string[]> = labor
    ? { designation: ['designation', 'libelle', 'operation', 'main doeuvre'], cost_rate: ['coutinterne', 'cout', 'tauxhoraire', 'costrate'] }
    : { name: ['designation', 'nom', 'article', 'produit'], purchase_price: ['prixachat', 'coutachat', 'purchaseprice'], sale_price: ['prixvente', 'prixht', 'saleprice'] }
  const mapping = aliasMapping(fields, headers, autoMapCatalogColumns(fields, headers), aliases)
  const rows = mapImportRows(fields, dataRows, mapping)
  return rows.flatMap((row, index) => {
    const questions = []
    let kind: RepriseRecordKind
    let data: Record<string, unknown>
    if (labor) {
      kind = 'catalog_labor'
      const designation = text(row.designation)
      if (!designation) questions.push(question('designation', 'La désignation manque dans cette ligne. Complétez-la ou excluez l’enregistrement.'))
      const costRateRaw = text(row.cost_rate)
      const costRate = parseImportedNumber(costRateRaw)
      if (costRateRaw && costRate === null) questions.push(question('cost_rate', 'Le coût interne n’est pas lisible comme un nombre.'))
      const rawType = normalizeHeader(text(row.type) ?? '')
      const types: Record<string, string> = { humain: 'human', human: 'human', machine: 'machine', equipement: 'equipment', subcontractant: 'subcontractor', sousraitant: 'subcontractor', autre: 'other', other: 'other' }
      const type = types[rawType] ?? null
      if (text(row.type) && !type) questions.push(question('type', 'Le type de ressource n’est pas reconnu. Choisissez-le ou laissez-le vide.'))
      const vat = parseImportedNumber(text(row.vat_rate))
      data = {
        designation,
        reference: text(row.reference),
        type,
        unit: text(row.unit),
        category: text(row.category),
        cost_rate: costRate,
        rate: parseImportedNumber(text(row.rate)),
        vat_rate: vat,
      }
    } else {
      kind = 'catalog_material'
      const name = text(row.name)
      if (!name) questions.push(question('name', 'La désignation manque dans cette ligne. Complétez-la ou excluez l’enregistrement.'))
      const rawItemKind = normalizeHeader(text(row.item_kind) ?? '')
      const itemKind = rawItemKind === 'service' ? 'service' : rawItemKind === 'article' ? 'article' : null
      if (text(row.item_kind) && !itemKind) questions.push(question('item_kind', 'Le type doit être article ou service.'))
      if (!itemKind) questions.push(question('item_kind', 'Le type de catalogue manque. Choisissez article ou service, ou excluez l’enregistrement.'))
      const numberFields = ['purchase_price', 'margin_rate', 'sale_price', 'vat_rate'] as const
      const parsedNumbers = Object.fromEntries(numberFields.map((field) => [field, parseImportedNumber(text(row[field]))]))
      for (const field of numberFields) {
        if (text(row[field]) && parsedNumbers[field] === null) questions.push(question(field, 'Cette valeur ne peut pas être lue comme un nombre.'))
      }
      data = {
        name,
        reference: text(row.reference),
        item_kind: itemKind,
        unit: text(row.unit),
        category: text(row.category),
        supplier: text(row.supplier),
        ...parsedNumbers,
      }
    }
    const record = {
      id: randomUUID(), kind,
      source: recordSource(source, index + 2, index + 2, sourceCellExcerpt(dataRows[index] ?? [])),
      confidence: 1, questions, data, excluded: false, edited: false,
    }
    return [parseStoredRecord(record, index + 2)]
  })
}

export async function buildDeterministicRecords(file: File, source: RepriseSourceDescriptor): Promise<DeterministicParseResult> {
  if (source.mimeType === 'application/pdf') return { ok: true, records: [] }
  if (source.mimeType !== 'text/csv' && source.mimeType !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
    return { ok: false, code: 'unsupported_file' }
  }
  try {
    if (source.mimeType === 'text/csv') {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const decoder = new TextDecoder('utf-8', { fatal: true })
      decoder.decode(bytes)
    }
    const { headers, dataRows } = await parseFileToRows(file, { maxRows: MAX_REPRISE_RECORDS + 2, maxColumns: 100 })
    if (!headers.length || !dataRows.length) return { ok: false, code: 'empty_file' }
    if (dataRows.length > MAX_REPRISE_RECORDS) return { ok: false, code: 'limit_exceeded' }
    let records: RepriseStoredRecord[]
    switch (source.kindHint) {
      case 'clients': records = clientRecords(source, headers, dataRows); break
      case 'quotes': records = quoteRecords(source, headers, dataRows); break
      case 'catalog_material':
      case 'catalog_labor': records = catalogRecords(source, headers, dataRows); break
      case 'auto': return { ok: false, code: 'unsupported_file' }
    }
    return records.length ? { ok: true, records } : { ok: false, code: 'no_rows' }
  } catch (error) {
    if (error instanceof InvalidRepriseRecordError) return { ok: false, code: 'invalid_record', row: error.row }
    return { ok: false, code: error instanceof RangeError ? 'limit_exceeded' : error instanceof TypeError && /encoded data/i.test(error.message) ? 'invalid_utf8' : 'unreadable_file' }
  }
}

export function withSourceMetadata(record: RepriseStoredRecord, source: RepriseSourceDescriptor): RepriseStoredRecord {
  return repriseStoredRecordSchema.parse({
    ...record,
    source: { ...record.source, sourceName: source.filename, sourceSha256: source.sha256 },
  })
}
