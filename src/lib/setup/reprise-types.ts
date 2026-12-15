import { z } from 'zod'

export const REPRISE_PROTOCOL = 'atelier.setup.reprise.v1' as const
export const REPRISE_BUCKET = 'setup-reprise-source'
export const MAX_REPRISE_FILES = 5
export const MAX_REPRISE_FILE_BYTES = 10_000_000
export const MAX_REPRISE_TOTAL_BYTES = 10_000_000
export const MAX_REPRISE_PROPOSAL_BYTES = 1_000_000
export const MAX_REPRISE_RECORDS = 500
export const MAX_REPRISE_QUOTE_LINES = 100
export const REPRISE_JOB_TTL_MS = 60 * 60 * 1000

export const repriseSourceKindSchema = z.enum(['auto', 'clients', 'quotes', 'catalog_material', 'catalog_labor'])
export const repriseFileMimeSchema = z.enum([
  'text/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/pdf',
])
export const repriseRecordKindSchema = z.enum(['client', 'quote', 'catalog_material', 'catalog_labor'])
export const clientStatusSchema = z.enum(['active', 'prospect', 'lead_hot', 'lead_cold', 'subcontractor', 'inactive'])
export const quoteStatusSchema = z.enum(['draft', 'sent', 'accepted', 'refused'])

const shortText = z.string().max(255).nullable().optional()
const noteText = z.string().max(500).nullable().optional()
const nonNegative = z.number().finite().min(0).max(99_999_999.99).nullable().optional()
const vatRate = z.number().finite().min(0).max(100).nullable().optional()

export const repriseQuestionSchema = z.object({
  id: z.string().uuid(),
  fieldPath: z.string().min(1).max(120),
  question: z.string().min(1).max(500),
  options: z.array(z.string().min(1).max(200)).max(4).optional(),
  allowBlank: z.boolean().optional(),
}).strict()

const repriseStoredQuestionSchema = repriseQuestionSchema.extend({
  resolved: z.boolean().default(false),
  resolution: z.enum(['value', 'blank']).optional(),
})

export const repriseLocationSchema = z.object({
  row: z.number().int().min(1).max(100_000).optional(),
  rowEnd: z.number().int().min(1).max(100_000).optional(),
  sheet: z.string().max(100).optional(),
  page: z.number().int().min(1).max(5_000).optional(),
  recordIndex: z.number().int().min(0).max(999).optional(),
}).strict().refine((value) => value.row !== undefined || value.page !== undefined, 'Une ligne ou une page est requise.')

export const repriseClientDataSchema = z.object({
  company_name: shortText,
  contact_name: shortText,
  first_name: z.string().max(100).nullable().optional(),
  last_name: z.string().max(100).nullable().optional(),
  email: z.string().max(255).nullable().optional(),
  phone: z.string().max(30).nullable().optional(),
  address_line1: shortText,
  postal_code: z.string().max(10).nullable().optional(),
  city: z.string().max(100).nullable().optional(),
  siret: z.string().max(14).nullable().optional(),
  siren: z.string().max(9).nullable().optional(),
  vat_number: z.string().max(30).nullable().optional(),
  payment_terms_days: z.number().int().min(0).max(365).nullable().optional(),
  source: z.string().max(100).nullable().optional(),
  status: clientStatusSchema.nullable().optional(),
  notes: noteText,
}).strict()

export const repriseQuoteClientSchema = z.object({
  name: z.string().max(255).nullable().optional(),
  email: z.string().max(255).nullable().optional(),
  phone: z.string().max(30).nullable().optional(),
  siret: z.string().max(14).nullable().optional(),
  address_line1: z.string().max(255).nullable().optional(),
  type: z.enum(['company', 'individual']).nullable().optional(),
}).strict()

export const repriseQuoteItemSchema = z.object({
  description: z.string().max(500).nullable().optional(),
  quantity: z.number().finite().min(0).max(1_000_000).nullable().optional(),
  unit: z.string().max(50).nullable().optional(),
  unit_price: nonNegative,
  vat_rate: vatRate,
}).strict()

export const repriseQuoteDataSchema = z.object({
  number: z.string().max(100).nullable().optional(),
  title: z.string().max(255).nullable().optional(),
  issue_date: z.string().max(32).nullable().optional(),
  valid_until: z.string().max(32).nullable().optional(),
  status: quoteStatusSchema.nullable().optional(),
  client: repriseQuoteClientSchema,
  items: z.array(repriseQuoteItemSchema).max(MAX_REPRISE_QUOTE_LINES),
  notes: z.string().max(500).nullable().optional(),
}).strict()

export const repriseMaterialDataSchema = z.object({
  name: z.string().max(255).nullable().optional(),
  reference: z.string().max(100).nullable().optional(),
  item_kind: z.enum(['article', 'service']).nullable().optional(),
  unit: z.string().max(50).nullable().optional(),
  category: z.string().max(100).nullable().optional(),
  supplier: z.string().max(255).nullable().optional(),
  purchase_price: nonNegative,
  margin_rate: vatRate,
  sale_price: nonNegative,
  vat_rate: vatRate,
}).strict()

export const repriseLaborDataSchema = z.object({
  designation: z.string().max(255).nullable().optional(),
  reference: z.string().max(100).nullable().optional(),
  type: z.enum(['human', 'machine', 'equipment', 'subcontractor', 'other']).nullable().optional(),
  unit: z.string().max(50).nullable().optional(),
  category: z.string().max(100).nullable().optional(),
  cost_rate: nonNegative,
  rate: nonNegative,
  vat_rate: vatRate,
}).strict()

export const repriseDataByKind = {
  client: repriseClientDataSchema,
  quote: repriseQuoteDataSchema,
  catalog_material: repriseMaterialDataSchema,
  catalog_labor: repriseLaborDataSchema,
} as const

const repriseProposalRecordFields = {
  id: z.string().uuid(),
  source: z.object({
    sourceId: z.string().uuid(),
    location: repriseLocationSchema,
    excerpt: z.string().min(1).max(500),
  }).strict(),
  confidence: z.number().finite().min(0).max(1),
  questions: z.array(repriseQuestionSchema).max(MAX_REPRISE_QUOTE_LINES * 5 + 10),
}

const repriseStoredRecordFields = {
  id: z.string().uuid(),
  source: repriseProposalRecordFields.source.extend({
    sourceName: z.string().max(255),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  confidence: z.number().finite().min(0).max(1),
  questions: z.array(repriseStoredQuestionSchema).max(MAX_REPRISE_QUOTE_LINES * 5 + 10),
  excluded: z.boolean().default(false),
  edited: z.boolean().default(false),
  confidenceAcknowledged: z.boolean().default(false),
}

export const repriseProposalRecordSchema = z.discriminatedUnion('kind', [
  z.object({ ...repriseProposalRecordFields, kind: z.literal('client'), data: repriseClientDataSchema }).strict(),
  z.object({ ...repriseProposalRecordFields, kind: z.literal('quote'), data: repriseQuoteDataSchema }).strict(),
  z.object({ ...repriseProposalRecordFields, kind: z.literal('catalog_material'), data: repriseMaterialDataSchema }).strict(),
  z.object({ ...repriseProposalRecordFields, kind: z.literal('catalog_labor'), data: repriseLaborDataSchema }).strict(),
])

export const repriseStoredRecordSchema = z.discriminatedUnion('kind', [
  z.object({ ...repriseStoredRecordFields, kind: z.literal('client'), data: repriseClientDataSchema }).strict(),
  z.object({ ...repriseStoredRecordFields, kind: z.literal('quote'), data: repriseQuoteDataSchema }).strict(),
  z.object({ ...repriseStoredRecordFields, kind: z.literal('catalog_material'), data: repriseMaterialDataSchema }).strict(),
  z.object({ ...repriseStoredRecordFields, kind: z.literal('catalog_labor'), data: repriseLaborDataSchema }).strict(),
])

export const repriseProposalPayloadSchema = z.object({
  protocol: z.literal(REPRISE_PROTOCOL),
  jobId: z.string().uuid(),
  expectedRevision: z.number().int().min(0),
  sourceHashes: z.array(z.object({
    sourceId: z.string().uuid(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()).max(MAX_REPRISE_FILES),
  records: z.array(repriseProposalRecordSchema).max(MAX_REPRISE_RECORDS),
}).strict()

export const repriseFailureSchema = z.object({
  protocol: z.literal(REPRISE_PROTOCOL),
  jobId: z.string().uuid(),
  expectedRevision: z.number().int().min(0),
  sourceHashes: z.array(z.object({
    sourceId: z.string().uuid(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()).max(MAX_REPRISE_FILES),
  code: z.enum(['unsupported_file', 'extraction_failed', 'limit_exceeded', 'expired', 'invalid_source', 'pdf_no_text_layer', 'provider_unavailable']),
}).strict()
export type RepriseProposalPayload = z.infer<typeof repriseProposalPayloadSchema>

export type RepriseSourceKind = z.infer<typeof repriseSourceKindSchema>
export type RepriseRecordKind = z.infer<typeof repriseRecordKindSchema>
export type RepriseLocation = z.infer<typeof repriseLocationSchema>
export type RepriseQuestion = z.infer<typeof repriseQuestionSchema>
export type RepriseProposalRecord = z.infer<typeof repriseProposalRecordSchema>
export type RepriseStoredRecord = z.infer<typeof repriseStoredRecordSchema>
export type RepriseClientData = z.infer<typeof repriseClientDataSchema>
export type RepriseQuoteData = z.infer<typeof repriseQuoteDataSchema>
export type RepriseMaterialData = z.infer<typeof repriseMaterialDataSchema>
export type RepriseLaborData = z.infer<typeof repriseLaborDataSchema>
export type RepriseSourceMime = z.infer<typeof repriseFileMimeSchema>
export type RepriseJobStatus = 'uploading' | 'processing' | 'ready' | 'dispatch_failed' | 'failed' | 'deferred' | 'confirmed' | 'expired'
export type RepriseFailureCode = z.infer<typeof repriseFailureSchema>['code']
