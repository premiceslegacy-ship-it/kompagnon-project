'use server'

import { createHash } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createSignatureTokenGrant } from '@/lib/security'
import { getCurrentOrganizationId } from '@/lib/data/queries/clients'
import { AIQuoteDraftMaxBytes, AIQuoteDraftSchema, CreateQuoteSchema, UpdateQuoteSchema, UpsertQuoteItemSchema, measurementMetadataSchema, type AIQuoteDraftInput as KeptDraft } from '@/lib/validations/quotes'
import { getOrganization } from '@/lib/data/queries/organization'
import { sendEmail } from '@/lib/email'
import { renderOrganizationEmail } from '@/lib/email/organization'
import { sendPushToOrg } from '@/lib/push'
import { buildQuoteSentEmail } from '@/lib/email/templates'
import { getClientGreetingName } from '@/lib/client'
import { renderQuotePdf } from '@/lib/pdf/documents/quote'
import { quoteDocumentPayloadFromSnapshot, renderContractPdfBufferById } from '@/lib/pdf/server'
import { calculateMonetaryTotals, roundMoney } from '@/lib/utils/money'
import { coerceLegalVatRate } from '@/lib/utils'
import { hasPermission } from '@/lib/data/queries/membership'
import { syncQuoteMemoryEntry, syncQuoteLearningEntry } from '@/lib/data/mutations/document-memory'

type Result = { error: string | null }

type DraftSection = KeptDraft['sections'][number]
type AssistantItem = Omit<DraftSection['items'][number], 'measurement_metadata'> & {
  measurement_metadata?: Record<string, unknown> | null
}
type AIQuoteDraftInput = Omit<KeptDraft, 'sections'> & {
  sections: Array<Omit<DraftSection, 'items'> & { items: AssistantItem[] }>
}


function deterministicUuid(key: string, identity: string): string {
  const chars = createHash('sha256').update(`${key}:${identity}`).digest('hex').slice(0, 32).split('')
  chars[12] = '5'
  chars[16] = ((Number.parseInt(chars[16] ?? '8', 16) & 0x3) | 0x8).toString(16)
  const hex = chars.join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function buildStructuredDescription(designation: string | null | undefined, details: string | null | undefined, fallback?: string | null) {
  const cleanDesignation = designation?.trim() || fallback?.split(/\n\n?Comprend\s*:\s*/i)[0]?.trim() || ''
  const cleanDetails = details?.trim()
  if (!cleanDetails) return cleanDesignation || fallback?.trim() || ''
  return `${cleanDesignation}\n\nComprend :\n${cleanDetails}`
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function wrapHtml(orgName: string, bodyText: string, logoUrl?: string | null): string {
  const bodyHtml = escapeHtml(bodyText).replace(/\n/g, '<br>')
  return renderOrganizationEmail({ subject: orgName, orgName, logoUrl, bodyHtml: `<div style="line-height:1.7;color:#3b3935;font-size:14px">${bodyHtml}</div>` })
}

function normalizeSearchText(value: string | null | undefined) {
  return (value ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^a-z0-9@.]+/g, ' ')
    .trim()
}

function cleanString(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function normalizeSiret(value: string | null | undefined): string | null {
  const siret = cleanString(value)?.replace(/\D/g, '') ?? null
  return siret && siret.length >= 9 ? siret.slice(0, 14) : null
}

function looksInternalLine(sectionTitle: string | null | undefined, description: string | null | undefined) {
  const haystack = normalizeSearchText(`${sectionTitle ?? ''} ${description ?? ''}`)
  return [
    'main d oeuvre',
    'main d',
    'mo interne',
    'ressource interne',
    'cout interne',
    'cout de revient',
    'deplacement',
    'transport',
    'carburant',
    'frais de route',
    'coordination interne',
    'preparation interne',
  ].some(token => haystack.includes(token))
}

async function ensureQuoteEditable(quoteId: string, orgId: string): Promise<boolean> {
  const supabase = await createClient()
  const { data } = await supabase
    .from('quotes')
    .select('id')
    .eq('id', quoteId)
    .eq('organization_id', orgId)
    .single()

  return Boolean(data)
}

async function getQuoteIdForSection(sectionId: string, orgId: string): Promise<string | null> {
  const supabase = await createClient()
  const { data } = await supabase
    .from('quote_sections')
    .select('quote_id, quotes!inner(organization_id)')
    .eq('id', sectionId)
    .eq('quotes.organization_id', orgId)
    .single()

  return data?.quote_id ?? null
}

async function getQuoteIdForItem(itemId: string, orgId: string): Promise<string | null> {
  const supabase = await createClient()
  const { data } = await supabase
    .from('quote_items')
    .select('quote_id, quotes!inner(organization_id)')
    .eq('id', itemId)
    .eq('quotes.organization_id', orgId)
    .single()

  return data?.quote_id ?? null
}

async function findClientIdBySearch(searchRaw: string | null | undefined): Promise<string | null> {
  const search = normalizeSearchText(searchRaw)
  if (!search) return null

  const supabase = await createClient()
  const orgId = await getCurrentOrganizationId()
  if (!orgId) return null

  const { data: clients } = await supabase
    .from('clients')
    .select('id, company_name, contact_name, first_name, last_name, email, phone, siret')
    .eq('organization_id', orgId)
    .eq('is_archived', false)

  let best: { id: string; score: number } | null = null
  for (const client of clients ?? []) {
    const fields = [
      client.company_name,
      client.contact_name,
      [client.first_name, client.last_name].filter(Boolean).join(' '),
      client.email,
      client.phone,
      client.siret,
    ].filter(Boolean) as string[]

    let score = 0
    for (const field of fields) {
      const normalized = normalizeSearchText(field)
      if (!normalized) continue
      if (normalized === search) score = Math.max(score, 100)
      else if (normalized.includes(search) || search.includes(normalized)) score = Math.max(score, 80)
      else {
        const searchTokens = search.split(' ').filter(token => token.length >= 2)
        const fieldTokens = normalized.split(' ').filter(token => token.length >= 2)
        const matches = searchTokens.filter(token => fieldTokens.some(fieldToken => fieldToken === token || fieldToken.includes(token) || token.includes(fieldToken))).length
        if (matches > 0) score = Math.max(score, Math.round((matches / searchTokens.length) * 70))
      }
    }

    if (!best || score > best.score) best = { id: client.id, score }
  }

  return best && best.score >= 70 ? best.id : null
}

async function findClientIdFromAIDraft(aiQuote: AIQuoteDraftInput): Promise<string | null> {
  const candidates = [
    aiQuote.clientDraft?.siret,
    aiQuote.clientDraft?.company_name,
    aiQuote.clientDraft?.contact_name,
    [aiQuote.clientDraft?.first_name, aiQuote.clientDraft?.last_name].filter(Boolean).join(' '),
    aiQuote.clientDraft?.email,
    aiQuote.clientDraft?.phone,
    aiQuote.clientName,
  ]

  for (const candidate of candidates) {
    const clientId = await findClientIdBySearch(candidate)
    if (clientId) return clientId
  }

  return null
}

function buildClientDraftFromAI(aiQuote: AIQuoteDraftInput) {
  const draft = aiQuote.clientDraft
  const clientName = cleanString(aiQuote.clientName)
  const type = draft?.type === 'individual' ? 'individual' : 'company'
  const fullName = clientName && type === 'individual' ? clientName.split(/\s+/).filter(Boolean) : []

  return {
    type,
    company_name: type === 'company' ? cleanString(draft?.company_name) || clientName : null,
    contact_name: cleanString(draft?.contact_name),
    first_name: cleanString(draft?.first_name) || (type === 'individual' && fullName.length > 1 ? fullName.slice(0, -1).join(' ') : null),
    last_name: cleanString(draft?.last_name) || (type === 'individual' ? fullName.at(-1) ?? clientName : null),
    email: cleanString(draft?.email),
    phone: cleanString(draft?.phone),
    siret: normalizeSiret(draft?.siret),
    vat_number: cleanString(draft?.vat_number),
    address_line1: cleanString(draft?.address_line1),
    postal_code: cleanString(draft?.postal_code),
    city: cleanString(draft?.city),
  }
}

async function createProspectFromAIDraft(aiQuote: AIQuoteDraftInput, idempotencyKey?: string): Promise<string | null> {
  if (!(await hasPermission('clients.create'))) return null

  const draft = buildClientDraftFromAI(aiQuote)
  if (!draft.company_name && !draft.first_name && !draft.last_name && !draft.email && !draft.phone && !draft.siret) {
    return null
  }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return null

  const orgId = await getCurrentOrganizationId()
  if (!orgId) return null

  const notes = [
    'Prospect créé automatiquement par Sarah depuis une demande de devis. Informations à vérifier avant envoi.',
    draft.vat_number ? `TVA intracommunautaire détectée : ${draft.vat_number}` : null,
  ].filter(Boolean).join('\n')
  const clientId = idempotencyKey ? deterministicUuid(idempotencyKey, 'client') : undefined

  const { data, error } = await supabase
    .from('clients')
    .insert({
      ...(clientId ? { id: clientId } : {}),
      organization_id: orgId,
      type: draft.type,
      company_name: draft.type === 'company' ? draft.company_name : null,
      contact_name: draft.type === 'company' ? draft.contact_name : null,
      first_name: draft.first_name,
      last_name: draft.last_name,
      email: draft.email,
      phone: draft.phone,
      siret: draft.type === 'company' ? draft.siret : null,
      address_line1: draft.address_line1,
      postal_code: draft.postal_code,
      city: draft.city,
      status: 'prospect',
      source: 'ai_quote',
      notes,
      created_by: user.id,
    })
    .select('id')
    .single()

  if (error) {
    if (clientId) {
      const { data: existing } = await supabase
        .from('clients')
        .select('id')
        .eq('id', clientId)
        .eq('organization_id', orgId)
        .eq('created_by', user.id)
        .maybeSingle()
      if (existing) return existing.id
    }
    console.error('[createProspectFromAIDraft]', error)
    return null
  }

  revalidatePath('/clients')
  return data.id
}

function buildAIBriefNotes(aiQuote: AIQuoteDraftInput, clientWasCreated: boolean): string | null {
  const lines = [
    clientWasCreated ? 'Nouveau prospect créé par Sarah : identité client à vérifier avant envoi.' : null,
    ...(aiQuote.quoteWarnings ?? []).map(warning => `- ${warning}`),
  ].filter(Boolean)

  return lines.length > 0 ? lines.join('\n') : null
}

// ─── Create ───────────────────────────────────────────────────────────────────

export async function createQuote(data: {
  id?: string
  clientId?: string | null
  title?: string
  currency?: string
  briefNotes?: string | null
}): Promise<{ quoteId: string | null; error: string | null }> {
  if (!(await hasPermission('quotes.create'))) return { quoteId: null, error: 'Permission refusée.' }

  const parsed = CreateQuoteSchema.safeParse(data)
  if (!parsed.success) return { quoteId: null, error: parsed.error.issues[0]?.message ?? 'Données invalides.' }
  const input = parsed.data

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { quoteId: null, error: 'Non authentifié.' }

  const orgId = await getCurrentOrganizationId()
  if (!orgId) return { quoteId: null, error: 'Organisation introuvable.' }

  const { data: quote, error } = await supabase
    .from('quotes')
    .insert({
      ...(input.id ? { id: input.id } : {}),
      organization_id: orgId,
      client_id: input.clientId ?? null,
      title: input.title ?? 'Nouveau devis',
      currency: input.currency ?? 'EUR',
      brief_notes: input.briefNotes ?? null,
      status: 'draft',
      created_by: user.id,
    })
    .select('id')
    .single()

  if (error) {
    if (input.id && error.code === '23505') {
      const { data: existing, error: existingError } = await supabase
        .from('quotes')
        .select('id')
        .eq('id', input.id)
        .eq('organization_id', orgId)
        .eq('created_by', user.id)
        .eq('status', 'draft')
        .maybeSingle()
      if (!existingError && existing) return { quoteId: existing.id, error: null }
    }
    console.error('[createQuote]', error)
    return { quoteId: null, error: 'Erreur lors de la création du devis.' }
  }
  await syncQuoteMemoryEntry(supabase, orgId, quote.id)
  revalidatePath('/finances')
  return { quoteId: quote.id, error: null }
}

export async function createQuoteFromAIResult(
  aiQuote: AIQuoteDraftInput,
  options: { idempotencyKey?: string } = {},
): Promise<{ quoteId: string | null; clientId: string | null; error: string | null }> {
  const { idempotencyKey } = options
  let quote = aiQuote
  if (idempotencyKey !== undefined) {
    if (!CreateQuoteSchema.shape.id.safeParse(idempotencyKey).success) {
      return { quoteId: null, clientId: null, error: 'Le devis conservé est invalide.' }
    }
    let serialized: string
    try {
      serialized = JSON.stringify(aiQuote)
    } catch {
      return { quoteId: null, clientId: null, error: 'Le devis conservé est invalide.' }
    }
    if (new TextEncoder().encode(serialized).byteLength > AIQuoteDraftMaxBytes) {
      return { quoteId: null, clientId: null, error: 'Le devis conservé est trop volumineux.' }
    }
    const parsed = AIQuoteDraftSchema.safeParse(aiQuote)
    if (!parsed.success) return { quoteId: null, clientId: null, error: 'Le devis conservé est invalide.' }
    quote = parsed.data
  }
  if (!(await hasPermission('quotes.create'))) {
    return { quoteId: null, clientId: null, error: 'Permission refusée.' }
  }

  let clientId = await findClientIdFromAIDraft(quote)
  let clientWasCreated = false
  if (!clientId) {
    clientId = await createProspectFromAIDraft(quote, idempotencyKey)
    clientWasCreated = Boolean(clientId)
  }
  const quoteRes = await createQuote({
    ...(idempotencyKey ? { id: idempotencyKey } : {}),
    clientId,
    title: quote.title?.trim() || 'Nouveau devis',
    briefNotes: buildAIBriefNotes(quote, clientWasCreated),
  })
  if (quoteRes.error || !quoteRes.quoteId) {
    return { quoteId: null, clientId, error: quoteRes.error ?? 'Impossible de créer le devis.' }
  }

  const quoteId = quoteRes.quoteId
  for (const [sectionIndex, section] of quote.sections.entries()) {
    const sectionResult = await upsertQuoteSection({
      ...(idempotencyKey ? { id: deterministicUuid(idempotencyKey, `section:${sectionIndex}`) } : {}),
      quote_id: quoteId,
      title: section.title?.trim() || `Section ${sectionIndex + 1}`,
      position: sectionIndex + 1,
    })
    if (!sectionResult.sectionId) {
      return { quoteId, clientId, error: sectionResult.error ?? 'Une section du devis n’a pas été créée.' }
    }

    for (const [itemIndex, item] of section.items.entries()) {
      // L'assistant peut fournir un métré partiel. Conserver la ligne sans
      // présenter ces données incomplètes comme un métré validé.
      const metadata = !idempotencyKey && item.measurement_metadata
        ? measurementMetadataSchema.safeParse(item.measurement_metadata).data
        : item.measurement_metadata
      const designation = item.designation?.trim() || item.description?.split(/\n\n?Comprend\s*:\s*/i)[0]?.trim() || ''
      const details = item.details?.trim() || null
      const description = buildStructuredDescription(designation, details, item.description)
      const itemResult = await upsertQuoteItem({
        ...(idempotencyKey ? { id: deterministicUuid(idempotencyKey, `item:${sectionIndex}:${itemIndex}`) } : {}),
        quote_id: quoteId,
        section_id: sectionResult.sectionId,
        type: 'custom',
        designation,
        details,
        description,
        quantity: item.quantity,
        unit: item.unit ?? 'u',
        unit_price: item.unit_price,
        unit_cost_ht: item.unit_cost_ht ?? null,
        vat_rate: item.vat_rate,
        position: itemIndex + 1,
        ai_confidence: item.ai_confidence ?? null,
        ai_source: item.ai_source ?? (item.is_estimated ? 'ai_estimate' : null),
        ai_warnings: item.ai_warnings ?? [],
        ai_suggested_unit_price: item.unit_price,
        measurement_metadata: metadata ?? null,
        dim_quantity: item.dim_quantity ?? 1,
        length_m: item.length_m ?? null,
        width_m: item.width_m ?? null,
        height_m: item.height_m ?? null,
        is_internal: item.is_internal === true || looksInternalLine(section.title, description),
      })
      if (itemResult.error || !itemResult.itemId) {
        return { quoteId, clientId, error: itemResult.error ?? 'Une ligne du devis n’a pas été créée.' }
      }
    }
  }

  return { quoteId, clientId, error: null }
}

// ─── Update header ────────────────────────────────────────────────────────────

export async function updateQuote(
  quoteId: string,
  updates: {
    title?: string
    client_id?: string | null
    currency?: string
    validity_days?: number
    notes_client?: string | null
    payment_conditions?: string | null
    discount_rate?: number | null
    deposit_rate?: number | null
    client_request_visible_on_pdf?: boolean
    aid_label?: string | null
    aid_amount?: number | null
    parent_quote_id?: string | null
    show_section_subtotals?: boolean
    variant_label?: string | null
    technical_checklist?: Array<{ id: string; label: string; category: string; checked: boolean }> | null
  },
): Promise<Result> {
  if (!(await hasPermission('quotes.edit'))) return { error: 'Permission refusée.' }

  const parsed = UpdateQuoteSchema.safeParse(updates)
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Données invalides.' }
  const input = parsed.data

  const supabase = await createClient()
  const orgId = await getCurrentOrganizationId()
  if (!orgId) return { error: 'Non authentifié.' }

  const { error } = await supabase
    .from('quotes')
    .update(input)
    .eq('id', quoteId)
    .eq('organization_id', orgId)

  if (error) {
    console.error('[updateQuote]', error)
    return { error: 'Erreur lors de la mise à jour.' }
  }

  await syncQuoteMemoryEntry(supabase, orgId, quoteId)
  revalidatePath('/finances')
  return { error: null }
}

// ─── Sections ─────────────────────────────────────────────────────────────────

export async function upsertQuoteSection(section: {
  id?: string
  quote_id: string
  title: string
  position: number
}): Promise<{ sectionId: string | null; error: string | null }> {
  if (!(await hasPermission('quotes.edit'))) return { sectionId: null, error: 'Permission refusée.' }

  const supabase = await createClient()
  const orgId = await getCurrentOrganizationId()
  if (!orgId) return { sectionId: null, error: 'Non authentifié.' }
  if (!(await ensureQuoteEditable(section.quote_id, orgId))) {
    return { sectionId: null, error: 'Devis introuvable.' }
  }

  const payload = section.id
    ? { id: section.id, quote_id: section.quote_id, title: section.title, position: section.position }
    : { quote_id: section.quote_id, title: section.title, position: section.position }

  const { data, error } = await supabase
    .from('quote_sections')
    .upsert(payload)
    .select('id')
    .single()

  if (error) return { sectionId: null, error: error.message }
  revalidatePath('/finances/quote-editor')
  return { sectionId: data.id, error: null }
}

export async function deleteQuoteSection(sectionId: string): Promise<Result> {
  if (!(await hasPermission('quotes.edit'))) return { error: 'Permission refusée.' }

  const supabase = await createClient()
  const orgId = await getCurrentOrganizationId()
  if (!orgId) return { error: 'Non authentifié.' }

  const quoteId = await getQuoteIdForSection(sectionId, orgId)
  if (!quoteId) return { error: 'Section introuvable.' }

  const { error: itemsError } = await supabase.from('quote_items').delete().eq('section_id', sectionId)
  if (itemsError) return { error: itemsError.message }

  const { error } = await supabase.from('quote_sections').delete().eq('id', sectionId)
  if (error) return { error: error.message }
  await recalcQuoteTotals(quoteId, orgId)
  await syncQuoteMemoryEntry(supabase, orgId, quoteId)
  revalidatePath('/finances')
  revalidatePath('/finances/quote-editor')
  return { error: null }
}

// ─── Items ────────────────────────────────────────────────────────────────────

export async function upsertQuoteItem(item: {
  id?: string
  quote_id: string
  section_id?: string | null
  type: 'material' | 'labor' | 'custom'
  material_id?: string | null
  labor_rate_id?: string | null
  designation?: string | null
  details?: string | null
  description?: string | null
  quantity: number
  unit?: string | null
  unit_price: number
  unit_cost_ht?: number | null
  ai_confidence?: number | null
  ai_source?: 'catalog' | 'recent_quote' | 'memory' | 'client_input' | 'ai_estimate' | 'document' | null
  ai_warnings?: string[]
  // Reserve a createQuoteFromAIResult (creation initiale par IA) : jamais
  // fourni par l'editeur de devis lors d'une edition manuelle, pour ne
  // jamais ecraser le prix suggere d'origine (voir migration 183).
  ai_suggested_unit_price?: number | null
  measurement_metadata?: Record<string, unknown> | null
  vat_rate?: number
  position: number
  length_m?: number | null
  width_m?: number | null
  height_m?: number | null
  dim_quantity?: number
  is_internal?: boolean
  metal_grid_id?: string | null
  price_pending?: boolean
  labor_category?: 'atelier' | 'pose' | 'finition' | 'autre' | null
}): Promise<{ itemId: string | null; error: string | null }> {
  if (!(await hasPermission('quotes.edit'))) return { itemId: null, error: 'Permission refusée.' }

  const parsed = UpsertQuoteItemSchema.safeParse(item)
  if (!parsed.success) return { itemId: null, error: parsed.error.issues[0]?.message ?? 'Données invalides.' }

  const supabase = await createClient()
  const orgId = await getCurrentOrganizationId()
  if (!orgId) return { itemId: null, error: 'Non authentifié.' }
  if (!(await ensureQuoteEditable(item.quote_id, orgId))) {
    return { itemId: null, error: 'Devis introuvable.' }
  }
  if (item.section_id) {
    const sectionQuoteId = await getQuoteIdForSection(item.section_id, orgId)
    if (sectionQuoteId !== item.quote_id) {
      return { itemId: null, error: 'Section introuvable pour ce devis.' }
    }
  }
  const { data: orgVat } = await supabase
    .from('organizations')
    .select('is_vat_subject')
    .eq('id', orgId)
    .single()
  const vatRate = orgVat?.is_vat_subject === false ? 0 : coerceLegalVatRate(item.vat_rate, 20)

  const normalizedItem = parsed.data
  const total_ht = roundMoney(normalizedItem.quantity * normalizedItem.unit_price)

  const description = normalizedItem.description ?? buildStructuredDescription(normalizedItem.designation, normalizedItem.details, null)
  const payload = {
    ...normalizedItem,
    description,
    total_ht,
    vat_rate: vatRate,
  }

  const { data, error } = await supabase
    .from('quote_items')
    .upsert(payload)
    .select('id')
    .single()

  if (error) {
    console.error('[upsertQuoteItem]', error)
    return { itemId: null, error: error.message }
  }

  // Recalcul des totaux du devis
  await recalcQuoteTotals(item.quote_id, orgId)
  await syncQuoteMemoryEntry(supabase, orgId, item.quote_id)
  revalidatePath('/finances/quote-editor')
  return { itemId: data.id, error: null }
}

export async function deleteQuoteItem(itemId: string, quoteId: string): Promise<Result> {
  if (!(await hasPermission('quotes.edit'))) return { error: 'Permission refusée.' }

  const supabase = await createClient()
  const orgId = await getCurrentOrganizationId()
  if (!orgId) return { error: 'Non authentifié.' }

  const itemQuoteId = await getQuoteIdForItem(itemId, orgId)
  if (itemQuoteId !== quoteId) return { error: 'Ligne introuvable.' }

  const { error } = await supabase.from('quote_items').delete().eq('id', itemId)
  if (error) return { error: error.message }
  await recalcQuoteTotals(quoteId, orgId)
  await syncQuoteMemoryEntry(supabase, orgId, quoteId)
  revalidatePath('/finances/quote-editor')
  return { error: null }
}

export async function pruneQuoteItems(
  quoteId: string,
  keepItemIds: string[],
): Promise<Result & { deletedCount?: number }> {
  if (!(await hasPermission('quotes.edit'))) return { error: 'Permission refusée.' }

  const supabase = await createClient()
  const orgId = await getCurrentOrganizationId()
  if (!orgId) return { error: 'Non authentifié.' }
  if (!(await ensureQuoteEditable(quoteId, orgId))) return { error: 'Devis introuvable.' }

  const { data, error: fetchError } = await supabase
    .from('quote_items')
    .select('id')
    .eq('quote_id', quoteId)

  if (fetchError) return { error: fetchError.message }

  const keep = new Set(keepItemIds)
  const idsToDelete = (data ?? [])
    .map(row => row.id)
    .filter((id): id is string => typeof id === 'string' && !keep.has(id))

  if (idsToDelete.length === 0) return { error: null, deletedCount: 0 }

  const { error } = await supabase
    .from('quote_items')
    .delete()
    .eq('quote_id', quoteId)
    .in('id', idsToDelete)

  if (error) return { error: error.message }
  await recalcQuoteTotals(quoteId, orgId)
  await syncQuoteMemoryEntry(supabase, orgId, quoteId)
  revalidatePath('/finances/quote-editor')
  return { error: null, deletedCount: idsToDelete.length }
}

// ─── Recalcul totaux ──────────────────────────────────────────────────────────

async function recalcQuoteTotals(quoteId: string, orgId: string) {
  const supabase = await createClient()
  if (!(await ensureQuoteEditable(quoteId, orgId))) return

  const [{ data: items }, { data: orgVat }] = await Promise.all([
    supabase
      .from('quote_items')
      .select('quantity, unit_price, vat_rate, is_internal')
      .eq('quote_id', quoteId),
    supabase
      .from('organizations')
      .select('is_vat_subject')
      .eq('id', orgId)
      .single(),
  ])

  if (!items) return

  // Les lignes internes (is_internal=true) ne comptent pas dans le total client.
  const visible = items
    .filter(item => !item.is_internal)
    .map(item => ({ ...item, vat_rate: item.vat_rate ?? 20 }))
  const totals = calculateMonetaryTotals(visible, { isVatSubject: orgVat?.is_vat_subject !== false })
  const { totalHt, totalTva, totalTtc } = totals

  await supabase
    .from('quotes')
    .update({ total_ht: totalHt, total_tva: totalTva, total_ttc: totalTtc })
    .eq('id', quoteId)
    .eq('organization_id', orgId)
}

// ─── Send ─────────────────────────────────────────────────────────────────────

export async function sendQuote(quoteId: string, options?: { attachContractIds?: string[] }): Promise<Result & { signUrl?: string }> {
  if (!(await hasPermission('quotes.send'))) return { error: 'Permission refusée.' }
  const supabase = await createClient()
  const orgId = await getCurrentOrganizationId()
  if (!orgId) return { error: 'Non authentifié.' }
  const appUrl = process.env.NEXT_PUBLIC_APP_URL
  if (!appUrl) return { error: 'NEXT_PUBLIC_APP_URL manquant.' }

  const { token: signatureToken, expiresAt } = createSignatureTokenGrant()
  // The database captures this publication and its totals under the same lock.
  // Keep the returned row: a later edit must not change the attached document.
  const { data: quote, error } = await supabase.from('quotes')
    .update({
      status: 'sent',
      sent_at: new Date().toISOString(),
      signature_token: signatureToken,
      signature_token_expires_at: expiresAt,
    })
    .eq('id', quoteId)
    .eq('organization_id', orgId)
    .eq('is_archived', false)
    .is('signed_at', null)
    .select(`id, number, title, total_ttc, currency, valid_until, client_id, status,
      signed_at, client_signature_image, client_signatory_name, client_signatory_role, document_snapshot`)
    .maybeSingle()
  if (error) return { error: error.message }
  if (!quote) return { error: 'Devis introuvable ou non disponible pour un nouvel envoi.' }
  const signUrl = `${appUrl.replace(/\/$/, '')}/sign/${signatureToken}`

  // Un lien neuf vient d'être émis : la demande de nouveau lien du client est traitée.
  const { error: resolveError } = await supabase
    .from('signature_link_requests')
    .update({ resolved_at: new Date().toISOString() })
    .eq('quote_id', quoteId)
    .eq('organization_id', orgId)
    .is('resolved_at', null)
  if (resolveError) console.error('[sendQuote] signature link request resolve error:', resolveError)

  await syncQuoteMemoryEntry(supabase, orgId, quoteId)
  void syncQuoteLearningEntry(supabase, orgId, quoteId)

  if (quote.client_id) {
    const [{ data: client }, { data: customTpl }, organization] = await Promise.all([
      supabase.from('clients').select('*').eq('id', quote.client_id).eq('organization_id', orgId).single(),
      supabase.from('email_templates').select('subject, body_text').eq('organization_id', orgId).eq('slug', 'quote_sent').eq('is_active', true).maybeSingle(),
      getOrganization(),
    ])
    if (!client?.email) {
      revalidatePath('/finances')
      return { error: 'Ce client n’a pas d’adresse email. Ajoute-en une dans sa fiche.', signUrl }
    }
    if (!organization) return { error: 'Organisation introuvable.', signUrl }
    const clientName = getClientGreetingName(client)
    let subject: string
    let html: string
    if (customTpl?.body_text) {
      const vars: Record<string, string> = {
        numero_devis: quote.number ?? '',
        client_nom: clientName,
        montant_ttc: new Intl.NumberFormat('fr-FR', { style: 'currency', currency: quote.currency ?? 'EUR' }).format(quote.total_ttc ?? 0),
        entreprise_nom: organization.name,
        lien_signature: signUrl,
      }
      const interpolate = (text: string) => Object.entries(vars).reduce((result, [key, value]) => result.replaceAll(`{{${key}}}`, value), text)
      subject = interpolate(customTpl.subject ?? '')
      html = wrapHtml(organization.name, interpolate(customTpl.body_text), organization.logo_url)
    } else {
      const built = buildQuoteSentEmail({
        orgName: organization.name,
        logoUrl: organization.logo_url,
        orgEmail: organization.email,
        clientName,
        quoteNumber: quote.number,
        quoteTitle: quote.title,
        totalTtc: quote.total_ttc,
        currency: quote.currency ?? 'EUR',
        validUntil: quote.valid_until,
        signUrl,
        emailSignature: organization.email_signature ?? null,
      })
      subject = built.subject
      html = built.html
    }

    let attachments: Array<{ filename: string; content: Buffer }>
    try {
      const payload = quoteDocumentPayloadFromSnapshot(quote, orgId)
      const pdfBuffer = await renderQuotePdf({
        quote: payload.quoteRecord,
        organization: payload.organization,
        client: payload.client,
      }, appUrl)
      attachments = [{ filename: `devis-${quote.number ?? quoteId}.pdf`, content: Buffer.from(pdfBuffer) }]
    } catch (pdfError) {
      console.error('[sendQuote] PDF generation error:', pdfError)
      return { error: 'Le PDF du devis n’a pas pu être généré. Aucun email n’a été envoyé.', signUrl }
    }

    const attachContractIds = (options?.attachContractIds ?? []).filter(Boolean)
    if (attachContractIds.length > 0) {
      const { data: ownedContracts } = await supabase.from('contracts')
        .select('id, pdf_snapshot')
        .eq('organization_id', orgId)
        .eq('client_id', quote.client_id)
        .in('id', attachContractIds)
      for (const contract of ownedContracts ?? []) {
        if (!contract.pdf_snapshot) continue
        const pdf = await renderContractPdfBufferById(contract.id, orgId).catch(() => null)
        if (pdf) attachments.push({ filename: pdf.fileName, content: pdf.buffer })
      }
    }

    const emailResult = await sendEmail({ organizationId: orgId, to: client.email, subject, html, attachments })
    if (emailResult.error) {
      console.error('[sendQuote] email error:', emailResult.error)
      revalidatePath('/finances')
      return { error: emailResult.error, signUrl }
    }
  }
  revalidatePath('/finances')
  return { error: null, signUrl }
}

// ─── Mark as accepted ─────────────────────────────────────────────────────────

/**
 * Marque un devis comme accepté manuellement.
 * Met le statut à 'accepted' et enregistre signed_at.
 */
export async function markQuoteAccepted(quoteId: string): Promise<Result> {
  if (!(await hasPermission('quotes.edit'))) return { error: 'Permission refusée.' }

  const supabase = await createClient()
  const orgId = await getCurrentOrganizationId()
  if (!orgId) return { error: 'Non authentifié.' }

  const { data: quote } = await supabase
    .from('quotes')
    .select('number, title, total_ttc, currency, client_id')
    .eq('id', quoteId)
    .eq('organization_id', orgId)
    .single()

  const { error } = await supabase
    .from('quotes')
    .update({ status: 'accepted', signed_at: new Date().toISOString() })
    .eq('id', quoteId)
    .eq('organization_id', orgId)

  if (error) return { error: error.message }
  await syncQuoteMemoryEntry(supabase, orgId, quoteId)

  if (quote) {
    const clientData = quote.client_id
      ? await supabase.from('clients').select('company_name, contact_name').eq('id', quote.client_id).maybeSingle().then(r => r.data)
      : null
    const clientLabel = clientData?.company_name ?? clientData?.contact_name ?? null
    const bodyParts = [
      clientLabel,
      quote.title,
      quote.total_ttc != null
        ? new Intl.NumberFormat('fr-FR', { style: 'currency', currency: quote.currency ?? 'EUR' }).format(quote.total_ttc)
        : null,
    ].filter(Boolean)
    sendPushToOrg(orgId, {
      title: `Devis ${quote.number} accepté`,
      body: bodyParts.join(' - '),
      url: `/finances/quote-editor?id=${quoteId}`,
    }).catch(() => {})
  }

  revalidatePath('/finances')
  revalidatePath('/clients')
  return { error: null }
}

// ─── Duplicate ────────────────────────────────────────────────────────────────

export async function duplicateQuote(quoteId: string): Promise<{ quoteId: string | null; error: string | null }> {
  if (!(await hasPermission('quotes.create'))) return { quoteId: null, error: 'Permission refusée.' }

  const supabase = await createClient()
  const orgId = await getCurrentOrganizationId()
  const { data: { user } } = await supabase.auth.getUser()
  if (!orgId || !user) return { quoteId: null, error: 'Non authentifié.' }

  // Charger le devis original
  const { data: original, error: fetchError } = await supabase
    .from('quotes')
    .select('title, client_id, currency, validity_days, notes_client, payment_conditions, discount_rate, deposit_rate')
    .eq('id', quoteId)
    .eq('organization_id', orgId)
    .single()

  if (fetchError || !original) return { quoteId: null, error: 'Devis introuvable.' }

  // Créer le nouveau devis
  const { data: newQuote, error: createError } = await supabase
    .from('quotes')
    .insert({
      organization_id: orgId,
      created_by: user.id,
      client_id: original.client_id,
      title: `${original.title ?? 'Devis'} (Copie)`,
      currency: original.currency ?? 'EUR',
      validity_days: original.validity_days,
      notes_client: original.notes_client,
      payment_conditions: original.payment_conditions,
      discount_rate: original.discount_rate,
      deposit_rate: original.deposit_rate,
      status: 'draft',
    })
    .select('id')
    .single()

  if (createError || !newQuote) return { quoteId: null, error: 'Erreur lors de la duplication.' }

  const newId = newQuote.id

  // Charger sections + items de l'original
  const [{ data: sections }, { data: items }] = await Promise.all([
    supabase.from('quote_sections').select('*').eq('quote_id', quoteId).order('position'),
    supabase.from('quote_items').select('*').eq('quote_id', quoteId).order('position'),
  ])

  // Dupliquer les sections et construire un mapping old_id → new_id
  const sectionMap = new Map<string, string>()
  if (sections && sections.length > 0) {
    for (const sec of sections) {
      const { data: newSec } = await supabase
        .from('quote_sections')
        .insert({ quote_id: newId, title: sec.title, position: sec.position })
        .select('id')
        .single()
      if (newSec) sectionMap.set(sec.id, newSec.id)
    }
  }

  // Dupliquer les items
  if (items && items.length > 0) {
    const newItems = items.map(({ id: _id, quote_id: _qid, created_at: _ca, updated_at: _ua, ...rest }) => ({
      ...rest,
      quote_id: newId,
      section_id: rest.section_id ? (sectionMap.get(rest.section_id) ?? null) : null,
      total_ht: roundMoney((Number(rest.quantity) || 0) * (Number(rest.unit_price) || 0)),
    }))
    await supabase.from('quote_items').insert(newItems)
    await recalcQuoteTotals(newId, orgId)
  }

  await syncQuoteMemoryEntry(supabase, orgId, newId)
  revalidatePath('/finances')
  return { quoteId: newId, error: null }
}

export async function createQuoteVariant(
  sourceQuoteId: string,
  variantLabel: string,
): Promise<{ quoteId: string | null; error: string | null }> {
  if (!(await hasPermission('quotes.create'))) return { quoteId: null, error: 'Permission refusée.' }

  const supabase = await createClient()
  const orgId = await getCurrentOrganizationId()
  const { data: { user } } = await supabase.auth.getUser()
  if (!orgId || !user) return { quoteId: null, error: 'Non authentifié.' }

  const { data: original, error: fetchError } = await supabase
    .from('quotes')
    .select('title, client_id, currency, validity_days, notes_client, payment_conditions, discount_rate, deposit_rate, variant_group_id, variant_label')
    .eq('id', sourceQuoteId)
    .eq('organization_id', orgId)
    .single()

  if (fetchError || !original) return { quoteId: null, error: 'Devis introuvable.' }

  // Déterminer ou créer le variant_group_id
  const groupId: string = (original as any).variant_group_id ?? crypto.randomUUID()

  // Si le devis source n'a pas encore de group_id, lui en assigner un
  if (!(original as any).variant_group_id) {
    const sourceLabel = (original as any).variant_label ?? 'Version A'
    await supabase
      .from('quotes')
      .update({ variant_group_id: groupId, variant_label: sourceLabel })
      .eq('id', sourceQuoteId)
      .eq('organization_id', orgId)
  }

  const { data: newQuote, error: createError } = await supabase
    .from('quotes')
    .insert({
      organization_id: orgId,
      created_by: user.id,
      client_id: original.client_id,
      title: original.title,
      currency: original.currency ?? 'EUR',
      validity_days: original.validity_days,
      notes_client: original.notes_client,
      payment_conditions: original.payment_conditions,
      discount_rate: original.discount_rate,
      deposit_rate: original.deposit_rate,
      status: 'draft',
      variant_group_id: groupId,
      variant_label: variantLabel,
    })
    .select('id')
    .single()

  if (createError || !newQuote) return { quoteId: null, error: 'Erreur lors de la création de la variante.' }

  const newId = newQuote.id

  const [{ data: sections }, { data: items }] = await Promise.all([
    supabase.from('quote_sections').select('*').eq('quote_id', sourceQuoteId).order('position'),
    supabase.from('quote_items').select('*').eq('quote_id', sourceQuoteId).order('position'),
  ])

  const sectionMap = new Map<string, string>()
  if (sections && sections.length > 0) {
    for (const sec of sections) {
      const { data: newSec } = await supabase
        .from('quote_sections')
        .insert({ quote_id: newId, title: sec.title, position: sec.position })
        .select('id')
        .single()
      if (newSec) sectionMap.set(sec.id, newSec.id)
    }
  }

  if (items && items.length > 0) {
    const newItems = items.map(({ id: _id, quote_id: _qid, created_at: _ca, updated_at: _ua, ...rest }) => ({
      ...rest,
      quote_id: newId,
      section_id: rest.section_id ? (sectionMap.get(rest.section_id) ?? null) : null,
      total_ht: roundMoney((Number(rest.quantity) || 0) * (Number(rest.unit_price) || 0)),
    }))
    await supabase.from('quote_items').insert(newItems)
    await recalcQuoteTotals(newId, orgId)
  }

  await syncQuoteMemoryEntry(supabase, orgId, newId)
  revalidatePath('/finances')
  return { quoteId: newId, error: null }
}

// ─── Archive ──────────────────────────────────────────────────────────────────

export async function archiveQuote(quoteId: string): Promise<Result> {
  if (!(await hasPermission('quotes.delete'))) return { error: 'Permission refusée.' }

  const supabase = await createClient()
  const orgId = await getCurrentOrganizationId()
  if (!orgId) return { error: 'Non authentifié.' }

  const { error } = await supabase
    .from('quotes')
    .update({ is_archived: true })
    .eq('id', quoteId)
    .eq('organization_id', orgId)

  if (error) return { error: error.message }
  revalidatePath('/finances')
  return { error: null }
}

// ─── Quote items for AI suggestions ──────────────────────────────────────────

export type QuoteSuggestionItems = {
  visible: Array<{ description: string }>
  internal: Array<{ designation: string; quantity: number; unit: string; rate: number }>
}

export async function getQuoteItemsForSuggestions(quoteId: string): Promise<QuoteSuggestionItems> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { visible: [], internal: [] }
  const orgId = await getCurrentOrganizationId()
  if (!orgId || !(await ensureQuoteEditable(quoteId, orgId))) return { visible: [], internal: [] }

  const { data } = await supabase
    .from('quote_items')
    .select('description, is_internal, quantity, unit, unit_price')
    .eq('quote_id', quoteId)
    .order('position')

  if (!data) return { visible: [], internal: [] }

  return {
    visible: data
      .filter(i => !i.is_internal && (i.description ?? '').trim())
      .map(i => ({ description: i.description as string })),
    internal: data
      .filter(i => i.is_internal && (i.description ?? '').trim())
      .map(i => ({ designation: i.description as string, quantity: i.quantity, unit: i.unit ?? 'h', rate: i.unit_price })),
  }
}
