/**
 * Préparation côté serveur des actions qui engagent de l'argent ou des heures.
 *
 * Le modèle ne fournit que l'intention (quel devis, quel taux, qui a travaillé).
 * Le texte de la carte, les montants et les noms viennent de la base : ce que
 * l'utilisateur valide est ce qui sera fait. La même fonction est rejouée à
 * l'exécution, pour qu'une carte devenue fausse (acompte déjà créé, solde déjà
 * émis) soit refusée au lieu de produire un doublon.
 */

import { createClient } from '@/lib/supabase/server'
import { hasPermission } from '@/lib/data/queries/membership'
import { clientNameFromJoin, CLIENT_NAME_JOIN } from '@/lib/client'
import { todayParis } from '@/lib/utils'

export const SARAH_PREPARED_ACTION_TYPES = new Set([
  'deposit_invoice',
  'balance_invoice',
  'situation_invoice',
  'chantier_from_quote',
  'pointage_batch',
  'quote_item_update',
  'quote_item_add',
  'quote_item_remove',
  'credit_note',
  'recurring_invoice_update',
  'maintenance_intervention_create',
  'maintenance_intervention_bill',
])

export type SarahPointageEntry = { member_id: string; hours: number }

export type SarahPreparation =
  | { ok: true; label: string; description: string; payload: Record<string, unknown> }
  | { ok: false; reply: string }

type Supabase = Awaited<ReturnType<typeof createClient>>

type QuoteRow = {
  id: string
  number: string | null
  title: string | null
  status: string
  total_ht: number | null
  total_ttc: number | null
  client?: unknown
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

const refuse = (reply: string): SarahPreparation => ({ ok: false, reply })

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null

function num(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() ? Number(value.replace(/[\s\u00a0\u202f]/g, '').replace(',', '.').replace(/[%h€]$/i, ''))
    : NaN
  return Number.isFinite(parsed) ? parsed : null
}

export function formatSarahEuros(value: number): string {
  return `${value.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} €`
}

function formatDay(isoDate: string): string {
  const [year, month, day] = isoDate.split('-')
  return `${day}/${month}/${year}`
}

function quoteName(quote: QuoteRow): string {
  const client = clientNameFromJoin(quote.client as never)
  return `${quote.number ?? 'sans numéro'}${client ? ` (${client})` : ''}`
}

async function loadQuote(supabase: Supabase, orgId: string, payload: Record<string, unknown>): Promise<QuoteRow | null> {
  const quoteId = text(payload.quote_id) ?? text(payload.quoteId)
  if (!quoteId) return null
  const { data } = await supabase
    .from('quotes')
    .select(`id, number, title, status, total_ht, total_ttc, ${CLIENT_NAME_JOIN}`)
    .eq('id', quoteId)
    .eq('organization_id', orgId)
    .maybeSingle()
  return (data as unknown as QuoteRow | null) ?? null
}

const UNKNOWN_QUOTE = 'Je ne retrouve pas ce devis. Donne-moi son numéro ou le nom du client.'

const notAccepted = (quote: QuoteRow) =>
  `Le devis ${quoteName(quote)} n’est pas encore accepté. S’il est signé, dis-le-moi : je le marque accepté, puis on enchaîne.`

async function prepareDeposit(supabase: Supabase, orgId: string, payload: Record<string, unknown>): Promise<SarahPreparation> {
  if (!await hasPermission('invoices.create')) return refuse('Ton rôle ne permet pas de créer une facture.')
  const quote = await loadQuote(supabase, orgId, payload)
  if (!quote) return refuse(UNKNOWN_QUOTE)
  if (quote.status !== 'accepted' && quote.status !== 'converted') return refuse(notAccepted(quote))

  const rate = num(payload.rate ?? payload.deposit_rate ?? payload.percentage)
  if (rate === null || !Number.isInteger(rate) || rate < 1 || rate > 99) {
    return refuse(`Quel pourcentage d’acompte pour le devis ${quoteName(quote)} ? Un nombre entier, par exemple 30.`)
  }

  const { data: pending } = await supabase
    .from('invoices')
    .select('id')
    .eq('organization_id', orgId)
    .eq('quote_id', quote.id)
    .eq('invoice_type', 'acompte')
    .eq('status', 'draft')
    .limit(1)
  if (pending?.length) {
    return refuse(`Un brouillon d’acompte existe déjà sur le devis ${quoteName(quote)}. Envoie-le ou archive-le avant d’en refaire un.`)
  }

  const dueDate = text(payload.due_date ?? payload.dueDate)
  const amount = (Number(quote.total_ttc ?? 0) * rate) / 100
  return {
    ok: true,
    label: `Créer l’acompte de ${rate} %`,
    description: `Brouillon d’acompte de ${rate} % sur le devis ${quoteName(quote)}, environ ${formatSarahEuros(amount)} TTC. Rien n’est envoyé au client.`,
    payload: { quote_id: quote.id, rate, ...(dueDate && ISO_DATE.test(dueDate) ? { due_date: dueDate } : {}) },
  }
}

async function prepareBalance(supabase: Supabase, orgId: string, payload: Record<string, unknown>): Promise<SarahPreparation> {
  if (!await hasPermission('invoices.create_solde')) return refuse('Ton rôle ne permet pas de créer une facture de solde.')
  const quote = await loadQuote(supabase, orgId, payload)
  if (!quote) return refuse(UNKNOWN_QUOTE)
  if (!['accepted', 'converted', 'fully_invoiced'].includes(quote.status)) return refuse(notAccepted(quote))

  const { data: linked } = await supabase
    .from('invoices')
    .select('invoice_type, status')
    .eq('organization_id', orgId)
    .eq('quote_id', quote.id)
    .neq('status', 'cancelled')
  const invoices = (linked ?? []) as Array<{ invoice_type: string | null; status: string }>
  if (invoices.some(invoice => invoice.invoice_type === 'solde')) {
    return refuse(`Le solde du devis ${quoteName(quote)} existe déjà. Tu le trouveras dans Finances.`)
  }
  if (invoices.some(invoice => invoice.invoice_type !== 'avoir' && (invoice.status === 'draft' || invoice.status === 'sending'))) {
    return refuse(`Une facture en brouillon est déjà liée au devis ${quoteName(quote)}. Termine-la avant de créer le solde.`)
  }

  return {
    ok: true,
    label: 'Créer la facture de solde',
    description: `Brouillon de solde du devis ${quoteName(quote)} (${formatSarahEuros(Number(quote.total_ttc ?? 0))} TTC), ce qui a déjà été facturé étant déduit. Rien n’est envoyé au client.`,
    payload: { quote_id: quote.id },
  }
}

async function prepareSituation(supabase: Supabase, orgId: string, payload: Record<string, unknown>): Promise<SarahPreparation> {
  if (!await hasPermission('invoices.create_situation')) return refuse('Ton rôle ne permet pas de créer une situation de travaux.')

  const chantierId = text(payload.chantier_id) ?? text(payload.chantierId)
  const quoteId = text(payload.quote_id) ?? text(payload.quoteId)
  if (!chantierId && !quoteId) return refuse('Sur quel chantier veux-tu faire la situation ?')

  const chantierQuery = supabase
    .from('chantiers')
    .select('id, title, quote_id')
    .eq('organization_id', orgId)
  const { data: chantierData } = await (chantierId ? chantierQuery.eq('id', chantierId) : chantierQuery.eq('quote_id', quoteId!))
    .limit(1)
    .maybeSingle()
  const chantier = chantierData as { id: string; title: string; quote_id: string | null } | null
  if (!chantier) return refuse('Je ne retrouve pas le chantier. Une situation se fait sur un chantier lié à un devis accepté.')
  if (!chantier.quote_id) return refuse(`Le chantier « ${chantier.title} » n’est lié à aucun devis. Impossible de faire une situation.`)

  const quote = await loadQuote(supabase, orgId, { quote_id: chantier.quote_id })
  if (!quote) return refuse(UNKNOWN_QUOTE)
  if (quote.status !== 'accepted' && quote.status !== 'converted') {
    return refuse(quote.status === 'fully_invoiced'
      ? `Le devis ${quoteName(quote)} est déjà entièrement facturé.`
      : notAccepted(quote))
  }

  const progress = num(payload.progress_rate ?? payload.progressRate ?? payload.percentage)
  if (progress === null || progress <= 0 || progress > 100) {
    return refuse(`Le chantier « ${chantier.title} » est avancé à combien, en pourcentage cumulé ?`)
  }
  if (progress === 100) return refuse('À 100 %, c’est la facture de solde. Demande-moi « facture le solde ».')

  const { data: previousData } = await supabase
    .from('invoices')
    .select('total_ht, invoice_type, cumulative_pct')
    .eq('organization_id', orgId)
    .eq('quote_id', chantier.quote_id)
    .in('invoice_type', ['situation', 'solde'])
    .in('status', ['draft', 'sent', 'partial', 'paid'])
  const previous = (previousData ?? []) as Array<{ total_ht: number | null; invoice_type: string; cumulative_pct: number | null }>
  if (previous.some(invoice => invoice.invoice_type === 'solde')) return refuse('Le solde de ce devis est déjà émis.')

  const lastCumulative = previous.reduce((max, invoice) => Math.max(max, Number(invoice.cumulative_pct ?? 0)), 0)
  if (progress <= lastCumulative) {
    return refuse(`Tu as déjà facturé ${lastCumulative} % sur « ${chantier.title} ». Donne-moi un avancement cumulé plus élevé.`)
  }

  const billed = previous.reduce((sum, invoice) => sum + Number(invoice.total_ht ?? 0), 0)
  const amount = Math.max(0, (Number(quote.total_ht ?? 0) * progress) / 100 - billed)
  const retention = Math.min(Math.max(num(payload.retention_pct ?? payload.retentionPct) ?? 0, 0), 10)
  return {
    ok: true,
    label: `Créer la situation à ${progress} %`,
    description: `Brouillon de situation sur « ${chantier.title} » : avancement cumulé ${progress} %, environ ${formatSarahEuros(amount)} HT à facturer${retention ? `, retenue de garantie ${retention} %` : ''}. Rien n’est envoyé au client.`,
    payload: { chantier_id: chantier.id, progress_rate: progress, retention_pct: retention },
  }
}

async function prepareChantierFromQuote(supabase: Supabase, orgId: string, payload: Record<string, unknown>): Promise<SarahPreparation> {
  if (!await hasPermission('chantiers.create')) return refuse('Ton rôle ne permet pas de créer un chantier.')
  const quote = await loadQuote(supabase, orgId, payload)
  if (!quote) return refuse(UNKNOWN_QUOTE)

  const { data: existing } = await supabase
    .from('chantiers')
    .select('title')
    .eq('organization_id', orgId)
    .eq('quote_id', quote.id)
    .limit(1)
    .maybeSingle()
  if (existing) return refuse(`Le chantier de ce devis existe déjà : « ${(existing as { title: string }).title} ».`)
  if (quote.status !== 'accepted' && quote.status !== 'converted') return refuse(notAccepted(quote))

  return {
    ok: true,
    label: 'Ouvrir le chantier',
    description: `Chantier « ${quote.title ?? `Devis ${quote.number ?? ''}`.trim()} » créé depuis le devis ${quoteName(quote)}, avec le client, son adresse et un budget de ${formatSarahEuros(Number(quote.total_ht ?? 0))} HT.`,
    payload: { quote_id: quote.id },
  }
}

async function preparePointageBatch(supabase: Supabase, orgId: string, payload: Record<string, unknown>): Promise<SarahPreparation> {
  if (!await hasPermission('chantiers.manage_pointages')) return refuse('Ton rôle ne permet pas de saisir les heures de l’équipe.')

  const chantierId = text(payload.chantier_id) ?? text(payload.chantierId)
  if (!chantierId) return refuse('Sur quel chantier ont-ils travaillé ?')
  const { data: chantierData } = await supabase
    .from('chantiers')
    .select('id, title')
    .eq('id', chantierId)
    .eq('organization_id', orgId)
    .maybeSingle()
  const chantier = chantierData as { id: string; title: string } | null
  if (!chantier) return refuse('Je ne retrouve pas ce chantier. Donne-moi son nom.')

  const date = text(payload.date) ?? todayParis()
  if (!ISO_DATE.test(date) || Number.isNaN(Date.parse(date))) return refuse('Quel jour ont-ils travaillé ?')
  if (date > todayParis()) return refuse('Je ne pointe pas des heures à une date future. Quel jour ont-ils travaillé ?')

  const rawEntries = Array.isArray(payload.entries) ? payload.entries : []
  if (rawEntries.length === 0 || rawEntries.length > 20) return refuse('Qui a travaillé, et combien d’heures chacun ?')
  const defaultHours = num(payload.hours)
  const hoursByMember = new Map<string, number>()
  for (const raw of rawEntries) {
    const entry = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const memberId = text(entry.member_id) ?? text(entry.memberId)
    const hours = num(entry.hours) ?? defaultHours
    if (!memberId) return refuse('Je n’ai pas identifié tout le monde. Redis-moi les prénoms.')
    if (hours === null || hours <= 0 || hours > 24) return refuse('Combien d’heures chacun ? Entre 0 et 24.')
    hoursByMember.set(memberId, hours)
  }
  const memberIds = [...hoursByMember.keys()]

  const { data: membersData } = await supabase
    .from('chantier_equipe_membres')
    .select('id, prenom, name')
    .eq('organization_id', orgId)
    .in('id', memberIds)
  const names = new Map(
    ((membersData ?? []) as Array<{ id: string; prenom: string | null; name: string | null }>)
      .map(member => [member.id, [member.prenom, member.name].filter(Boolean).join(' ') || 'Membre']),
  )
  if (memberIds.some(id => !names.has(id))) return refuse('Je n’ai pas retrouvé tout le monde dans ton équipe. Redis-moi les prénoms.')

  const { data: existingData } = await supabase
    .from('chantier_pointages')
    .select('member_id, hours')
    .eq('chantier_id', chantier.id)
    .eq('date', date)
    .in('member_id', memberIds)
  const already = new Map<string, number>()
  for (const row of (existingData ?? []) as Array<{ member_id: string; hours: number }>) {
    already.set(row.member_id, (already.get(row.member_id) ?? 0) + Number(row.hours))
  }

  const lines = memberIds.map(id => `${names.get(id)} ${hoursByMember.get(id)} h`)
  const total = [...hoursByMember.values()].reduce((sum, hours) => sum + hours, 0)
  const warnings = [...already].map(([id, hours]) => `${names.get(id)} a déjà ${hours} h`)
  return {
    ok: true,
    label: memberIds.length > 1 ? `Pointer ${memberIds.length} personnes` : `Pointer ${names.get(memberIds[0])}`,
    description: `${formatDay(date)}, chantier « ${chantier.title} » : ${lines.join(', ')} (${total} h au total).${warnings.length ? ` Attention, sur ce chantier ce jour-là, ${warnings.join(', ')} : ces heures s’ajouteront.` : ''}`,
    payload: {
      chantier_id: chantier.id,
      date,
      entries: memberIds.map(id => ({ member_id: id, hours: hoursByMember.get(id)! })),
    },
  }
}


// ─── Devis : lignes ──────────────────────────────────────────────────────────

export type SarahQuoteItem = {
  id: string
  quote_id: string
  section_id: string | null
  type: 'material' | 'labor' | 'custom'
  material_id: string | null
  labor_rate_id: string | null
  designation: string | null
  details: string | null
  description: string | null
  quantity: number
  unit: string | null
  unit_price: number
  vat_rate: number | null
  position: number
  length_m: number | null
  width_m: number | null
  height_m: number | null
  metal_grid_id: string | null
}

const QUOTE_ITEM_FIELDS = 'id, quote_id, section_id, type, material_id, labor_rate_id, designation, details, description, quantity, unit, unit_price, vat_rate, position, length_m, width_m, height_m, metal_grid_id'
const MAX_AMOUNT = 1_000_000

const roundMoney = (value: number) => Math.round(value * 100) / 100

/** Relit une ligne de devis de l'organisation (utilisé aussi à l'exécution). */
export async function loadSarahQuoteItem(orgId: string, quoteId: string, itemId: string): Promise<SarahQuoteItem | null> {
  const supabase = await createClient()
  const { data: quote } = await supabase.from('quotes').select('id').eq('id', quoteId).eq('organization_id', orgId).maybeSingle()
  if (!quote) return null
  const { data } = await supabase.from('quote_items').select(QUOTE_ITEM_FIELDS).eq('id', itemId).eq('quote_id', quoteId).maybeSingle()
  if (!data) return null
  const row = data as unknown as SarahQuoteItem
  return { ...row, quantity: Number(row.quantity), unit_price: Number(row.unit_price) }
}

const lineName = (item: Pick<SarahQuoteItem, 'designation' | 'description'>) =>
  (item.designation ?? item.description ?? 'cette ligne').split('\n')[0].slice(0, 80)

const lineTotal = (item: Pick<SarahQuoteItem, 'quantity' | 'unit_price'>) => roundMoney(item.quantity * item.unit_price)

async function loadDraftQuote(
  supabase: Supabase,
  orgId: string,
  payload: Record<string, unknown>,
): Promise<{ quote: QuoteRow } | { refusal: SarahPreparation }> {
  if (!await hasPermission('quotes.edit')) return { refusal: refuse('Ton rôle ne permet pas de modifier un devis.') }
  const quote = await loadQuote(supabase, orgId, payload)
  if (!quote) return { refusal: refuse(UNKNOWN_QUOTE) }
  if (quote.status !== 'draft') {
    return {
      refusal: refuse(`Le devis ${quoteName(quote)} n’est plus un brouillon. Je ne modifie pas un devis envoyé : duplique-le, puis on change les lignes sur la copie.`),
    }
  }
  return { quote }
}

function totalAfter(quote: QuoteRow, deltaHt: number): string {
  const before = Number(quote.total_ht ?? 0)
  return `Le total HT passe de ${formatSarahEuros(before)} à environ ${formatSarahEuros(roundMoney(before + deltaHt))}.`
}

async function prepareQuoteItemUpdate(supabase: Supabase, orgId: string, payload: Record<string, unknown>): Promise<SarahPreparation> {
  const found = await loadDraftQuote(supabase, orgId, payload)
  if ('refusal' in found) return found.refusal
  const { quote } = found

  const itemId = text(payload.item_id) ?? text(payload.itemId)
  if (!itemId) return refuse('Quelle ligne veux-tu modifier ? Dis-moi laquelle, je regarde le devis.')
  const item = await loadSarahQuoteItem(orgId, quote.id, itemId)
  if (!item) return refuse('Je ne retrouve pas cette ligne sur ce devis.')

  const quantity = payload.quantity == null ? item.quantity : num(payload.quantity)
  const unitPrice = (payload.unit_price ?? payload.price) == null ? item.unit_price : num(payload.unit_price ?? payload.price)
  const designation = text(payload.designation)
  if (quantity === null || quantity <= 0 || quantity > MAX_AMOUNT) return refuse('Quelle quantité ? Un nombre supérieur à zéro.')
  if (unitPrice === null || unitPrice < 0 || unitPrice > MAX_AMOUNT) return refuse('Quel prix unitaire HT ? Un nombre positif.')
  if (designation && designation.length > 500) return refuse('Le libellé est trop long. Raccourcis-le.')

  const quantityChanged = quantity !== item.quantity
  const priceChanged = unitPrice !== item.unit_price
  const nameChanged = Boolean(designation) && designation !== item.designation
  if (!quantityChanged && !priceChanged && !nameChanged) return refuse(`La ligne « ${lineName(item)} » est déjà comme ça. Qu’est-ce que je change ?`)
  if (quantityChanged && (item.length_m != null || item.width_m != null || item.height_m != null)) {
    return refuse(`La quantité de « ${lineName(item)} » vient de ses dimensions. Change-la dans l’éditeur de devis.`)
  }
  if (priceChanged && item.metal_grid_id) {
    return refuse(`Le prix de « ${lineName(item)} » suit la grille de métaux. Change-le dans l’éditeur de devis.`)
  }

  const delta = roundMoney(quantity * unitPrice) - lineTotal(item)
  const changes = [
    quantityChanged ? `quantité ${item.quantity} → ${quantity}` : null,
    priceChanged ? `prix unitaire ${formatSarahEuros(item.unit_price)} → ${formatSarahEuros(unitPrice)} HT` : null,
    nameChanged ? `libellé « ${designation} »` : null,
  ].filter(Boolean).join(', ')
  return {
    ok: true,
    label: 'Modifier la ligne',
    description: `Devis ${quoteName(quote)}, ligne « ${lineName(item)} » : ${changes}. ${totalAfter(quote, delta)}`,
    payload: {
      quote_id: quote.id,
      item_id: item.id,
      quantity,
      unit_price: unitPrice,
      ...(nameChanged ? { designation } : {}),
    },
  }
}

async function prepareQuoteItemAdd(supabase: Supabase, orgId: string, payload: Record<string, unknown>): Promise<SarahPreparation> {
  const found = await loadDraftQuote(supabase, orgId, payload)
  if ('refusal' in found) return found.refusal
  const { quote } = found

  const designation = text(payload.designation) ?? text(payload.label)
  if (!designation) return refuse('Quelle ligne ajoutes-tu ? Donne-moi le libellé.')
  if (designation.length > 500) return refuse('Le libellé est trop long. Raccourcis-le.')
  const quantity = payload.quantity == null ? 1 : num(payload.quantity)
  const unitPrice = num(payload.unit_price ?? payload.price)
  if (quantity === null || quantity <= 0 || quantity > MAX_AMOUNT) return refuse('Quelle quantité ? Un nombre supérieur à zéro.')
  if (unitPrice === null || unitPrice < 0 || unitPrice > MAX_AMOUNT) return refuse('À quel prix unitaire HT ?')
  const unit = text(payload.unit)

  const total = roundMoney(quantity * unitPrice)
  return {
    ok: true,
    label: 'Ajouter la ligne',
    description: `Devis ${quoteName(quote)} : ajout de « ${designation} », ${quantity}${unit ? ` ${unit}` : ''} à ${formatSarahEuros(unitPrice)} HT, soit ${formatSarahEuros(total)} HT. ${totalAfter(quote, total)}`,
    payload: { quote_id: quote.id, designation, quantity, unit_price: unitPrice, ...(unit ? { unit } : {}) },
  }
}

async function prepareQuoteItemRemove(supabase: Supabase, orgId: string, payload: Record<string, unknown>): Promise<SarahPreparation> {
  const found = await loadDraftQuote(supabase, orgId, payload)
  if ('refusal' in found) return found.refusal
  const { quote } = found

  const itemId = text(payload.item_id) ?? text(payload.itemId)
  if (!itemId) return refuse('Quelle ligne veux-tu retirer ? Dis-moi laquelle, je regarde le devis.')
  const item = await loadSarahQuoteItem(orgId, quote.id, itemId)
  if (!item) return refuse('Je ne retrouve pas cette ligne sur ce devis.')

  return {
    ok: true,
    label: 'Retirer la ligne',
    description: `Devis ${quoteName(quote)} : retrait de « ${lineName(item)} » (${formatSarahEuros(lineTotal(item))} HT). ${totalAfter(quote, -lineTotal(item))}`,
    payload: { quote_id: quote.id, item_id: item.id },
  }
}

// ─── Avoir ───────────────────────────────────────────────────────────────────

async function prepareCreditNote(supabase: Supabase, orgId: string, payload: Record<string, unknown>): Promise<SarahPreparation> {
  if (!await hasPermission('invoices.create_credit')) return refuse('Ton rôle ne permet pas de créer un avoir.')
  const invoiceId = text(payload.invoice_id) ?? text(payload.invoiceId)
  if (!invoiceId) return refuse('Sur quelle facture fais-tu l’avoir ? Donne-moi son numéro.')

  const { data } = await supabase
    .from('invoices')
    .select(`id, number, status, invoice_type, total_ttc, ${CLIENT_NAME_JOIN}`)
    .eq('id', invoiceId)
    .eq('organization_id', orgId)
    .maybeSingle()
  const invoice = data as unknown as {
    id: string; number: string | null; status: string; invoice_type: string | null; total_ttc: number | null; client?: unknown
  } | null
  if (!invoice) return refuse('Je ne retrouve pas cette facture. Donne-moi son numéro.')

  const name = `${invoice.number ?? 'sans numéro'}${clientNameFromJoin(invoice.client as never) ? ` (${clientNameFromJoin(invoice.client as never)})` : ''}`
  if (invoice.invoice_type === 'avoir') return refuse('Cette pièce est déjà un avoir. On ne fait pas d’avoir sur un avoir.')
  if (!['sent', 'viewed', 'partial', 'paid', 'overdue'].includes(invoice.status)) {
    return refuse(invoice.status === 'draft'
      ? `La facture ${name} est encore un brouillon. Corrige-la ou supprime-la, un avoir ne sert que sur une facture émise.`
      : `La facture ${name} est annulée. Un avoir n’est pas possible dessus.`)
  }

  const reason = text(payload.reason) ?? text(payload.motif)
  if (!reason) return refuse(`Pourquoi fais-tu un avoir sur la facture ${name} ? Le motif est obligatoire.`)
  if (reason.length > 500) return refuse('Le motif est trop long. 500 caractères au maximum.')

  const { data: creditsData } = await supabase
    .from('invoices')
    .select('number, status')
    .eq('organization_id', orgId)
    .eq('credit_note_for', invoice.id)
    .neq('status', 'cancelled')
  const credits = (creditsData ?? []) as Array<{ number: string | null; status: string }>
  if (credits.some(credit => credit.status === 'draft')) {
    return refuse(`Un brouillon d’avoir existe déjà sur la facture ${name}. Termine-le avant d’en refaire un.`)
  }

  return {
    ok: true,
    label: 'Créer l’avoir',
    description: `Brouillon d’avoir sur la facture ${name}, ${formatSarahEuros(Number(invoice.total_ttc ?? 0))} TTC. Motif : ${reason}.${credits.length ? ` Attention, cette facture a déjà ${credits.length} avoir${credits.length > 1 ? 's' : ''}.` : ''} Rien n’est envoyé au client.`,
    payload: { invoice_id: invoice.id, reason },
  }
}

// ─── Facturation récurrente ──────────────────────────────────────────────────

async function prepareRecurringUpdate(supabase: Supabase, orgId: string, payload: Record<string, unknown>): Promise<SarahPreparation> {
  if (!await hasPermission('invoices.edit')) return refuse('Ton rôle ne permet pas de modifier une facturation récurrente.')
  const recurringId = text(payload.recurring_id) ?? text(payload.recurringId)
  if (!recurringId) return refuse('Quelle facturation récurrente ? Dis-moi laquelle, je regarde la liste.')
  const operation = text(payload.operation)
  if (operation !== 'pause' && operation !== 'resume' && operation !== 'postpone') {
    return refuse('Tu veux la mettre en pause, la reprendre ou décaler sa prochaine date ?')
  }

  const { data } = await supabase
    .from('recurring_invoices')
    .select(`id, title, is_active, next_send_date, ${CLIENT_NAME_JOIN}`)
    .eq('id', recurringId)
    .eq('organization_id', orgId)
    .is('cancelled_at', null)
    .maybeSingle()
  const model = data as unknown as { id: string; title: string; is_active: boolean; next_send_date: string; client?: unknown } | null
  if (!model) return refuse('Je ne retrouve pas cette facturation récurrente.')
  const client = clientNameFromJoin(model.client as never)
  const name = `« ${model.title} »${client ? ` (${client})` : ''}`
  const today = todayParis()

  if (operation === 'pause') {
    if (!model.is_active) return refuse(`${name} est déjà en pause.`)
    return {
      ok: true,
      label: 'Mettre en pause',
      description: `${name} passe en pause. Elle ne prépare plus de facture tant que tu ne la reprends pas.`,
      payload: { recurring_id: model.id, operation },
    }
  }

  const date = text(payload.date)
  if (date && (!ISO_DATE.test(date) || Number.isNaN(Date.parse(date)) || date < today)) {
    return refuse('À quelle date ? Une date à partir d’aujourd’hui.')
  }

  if (operation === 'resume') {
    if (model.is_active) return refuse(`${name} est déjà active.`)
    if (!date && model.next_send_date < today) {
      return refuse(`La prochaine date de ${name} est dépassée (${formatDay(model.next_send_date)}). À quelle date la reprends-tu ?`)
    }
    return {
      ok: true,
      label: 'Reprendre',
      description: `${name} repart${date ? `, prochaine facture le ${formatDay(date)}` : `, prochaine facture le ${formatDay(model.next_send_date)}`}.`,
      payload: { recurring_id: model.id, operation, ...(date ? { date } : {}) },
    }
  }

  if (!date) return refuse(`À quelle date décales-tu la prochaine facture de ${name} ?`)
  if (date === model.next_send_date) return refuse(`La prochaine facture de ${name} est déjà prévue le ${formatDay(date)}.`)
  return {
    ok: true,
    label: 'Décaler la prochaine facture',
    description: `Prochaine facture de ${name} : du ${formatDay(model.next_send_date)} au ${formatDay(date)}.`,
    payload: { recurring_id: model.id, operation, date },
  }
}

// ─── Entretien ───────────────────────────────────────────────────────────────

type ContractRow = { id: string; title: string; status: string; client_id: string | null; chantier_id: string | null; montant_ht: number | null; client?: unknown }

async function prepareMaintenanceCreate(supabase: Supabase, orgId: string, payload: Record<string, unknown>): Promise<SarahPreparation> {
  if (!await hasPermission('chantiers.edit')) return refuse('Ton rôle ne permet pas de planifier une intervention.')
  const contractId = text(payload.contract_id) ?? text(payload.contractId)
  if (!contractId) return refuse('Sur quel contrat d’entretien ? Dis-moi lequel, je regarde la liste.')
  const { data } = await supabase
    .from('maintenance_contracts')
    .select(`id, title, status, client_id, chantier_id, montant_ht, ${CLIENT_NAME_JOIN}`)
    .eq('id', contractId)
    .eq('organization_id', orgId)
    .maybeSingle()
  const contract = data as unknown as ContractRow | null
  if (!contract) return refuse('Je ne retrouve pas ce contrat d’entretien.')
  const client = clientNameFromJoin(contract.client as never)
  const name = `« ${contract.title} »${client ? ` (${client})` : ''}`
  if (contract.status !== 'actif') return refuse(`Le contrat ${name} n’est pas actif. Je ne planifie rien dessus.`)

  const date = text(payload.date)
  if (!date || !ISO_DATE.test(date) || Number.isNaN(Date.parse(date))) return refuse(`Quel jour passes-tu sur le contrat ${name} ?`)
  if (date < todayParis()) return refuse('Cette date est passée. Pour une intervention déjà faite, ajoute-la dans l’entretien.')
  const note = text(payload.note)

  return {
    ok: true,
    label: 'Planifier l’intervention',
    description: `Intervention le ${formatDay(date)} sur le contrat ${name}.${note ? ` Note : ${note.slice(0, 200)}.` : ''} Rien n’est envoyé au client.`,
    payload: { contract_id: contract.id, date, ...(note ? { note: note.slice(0, 500) } : {}) },
  }
}

async function prepareMaintenanceBill(supabase: Supabase, orgId: string, payload: Record<string, unknown>): Promise<SarahPreparation> {
  if (!await hasPermission('invoices.create')) return refuse('Ton rôle ne permet pas de créer une facture.')
  const interventionId = text(payload.intervention_id) ?? text(payload.interventionId)
  if (!interventionId) return refuse('Quelle intervention factures-tu ? Dis-moi laquelle, je regarde le contrat.')
  const { data } = await supabase
    .from('maintenance_interventions')
    .select('id, date_intervention, statut, invoice_id, billable_amount_ht, contract:maintenance_contracts(id, title, client_id, chantier_id, montant_ht)')
    .eq('id', interventionId)
    .eq('organization_id', orgId)
    .maybeSingle()
  const row = data as unknown as {
    id: string; date_intervention: string; statut: string; invoice_id: string | null; billable_amount_ht: number | null
    contract: ContractRow | ContractRow[] | null
  } | null
  if (!row) return refuse('Je ne retrouve pas cette intervention.')
  const contract = Array.isArray(row.contract) ? row.contract[0] : row.contract
  if (!contract) return refuse('Cette intervention n’est rattachée à aucun contrat.')

  const name = `du ${formatDay(row.date_intervention)} sur « ${contract.title} »`
  if (row.invoice_id) return refuse(`L’intervention ${name} est déjà facturée.`)
  if (row.statut !== 'réalisée') return refuse(`L’intervention ${name} n’est pas marquée réalisée. Marque-la réalisée avant de la facturer.`)
  if (!contract.client_id) return refuse('Le contrat n’a pas de client. Ajoute-le avant de facturer.')
  if (!contract.chantier_id) return refuse('Le contrat doit être rattaché à un chantier d’entretien pour être facturé.')
  const amount = Number(row.billable_amount_ht ?? contract.montant_ht ?? 0)
  if (!(amount > 0)) return refuse(`Aucun montant à facturer pour l’intervention ${name}. Renseigne-le sur l’intervention.`)

  return {
    ok: true,
    label: 'Facturer l’intervention',
    description: `Brouillon de facture pour l’intervention ${name} : ${formatSarahEuros(amount)} HT. Rien n’est envoyé au client.`,
    payload: { intervention_id: row.id },
  }
}

export async function prepareSarahAction(
  orgId: string,
  type: string,
  payload: Record<string, unknown>,
): Promise<SarahPreparation> {
  const supabase = await createClient()
  switch (type) {
    case 'deposit_invoice': return prepareDeposit(supabase, orgId, payload)
    case 'balance_invoice': return prepareBalance(supabase, orgId, payload)
    case 'situation_invoice': return prepareSituation(supabase, orgId, payload)
    case 'chantier_from_quote': return prepareChantierFromQuote(supabase, orgId, payload)
    case 'pointage_batch': return preparePointageBatch(supabase, orgId, payload)
    case 'quote_item_update': return prepareQuoteItemUpdate(supabase, orgId, payload)
    case 'quote_item_add': return prepareQuoteItemAdd(supabase, orgId, payload)
    case 'quote_item_remove': return prepareQuoteItemRemove(supabase, orgId, payload)
    case 'credit_note': return prepareCreditNote(supabase, orgId, payload)
    case 'recurring_invoice_update': return prepareRecurringUpdate(supabase, orgId, payload)
    case 'maintenance_intervention_create': return prepareMaintenanceCreate(supabase, orgId, payload)
    case 'maintenance_intervention_bill': return prepareMaintenanceBill(supabase, orgId, payload)
    default: return refuse('Je ne sais pas préparer cette action.')
  }
}
