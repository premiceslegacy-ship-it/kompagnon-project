import { createHmac, timingSafeEqual } from 'node:crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { getCurrentMembershipContext, hasPermission } from '@/lib/data/queries/membership'
import { getCurrentOrganizationId } from '@/lib/data/queries/clients'
import { createPlanningSlot, createPlanningRecurrence, deletePlanningSlot, updatePlanningSlot } from '@/lib/data/mutations/planning'
import type { PlanningEventType } from '@/lib/data/mutations/planning'
import { declareMemberAbsence } from '@/lib/data/mutations/absences'
import { prepareSarahAction, loadSarahQuoteItem, type SarahPointageEntry } from '@/lib/sarah/proposal-prep'
import { createQuote, upsertQuoteItem, upsertQuoteSection, deleteQuoteItem, markQuoteAccepted, sendQuote, duplicateQuote, archiveQuote } from '@/lib/data/mutations/quotes'
import { toggleRecurringActive, postponeNextSendDate } from '@/lib/data/mutations/recurring'
import { createIntervention, billMaintenanceIntervention } from '@/lib/data/mutations/maintenance'
import { createInvoice, generateDepositInvoice, saveInvoiceItems, markInvoicePaid, sendInvoice, archiveInvoice } from '@/lib/data/mutations/invoices'
import { createQuoteBalanceInvoice, createInvoiceCreditNote } from '@/lib/data/mutations/invoice-adjustments'
import { createClientInline, updateClient } from '@/lib/data/mutations/clients'
import { getClientById } from '@/lib/data/queries/clients'
import { createChantier, createChantierFromQuote, generateSituationInvoice, createTache, createChantierNote, updateChantier, createMemberPointageAdmin } from '@/lib/data/mutations/chantiers'
import { createChantierExpense } from '@/lib/data/mutations/chantier-expenses'
import { sendInvoiceReminder, sendQuoteFollowup, markQuoteRefused } from '@/lib/data/mutations/reminders'
import { getPlanningRecipientUserIds, sendPushToPlanningRecipients } from '@/lib/push'
import { getMaterials, getLaborRates, getPrestationTypes, type CatalogLaborRate, type CatalogMaterial, type PrestationType } from '@/lib/data/queries/catalog'
import { createMaterialQuick, createLaborRateQuick } from '@/lib/data/mutations/catalog'
import type { MaterialPriceVariant } from '@/lib/catalog-pricing'
import { getCatalogSaleUnitPrice, getInternalResourceUnitCost } from '@/lib/catalog-ui'
import { createIndividualMember } from '@/lib/data/mutations/members'
import { dateParis, todayParis } from '@/lib/utils'
import { Resend } from 'resend'
import { APP_SIGNATURE, defaultBrandedSenderName } from '@/lib/brand'
import { renderOrganizationEmail } from '@/lib/email/organization'
import { MISSING_ORGANIZATION_EMAIL_ERROR } from '@/lib/email/resolver'
import { getBusinessContext } from '@/lib/ai/business-context'
import { applyManualPriceKnowledge, findCatalogMatch, matchExactCatalogVariant, roundPriceToCents, roundDocumentQuantity, type PriceKnowledgeItem } from '@/lib/ai/manual-pricing'
export type SarahActionRisk = 'low' | 'medium' | 'high'
export type SarahActionStatus = 'pending' | 'executed' | 'dismissed' | 'expired' | 'failed'

export type SarahActionProposalInput = {
  organizationId: string
  userId?: string | null
  type: string
  risk?: SarahActionRisk
  title: string
  description?: string
  payload?: Record<string, unknown>
  deepLink?: string | null
  dedupeKey?: string | null
  expiresAt?: string | null
  trustedUserInput?: string
}
 
export type SarahActionProposal = {
  id: string
  organization_id: string
  user_id: string | null
  type: string
  risk: SarahActionRisk
  title: string
  description: string
  payload: Record<string, unknown>
  deep_link: string | null
  status: SarahActionStatus
  dedupe_key: string | null
  expires_at: string
  created_at: string
  error: string | null
}

export const SARAH_SERVER_TRUSTED_USER_INPUT_FIELD = '__sarah_server_trusted_user_input'
type SignedTrustedUserInput = { value: string; signature: string }

function signSarahTrustedUserInput(organizationId: string, type: string, userInput: string | undefined): SignedTrustedUserInput | null {
  const value = userInput?.trim()
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (type !== 'draft_quote' || !value || !secret) return null
  const signature = createHmac('sha256', secret).update(`${organizationId}\0${type}\0${value}`).digest('hex')
  return { value, signature }
}

function verifiedSarahTrustedUserInput(proposal: SarahActionProposal, organizationId: string): string {
  if (proposal.type !== 'draft_quote') return ''
  const stored = proposal.payload?.[SARAH_SERVER_TRUSTED_USER_INPUT_FIELD]
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return ''
  const { value, signature } = stored as Partial<SignedTrustedUserInput>
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (typeof value !== 'string' || !value.trim() || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature) || !secret) return ''
  const expected = createHmac('sha256', secret).update(`${organizationId}\0${proposal.type}\0${value}`).digest()
  const actual = Buffer.from(signature, 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? value : ''
}

function withoutSarahTrustedUserInput(proposal: SarahActionProposal): SarahActionProposal {
  const payload = { ...proposal.payload }
  delete payload[SARAH_SERVER_TRUSTED_USER_INPUT_FIELD]
  return { ...proposal, payload }
}

const SARAH_EMAIL_MAX_RECIPIENTS = 50

/**
 * Types dont l'auto-exécution est sûre : effet local, réversible, sans envoi
 * externe ni écriture comptable. Tout le reste exige un clic humain, quel que
 * soit le `risk` déclaré par le modèle (qui est une donnée non fiable).
 * `client_create` / `member_create` en sont volontairement absents : une
 * hallucination de nom ou d'email ne doit pas créer de fiche.
 */
const SARAH_AUTO_EXECUTE_TYPES = new Set([
  'task_create',
  'chantier_note_add',
  'brief_chloe',
  'brief_nora',
  'brief_marco',
  'open_url',
  'open_quote_editor',
  'open_invoice_editor',
  'open_client',
  'open_chantier',
  'quote_duplicate',
])

/**
 * Décide si une proposition peut s'exécuter sans clic. Le type est normalisé
 * avant comparaison : un alias (`send_invoice`) ne doit pas contourner la
 * liste, et un `risk` absent ne doit pas valoir « low ».
 */
export function resolveSarahActionRisk(type: string, declaredRisk: unknown): SarahActionRisk {
  const normalized = normalizeSarahActionType(type)
  const risk: SarahActionRisk = declaredRisk === 'high' || declaredRisk === 'medium' || declaredRisk === 'low'
    ? declaredRisk
    : 'medium'

  if (!SARAH_AUTO_EXECUTE_TYPES.has(normalized)) return risk === 'low' ? 'medium' : risk
  return risk
}

export function normalizeSarahDeepLink(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed.startsWith('/')) return null
  if (trimmed.startsWith('//')) return null
  return trimmed
}

export function normalizeSarahActionType(type: string): string {
  const normalized = type.trim().toLowerCase()
  if (['create_quote', 'quote_create', 'quote_draft', 'create_draft_quote', 'devis_create', 'create_devis', 'draft_devis'].includes(normalized)) {
    return 'draft_quote'
  }
  if (['create_invoice', 'invoice_create', 'invoice_draft', 'create_draft_invoice', 'facture_create', 'create_facture', 'draft_facture'].includes(normalized)) {
    return 'draft_invoice'
  }
  if (['planning_week', 'create_week_planning', 'plan_week', 'planning_brief', 'brief_planning'].includes(normalized)) {
    return 'brief_nora'
  }
  if (['create_client', 'new_client', 'add_client', 'client_add'].includes(normalized)) return 'client_create'
  if (['create_chantier', 'new_chantier', 'add_chantier'].includes(normalized)) return 'chantier_create'
  if (['create_task', 'add_task', 'tache_create', 'create_tache'].includes(normalized)) return 'task_create'
  if (['add_note', 'note_add', 'chantier_note', 'create_note'].includes(normalized)) return 'chantier_note_add'
  if (['mark_invoice_paid', 'invoice_paid'].includes(normalized)) return 'invoice_mark_paid'
  if (['mark_quote_accepted', 'quote_accepted'].includes(normalized)) return 'quote_mark_accepted'
  if (['mark_quote_refused', 'quote_refused'].includes(normalized)) return 'quote_mark_refused'
  if (['send_quote'].includes(normalized)) return 'quote_send'
  if (['send_invoice'].includes(normalized)) return 'invoice_send'
  if (['quote_reminder', 'relance_devis', 'followup_quote'].includes(normalized)) return 'quote_followup'
  if (['add_expense', 'create_expense', 'expense_create', 'depense_record'].includes(normalized)) return 'expense_record'
  if (['invoice_deposit', 'create_deposit_invoice', 'facture_acompte', 'acompte'].includes(normalized)) return 'deposit_invoice'
  if (['invoice_balance', 'create_balance_invoice', 'facture_solde', 'solde'].includes(normalized)) return 'balance_invoice'
  if (['create_situation', 'invoice_situation', 'facture_situation', 'situation'].includes(normalized)) return 'situation_invoice'
  if (['quote_to_chantier', 'create_chantier_from_quote'].includes(normalized)) return 'chantier_from_quote'
  if (['team_pointage', 'pointage_team', 'pointages_record'].includes(normalized)) return 'pointage_batch'
  if (['update_quote_item', 'quote_line_update', 'edit_quote_item', 'quote_item_edit'].includes(normalized)) return 'quote_item_update'
  if (['add_quote_item', 'quote_line_add', 'quote_item_create'].includes(normalized)) return 'quote_item_add'
  if (['remove_quote_item', 'delete_quote_item', 'quote_line_remove', 'quote_item_delete'].includes(normalized)) return 'quote_item_remove'
  if (['create_credit_note', 'avoir', 'invoice_credit_note', 'credit_note_create', 'facture_avoir'].includes(normalized)) return 'credit_note'
  if (['recurring_pause', 'recurring_resume', 'recurring_postpone', 'recurring_update', 'update_recurring_invoice'].includes(normalized)) return 'recurring_invoice_update'
  if (['schedule_maintenance', 'maintenance_schedule', 'create_maintenance_intervention', 'intervention_create'].includes(normalized)) return 'maintenance_intervention_create'
  if (['bill_maintenance', 'maintenance_bill', 'intervention_bill', 'bill_maintenance_intervention'].includes(normalized)) return 'maintenance_intervention_bill'
  return type
}

function isMissingSarahActionProposalTable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: string; message?: string }
  return err.code === 'PGRST205' || Boolean(err.message?.includes("sarah_action_proposals"))
}

export function deepLinkForSarahAction(type: string, payload: Record<string, unknown> = {}): string {
  type = normalizeSarahActionType(type)
  const direct = normalizeSarahDeepLink(payload.deep_link ?? payload.deepLink ?? payload.url ?? payload.redirect_url)
  if (direct) return direct

  const chantierId = typeof payload.chantier_id === 'string' ? payload.chantier_id : typeof payload.chantierId === 'string' ? payload.chantierId : null
  const clientId = typeof payload.client_id === 'string' ? payload.client_id : typeof payload.clientId === 'string' ? payload.clientId : null
  const quoteId = typeof payload.quote_id === 'string' ? payload.quote_id : typeof payload.quoteId === 'string' ? payload.quoteId : null
  const invoiceId = typeof payload.invoice_id === 'string' ? payload.invoice_id : typeof payload.invoiceId === 'string' ? payload.invoiceId : null

  if (type === 'open_quote_editor' || type === 'brief_chloe' || type === 'draft_quote') return quoteId ? `/finances/quote-editor?id=${quoteId}` : '/finances/quote-editor'
  if (type === 'open_invoice_editor' || type === 'invoice_reminder' || type === 'draft_invoice') return invoiceId ? `/finances/invoice-editor?id=${invoiceId}` : '/finances'
  if (type === 'client_create') return '/clients'
  if (type === 'chantier_create') return '/chantiers'
  if (type === 'task_create' || type === 'chantier_note_add' || type === 'expense_record') return chantierId ? `/chantiers/${chantierId}` : '/chantiers'
  if (type === 'invoice_mark_paid' || type === 'invoice_send') return '/finances'
  if (type === 'quote_mark_accepted' || type === 'quote_mark_refused' || type === 'quote_send') return '/finances'
  if (type === 'quote_followup') return '/finances'
  if (type === 'brief_nora') return '/chantiers/planning'
  if (type === 'deposit_invoice' || type === 'balance_invoice' || type === 'situation_invoice') return '/finances'
  if (type === 'chantier_from_quote') return '/chantiers'
  if (type.startsWith('quote_item_')) return quoteId ? `/finances/quote-editor?id=${quoteId}` : '/finances'
  if (type === 'credit_note') return invoiceId ? `/finances/invoice-editor?id=${invoiceId}` : '/finances'
  if (type === 'recurring_invoice_update') return '/finances/recurring'
  if (type.startsWith('maintenance_intervention_')) return '/chantiers/entretien'
  if (type === 'pointage_batch') return chantierId ? `/chantiers/${chantierId}` : '/chantiers/heures'
  if (type === 'draft_email' || type === 'email_broadcast') return '/clients'
  if (type === 'absence_declare') return '/chantiers/planning'
  if (type === 'planning_replacement_suggest') return '/chantiers/planning'
  if (type === 'pointage_reminder_prepare') return '/chantiers/heures'
  if (type.startsWith('planning_')) return '/chantiers/planning'
  if (type === 'task_complete' && chantierId) return `/chantiers/${chantierId}`
  if (type === 'brief_marco' && chantierId) return `/chantiers/${chantierId}`
  if (type === 'open_client' && clientId) return `/clients/${clientId}`
  if (type === 'open_chantier' && chantierId) return `/chantiers/${chantierId}`
  if (clientId) return `/clients/${clientId}`
  if (chantierId) return `/chantiers/${chantierId}`
  return '/dashboard'
}

export async function proposeSarahAction(input: SarahActionProposalInput): Promise<SarahActionProposal | null> {
  const admin = createAdminClient()
  const type = normalizeSarahActionType(input.type)
  const payload = { ...(input.payload ?? {}) }
  delete payload[SARAH_SERVER_TRUSTED_USER_INPUT_FIELD]
  const trustedInput = signSarahTrustedUserInput(input.organizationId, type, input.trustedUserInput)
  if (trustedInput) payload[SARAH_SERVER_TRUSTED_USER_INPUT_FIELD] = trustedInput
  const deepLink = normalizeSarahDeepLink(input.deepLink) ?? deepLinkForSarahAction(type, payload)
  const expiresAt = input.expiresAt ?? new Date(Date.now() + 7 * 86400000).toISOString()
 

  if (input.dedupeKey) {
    const { data: existing, error: existingError } = await admin
      .from('sarah_action_proposals')
      .select('*')
      .eq('organization_id', input.organizationId)
      .eq('dedupe_key', input.dedupeKey)
      .eq('status', 'pending')
      .maybeSingle()

    if (existingError && isMissingSarahActionProposalTable(existingError)) {
      return null
    }

    if (existing) {
      const existingProposal = existing as SarahActionProposal
      if (new Date(existingProposal.expires_at).getTime() >= Date.now()) {
        return withoutSarahTrustedUserInput(existingProposal)
      }
      await admin
        .from('sarah_action_proposals')
        .update({ status: 'expired' })
        .eq('id', existingProposal.id)
    }
  }

  const { data, error } = await admin
    .from('sarah_action_proposals')
    .insert({
      organization_id: input.organizationId,
      user_id: input.userId ?? null,
      type,
      risk: input.risk ?? 'low',
      title: input.title,
      description: input.description,
      payload,
      deep_link: deepLink,
      dedupe_key: input.dedupeKey ?? null,
      expires_at: expiresAt,
    })
    .select('*')
    .single()

  if (error) {
    if (isMissingSarahActionProposalTable(error)) {
      return null
    }
    if (input.dedupeKey && error.code === '23505') {
      const { data: existing } = await admin
        .from('sarah_action_proposals')
        .select('*')
        .eq('organization_id', input.organizationId)
        .eq('dedupe_key', input.dedupeKey)
        .eq('status', 'pending')
        .maybeSingle()
      return existing ? withoutSarahTrustedUserInput(existing as SarahActionProposal) : null
    }
    console.error('[proposeSarahAction]', error)
    return null
  }

  return withoutSarahTrustedUserInput(data as SarahActionProposal)
}

export async function executeSarahActionPayload(
  type: string,
  payload: Record<string, unknown> = {},
  opts: { title?: string; deepLink?: string | null } = {},
): Promise<{ ok: boolean; message: string; deepLink?: string | null; error?: string }> {
  if (!await hasPermission('ai.sarah')) {
    return { ok: false, message: 'Accès non autorisé.', error: 'permission_denied' }
  }

  const orgId = await getCurrentOrganizationId()
  if (!orgId) return { ok: false, message: 'Non connecté.', error: 'unauthenticated' }

  const normalizedType = normalizeSarahActionType(type)
  const safePayload = { ...payload }
  delete safePayload[SARAH_SERVER_TRUSTED_USER_INPUT_FIELD]
  const deepLink = normalizeSarahDeepLink(opts.deepLink) ?? deepLinkForSarahAction(normalizedType, safePayload)
  const proposal: SarahActionProposal = {
    id: 'direct',
    organization_id: orgId,
    user_id: null,
    type: normalizedType,
    risk: 'medium',
    title: opts.title ?? 'Action Sarah',
    description: opts.title ?? 'Action Sarah',
    payload: safePayload,
    deep_link: deepLink,
    status: 'pending',
    dedupe_key: null,
    expires_at: new Date(Date.now() + 60000).toISOString(),
    created_at: new Date().toISOString(),
    error: null,
  }

  try {
    const result = await executeProposalSideEffect(proposal, orgId)
    return { ok: true, message: result.message, deepLink: result.deepLink }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Action impossible.'
    return { ok: false, message, error: 'execution_failed' }
  }
}

export async function listPendingSarahActions(): Promise<SarahActionProposal[]> {
  if (!await hasPermission('ai.sarah')) return []
  const membership = await getCurrentMembershipContext()
  if (!membership) return []

  const supabase = await createClient()
  const now = new Date().toISOString()
  const { data } = await supabase
    .from('sarah_action_proposals')
    .select('*')
    .eq('organization_id', membership.organizationId)
    .eq('status', 'pending')
    .or(`user_id.is.null,user_id.eq.${membership.userId}`)
    .gte('expires_at', now)
    .order('created_at', { ascending: false })
    .limit(12)

  return ((data ?? []) as SarahActionProposal[]).map(withoutSarahTrustedUserInput)
}

async function saveAIBriefFromSarah(
  orgId: string,
  targetAssistant: 'chloe' | 'marco' | 'planning',
  payload: Record<string, unknown>,
) {
  const supabase = await createClient()
  await supabase.from('ai_briefs').insert({
    organization_id: orgId,
    source_assistant: 'sarah',
    target_assistant: targetAssistant,
    payload,
    status: 'pending',
  })
}

function textToHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>')
}

function resolveClientGreeting(client: {
  type: string | null
  first_name: string | null
  last_name: string | null
  contact_name: string | null
  company_name: string | null
}): string {
  if (client.type === 'individual') {
    const name = [client.first_name, client.last_name].filter(Boolean).join(' ').trim()
    if (name) return `Bonjour ${name},`
  }
  if (client.contact_name?.trim()) return `Bonjour ${client.contact_name.trim()},`
  if (client.company_name?.trim()) return `Bonjour l'équipe ${client.company_name.trim()},`
  return 'Bonjour,'
}

function buildSarahEmailHtml(opts: {
  orgName: string
  logoUrl?: string | null
  contactEmail: string
  body: string
  orgSignature: string | null
  greeting: string
}): string {
  const lines = opts.body.split('\n')
  const salutationPattern = /^\s*(bonjour\b.*|salut\b.*|madame[,.].*|monsieur[,.].*)$/i
  if (lines.length > 0 && salutationPattern.test(lines[0])) {
    lines[0] = opts.greeting
  }

  const bodyHtml = textToHtml(lines.join('\n'))
  return renderOrganizationEmail({
    subject: opts.orgName,
    orgName: opts.orgName,
    logoUrl: opts.logoUrl,
    bodyHtml: `<p style="font-size:15px;line-height:1.7">${bodyHtml}</p>`,
    replyTo: opts.contactEmail,
    signature: opts.orgSignature || `${opts.orgName}\n${opts.contactEmail}`,
    includeSignature: true,
  })
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : []
}

async function sendSarahDraftEmail(orgId: string, payload: Record<string, unknown>): Promise<{ sent: number; errors: number }> {
  const canSend = await hasPermission('clients.edit') || await hasPermission('reminders.send_manual')
  if (!canSend) throw new Error('Permission email insuffisante.')

  const subject = typeof payload.subject === 'string' ? payload.subject.trim() : ''
  const body = typeof payload.body === 'string'
    ? payload.body.trim()
    : typeof payload.bodyHtml === 'string'
      ? payload.bodyHtml.trim()
      : ''
  if (!subject || !body) throw new Error('Objet ou contenu email manquant.')

  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) throw new Error('Configuration email manquante (RESEND_API_KEY).')

  const admin = createAdminClient()
  const { data: org } = await admin
    .from('organizations')
    .select('name, slug, email, email_from_name, email_from_address, email_signature, logo_url')
    .eq('id', orgId)
    .single()

  const sharedEmailDomain = process.env.SHARED_EMAIL_DOMAIN
  const orgFromAddress =
    org?.email_from_address || (org?.slug && sharedEmailDomain ? `${org.slug}@${sharedEmailDomain}` : null)

  if (!org || !orgFromAddress) {
    throw new Error("L'adresse email expéditeur n'est pas configurée. Va dans Paramètres > Email.")
  }
  if (!org.email?.trim()) {
    throw new Error(MISSING_ORGANIZATION_EMAIL_ERROR)
  }

  const filter = (payload.recipient_filter && typeof payload.recipient_filter === 'object'
    ? payload.recipient_filter
    : {}) as Record<string, unknown>
  const mode = typeof filter.mode === 'string' ? filter.mode : null
  const clientIds = [
    ...stringArray(payload.client_ids),
    ...(typeof payload.client_id === 'string' ? [payload.client_id] : []),
    ...stringArray(filter.ids),
  ]
  const statuses = stringArray(filter.statuses)

  let query = admin
    .from('clients')
    .select('id, email, first_name, last_name, company_name, contact_name, type, status')
    .eq('organization_id', orgId)
    .eq('is_archived', false)
    .not('email', 'is', null)
    .neq('email', '')
    .limit(SARAH_EMAIL_MAX_RECIPIENTS + 1)

  if (clientIds.length > 0 || mode === 'manual') {
    const ids = clientIds.slice(0, SARAH_EMAIL_MAX_RECIPIENTS)
    if (ids.length === 0) throw new Error('Aucun client destinataire renseigné.')
    query = query.in('id', ids)
  } else if (mode === 'all_active') {
    query = query.eq('status', 'active')
  } else if (mode === 'by_status') {
    if (statuses.length === 0) throw new Error('Aucun statut destinataire renseigné.')
    query = query.in('status', statuses.slice(0, 6))
  } else if (mode === 'all') {
    // Autorisé mais plafonné pour protéger le free tier.
  } else {
    throw new Error('Destinataires email manquants. Sarah doit choisir des clients ou un statut.')
  }

  const { data: clients, error } = await query
  if (error) throw new Error('Erreur lors de la récupération des destinataires.')
  if (!clients?.length) throw new Error('Aucun destinataire avec email valide.')
  if (clients.length > SARAH_EMAIL_MAX_RECIPIENTS) {
    throw new Error(`Trop de destinataires. Maximum ${SARAH_EMAIL_MAX_RECIPIENTS} par envoi Sarah.`)
  }

  const { data: { user } } = await createClient().then(client => client.auth.getUser())
  const { data: broadcast } = await admin
    .from('email_broadcasts')
    .insert({
      organization_id: orgId,
      subject,
      body_html: body,
      recipient_filter: clientIds.length > 0 ? { mode: 'manual', ids: clientIds } : filter,
      recipient_count: clients.length,
      sent_at: new Date().toISOString(),
      created_by: user?.id ?? null,
    })
    .select('id')
    .single()

  const resend = new Resend(apiKey)
  const fromName = defaultBrandedSenderName(org.email_from_name || org.name)
  const from = `${fromName} <${orgFromAddress}>`
  const contactEmail = org.email
  let sent = 0
  let errors = 0
  const logs: Array<{ broadcast_id: string; client_id: string; email: string; status: string; error_message?: string }> = []

  for (const client of clients) {
    const html = buildSarahEmailHtml({
      orgName: org.name ?? APP_SIGNATURE,
      logoUrl: org.logo_url,
      contactEmail,
      body,
      orgSignature: org.email_signature ?? null,
      greeting: resolveClientGreeting(client),
    })
    const { error: sendError } = await resend.emails.send({
      from,
      to: client.email as string,
      subject,
      html,
      replyTo: contactEmail,
    })
    if (sendError) {
      errors++
      if (broadcast?.id) logs.push({ broadcast_id: broadcast.id, client_id: client.id, email: client.email as string, status: 'error', error_message: sendError.message })
    } else {
      sent++
      if (broadcast?.id) logs.push({ broadcast_id: broadcast.id, client_id: client.id, email: client.email as string, status: 'sent' })
    }
    if (clients.length > 10) await new Promise(resolve => setTimeout(resolve, 50))
  }

  if (logs.length > 0) await admin.from('broadcast_logs').insert(logs)
  return { sent, errors }
}

type SarahDraftLine = {
  description: string
  quantity: number
  unit: string
  unit_price: number
  unit_cost_ht?: number | null
  vat_rate: number
  type: 'material' | 'labor' | 'custom'
  material_id?: string | null
  labor_rate_id?: string | null
  is_internal?: boolean
  needsManualPriceCheck?: boolean
  ai_warnings?: string[]
  ai_source?: PriceKnowledgeItem['ai_source']
}

function normalizeText(value: unknown): string {
  return typeof value === 'string'
    ? value.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/[^a-z0-9]+/g, ' ').trim()
    : ''
}

function numberOr(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.replace(',', '.')) : NaN
  return Number.isFinite(n) ? n : fallback
}

export async function findClientIdForSarahDraft(orgId: string, payload: Record<string, unknown>): Promise<string | null> {
  const explicit = typeof payload.client_id === 'string'
    ? payload.client_id
    : typeof payload.clientId === 'string'
      ? payload.clientId
      : null
  const admin = createAdminClient()
  if (explicit) {
    const { data } = await admin.from('clients').select('id').eq('id', explicit).eq('organization_id', orgId).maybeSingle()
    if (data?.id) return data.id
  }

  const search = normalizeText(payload.client_name ?? payload.clientName)
  if (!search) return null
  const { data: clients } = await admin
    .from('clients')
    .select('id, company_name, contact_name, first_name, last_name, email')
    .eq('organization_id', orgId)
    .eq('is_archived', false)
    .limit(80)

  let best: { id: string; score: number } | null = null
  for (const client of clients ?? []) {
    const fields = [client.company_name, client.contact_name, [client.first_name, client.last_name].filter(Boolean).join(' '), client.email]
    let score = 0
    for (const field of fields) {
      const normalized = normalizeText(field)
      if (!normalized) continue
      if (normalized === search) score = Math.max(score, 100)
      else if (normalized.includes(search) || search.includes(normalized)) score = Math.max(score, 80)
    }
    if (!best || score > best.score) best = { id: client.id, score }
  }
  return best && best.score >= 70 ? best.id : null
}


function lineFromMaterial(
  material: CatalogMaterial,
  raw: Record<string, unknown>,
  preferCatalogPrice = false,
): SarahDraftLine {
  let variant: MaterialPriceVariant | null = null
  if (preferCatalogPrice && material.price_variants?.length) {
    const variantHints = [
      raw.variant_label,
      raw.variantLabel,
      raw.name,
      raw.designation,
      raw.description,
    ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    const variantMatch = matchExactCatalogVariant(material.price_variants, variantHints)
    if (variantMatch?.kind === 'ambiguous') {
      throw new Error(`Précise la variante catalogue de « ${material.name} » avant de créer le devis.`)
    }
    variant = variantMatch?.kind === 'match' ? variantMatch.variant : null
    if (!variant) {
      throw new Error(`Précise la variante catalogue de « ${material.name} » avant de créer le devis.`)
    }
  }

  const requestedUnit = typeof raw.unit === 'string' && raw.unit.trim() ? raw.unit.trim() : null
  if (preferCatalogPrice && requestedUnit && material.unit && requestedUnit !== material.unit) {
    throw new Error(`Le catalogue de « ${material.name} » est tarifé en « ${material.unit} », et non en « ${requestedUnit} ». Précise l’unité sans conversion.`)
  }
  const catalogPrice = variant ? variant.sale_price : getCatalogSaleUnitPrice(material)
  const fallbackDescription = typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : material.name
  const description = variant?.label && !normalizeText(fallbackDescription).includes(normalizeText(variant.label))
    ? `${fallbackDescription} (${variant.label})`
    : fallbackDescription
  const price = preferCatalogPrice
    ? Number(catalogPrice) || 0
    : numberOr(raw.unit_price ?? raw.unitPrice, getCatalogSaleUnitPrice(material))

  return {
    description,
    quantity: numberOr(raw.quantity ?? raw.qty, 1),
    unit: preferCatalogPrice ? material.unit ?? requestedUnit ?? 'u' : requestedUnit ?? material.unit ?? 'u',
    unit_price: price,
    unit_cost_ht: material.purchase_price ?? null,
    vat_rate: numberOr(raw.vat_rate ?? raw.vatRate, material.vat_rate ?? 20),
    type: 'material',
    material_id: material.id,
    labor_rate_id: null,
    is_internal: false,
    ...(preferCatalogPrice && price <= 0 ? { needsManualPriceCheck: true } : {}),
  }
}

function lineFromLabor(labor: CatalogLaborRate, raw: Record<string, unknown>): SarahDraftLine {
  return {
    description: typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : labor.designation,
    quantity: numberOr(raw.quantity ?? raw.qty, 1),
    unit: typeof raw.unit === 'string' && raw.unit.trim() ? raw.unit.trim() : labor.unit ?? 'h',
    unit_price: numberOr(raw.unit_price ?? raw.unitPrice, getInternalResourceUnitCost(labor)),
    unit_cost_ht: labor.cost_rate ?? null,
    vat_rate: numberOr(raw.vat_rate ?? raw.vatRate, labor.vat_rate ?? 20),
    type: 'labor',
    material_id: null,
    labor_rate_id: labor.id,
    is_internal: Boolean(raw.is_internal ?? raw.internal ?? true),
  }
}

function linesFromPrestation(
  prestation: PrestationType,
  raw: Record<string, unknown>,
  preferCatalogPrice = false,
): SarahDraftLine[] {
  const multiplier = numberOr(raw.quantity ?? raw.qty, 1)
  if (!prestation.items?.length) {
    return [{
      description: prestation.name,
      quantity: multiplier,
      unit: prestation.unit ?? 'u',
      unit_price: preferCatalogPrice ? prestation.base_price_ht : numberOr(raw.unit_price ?? raw.unitPrice, prestation.base_price_ht),
      unit_cost_ht: prestation.base_cost_ht ?? null,
      vat_rate: numberOr(raw.vat_rate ?? raw.vatRate, prestation.vat_rate ?? 20),
      type: 'custom',
      is_internal: false,
    }]
  }
  return [...prestation.items].sort((a, b) => a.position - b.position).map(item => ({
    description: item.designation,
    quantity: (Number(item.quantity) || 1) * multiplier,
    unit: item.unit ?? 'u',
    unit_price: Number(item.unit_price_ht) || 0,
    unit_cost_ht: item.unit_cost_ht ?? null,
    vat_rate: numberOr(raw.vat_rate ?? raw.vatRate, prestation.vat_rate ?? 20),
    type: item.item_type === 'labor' ? 'labor' : item.item_type === 'material' || item.item_type === 'service' ? 'material' : 'custom',
    material_id: item.material_id,
    labor_rate_id: item.labor_rate_id,
    is_internal: item.is_internal || item.item_type === 'equipment' || item.item_type === 'transport',
    needsManualPriceCheck: preferCatalogPrice && item.item_type === 'material' && Number(item.unit_price_ht) <= 0,
  }))
}

async function resolveSarahDraftLines(payload: Record<string, unknown>, preferCatalogPrices = false): Promise<SarahDraftLine[]> {
  const [materials, laborRates, prestations] = await Promise.all([getMaterials(), getLaborRates(), getPrestationTypes()])
  const sections = Array.isArray(payload.sections) ? payload.sections : []
  const rawItems = [
    ...(Array.isArray(payload.items) ? payload.items : []),
    ...sections.flatMap(section => {
      if (!section || typeof section !== 'object') return []
      return Array.isArray((section as Record<string, unknown>).items) ? (section as Record<string, unknown>).items as unknown[] : []
    }),
  ].filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))

  const lines: SarahDraftLine[] = []
  for (const raw of rawItems) {
    const kind = normalizeText(raw.kind ?? raw.type ?? raw.catalog_type ?? raw.catalogType)
    const explicitCatalogId = typeof raw.catalog_id === 'string'
      ? raw.catalog_id
      : typeof raw.catalogId === 'string'
        ? raw.catalogId
        : typeof raw.id === 'string'
          ? raw.id
          : null
    const prestation = (explicitCatalogId ? prestations.find(item => item.id === explicitCatalogId) : null) ??
      ((kind.includes('prestation') || kind.includes('bundle'))
        ? findCatalogMatch(prestations, raw, ['name', 'category'])
        : findCatalogMatch(prestations, raw, ['name']))
    if (prestation && (kind.includes('prestation') || kind.includes('bundle') || explicitCatalogId === prestation.id)) {
      lines.push(...linesFromPrestation(prestation, raw, preferCatalogPrices))
      continue
    }

    // Un catalog_id explicite peut pointer vers n'importe quel volet du
    // catalogue : on le résout par id avant tout raisonnement sur le "type",
    // sinon une ligne main d'œuvre sans type est perdue en silence.
    if (explicitCatalogId) {
      const laborById = laborRates.find(l => l.id === explicitCatalogId)
      if (laborById) {
        lines.push(lineFromLabor(laborById, raw))
        continue
      }
    }

    const labor = (kind.includes('mo') || kind.includes('labor') || kind.includes('main') || kind.includes('oeuvre'))
      ? findCatalogMatch(laborRates, raw, ['designation', 'reference', 'category'])
      : null
    if (labor) {
      lines.push(lineFromLabor(labor, raw))
      continue
    }

    const material = (explicitCatalogId ? materials.find(item => item.id === explicitCatalogId) : null) ??
      findCatalogMatch(materials, raw, ['name', 'reference', 'category'])
    if (material) {
      lines.push(lineFromMaterial(material, raw, preferCatalogPrices))
      continue
    }

    // Dernier recours avant la ligne libre : un nom qui matche la main d'œuvre
    const laborByName = findCatalogMatch(laborRates, raw, ['designation', 'reference'])
    if (laborByName) {
      lines.push(lineFromLabor(laborByName, raw))
      continue
    }

    const description = typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim()
      : typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim()
        : null
    if (description) {
      lines.push({
        description,
        quantity: numberOr(raw.quantity ?? raw.qty, 1),
        unit: typeof raw.unit === 'string' && raw.unit.trim() ? raw.unit.trim() : 'u',
        unit_price: numberOr(raw.unit_price ?? raw.unitPrice, 0),
        unit_cost_ht: typeof raw.unit_cost_ht === 'number' ? raw.unit_cost_ht : null,
        vat_rate: numberOr(raw.vat_rate ?? raw.vatRate, 20),
        type: 'custom',
        is_internal: Boolean(raw.is_internal ?? raw.internal ?? false),
        needsManualPriceCheck: true,
      })
    }
  }
  return lines
}

async function enforceSarahManualPricing(
  orgId: string,
  lines: SarahDraftLine[],
  trustedUserInput: string,
): Promise<SarahDraftLine[]> {
  const candidates = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => line.needsManualPriceCheck)
  if (candidates.length === 0) return lines

  const [businessContext, supabase] = await Promise.all([getBusinessContext(orgId), createClient()])
  const { data: recentItems } = await supabase
    .from('quote_items')
    .select('description, unit, unit_price, quote:quotes!inner(organization_id, status)')
    .eq('quote.organization_id', orgId)
    .in('quote.status', ['sent', 'accepted'])
    .not('unit_price', 'eq', 0)
    .order('created_at', { ascending: false })
    .limit(80)

  const recentPrices = (recentItems ?? []).flatMap((item: {
    description: string | null
    unit: string | null
    unit_price: number | null
  }) => {
    const unitPrice = Number(item.unit_price)
    return item.description && item.unit && Number.isFinite(unitPrice) && unitPrice > 0
      ? [{ description: item.description, unit: item.unit, unitPrice }]
      : []
  })
  const requestText = trustedUserInput
  const candidateItems: PriceKnowledgeItem[] = candidates.map(({ line }) => ({
    designation: line.description,
    description: line.description,
    unit: line.unit,
    unit_price: line.unit_price,
    ai_source: 'ai_estimate',
    is_estimated: true,
  }))
  const quote = [{ sections: [{ items: candidateItems }] }]
  const priced = applyManualPriceKnowledge(quote, {
    hasMetalPricing: businessContext.hasMetalPricing,
    catalogPrices: [],
    recentPrices,
    manualGrids: businessContext.manualPriceGrids,
  }, requestText)
  if (priced.clarification) throw new Error(priced.clarification)

  const updatedItems = priced.quotes[0]?.sections[0]?.items ?? []
  const byLineIndex = new Map(candidates.map(({ index }, itemIndex) => [index, updatedItems[itemIndex]]))
  return lines.map((line, index) => {
    const cleanLine = { ...line }
    delete cleanLine.needsManualPriceCheck
    const item = byLineIndex.get(index)
    return item
      ? { ...cleanLine, unit: item.unit, unit_price: item.unit_price, ai_source: item.ai_source, ai_warnings: item.ai_warnings }
      : cleanLine
  })
}

function truncateTitle(value: string, max = 60): string {
  const clean = value.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1).trim()}…` : clean
}

// Titre par défaut basé sur la prestation : on prend l'objet du devis (les
// lignes principales) plutôt qu'un libellé générique type "Brouillon Sarah".
function resolveSarahDraftTitle(
  payload: Record<string, unknown>,
  lines: SarahDraftLine[],
  fallback: string,
): string {
  const explicit = typeof payload.title === 'string' ? payload.title.trim() : ''
  if (explicit) return truncateTitle(explicit)

  // On privilégie les prestations / fournitures (pas la main d'œuvre interne).
  const meaningful = lines.filter(line => line.type !== 'labor' && line.description.trim())
  const source = (meaningful.length > 0 ? meaningful : lines).filter(line => line.description.trim())

  if (source.length === 1) return truncateTitle(source[0].description)
  if (source.length === 2) return truncateTitle(`${source[0].description} et ${source[1].description}`)
  if (source.length > 2) return truncateTitle(`${source[0].description} et ${source.length - 1} autres prestations`)

  return fallback
}

function normalizeSarahDocumentLines(lines: SarahDraftLine[]): SarahDraftLine[] {
  return lines.map(line => {
    const quantity = roundDocumentQuantity(line.quantity)
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 9_999_999.999) {
      throw new Error(`La quantité de « ${line.description} » ne peut pas être enregistrée avec cette unité. Choisis une quantité positive à trois décimales maximum ou une autre unité.`)
    }
    if (quantity !== line.quantity) line = { ...line, quantity }
    const sourcePrice = Number(line.unit_price)
    if (!Number.isFinite(sourcePrice)) throw new Error(`Précise un prix unitaire valide pour « ${line.description} ».`)
    const roundedPrice = roundPriceToCents(sourcePrice)
    if (sourcePrice > 0 && roundedPrice <= 0) {
      throw new Error(`Le prix unitaire de « ${line.description} » (${sourcePrice} € / ${line.unit}) s’arrondit à 0,00 € ; indique un prix non nul compatible avec cette unité.`)
    }
    if (roundedPrice === sourcePrice) return line
    const warning = `Prix source arrondi au centime : ${sourcePrice} € → ${roundedPrice} €.`
    return { ...line, unit_price: roundedPrice, ai_warnings: [...(line.ai_warnings ?? []), warning].slice(-5) }
  })
}

async function createSarahQuoteDraft(
  orgId: string,
  payload: Record<string, unknown>,
  trustedUserInput = '',
): Promise<{ quoteId: string; lineCount: number }> {
  const clientId = await findClientIdForSarahDraft(orgId, payload)
  const resolvedLines = await enforceSarahManualPricing(orgId, await resolveSarahDraftLines(payload, true), trustedUserInput)
  const lines = normalizeSarahDocumentLines(resolvedLines)
  const title = resolveSarahDraftTitle(payload, lines, 'Nouveau devis')
  const quote = await createQuote({
    clientId,
    title,
    briefNotes: typeof payload.notes === 'string' ? payload.notes : 'Devis préparé par Sarah. À vérifier avant envoi.',
  })
  if (quote.error || !quote.quoteId) throw new Error(quote.error ?? 'Création du devis impossible.')
  if (lines.length > 0) {
    const section = await upsertQuoteSection({ quote_id: quote.quoteId, title: title || 'Prestations', position: 1 })
    if (!section.sectionId) throw new Error(section.error ?? 'Création de section impossible.')
    for (const [idx, line] of lines.entries()) {
      const res = await upsertQuoteItem({
        quote_id: quote.quoteId,
        section_id: section.sectionId,
        type: line.type,
        material_id: line.material_id ?? null,
        labor_rate_id: line.labor_rate_id ?? null,
        description: line.description,
        quantity: line.quantity,
        unit: line.unit,
        unit_price: line.unit_price,
        unit_cost_ht: line.unit_cost_ht ?? null,
        vat_rate: line.vat_rate,
        position: idx + 1,
        is_internal: line.is_internal ?? false,
        ai_source: line.ai_source ?? (line.material_id || line.labor_rate_id ? 'catalog' : 'client_input'),
        ai_warnings: line.ai_warnings ?? [],
      })
      if (res.error) throw new Error(res.error)
    }
  }
  return { quoteId: quote.quoteId, lineCount: lines.length }
}

async function createSarahInvoiceDraft(orgId: string, payload: Record<string, unknown>, trustedUserInput = ''): Promise<{ invoiceId: string; lineCount: number }> {
  const clientId = await findClientIdForSarahDraft(orgId, payload)
  const resolvedLines = await enforceSarahManualPricing(orgId, await resolveSarahDraftLines(payload, true), trustedUserInput)
  const lines = normalizeSarahDocumentLines(resolvedLines)
  const title = resolveSarahDraftTitle(payload, lines, 'Nouvelle facture')
  const invoice = await createInvoice({ clientId, title })
  if (invoice.error || !invoice.invoiceId) throw new Error(invoice.error ?? 'Création de la facture impossible.')
  const issueDate = typeof payload.issue_date === 'string' ? payload.issue_date : typeof payload.issueDate === 'string' ? payload.issueDate : todayParis()
  const dueDate = typeof payload.due_date === 'string' ? payload.due_date : typeof payload.dueDate === 'string' ? payload.dueDate : dateParis(Date.now() + 30 * 86400000)
  const res = await saveInvoiceItems(invoice.invoiceId, lines.map(line => ({
    description: line.description,
    quantity: line.quantity,
    unit: line.unit,
    unit_price: line.unit_price,
    unit_cost_ht: line.unit_cost_ht ?? null,
    vat_rate: line.vat_rate,
    is_internal: line.is_internal ?? false,
    material_id: line.material_id ?? null,
  })), {
    clientId,
    issueDate,
    dueDate,
    title,
  })
  if (res.error) throw new Error(res.error)
  return { invoiceId: invoice.invoiceId, lineCount: lines.length }
}

/** Actions vérifiées en base : la préparation est rejouée avant d'écrire. */
async function executePreparedSarahAction(type: string, raw: Record<string, unknown>, orgId: string): Promise<{ message: string; deepLink: string }> {
  const prepared = await prepareSarahAction(orgId, type, raw)
  if (!prepared.ok) throw new Error(prepared.reply)
  const p = prepared.payload

  if (type === 'chantier_from_quote') {
    const result = await createChantierFromQuote(String(p.quote_id))
    if (result.error || !result.chantierId) throw new Error(result.error ?? 'Création du chantier impossible.')
    return { message: 'Le chantier est ouvert. Je t’y emmène.', deepLink: `/chantiers/${result.chantierId}` }
  }

  if (type === 'pointage_batch') {
    const chantierId = String(p.chantier_id)
    const entries = p.entries as SarahPointageEntry[]
    const errors: string[] = []
    for (const entry of entries) {
      const result = await createMemberPointageAdmin(chantierId, entry.member_id, { date: String(p.date), hours: entry.hours })
      if (result.error) errors.push(result.error)
    }
    const saved = entries.length - errors.length
    if (saved === 0) throw new Error(errors[0] ?? 'Enregistrement des heures impossible.')
    return {
      message: errors.length
        ? `${saved} pointage${saved > 1 ? 's' : ''} sur ${entries.length} enregistré${saved > 1 ? 's' : ''}. Vérifie la fiche du chantier avant de ressaisir le reste.`
        : `${saved} pointage${saved > 1 ? 's' : ''} enregistré${saved > 1 ? 's' : ''}.`,
      deepLink: `/chantiers/${chantierId}`,
    }
  }

  if (type === 'quote_item_update' || type === 'quote_item_add' || type === 'quote_item_remove') {
    const quoteId = String(p.quote_id)
    const deepLink = `/finances/quote-editor?id=${quoteId}`
    if (type === 'quote_item_remove') {
      const removed = await deleteQuoteItem(String(p.item_id), quoteId)
      if (removed.error) throw new Error(removed.error)
      return { message: 'La ligne est retirée. Je t’ouvre le devis.', deepLink }
    }
    if (type === 'quote_item_update') {
      const item = await loadSarahQuoteItem(orgId, quoteId, String(p.item_id))
      if (!item) throw new Error('Je ne retrouve plus cette ligne.')
      const renamed = typeof p.designation === 'string' ? p.designation : null
      const saved = await upsertQuoteItem({
        id: item.id,
        quote_id: quoteId,
        section_id: item.section_id,
        type: item.type,
        material_id: item.material_id,
        labor_rate_id: item.labor_rate_id,
        designation: renamed ?? item.designation,
        details: item.details,
        // Libellé changé : la description est reconstruite à partir de lui.
        description: renamed ? undefined : item.description,
        quantity: Number(p.quantity),
        unit: item.unit,
        unit_price: Number(p.unit_price),
        vat_rate: item.vat_rate ?? undefined,
        position: item.position,
      })
      if (saved.error) throw new Error(saved.error)
      return { message: 'La ligne est modifiée. Je t’ouvre le devis.', deepLink }
    }
    const supabase = await createClient()
    const { data: last } = await supabase
      .from('quote_items')
      .select('position, section_id, vat_rate')
      .eq('quote_id', quoteId)
      .order('position', { ascending: false })
      .limit(1)
      .maybeSingle()
    const saved = await upsertQuoteItem({
      quote_id: quoteId,
      section_id: last?.section_id ?? null,
      type: 'custom',
      designation: String(p.designation),
      quantity: Number(p.quantity),
      unit: typeof p.unit === 'string' ? p.unit : null,
      unit_price: Number(p.unit_price),
      vat_rate: last?.vat_rate ?? 20,
      position: (last?.position ?? -1) + 1,
    })
    if (saved.error) throw new Error(saved.error)
    return { message: 'La ligne est ajoutée. Je t’ouvre le devis.', deepLink }
  }

  if (type === 'credit_note') {
    const result = await createInvoiceCreditNote(String(p.invoice_id), String(p.reason))
    if (result.error || !result.invoiceId) throw new Error(result.error ?? 'Création de l’avoir impossible.')
    return { message: 'Le brouillon d’avoir est prêt. Relis-le avant de l’envoyer.', deepLink: `/finances/invoice-editor?id=${result.invoiceId}` }
  }

  if (type === 'recurring_invoice_update') {
    const id = String(p.recurring_id)
    const date = typeof p.date === 'string' ? p.date : null
    if (p.operation === 'postpone' && date) {
      const result = await postponeNextSendDate(id, date)
      if (result.error) throw new Error(result.error)
      return { message: 'La prochaine facture est décalée.', deepLink: '/finances/recurring' }
    }
    const result = await toggleRecurringActive(id, p.operation === 'resume')
    if (result.error) throw new Error(result.error)
    if (p.operation === 'resume' && date) {
      const moved = await postponeNextSendDate(id, date)
      if (moved.error) throw new Error(moved.error)
    }
    return {
      message: p.operation === 'resume' ? 'La facturation repart.' : 'La facturation est en pause.',
      deepLink: '/finances/recurring',
    }
  }

  if (type === 'maintenance_intervention_create') {
    const result = await createIntervention(String(p.contract_id), {
      date_intervention: String(p.date),
      statut: 'planifiée',
      observations: typeof p.note === 'string' ? p.note : null,
    })
    if (result.error) throw new Error(result.error)
    return { message: 'L’intervention est planifiée.', deepLink: '/chantiers/entretien' }
  }

  if (type === 'maintenance_intervention_bill') {
    const result = await billMaintenanceIntervention(String(p.intervention_id))
    if (result.error || !result.invoiceId) throw new Error(result.error ?? 'Création de la facture impossible.')
    return { message: 'Le brouillon de facture est prêt. Relis-le avant de l’envoyer.', deepLink: `/finances/invoice-editor?id=${result.invoiceId}` }
  }

  const result = type === 'deposit_invoice'
    ? await generateDepositInvoice(String(p.quote_id), Number(p.rate), typeof p.due_date === 'string' ? p.due_date : null)
    : type === 'balance_invoice'
      ? await createQuoteBalanceInvoice(String(p.quote_id))
      : await generateSituationInvoice({
          chantierId: String(p.chantier_id),
          progressRate: Number(p.progress_rate),
          retentionPct: Number(p.retention_pct),
        })
  if (result.error || !result.invoiceId) throw new Error(result.error ?? 'Création de la facture impossible.')
  return { message: 'Le brouillon de facture est prêt. Relis-le avant de l’envoyer.', deepLink: `/finances/invoice-editor?id=${result.invoiceId}` }
}

async function executeProposalSideEffect(proposal: SarahActionProposal, orgId: string): Promise<{ message: string; deepLink?: string | null }> {
  const storedPayload = proposal.payload ?? {}
  const trustedUserInput = verifiedSarahTrustedUserInput(proposal, orgId)
  const p = { ...storedPayload }
  delete p[SARAH_SERVER_TRUSTED_USER_INPUT_FIELD]

  switch (proposal.type) {
    case 'task_complete': {
      if (!(await hasPermission('chantiers.edit'))) throw new Error('Permission chantiers.edit requise.')
      const tacheId = typeof p.tache_id === 'string' ? p.tache_id : null
      if (!tacheId) throw new Error('Identifiant de tâche manquant.')
      const supabase = await createClient()
      const { data: tache } = await supabase
        .from('chantier_taches')
        .select('id, chantier:chantiers!inner(organization_id)')
        .eq('id', tacheId)
        .eq('chantier.organization_id', orgId)
        .single()
      if (!tache) throw new Error('Tâche introuvable.')
      const { error } = await supabase
        .from('chantier_taches')
        .update({ status: 'termine', updated_at: new Date().toISOString() })
        .eq('id', tacheId)
      if (error) throw new Error('Mise à jour impossible.')
      return { message: 'La tâche a bien été marquée comme terminée.', deepLink: proposal.deep_link }
    }

    case 'brief_chloe':
      await saveAIBriefFromSarah(orgId, 'chloe', p)
      return { message: "Brief enregistré. Aucun devis n'a encore été créé : je reprends le contexte dans l'éditeur.", deepLink: proposal.deep_link ?? '/finances/quote-editor' }

    case 'brief_nora':
      await saveAIBriefFromSarah(orgId, 'planning', p)
      return { message: "J'ouvre le planning avec ma proposition. Tu relis et tu valides.", deepLink: proposal.deep_link ?? '/chantiers/planning' }

    case 'brief_marco':
      await saveAIBriefFromSarah(orgId, 'marco', p)
      return { message: "Contexte enregistré pour le chantier.", deepLink: proposal.deep_link }

    case 'draft_quote': {
      if (p.requires_chloe === true || p.requiresChloe === true) {
        await saveAIBriefFromSarah(orgId, 'chloe', p)
        return { message: "Ce devis demande un peu de travail. J'enregistre le brief et j'ouvre l'éditeur.", deepLink: '/finances/quote-editor' }
      }
      const result = await createSarahQuoteDraft(orgId, p, trustedUserInput)
      return {
        message: `Brouillon de devis créé avec ${result.lineCount} ligne${result.lineCount > 1 ? 's' : ''}. J'ouvre l'éditeur.`,
        deepLink: `/finances/quote-editor?id=${result.quoteId}`,
      }
    }

    case 'draft_invoice': {
      const result = await createSarahInvoiceDraft(orgId, p, trustedUserInput)
      return {
        message: `Brouillon de facture créé avec ${result.lineCount} ligne${result.lineCount > 1 ? 's' : ''}. J'ouvre l'éditeur.`,
        deepLink: `/finances/invoice-editor?id=${result.invoiceId}`,
      }
    }

    case 'planning_create': {
      const eventType = typeof p.eventType === 'string' ? p.eventType as PlanningEventType : 'chantier'
      const isFreeEvent = eventType !== 'chantier'
      const { error } = await createPlanningSlot({
        chantierId: isFreeEvent ? null : String(p.chantierId ?? ''),
        eventType,
        title: isFreeEvent ? String(p.title ?? p.label ?? '') : null,
        plannedDate: String(p.plannedDate ?? ''),
        startTime: typeof p.startTime === 'string' ? p.startTime : null,
        endTime: typeof p.endTime === 'string' ? p.endTime : null,
        label: String(p.label ?? p.memberName ?? p.equipeName ?? 'Équipe'),
        teamSize: typeof p.teamSize === 'number' ? p.teamSize : 1,
        notes: typeof p.notes === 'string' ? p.notes : null,
        memberId: typeof p.memberId === 'string' ? p.memberId : null,
        equipeId: typeof p.equipeId === 'string' ? p.equipeId : null,
      })
      if (error) throw new Error(error)
      await saveAIBriefFromSarah(orgId, 'planning', { kind: 'info', description: `Créneau créé par Sarah : ${proposal.title}`, original_payload: p })
      return { message: 'Le créneau planning a bien été créé.', deepLink: proposal.deep_link }
    }

    case 'planning_create_recurring': {
      const daysOfWeek = Array.isArray(p.daysOfWeek) ? p.daysOfWeek.filter((d): d is number => typeof d === 'number') : []
      if (daysOfWeek.length === 0) throw new Error('Jours de la semaine manquants pour la récurrence.')
      const eventType = typeof p.eventType === 'string' ? p.eventType as PlanningEventType : 'chantier'
      const isFreeEvent = eventType !== 'chantier'
      const { error, created } = await createPlanningRecurrence({
        chantierId: isFreeEvent ? null : String(p.chantierId ?? ''),
        eventType,
        title: isFreeEvent ? String(p.title ?? p.label ?? '') : null,
        startDate: String(p.startDate ?? ''),
        endDate: String(p.endDate ?? ''),
        daysOfWeek,
        startTime: typeof p.startTime === 'string' ? p.startTime : null,
        endTime: typeof p.endTime === 'string' ? p.endTime : null,
        label: String(p.label ?? p.memberName ?? p.equipeName ?? 'Équipe'),
        teamSize: typeof p.teamSize === 'number' ? p.teamSize : 1,
        notes: typeof p.notes === 'string' ? p.notes : null,
        memberId: typeof p.memberId === 'string' ? p.memberId : null,
        equipeId: typeof p.equipeId === 'string' ? p.equipeId : null,
      })
      if (error) throw new Error(error)
      await saveAIBriefFromSarah(orgId, 'planning', { kind: 'info', description: `${created} créneaux créés par Sarah : ${proposal.title}`, original_payload: p })
      return { message: `${created} créneau${created > 1 ? 'x' : ''} créé${created > 1 ? 's' : ''}.`, deepLink: proposal.deep_link }
    }

    case 'planning_update': {
      const slotId = typeof p.slotId === 'string' ? p.slotId : null
      if (!slotId) throw new Error('Identifiant de créneau manquant.')
      const patch: Record<string, unknown> = {}
      for (const key of ['plannedDate', 'startTime', 'endTime', 'label', 'teamSize', 'notes', 'memberId', 'equipeId']) {
        if (p[key] !== undefined) patch[key] = p[key]
      }
      const { error } = await updatePlanningSlot(slotId, patch as any)
      if (error) throw new Error(error)
      await saveAIBriefFromSarah(orgId, 'planning', { kind: 'info', description: `Créneau modifié par Sarah : ${proposal.title}`, original_payload: p })
      return { message: 'Le créneau planning a bien été mis à jour.', deepLink: proposal.deep_link }
    }

    case 'planning_delete': {
      const slotId = typeof p.slotId === 'string' ? p.slotId : null
      if (!slotId) throw new Error('Identifiant de créneau manquant.')
      const { error } = await deletePlanningSlot(slotId)
      if (error) throw new Error(error)
      await saveAIBriefFromSarah(orgId, 'planning', { kind: 'info', description: `Créneau supprimé par Sarah : ${proposal.title}`, original_payload: p })
      return { message: 'Le créneau planning a bien été supprimé.', deepLink: proposal.deep_link }
    }

    case 'absence_declare': {
      const memberId = typeof p.memberId === 'string' ? p.memberId : null
      const startDate = typeof p.startDate === 'string' ? p.startDate : null
      const endDate = typeof p.endDate === 'string' ? p.endDate : startDate
      if (!memberId || !startDate || !endDate) throw new Error('Informations d\'absence incomplètes.')

      const result = await declareMemberAbsence({
        memberId,
        startDate,
        endDate,
        reason: typeof p.reason === 'string' ? p.reason : null,
      })
      if (result.error) throw new Error(result.error)

      const conflictCount = result.conflictingSlots?.length ?? 0
      await saveAIBriefFromSarah(orgId, 'planning', {
        kind: 'info',
        description: conflictCount > 0
          ? `Absence déclarée par Sarah : ${proposal.title}. ${conflictCount} créneau${conflictCount > 1 ? 'x' : ''} déjà planifié${conflictCount > 1 ? 's' : ''} sur cette période reste${conflictCount > 1 ? 'nt' : ''} à réaffecter.`
          : `Absence déclarée par Sarah : ${proposal.title}.`,
        original_payload: p,
      })
      const message = conflictCount > 0
        ? `Absence enregistrée. Attention, ${conflictCount} créneau${conflictCount > 1 ? 'x' : ''} déjà planifié${conflictCount > 1 ? 's' : ''} sur cette période reste${conflictCount > 1 ? 'nt' : ''} à traiter.`
        : 'Absence enregistrée. Aucun créneau existant sur cette période.'
      return { message, deepLink: proposal.deep_link }
    }

    case 'planning_replacement_suggest': {
      const slotId = typeof p.slotId === 'string' ? p.slotId : null
      const memberId = typeof p.memberId === 'string' ? p.memberId : null
      if (!memberId) throw new Error('Membre remplaçant manquant.')

      if (slotId) {
        const patch: Record<string, unknown> = { memberId, equipeId: null }
        const { error } = await updatePlanningSlot(slotId, patch as any)
        if (error) throw new Error(error)
      } else {
        const { error } = await createPlanningSlot({
          chantierId: String(p.chantierId ?? ''),
          plannedDate: String(p.plannedDate ?? ''),
          startTime: typeof p.startTime === 'string' ? p.startTime : null,
          endTime: typeof p.endTime === 'string' ? p.endTime : null,
          label: String(p.label ?? p.memberName ?? 'Remplacement'),
          teamSize: 1,
          notes: typeof p.notes === 'string' ? p.notes : null,
          memberId,
          equipeId: null,
        })
        if (error) throw new Error(error)
      }

      await saveAIBriefFromSarah(orgId, 'planning', { kind: 'info', description: `Remplacement mis en place par Sarah : ${proposal.title}`, original_payload: p })
      return { message: 'Le remplacement a bien été mis en place.', deepLink: proposal.deep_link }
    }

    case 'pointage_reminder_prepare': {
      if (!(await hasPermission('chantiers.manage_pointages'))) throw new Error('Permission chantiers.manage_pointages requise.')
      const memberId = typeof p.memberId === 'string' ? p.memberId : null
      const memberName = typeof p.memberName === 'string' ? p.memberName : 'ce membre'
      await saveAIBriefFromSarah(orgId, 'planning', { kind: 'info', description: `Rappel de pointage préparé par Sarah pour ${memberName}.`, original_payload: p })
      if (memberId) {
        const recipients = await getPlanningRecipientUserIds(orgId, { memberId })
        if (recipients.userIds.length > 0 || recipients.memberIds.length > 0) {
          await sendPushToPlanningRecipients(recipients, {
            title: 'Rappel de pointage',
            body: typeof p.reminderText === 'string' ? p.reminderText : 'Pense à enregistrer ton pointage pour le créneau prévu.',
            url: '/mon-espace/dashboard',
          }).catch(() => {})
        }
      }
      return { message: 'Le rappel de pointage a été envoyé.', deepLink: proposal.deep_link }
    }

    case 'invoice_reminder': {
      const invoiceId = typeof p.invoice_id === 'string' ? p.invoice_id.trim() : ''
      if (invoiceId) {
        const body = typeof p.draft_text === 'string' ? p.draft_text.trim() : ''
        if (!body) throw new Error('Objet ou contenu email manquant.')
        const subject = typeof p.subject === 'string' ? p.subject.trim() : ''
        const result = await sendInvoiceReminder(invoiceId, {
          subject: subject || 'Relance facture',
          body,
        })
        if (result.error) throw new Error(result.error)
        return { message: 'La relance de facture a bien été envoyée au client.', deepLink: proposal.deep_link }
      }
      return {
        message: typeof p.draft_text === 'string'
          ? `Le brouillon de relance :\n\n${p.draft_text}`
          : 'La relance est prête à être vérifiée.',
        deepLink: proposal.deep_link,
      }
    }

    case 'draft_email':
    case 'email_broadcast': {
      const result = await sendSarahDraftEmail(orgId, p)
      return {
        message: `${result.sent} email${result.sent > 1 ? 's' : ''} envoyé${result.sent > 1 ? 's' : ''}.${result.errors > 0 ? ` ${result.errors} échec${result.errors > 1 ? 's' : ''}.` : ''}`,
        deepLink: proposal.deep_link ?? '/clients',
      }
    }

    case 'client_create': {
      const type = p.type === 'individual' ? 'individual' : 'company'
      const result = await createClientInline({
        type,
        company_name: typeof p.company_name === 'string' ? p.company_name : undefined,
        contact_name: typeof p.contact_name === 'string' ? p.contact_name : undefined,
        first_name: typeof p.first_name === 'string' ? p.first_name : undefined,
        last_name: typeof p.last_name === 'string' ? p.last_name : undefined,
        email: typeof p.email === 'string' ? p.email : undefined,
        phone: typeof p.phone === 'string' ? p.phone : undefined,
        siret: typeof p.siret === 'string' ? p.siret : undefined,
        address_line1: typeof p.address_line1 === 'string' ? p.address_line1 : undefined,
        postal_code: typeof p.postal_code === 'string' ? p.postal_code : undefined,
        city: typeof p.city === 'string' ? p.city : undefined,
        status: (['active', 'prospect', 'lead_hot', 'lead_cold', 'subcontractor', 'inactive'] as const).find(s => s === p.status),
        source: 'sarah',
      })
      if (result.error || !result.id) throw new Error(result.error ?? 'Création du client impossible.')
      return { message: 'La fiche client est créée. Je te l’ouvre.', deepLink: `/clients/${result.id}` }
    }

    case 'chantier_create': {
      const title = typeof p.title === 'string' ? p.title.trim() : ''
      if (!title) throw new Error('Le titre du chantier est requis.')
      const clientId = await findClientIdForSarahDraft(orgId, p)
      const result = await createChantier({
        title,
        clientId,
        description: typeof p.description === 'string' ? p.description : null,
        addressLine1: typeof p.address_line1 === 'string' ? p.address_line1 : null,
        postalCode: typeof p.postal_code === 'string' ? p.postal_code : null,
        city: typeof p.city === 'string' ? p.city : null,
        startDate: typeof p.start_date === 'string' ? p.start_date : typeof p.startDate === 'string' ? p.startDate : null,
        estimatedEndDate: typeof p.estimated_end_date === 'string' ? p.estimated_end_date : null,
        budgetHt: typeof p.budget_ht === 'number' ? p.budget_ht : undefined,
      })
      if (result.error || !result.chantierId) throw new Error(result.error ?? 'Création du chantier impossible.')
      return { message: 'Le chantier est créé. Je t’ouvre sa fiche.', deepLink: `/chantiers/${result.chantierId}` }
    }

    case 'task_create': {
      const chantierId = typeof p.chantierId === 'string' ? p.chantierId : typeof p.chantier_id === 'string' ? p.chantier_id : null
      const title = typeof p.title === 'string' ? p.title.trim() : ''
      if (!chantierId) throw new Error('Chantier de la tâche manquant.')
      if (!title) throw new Error('Le titre de la tâche est requis.')
      const result = await createTache(chantierId, {
        title,
        description: typeof p.description === 'string' ? p.description : null,
        dueDate: typeof p.due_date === 'string' ? p.due_date : typeof p.dueDate === 'string' ? p.dueDate : null,
        memberIds: stringArray(p.member_ids ?? p.memberIds),
        equipeIds: stringArray(p.equipe_ids ?? p.equipeIds),
      })
      if (result.error) throw new Error(result.error)
      return { message: 'La tâche a bien été ajoutée au chantier.', deepLink: `/chantiers/${chantierId}` }
    }

    case 'chantier_note_add': {
      const chantierId = typeof p.chantierId === 'string' ? p.chantierId : typeof p.chantier_id === 'string' ? p.chantier_id : null
      const content = typeof p.content === 'string' ? p.content.trim() : typeof p.note === 'string' ? p.note.trim() : ''
      if (!chantierId) throw new Error('Chantier de la note manquant.')
      if (!content) throw new Error('Le contenu de la note est requis.')
      const result = await createChantierNote(chantierId, content)
      if (result.error) throw new Error(result.error)
      return { message: 'La note a bien été ajoutée au chantier.', deepLink: `/chantiers/${chantierId}` }
    }

    case 'expense_record': {
      const chantierId = typeof p.chantierId === 'string' ? p.chantierId : typeof p.chantier_id === 'string' ? p.chantier_id : null
      const label = typeof p.label === 'string' ? p.label.trim() : typeof p.description === 'string' ? p.description.trim() : ''
      const amountHt = numberOr(p.amount_ht ?? p.amountHt ?? p.amount, NaN)
      if (!chantierId) throw new Error('Chantier de la dépense manquant.')
      if (!label) throw new Error('Le libellé de la dépense est requis.')
      if (!Number.isFinite(amountHt) || amountHt <= 0) throw new Error('Le montant HT de la dépense est requis.')
      const category = (['materiel', 'sous_traitance', 'location', 'transport', 'autre'] as const)
        .find(c => c === p.category) ?? 'materiel'
      const result = await createChantierExpense({
        chantierId,
        label,
        amountHt,
        category,
        vatRate: numberOr(p.vat_rate ?? p.vatRate, 20),
        expenseDate: typeof p.expense_date === 'string' ? p.expense_date : todayParis(),
        supplierName: typeof p.supplier_name === 'string' ? p.supplier_name : null,
        notes: typeof p.notes === 'string' ? p.notes : null,
      })
      if (result.error) throw new Error(result.error)
      return { message: 'La dépense a bien été enregistrée sur le chantier.', deepLink: `/chantiers/${chantierId}` }
    }

    case 'invoice_mark_paid': {
      const invoiceId = typeof p.invoice_id === 'string' ? p.invoice_id : typeof p.invoiceId === 'string' ? p.invoiceId : null
      if (!invoiceId) throw new Error('Identifiant de facture manquant.')
      const result = await markInvoicePaid(invoiceId)
      if (result.error) throw new Error(result.error)
      return { message: 'La facture a bien été marquée comme payée.', deepLink: '/finances' }
    }

    case 'invoice_send': {
      const invoiceId = typeof p.invoice_id === 'string' ? p.invoice_id : typeof p.invoiceId === 'string' ? p.invoiceId : null
      if (!invoiceId) throw new Error('Identifiant de facture manquant.')
      const result = await sendInvoice(invoiceId)
      if (result.error) throw new Error(result.error)
      return { message: 'La facture a bien été envoyée au client par email.', deepLink: '/finances' }
    }

    case 'quote_send': {
      const quoteId = typeof p.quote_id === 'string' ? p.quote_id : typeof p.quoteId === 'string' ? p.quoteId : null
      if (!quoteId) throw new Error('Identifiant de devis manquant.')
      const result = await sendQuote(quoteId)
      if (result.error) throw new Error(result.error)
      return { message: 'Le devis a bien été envoyé au client pour signature.', deepLink: '/finances' }
    }

    case 'quote_mark_accepted': {
      const quoteId = typeof p.quote_id === 'string' ? p.quote_id : typeof p.quoteId === 'string' ? p.quoteId : null
      if (!quoteId) throw new Error('Identifiant de devis manquant.')
      const result = await markQuoteAccepted(quoteId)
      if (result.error) throw new Error(result.error)
      return { message: 'Le devis a bien été marqué comme accepté.', deepLink: '/finances' }
    }

    case 'quote_mark_refused': {
      const quoteId = typeof p.quote_id === 'string' ? p.quote_id : typeof p.quoteId === 'string' ? p.quoteId : null
      if (!quoteId) throw new Error('Identifiant de devis manquant.')
      if (!await hasPermission('quotes.edit')) throw new Error('Permission refusée.')
      const result = await markQuoteRefused(quoteId)
      if (result.error) throw new Error(result.error)
      return { message: 'Le devis a bien été marqué comme refusé.', deepLink: '/finances' }
    }

    case 'quote_followup': {
      const quoteId = typeof p.quote_id === 'string' ? p.quote_id : typeof p.quoteId === 'string' ? p.quoteId : null
      if (!quoteId) throw new Error('Identifiant de devis manquant.')
      if (!await hasPermission('reminders.send_manual') && !await hasPermission('quotes.send')) {
        throw new Error('Permission refusée.')
      }
      const subject = typeof p.subject === 'string' ? p.subject.trim() : ''
      const body = typeof p.draft_text === 'string' ? p.draft_text.trim() : typeof p.body === 'string' ? p.body.trim() : ''
      const result = await sendQuoteFollowup(quoteId, subject && body ? { subject, body } : undefined)
      if (result.error) throw new Error(result.error)
      return { message: 'La relance du devis a bien été envoyée au client.', deepLink: '/finances' }
    }

    case 'chantier_status_update': {
      const chantierId = typeof p.chantier_id === 'string' ? p.chantier_id : typeof p.chantierId === 'string' ? p.chantierId : null
      const status = typeof p.status === 'string' ? p.status : null
      if (!chantierId) throw new Error('Chantier manquant.')
      const validStatuses = ['planifie', 'en_cours', 'suspendu', 'termine', 'annule']
      if (!status || !validStatuses.includes(status)) throw new Error('Statut de chantier invalide.')
      const result = await updateChantier(chantierId, { status })
      if (result.error) throw new Error(result.error)
      return { message: 'Le statut du chantier a bien été mis à jour.', deepLink: `/chantiers/${chantierId}` }
    }

    case 'quote_duplicate': {
      const quoteId = typeof p.quote_id === 'string' ? p.quote_id : typeof p.quoteId === 'string' ? p.quoteId : null
      if (!quoteId) throw new Error('Identifiant de devis manquant.')
      const result = await duplicateQuote(quoteId)
      if (result.error || !result.quoteId) throw new Error(result.error ?? 'Duplication du devis impossible.')
      return { message: 'Le devis a bien été dupliqué.', deepLink: `/finances/quote-editor?id=${result.quoteId}` }
    }

    case 'client_update': {
      const clientId = typeof p.client_id === 'string' ? p.client_id : typeof p.clientId === 'string' ? p.clientId : null
      if (!clientId) throw new Error('Client manquant.')
      const existing = await getClientById(clientId)
      if (!existing) throw new Error('Client introuvable.')
      // Merge : seuls les champs présents dans le payload écrasent la fiche existante,
      // updateClient réécrit tous les champs à chaque appel (pas de patch partiel côté DB).
      const merged = {
        type: existing.type,
        company_name: existing.company_name,
        contact_name: existing.contact_name,
        first_name: existing.first_name,
        last_name: existing.last_name,
        email: typeof p.email === 'string' ? p.email : existing.email,
        phone: typeof p.phone === 'string' ? p.phone : existing.phone,
        siret: existing.siret,
        address_line1: typeof p.address_line1 === 'string' ? p.address_line1 : existing.address_line1,
        payment_terms_days: existing.payment_terms_days,
        status: existing.status,
        source: existing.source,
        internal_notes: typeof p.internal_notes === 'string' ? p.internal_notes : existing.internal_notes,
      }
      const formData = new FormData()
      formData.set('client_id', clientId)
      for (const [key, value] of Object.entries(merged)) {
        if (value != null) formData.set(key, String(value))
      }
      const result = await updateClient({ error: null, success: false }, formData)
      if (result.error) throw new Error(result.error)
      return { message: 'La fiche client a bien été mise à jour.', deepLink: `/clients/${clientId}` }
    }

    case 'pointage_record': {
      const chantierId = typeof p.chantier_id === 'string' ? p.chantier_id : typeof p.chantierId === 'string' ? p.chantierId : null
      const memberId = typeof p.member_id === 'string' ? p.member_id : typeof p.memberId === 'string' ? p.memberId : null
      const date = typeof p.date === 'string' ? p.date : null
      const hours = typeof p.hours === 'number' ? p.hours : null
      if (!chantierId) throw new Error('Chantier manquant.')
      if (!memberId) throw new Error('Membre manquant.')
      if (!date) throw new Error('Date manquante.')
      if (!hours || hours <= 0) throw new Error('Nombre d\'heures manquant ou invalide.')
      const result = await createMemberPointageAdmin(chantierId, memberId, {
        date,
        hours,
        description: typeof p.description === 'string' ? p.description : null,
      })
      if (result.error) throw new Error(result.error)
      return { message: 'Le pointage a bien été enregistré.', deepLink: `/chantiers/${chantierId}` }
    }

    case 'catalog_item_create': {
      if (!(await hasPermission('catalog.edit'))) throw new Error('Permission catalog.edit requise.')
      const kind = p.kind === 'labor' ? 'labor' : 'material'
      const name = typeof p.name === 'string' ? p.name.trim() : typeof p.designation === 'string' ? p.designation.trim() : ''
      if (!name) throw new Error('Le nom de l\'article est requis.')
      if (kind === 'labor') {
        const rate = typeof p.rate === 'number' ? p.rate : typeof p.sale_price === 'number' ? p.sale_price : null
        if (rate == null) throw new Error('Le tarif est requis.')
        const result = await createLaborRateQuick({
          designation: name,
          rate,
          unit: typeof p.unit === 'string' ? p.unit : 'h',
        })
        if (result.error || !result.laborRate) throw new Error(result.error ?? 'Création du tarif impossible.')
        return { message: `Le tarif "${result.laborRate.designation}" a bien été ajouté au catalogue.`, deepLink: '/catalog' }
      }
      const result = await createMaterialQuick({
        name,
        item_kind: 'article',
        unit: typeof p.unit === 'string' ? p.unit : null,
        sale_price: typeof p.sale_price === 'number' ? p.sale_price : null,
        purchase_price: typeof p.purchase_price === 'number' ? p.purchase_price : null,
        category: typeof p.category === 'string' ? p.category : null,
      })
      if (result.error || !result.material) throw new Error(result.error ?? 'Création de la matière impossible.')
      return { message: `"${result.material.name}" a bien été ajouté au catalogue.`, deepLink: '/catalog' }
    }

    case 'member_create': {
      const name = typeof p.name === 'string' ? p.name.trim() : ''
      if (!name) throw new Error('Le nom du membre est requis.')
      const chantierId = typeof p.chantier_id === 'string' ? p.chantier_id : typeof p.chantierId === 'string' ? p.chantierId : null
      const result = await createIndividualMember({
        name,
        prenom: typeof p.prenom === 'string' ? p.prenom : null,
        email: typeof p.email === 'string' ? p.email : null,
        roleLabel: typeof p.role_label === 'string' ? p.role_label : null,
        attachToChantierId: chantierId,
      })
      if (result.error) throw new Error(result.error)
      return { message: `${name} a bien été ajouté à l'équipe.`, deepLink: chantierId ? `/chantiers/${chantierId}` : '/chantiers/equipes' }
    }

    case 'deposit_invoice':
    case 'balance_invoice':
    case 'situation_invoice':
    case 'chantier_from_quote':
    case 'pointage_batch':
    case 'quote_item_update':
    case 'quote_item_add':
    case 'quote_item_remove':
    case 'credit_note':
    case 'recurring_invoice_update':
    case 'maintenance_intervention_create':
    case 'maintenance_intervention_bill':
      return executePreparedSarahAction(proposal.type, p, orgId)

    case 'document_archive': {
      const kind = p.kind === 'invoice' ? 'invoice' : 'quote'
      const id = typeof p.document_id === 'string' ? p.document_id : typeof p.id === 'string' ? p.id : null
      if (!id) throw new Error('Document manquant.')
      const result = kind === 'invoice' ? await archiveInvoice(id) : await archiveQuote(id)
      if (result.error) throw new Error(result.error)
      return { message: kind === 'invoice' ? 'La facture a bien été archivée.' : 'Le devis a bien été archivé.', deepLink: '/finances' }
    }

    case 'open_url':
    case 'open_quote_editor':
    case 'open_invoice_editor':
    case 'open_client':
    case 'open_chantier':
      return { message: 'Je t’emmène sur le bon écran.', deepLink: proposal.deep_link }

    default:
      throw new Error(`Action Sarah non reconnue : ${proposal.type}.`)
  }
}

export async function confirmSarahAction(proposalId: string): Promise<{ ok: boolean; message: string; deepLink?: string | null; error?: string }> {
  if (!await hasPermission('ai.sarah')) {
    return { ok: false, message: 'Accès non autorisé.', error: 'permission_denied' }
  }

  const membership = await getCurrentMembershipContext()
  const orgId = await getCurrentOrganizationId()
  if (!membership || !orgId) return { ok: false, message: 'Non connecté.', error: 'unauthenticated' }

  const supabase = await createClient()
  const admin = createAdminClient()
  const { data } = await supabase
    .from('sarah_action_proposals')
    .select('*')
    .eq('id', proposalId)
    .eq('organization_id', orgId)
    .eq('status', 'pending')
    .or(`user_id.is.null,user_id.eq.${membership.userId}`)
    .maybeSingle()

  const proposal = data as SarahActionProposal | null
  if (!proposal) {
    // Plus aucune ligne "pending" : soit elle a déjà été traitée (double-clic,
    // retry après timeout réseau), soit elle n'existe pas. On regarde l'état réel
    // pour répondre de façon idempotente sans relancer l'action.
    const { data: existing } = await admin
      .from('sarah_action_proposals')
      .select('*')
      .eq('id', proposalId)
      .eq('organization_id', orgId)
      .maybeSingle()
    const already = existing as SarahActionProposal | null
    if (already?.status === 'executed') {
      return { ok: true, message: 'Cette action a déjà été effectuée.', deepLink: already.deep_link }
    }
    if (already?.status === 'failed') {
      return { ok: false, message: already.error ?? 'Action impossible.', error: 'execution_failed' }
    }
    return { ok: false, message: 'Proposition introuvable ou déjà traitée.', error: 'not_found' }
  }
  if (new Date(proposal.expires_at).getTime() < Date.now()) {
    await admin
      .from('sarah_action_proposals')
      .update({ status: 'expired' })
      .eq('id', proposalId)
      .eq('organization_id', orgId)
    return { ok: false, message: 'Cette proposition a expiré.', error: 'expired' }
  }

  // Réservation atomique : on tente de basculer pending → executed AVANT
  // d'exécuter l'effet de bord. Si une requête concurrente (double-clic, retry)
  // a déjà pris la proposition, le filtre status='pending' ne renvoie aucune
  // ligne et on s'arrête sans recréer un second devis/facture.
  const { data: claimed } = await admin
    .from('sarah_action_proposals')
    .update({ status: 'executed', executed_at: new Date().toISOString(), error: null })
    .eq('id', proposalId)
    .eq('organization_id', orgId)
    .eq('status', 'pending')
    .select('id')
    .maybeSingle()

  if (!claimed) {
    const { data: existing } = await admin
      .from('sarah_action_proposals')
      .select('status, deep_link, error')
      .eq('id', proposalId)
      .eq('organization_id', orgId)
      .maybeSingle()
    const already = existing as Pick<SarahActionProposal, 'status' | 'deep_link' | 'error'> | null
    if (already?.status === 'failed') {
      return { ok: false, message: already.error ?? 'Action impossible.', error: 'execution_failed' }
    }
    return { ok: true, message: 'Cette action a déjà été effectuée.', deepLink: already?.deep_link ?? proposal.deep_link }
  }

  try {
    const result = await executeProposalSideEffect(proposal, orgId)
    // L'effet de bord peut produire un deep link plus précis (id du devis créé) :
    // on le persiste pour que les retours suivants pointent au bon endroit.
    if (result.deepLink && result.deepLink !== proposal.deep_link) {
      await admin
        .from('sarah_action_proposals')
        .update({ deep_link: result.deepLink })
        .eq('id', proposalId)
        .eq('organization_id', orgId)
    }
    return { ok: true, message: result.message, deepLink: result.deepLink }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Action impossible.'
    // L'effet de bord a échoué : on repasse en "failed" pour autoriser un nouvel essai.
    await admin
      .from('sarah_action_proposals')
      .update({ status: 'failed', error: message, executed_at: null })
      .eq('id', proposalId)
      .eq('organization_id', orgId)
    return { ok: false, message, error: 'execution_failed' }
  }
}

// Auto-exécution des actions "low risk", toujours actives. Réutilise
// exactement le chemin de confirmSarahAction (réservation atomique
// pending -> executed, dedupe, permission ai.sarah) :
// aucune nouvelle surface d'écriture, seul le déclencheur change (Sarah au
// lieu d'un clic humain). Marque le payload pour que l'UI affiche "exécuté
// automatiquement" sur la carte.
export async function confirmSarahActionAuto(proposalId: string): Promise<{ ok: boolean; message: string; deepLink?: string | null; error?: string }> {
  const admin = createAdminClient()
  const { data: current } = await admin
    .from('sarah_action_proposals')
    .select('payload, type')
    .eq('id', proposalId)
    .maybeSingle()

  // Défense en profondeur : un appelant qui oublierait la garde ne doit pas
  // pouvoir auto-exécuter un envoi externe ou une écriture comptable.
  if (current && !SARAH_AUTO_EXECUTE_TYPES.has(normalizeSarahActionType(current.type))) {
    return { ok: false, message: 'Confirmation humaine requise.', error: 'confirmation_required' }
  }
  if (current) {
    await admin
      .from('sarah_action_proposals')
      .update({ payload: { ...(current.payload as Record<string, unknown> ?? {}), _auto_executed: true } })
      .eq('id', proposalId)
  }
  return confirmSarahAction(proposalId)
}

export async function dismissSarahAction(proposalId: string): Promise<{ ok: boolean }> {
  if (!await hasPermission('ai.sarah')) return { ok: false }
  const membership = await getCurrentMembershipContext()
  const orgId = await getCurrentOrganizationId()
  if (!membership || !orgId) return { ok: false }

  const supabase = await createClient()
  await supabase
    .from('sarah_action_proposals')
    .update({ status: 'dismissed', dismissed_at: new Date().toISOString() })
    .eq('id', proposalId)
    .eq('organization_id', orgId)
    .eq('status', 'pending')
    .or(`user_id.is.null,user_id.eq.${membership.userId}`)

  return { ok: true }
}
