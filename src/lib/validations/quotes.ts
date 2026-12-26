import { z } from 'zod'

const currencySchema = z.string().length(3).regex(/^[A-Z]{3}$/).default('EUR')
const nullableUuidSchema = z.preprocess(
  value => value === '' ? null : value,
  z.string().uuid().nullable().optional(),
)

export const measurementMetadataSchema = z.object({
  measurementId: z.string().uuid().nullable(),
  measurementLineId: z.string().min(1).max(200),
  tradeId: z.enum(['placo_isolation', 'peinture', 'sols', 'carrelage', 'menuiseries']),
  sourceKind: z.enum(['measured', 'derived', 'allowance']),
  validationStatus: z.enum(['pending', 'validated', 'excluded']),
  formula: z.string().min(1).max(300),
  formulaVariables: z.record(z.string().max(30), z.number().finite()),
  evidence: z.array(z.object({
    label: z.string().max(300),
    source: z.enum(['printed_dimension', 'printed_area', 'scale', 'plan_label', 'visible_symbol', 'user_input', 'assumption']),
    value: z.string().max(200).nullable().optional(),
  })).max(20),
  confidence: z.number().min(0).max(1).nullable(),
  rulesVersion: z.string().max(80),
  settings: z.object({
    defaultHeightM: z.number().positive(), wastePct: z.number().min(0).max(50), studSpacingM: z.number().positive(),
    paintCoats: z.number().int().min(1).max(5), wallTileHeightM: z.number().positive(),
  }),
})

export const CreateQuoteSchema = z.object({
  id: z.string().uuid().optional(),
  clientId: nullableUuidSchema,
  title: z.string().max(255).optional(),
  currency: currencySchema.optional(),
  briefNotes: z.string().max(5000).nullable().optional(),
})

export const UpdateQuoteSchema = z.object({
  title: z.string().min(1).max(255).optional(),
  client_id: nullableUuidSchema,
  currency: currencySchema.optional(),
  validity_days: z.number().int().min(1).max(365).optional(),
  notes_client: z.string().max(5000).nullable().optional(),
  payment_conditions: z.string().max(5000).nullable().optional(),
  discount_rate: z.number().min(0).max(100).nullable().optional(),
  deposit_rate: z.number().min(0).max(100).nullable().optional(),
  client_request_visible_on_pdf: z.boolean().optional(),
  aid_label: z.string().max(200).nullable().optional(),
  aid_amount: z.number().min(0).nullable().optional(),
  parent_quote_id: nullableUuidSchema,
  show_section_subtotals: z.boolean().optional(),
  variant_label: z.string().max(200).nullable().optional(),
  technical_checklist: z.array(z.object({
    id: z.string(),
    label: z.string(),
    category: z.string(),
    checked: z.boolean(),
  })).nullable().optional(),
})

export const UpsertQuoteItemSchema = z.object({
  id: z.string().uuid().optional(),
  quote_id: z.string().uuid(),
  section_id: z.string().uuid().nullable().optional(),
  type: z.enum(['material', 'labor', 'custom']),
  material_id: z.string().uuid().nullable().optional(),
  labor_rate_id: z.string().uuid().nullable().optional(),
  designation: z.string().max(500).nullable().optional(),
  details: z.string().max(5000).nullable().optional(),
  description: z.string().max(5000).nullable().optional(),
  quantity: z.number().positive(),
  unit: z.string().max(50).nullable().optional(),
  unit_price: z.number().min(0),
  unit_cost_ht: z.number().min(0).nullable().optional(),
  ai_confidence: z.number().min(0).max(1).nullable().optional(),
  ai_source: z.enum(['catalog', 'recent_quote', 'memory', 'client_input', 'ai_estimate', 'document']).nullable().optional(),
  ai_warnings: z.array(z.string().max(300)).optional(),
  // Prix suggere par Chloe a la creation IA, jamais reecrit par la suite
  // (voir migration 183). N'est jamais fourni par l'editeur de devis lors
  // d'une edition manuelle -- seul createQuoteFromAIResult le renseigne.
  ai_suggested_unit_price: z.number().min(0).nullable().optional(),
  measurement_metadata: measurementMetadataSchema.nullable().optional(),
  vat_rate: z.number().min(0).max(100).optional(),
  position: z.number().int().min(0),
  length_m: z.number().nullable().optional(),
  width_m: z.number().nullable().optional(),
  height_m: z.number().nullable().optional(),
  dim_quantity: z.number().min(0.001).optional(),
  is_internal: z.boolean().optional(),
  metal_grid_id: z.string().uuid().nullable().optional(),
  price_pending: z.boolean().optional(),
  labor_category: z.enum(['atelier', 'pose', 'finition', 'autre']).nullable().optional(),
})

export type CreateQuoteInput = z.infer<typeof CreateQuoteSchema>
export type UpdateQuoteInput = z.infer<typeof UpdateQuoteSchema>
export type UpsertQuoteItemInput = z.infer<typeof UpsertQuoteItemSchema>

const AIQuoteDraftItemSchema = z.object({
  designation: z.string().max(500).nullable().optional(),
  details: z.string().max(5000).nullable().optional(),
  description: z.string().max(5000).nullable().optional(),
  quantity: z.number().finite().positive().max(100_000),
  unit: z.string().max(50).nullable().optional(),
  unit_price: z.number().finite().min(0).max(100_000_000),
  unit_cost_ht: z.number().finite().min(0).max(100_000_000).nullable().optional(),
  vat_rate: z.number().finite().min(0).max(100).optional(),
  is_internal: z.boolean().optional(),
  is_estimated: z.boolean().optional(),
  dim_quantity: z.number().finite().min(0.001).max(100_000).optional(),
  length_m: z.number().finite().min(0).max(100_000).nullable().optional(),
  width_m: z.number().finite().min(0).max(100_000).nullable().optional(),
  height_m: z.number().finite().min(0).max(100_000).nullable().optional(),
  dimension_pricing_mode: z.enum(['none', 'linear', 'area', 'volume']).nullable().optional(),
  ai_confidence: z.number().finite().min(0).max(1).nullable().optional(),
  ai_source: z.enum(['catalog', 'recent_quote', 'memory', 'client_input', 'ai_estimate', 'document']).nullable().optional(),
  ai_warnings: z.array(z.string().max(300)).max(30).optional(),
  measurement_metadata: measurementMetadataSchema.nullable().optional(),
})

export const AIQuoteDraftSchema = z.object({
  title: z.string().max(255).nullable().optional(),
  clientName: z.string().max(255).nullable().optional(),
  clientDraft: z.object({
    type: z.enum(['company', 'individual']).nullable().optional(),
    company_name: z.string().max(255).nullable().optional(),
    contact_name: z.string().max(255).nullable().optional(),
    first_name: z.string().max(120).nullable().optional(),
    last_name: z.string().max(120).nullable().optional(),
    email: z.string().max(320).nullable().optional(),
    phone: z.string().max(80).nullable().optional(),
    siret: z.string().max(30).nullable().optional(),
    vat_number: z.string().max(80).nullable().optional(),
    address_line1: z.string().max(500).nullable().optional(),
    postal_code: z.string().max(30).nullable().optional(),
    city: z.string().max(120).nullable().optional(),
  }).nullable().optional(),
  quoteWarnings: z.array(z.string().max(500)).max(30).optional(),
  sections: z.array(z.object({
    title: z.string().max(255).nullable().optional(),
    items: z.array(AIQuoteDraftItemSchema).min(1).max(200),
  })).min(1).max(30),
}).superRefine((quote, context) => {
  const itemCount = quote.sections.reduce((count, section) => count + section.items.length, 0)
  if (itemCount > 200) {
    context.addIssue({ code: 'custom', message: 'Trop de lignes dans le devis.', path: ['sections'] })
  }
})

export type AIQuoteDraftInput = z.infer<typeof AIQuoteDraftSchema>
export const AIQuoteDraftMaxBytes = 128 * 1024
