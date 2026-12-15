import { createAdminClient } from '@/lib/supabase/admin'
import { normalizeIban, normalizeFrenchVatNumber, normalizeSiret } from '@/lib/validations/organization'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { getCurrentOrganizationId } from '@/lib/data/queries/clients'
import { getIssuedInvoiceCreditTotals } from '@/lib/data/queries/invoices'
import { todayParis, dateParis } from '@/lib/utils'
import { MISSING_POINTAGE_WINDOW_DAYS } from '@/lib/data/queries/notifications'
import type { BusinessActivityId } from '@/lib/catalog-context'
import { getChantierCostSummaries } from './chantier-cost-summary'
import { hasPermission } from './membership'

/**
 * Dépendances injectables pour permettre l'appel de ces requêtes depuis un
 * contexte sans cookies (ex: enveloppé par unstable_cache, qui interdit tout
 * accès à cookies()/headers() dans la fonction cachée). Sans `deps`, le
 * comportement est inchangé : client de session + org résolue depuis la
 * session courante. Avec `deps`, le client, l'orgId et le droit composite des
 * alertes chantiers sont fournis explicitement (typiquement un client admin
 * et un orgId déjà authentifié en amont) — chaque requête ci-dessous reste filtrée `organization_id`
 * explicitement, RLS ou pas, donc aucune fuite cross-tenant possible.
 */
type QueryDeps = { client: SupabaseClient; orgId: string; canViewChantierRisks?: boolean }

const FOLLOW_UP_DELAY_DAYS = 2
/** DATE columns use calendar dates; never convert them through UTC. */
export function monthDateRange(month: string): { firstDay: string; nextMonthFirstDay: string } {
  const [year, monthNumber] = month.split('-').map(Number)
  const monthIndex = year * 12 + monthNumber - 1
  const nextMonthIndex = monthIndex + 1
  const formatMonth = (index: number) =>
    `${String(Math.floor(index / 12)).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}-01`
  return { firstDay: formatMonth(monthIndex), nextMonthFirstDay: formatMonth(nextMonthIndex) }
}

function netBilledTtc(totalTtc: number | null | undefined, creditedTtc: number | null | undefined): number {
  return Math.max(0, Math.round(Number(totalTtc ?? 0) * 100) - Math.round(Number(creditedTtc ?? 0) * 100)) / 100
}

function invoiceOutstandingTtc(
  totalTtc: number | null | undefined,
  totalPaid: number | null | undefined,
  creditedTtc: number | null | undefined,
): number {
  return Math.max(
    0,
    Math.round(Number(totalTtc ?? 0) * 100)
      - Math.round(Number(totalPaid ?? 0) * 100)
      - Math.round(Number(creditedTtc ?? 0) * 100),
  ) / 100
}

const RECENT_ACTIVITY_DAYS = 7
const POINTAGE_PAGE_SIZE = 500

export type UrgentItem = {
  id: string
  type:
    | 'overdue_invoice'
    | 'invoice_to_follow_up'
    | 'pending_quote'
    | 'pending_recurring'
    | 'balance_due'
    | 'installment_due'
    | 'recently_sent'
    | 'task_due'
    | 'planning_slot'
    | 'missing_pointage'
    | 'chantier_profitability'
    | 'task_completed'
    | 'new_request'
  label: string
  subtype?: 'recurring_invoice' | 'auto_reminder_invoice' | 'auto_reminder_quote'
  title?: string | null
  amount: number | null
  date: string | null
  clientEmail: string | null
  clientName?: string | null
  invoiceId?: string | null
  recurringId?: string | null
  chantierId?: string | null
  requestId?: string | null
  rank?: number | null
}

export type DashboardStats = {
  caMois: number
  encaisseMois: number
  devisEnAttente: number
  facturesEnRetard: number
  urgentItems: UrgentItem[]
}

export type DashboardSetupReadiness = {
  dismissed: boolean
  organizationName: string | null
  businessActivityId: BusinessActivityId | null
  companyIdentityReady: boolean
  documentDetailsReady: boolean
  documentSettingsTab: 'entreprise' | 'legal' | 'paiement'
  paymentReady: boolean
  signatureReady: boolean
  catalogReady: boolean
  firstClientReady: boolean
  firstQuoteReady: boolean
  teamReady: boolean
  publicFormReady: boolean
  counts: {
    clients: number
    quotes: number
    catalogItems: number
    teamMembers: number
  }
}

function formatClientName(client: {
  company_name?: string | null
  contact_name?: string | null
  first_name?: string | null
  last_name?: string | null
}) {
  return client.company_name
    || client.contact_name
    || [client.first_name, client.last_name].filter(Boolean).join(' ')
    || null
}

export async function getDashboardStats(month?: string, deps?: QueryDeps): Promise<DashboardStats> {
  const supabase = deps?.client ?? await createClient()
  const orgId = deps?.orgId ?? await getCurrentOrganizationId()

  if (!orgId) {
    return { caMois: 0, encaisseMois: 0, devisEnAttente: 0, facturesEnRetard: 0, urgentItems: [] }
  }
  const canViewChantierRisks = deps?.canViewChantierRisks
    ?? (await hasPermission('chantiers.expenses.view') && await hasPermission('chantiers.view'))

  const now = new Date()
  // Si month est fourni (YYYY-MM), utiliser ce mois ; sinon le mois courant.
  const selectedMonth = month && /^\d{4}-\d{2}$/.test(month)
    ? month
    : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  const { firstDay, nextMonthFirstDay } = monthDateRange(selectedMonth)
  const today = todayParis()
  const followUpCutoff = new Date(now.getTime() - FOLLOW_UP_DELAY_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const recentActivityCutoff = new Date(now.getTime() - RECENT_ACTIVITY_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const missingPointageStart = dateParis(now.getTime() - MISSING_POINTAGE_WINDOW_DAYS * 24 * 60 * 60 * 1000)
  const fetchTodayPointages = async () => {
    const rows: Array<{ id: string; chantier_planning_id: string | null; chantier_id: string; date: string; member_id: string | null; user_id: string | null }> = []
    for (let offset = 0; ; offset += POINTAGE_PAGE_SIZE) {
      const { data, error } = await supabase
        .from('chantier_pointages')
        .select('id, chantier_planning_id, chantier_id, date, member_id, user_id, chantier:chantiers!inner(organization_id)')
        .eq('chantier.organization_id', orgId)
        .eq('date', today)
        .order('id', { ascending: true })
        .range(offset, offset + POINTAGE_PAGE_SIZE - 1)
      if (error) {
        console.error('[getDashboardStats] today pointage lookup failed', { code: error.code })
        throw new Error('Impossible de charger les pointages du tableau de bord.')
      }
      const page = (data ?? []) as typeof rows
      rows.push(...page)
      if (page.length < POINTAGE_PAGE_SIZE) break
    }
    return rows
  }
  const fetchPastPointages = async () => {
    const rows: Array<{ id: string; chantier_id: string; date: string; member_id: string | null }> = []
    for (let offset = 0; ; offset += POINTAGE_PAGE_SIZE) {
      const { data, error } = await supabase
        .from('chantier_pointages')
        .select('id, chantier_id, date, member_id, chantier:chantiers!inner(organization_id)')
        .eq('chantier.organization_id', orgId)
        .gte('date', missingPointageStart)
        .lt('date', today)
        .order('id', { ascending: true })
        .range(offset, offset + POINTAGE_PAGE_SIZE - 1)
      if (error) {
        console.error('[getDashboardStats] past pointage lookup failed', { code: error.code })
        throw new Error('Impossible de charger les pointages du tableau de bord.')
      }
      const page = (data ?? []) as typeof rows
      rows.push(...page)
      if (page.length < POINTAGE_PAGE_SIZE) break
    }
    return rows
  }

  const [
    { data: monthInvoices },
    { data: overdueInvoices },
    { data: pendingQuotes },
    { data: pendingSchedules },
    { data: pendingBalances },
    { data: installmentsDue },
    { data: recentAutoSent },
    { data: recentAutoReminders },
    { data: recentRemindersSent },
    { data: dueTasks },
    { data: todayPlanningSlots },
    todayPointages,
    { data: pastPlanningSlots },
    pastPointages,
    { data: orgLabor },
    { data: activeChantiersForRisk },
    { data: recentCompletedTasks },
    { data: pendingRequests },
  ] = await Promise.all([
    // Factures du mois - filtre sur issue_date (date d'émission réelle, pas de création du brouillon)
    supabase
      .from('invoices')
      .select('issue_date, invoice_type, total_ttc, total_paid, status')
      .eq('organization_id', orgId)
      .gte('issue_date', firstDay)
      .lt('issue_date', nextMonthFirstDay)
      .in('status', ['sent', 'viewed', 'partial', 'paid', 'overdue']),

    // Factures à relancer : échéance dépassée, ou envoyées depuis 2 jours sans règlement.
    supabase
      .from('invoices')
      .select('id, number, title, status, total_ttc, total_paid, invoice_type, due_date, sent_at, client_id')
      .eq('organization_id', orgId)
      .eq('is_archived', false)
      .in('status', ['sent', 'viewed', 'partial', 'overdue'])
      .or(`due_date.lt.${today},sent_at.lt.${followUpCutoff}`)
      .order('due_date')
      .limit(10),

    // Devis envoyés sans réponse depuis 2 jours.
    supabase
      .from('quotes')
      .select('id, number, title, total_ttc, sent_at, client_id')
      .eq('organization_id', orgId)
      .eq('is_archived', false)
      .in('status', ['sent', 'viewed'])
      .order('sent_at')
      .limit(100),

    // Brouillons récurrents en attente de confirmation avant envoi
    supabase
      .from('invoice_schedules')
      .select(`
        id, scheduled_date, invoice_id,
        recurring_invoice:recurring_invoices!inner(
          organization_id, title,
          client:clients(company_name, contact_name, first_name, last_name, email)
        )
      `)
      .eq('recurring_invoices.organization_id', orgId)
      .eq('status', 'pending_confirmation')
      .order('scheduled_date')
      .limit(5),

    // Acomptes versés dont le solde restant arrive à échéance dans les 7 prochains jours (ou déjà dépassé)
    supabase
      .from('invoices')
      .select('id, number, title, total_ttc, invoice_type, balance_due_date, client_id')
      .eq('organization_id', orgId)
      .eq('invoice_type', 'acompte')
      .in('status', ['sent', 'paid'])
      .not('balance_due_date', 'is', null)
      .lte('balance_due_date', dateParis(now.getTime() + 7 * 24 * 60 * 60 * 1000))
      .order('balance_due_date')
      .limit(5),

    // Échéances de paiement (plusieurs fois) non soldées dans les 7 prochains jours ou en retard
    supabase
      .from('invoice_payment_schedule')
      .select(`
        id, label, due_date, amount, amount_type, percentage, paid_payment_id, invoice_id,
        payments:payments!payments_schedule_invoice_org_fkey(amount),
        invoice:invoices!inner(id, number, organization_id, status, invoice_type, client_id, total_ttc, total_paid)
      `)
      .eq('invoices.organization_id', orgId)
      .is('paid_payment_id', null)
      .lte('due_date', dateParis(now.getTime() + 7 * 24 * 60 * 60 * 1000))
      .in('invoices.status', ['sent', 'viewed', 'overdue', 'partial'])
      .order('due_date')
      .limit(5),

    // Factures récurrentes envoyées en auto dans les 7 derniers jours —
    // confirmed_by IS NULL distingue le cron (aucun utilisateur) d'une
    // confirmation manuelle via sendInvoice (confirmed_by = l'utilisateur).
    supabase
      .from('invoice_schedules')
      .select(`
        id, scheduled_date, amount_ht, confirmed_at,
        recurring_invoice:recurring_invoices(
          id, title,
          client:clients(company_name, contact_name, first_name, last_name, email)
        )
      `)
      .eq('organization_id', orgId)
      .eq('status', 'sent')
      .is('confirmed_by', null)
      .gte('confirmed_at', recentActivityCutoff)
      .order('confirmed_at', { ascending: false })
      .limit(5),

    // Relances automatiques (devis + factures) envoyées dans les 7 derniers jours
    supabase
      .from('reminders')
      .select(`
        id, sent_at, type, rank,
        invoice:invoices(id, title),
        quote:quotes(id, title),
        client:clients(company_name, contact_name, first_name, last_name, email)
      `)
      .eq('organization_id', orgId)
      .eq('is_auto', true)
      .gte('sent_at', recentActivityCutoff)
      .order('sent_at', { ascending: false })
      .limit(5),

    // Toutes les relances (manuelles + auto) envoyées dans les 48h — pour filtrer les factures/devis du dashboard
    supabase
      .from('reminders')
      .select('invoice_id, quote_id, sent_at')
      .eq('organization_id', orgId)
      .gte('sent_at', followUpCutoff),

    // Tâches arrivées à échéance
    supabase
      .from('chantier_taches')
      .select(`
        id, title, due_date,
        chantier:chantiers!inner(id, title, organization_id, is_archived, status)
      `)
      .eq('chantier.organization_id', orgId)
      .eq('chantier.is_archived', false)
      .not('chantier.status', 'in', '("termine","annule")')
      .not('status', 'eq', 'termine')
      .not('due_date', 'is', null)
      .lte('due_date', today)
      .order('due_date')
      .limit(5),

    // Créneaux chantier du jour
    supabase
      .from('chantier_plannings')
      .select(`
        id, chantier_id, planned_date, start_time, end_time, label, member_id, equipe_id, team_size,
        chantier:chantiers!inner(id, title, organization_id, is_archived, status)
      `)
      .eq('chantier.organization_id', orgId)
      .eq('chantier.is_archived', false)
      .not('chantier.status', 'in', '("termine","annule")')
      .eq('planned_date', today)
      .order('start_time', { ascending: true, nullsFirst: false })
      .limit(5),

    fetchTodayPointages(),
    // Créneaux passés sans pointage associé — même fenêtre de 7 jours que les
    // notifications (cloche), sinon le dashboard et la cloche racontent deux
    // histoires différentes sur les mêmes pointages manquants.
    supabase
      .from('chantier_plannings')
      .select(`
        id, chantier_id, planned_date, member_id, label,
        chantier:chantiers!inner(id, title, organization_id, is_archived, status)
      `)
      .eq('chantier.organization_id', orgId)
      .eq('chantier.is_archived', false)
      .not('chantier.status', 'in', '("termine","annule")')
      .gte('planned_date', dateParis(now.getTime() - MISSING_POINTAGE_WINDOW_DAYS * 24 * 60 * 60 * 1000))
      .lt('planned_date', today)
      .order('planned_date', { ascending: false })
      .limit(10),

    fetchPastPointages(),
    supabase
      .from('organizations')
      .select('default_labor_cost_per_hour, default_hourly_rate')
      .eq('id', orgId)
      .single(),

    supabase
      .from('chantiers')
      .select('id, title, budget_ht, quote_id, target_margin_pct')
      .eq('organization_id', orgId)
      .eq('is_archived', false)
      .in('status', ['planifie', 'en_cours'])
      .or('budget_ht.gt.0,quote_id.not.is.null')
      .limit(50),

    supabase
      .from('activity_log')
      .select('id, created_at, metadata')
      .eq('organization_id', orgId)
      .eq('action', 'chantier_task.completed')
      .gte('created_at', recentActivityCutoff)
      .order('created_at', { ascending: false })
      .limit(5),

    // Demandes de devis reçues via le formulaire public, pas encore traitées.
    // Une demande simplement lue reste affichée tant qu'elle n'est ni
    // convertie ni archivée (même règle que la cloche de notifications).
    supabase
      .from('quote_requests')
      .select('id, name, company_name, subject, created_at')
      .eq('organization_id', orgId)
      .in('status', ['new', 'read'])
      .order('created_at', { ascending: false })
      .limit(5),
  ])

  const installmentInvoiceIds = [...new Set(
    (installmentsDue ?? [])
      .map((item: any) => item.invoice?.invoice_type === 'avoir' ? null : item.invoice?.id)
      .filter((id: unknown): id is string => typeof id === 'string')
  )]
  const creditSourceInvoiceIds = [...new Set([
    ...(overdueInvoices ?? []).filter(inv => inv.invoice_type !== 'avoir').map(inv => inv.id),
    ...(pendingBalances ?? []).filter(inv => inv.invoice_type !== 'avoir').map(inv => inv.id),
    ...installmentInvoiceIds,
  ])]
  const creditedTtcByInvoice = creditSourceInvoiceIds.length > 0
    ? await getIssuedInvoiceCreditTotals(creditSourceInvoiceIds, { client: supabase, orgId })
    : new Map<string, number>()
  const payableOverdueInvoices = (overdueInvoices ?? []).filter(inv =>
    inv.invoice_type !== 'avoir'
    && invoiceOutstandingTtc(inv.total_ttc, inv.total_paid, creditedTtcByInvoice.get(inv.id)) > 0,
  )

  // Une absence déclarée couvre le créneau : rien à signaler pour ce membre
  // (même règle que la cloche de notifications).
  const { data: absenceRows } = await supabase
    .from('member_absences')
    .select('member_id, start_date, end_date')
    .eq('organization_id', orgId)
    .gte('end_date', dateParis(now.getTime() - MISSING_POINTAGE_WINDOW_DAYS * 24 * 60 * 60 * 1000))
  const isAbsentOn = (memberId: string | null, date: string) =>
    memberId != null && (absenceRows ?? []).some(a => a.member_id === memberId && a.start_date <= date && a.end_date >= date)

  // IDs des factures/devis déjà relancés dans les 48h — on les exclut des urgences
  const recentlyRemindedInvoiceIds = new Set(
    (recentRemindersSent ?? []).map(r => r.invoice_id).filter(Boolean)
  )
  const recentlyRemindedQuoteIds = new Set(
    (recentRemindersSent ?? []).map(r => r.quote_id).filter(Boolean)
  )

  // Charger les emails clients
  const clientIds = [
    ...new Set([
      ...(overdueInvoices ?? []).map(i => i.client_id).filter(Boolean),
      ...(pendingQuotes ?? []).map(q => q.client_id).filter(Boolean),
      ...(pendingBalances ?? []).map(i => i.client_id).filter(Boolean),
      ...(installmentsDue ?? []).map((s: any) => s.invoice?.client_id).filter(Boolean),
    ]),
  ] as string[]

  let clientMap: Record<string, { email: string | null; name: string | null }> = {}
  if (clientIds.length > 0) {
    const { data: clients } = await supabase
      .from('clients')
      .select('id, company_name, contact_name, first_name, last_name, email')
      .in('id', clientIds)
    clients?.forEach(c => {
      clientMap[c.id] = {
        email: c.email ?? null,
        name: formatClientName(c),
      }
    })
  }

  // Facturé TTC = somme des documents émis par date d’émission, avec les avoirs en négatif.
  // L'encaissement reste le montant réellement reçu, sans remboursement inféré.
  const monthBilling = aggregateBillingByMonth(
    [selectedMonth],
    (monthInvoices ?? []) as BillingInvoice[],
  )[0]
  const caMois = monthBilling.caMois
  const encaisseMois = monthBilling.encaisseMois

  const devisEnAttente = pendingQuotes?.length ?? 0

  const todayPointagePlanningIds = new Set(
    (todayPointages ?? [])
      .map((p: any) => p.chantier_planning_id)
      .filter(Boolean),
  )
  const todayPointageKeys = new Set(
    (todayPointages ?? [])
      .map((p: any) => `${p.chantier_id}:${p.date}:${p.member_id ?? p.user_id ?? '*'}`),
  )
  const filteredTodayPlanningSlots = (todayPlanningSlots ?? []).filter((slot: any) => {
    if (todayPointagePlanningIds.has(slot.id)) return false
    const directKey = `${slot.chantier_id}:${slot.planned_date}:${slot.member_id ?? '*'}`
    const genericKey = `${slot.chantier_id}:${slot.planned_date}:*`
    if (todayPointageKeys.has(directKey) || todayPointageKeys.has(genericKey)) return false
    return true
  })

  const staleQuotes = (pendingQuotes ?? [])
    .filter(q => q.sent_at && q.sent_at < followUpCutoff)
    .slice(0, 5)

  const riskChantierIds = (activeChantiersForRisk ?? []).map(c => c.id)
  let chantierRiskItems: UrgentItem[] = []
  if (canViewChantierRisks && riskChantierIds.length > 0) {
    const fallbackRate = orgLabor?.default_labor_cost_per_hour
      ?? (orgLabor?.default_hourly_rate ? orgLabor.default_hourly_rate * 0.5 : 0)
    const costs = await getChantierCostSummaries(createAdminClient(), orgId, activeChantiersForRisk ?? [], fallbackRate)
    chantierRiskItems = (activeChantiersForRisk ?? [])
      .filter(c => costs.get(c.id)?.margin?.atRisk)
      .slice(0, 5)
      .map(c => ({
        id: `chantier-risk-${c.id}`,
        type: 'chantier_profitability' as const,
        label: `Marge sur budget à surveiller - ${Math.round((costs.get(c.id)?.margin?.marginPct ?? 0) * 100)} % - cible ${c.target_margin_pct ?? 30} %`,
        title: c.title,
        amount: null,
        date: null,
        clientEmail: null,
        clientName: c.title,
        chantierId: c.id,
      }))
  }

  const remainingInvoiceReceivableCents = new Map<string, number>()
  const urgentItems: UrgentItem[] = [
    ...payableOverdueInvoices.filter(inv => !recentlyRemindedInvoiceIds.has(inv.id)).map(inv => {
      const isOverdue = inv.status === 'overdue' || Boolean(inv.due_date && inv.due_date < today)
      return {
        id: inv.id,
        type: isOverdue ? 'overdue_invoice' as const : 'invoice_to_follow_up' as const,
        label: isOverdue ? `Facture ${inv.number ?? '-'} en retard` : `Facture ${inv.number ?? '-'} à relancer`,
        title: inv.title,
        amount: invoiceOutstandingTtc(inv.total_ttc, inv.total_paid, creditedTtcByInvoice.get(inv.id)),
        date: isOverdue ? inv.due_date : inv.sent_at,
        clientEmail: inv.client_id ? (clientMap[inv.client_id]?.email ?? null) : null,
        clientName: inv.client_id ? (clientMap[inv.client_id]?.name ?? null) : null,
      }
    }),
    ...(pendingBalances ?? [])
      .filter(inv => inv.invoice_type !== 'avoir'
        && netBilledTtc(inv.total_ttc, creditedTtcByInvoice.get(inv.id)) > 0)
      .map(inv => ({
        id: `balance-${inv.id}`,
        type: 'balance_due' as const,
        label: `Solde à encaisser - ${inv.number ?? '-'}`,
        title: inv.title,
        amount: null,
        date: inv.balance_due_date,
        clientEmail: inv.client_id ? (clientMap[inv.client_id]?.email ?? null) : null,
        clientName: inv.client_id ? (clientMap[inv.client_id]?.name ?? null) : null,
        invoiceId: inv.id,
      })),
    ...(installmentsDue ?? []).flatMap((s: any) => {
      const inv = s.invoice
      const clientId = inv?.client_id ?? null
      if (!inv?.id || inv.invoice_type === 'avoir') return []
      const invoiceTtcCents = Math.round(Number(inv.total_ttc ?? 0) * 100)
      let invoiceOutstandingCents = remainingInvoiceReceivableCents.get(inv.id)
      if (invoiceOutstandingCents === undefined) {
        invoiceOutstandingCents = Math.round(
          invoiceOutstandingTtc(inv.total_ttc, inv.total_paid, creditedTtcByInvoice.get(inv.id)) * 100,
        )
      }
      if (invoiceTtcCents <= 0 || invoiceOutstandingCents <= 0) return []
      const scheduledCents = s.amount_type === 'percentage'
        ? Math.round(invoiceTtcCents * Number(s.percentage ?? 0) / 100)
        : Math.round(Number(s.amount ?? 0) * 100)
      const paidCents = (s.payments ?? []).reduce(
        (sum: number, payment: { amount: number | string }) => sum + Math.round(Number(payment.amount ?? 0) * 100),
        0,
      )
      const scheduleRemainingCents = Math.max(0, scheduledCents - paidCents)
      const remainingCents = Math.min(scheduleRemainingCents, invoiceOutstandingCents)
      remainingInvoiceReceivableCents.set(inv.id, invoiceOutstandingCents - remainingCents)
      if (remainingCents === 0) return []
      return [{
        id: `installment-${s.id}`,
        type: 'installment_due' as const,
        label: `${s.label} - ${inv?.number ?? '-'}`,
        amount: remainingCents / 100,
        date: s.due_date,
        clientEmail: clientId ? (clientMap[clientId]?.email ?? null) : null,
        clientName: clientId ? (clientMap[clientId]?.name ?? null) : null,
        invoiceId: inv?.id ?? null,
      }]
    }),
    ...staleQuotes.filter(q => !recentlyRemindedQuoteIds.has(q.id)).map(q => ({
      id: q.id,
      type: 'pending_quote' as const,
      label: `Devis ${q.number ?? '-'} sans réponse`,
      title: q.title,
      amount: q.total_ttc,
      date: q.sent_at,
      clientEmail: q.client_id ? (clientMap[q.client_id]?.email ?? null) : null,
      clientName: q.client_id ? (clientMap[q.client_id]?.name ?? null) : null,
    })),
    ...(pendingSchedules ?? []).map((s: any) => {
      const ri = s.recurring_invoice
      const client = ri?.client
      const cName = client?.company_name
        ?? [client?.first_name, client?.last_name].filter(Boolean).join(' ')
        ?? null
      return {
        id: s.id,
        type: 'pending_recurring' as const,
        label: ri?.title ?? 'Facture récurrente',
        subtype: 'recurring_invoice' as const,
        amount: null,
        date: s.scheduled_date,
        clientEmail: client?.email ?? null,
        invoiceId: s.invoice_id ?? null,
        recurringId: ri?.id ?? null,
        clientName: cName,
      }
    }),
    // Envois automatiques récents (7 derniers jours) - section "Confirmé automatiquement"
    ...(recentAutoSent ?? []).map((s: any) => {
      const ri = s.recurring_invoice
      const client = ri?.client
      const cName = client?.company_name
        ?? [client?.first_name, client?.last_name].filter(Boolean).join(' ')
        ?? null
      return {
        id: `autosent-${s.id}`,
        type: 'recently_sent' as const,
        label: ri?.title ?? 'Facture récurrente',
        subtype: 'recurring_invoice' as const,
        amount: s.amount_ht ?? null,
        date: s.confirmed_at ?? s.scheduled_date,
        clientEmail: client?.email ?? null,
        clientName: cName,
      }
    }),
    ...(recentAutoReminders ?? []).map((r: any) => {
      const isInvoice = r.type === 'payment_reminder' || r.type === 'overdue_notice'
      const doc = isInvoice ? r.invoice : r.quote
      const client = r.client
      const cName = client?.company_name
        ?? [client?.first_name, client?.last_name].filter(Boolean).join(' ')
        ?? null
      return {
        id: `autoremind-${r.id}`,
        type: 'recently_sent' as const,
        label: doc?.title ?? (isInvoice ? 'Facture' : 'Devis'),
        subtype: (isInvoice ? 'auto_reminder_invoice' : 'auto_reminder_quote') as 'auto_reminder_invoice' | 'auto_reminder_quote',
        amount: null,
        date: r.sent_at,
        clientEmail: client?.email ?? null,
        clientName: cName,
        rank: r.rank,
      }
    }),
    ...(recentCompletedTasks ?? []).map((log: any) => ({
      id: `task-completed-${log.id}`,
      type: 'task_completed' as const,
      label: `${log.metadata?.actor_name ?? 'Un membre'} a terminé : ${log.metadata?.task_title ?? 'Tâche'}`,
      title: log.metadata?.chantier_title ?? null,
      amount: null,
      date: log.created_at,
      clientEmail: null,
      clientName: log.metadata?.chantier_title ?? null,
      chantierId: log.metadata?.chantier_id ?? null,
    })),
    ...(dueTasks ?? []).map((t: any) => ({
      id: `task-${t.id}`,
      type: 'task_due' as const,
      label: `Tâche à faire - ${t.title}`,
      title: t.chantier?.title ?? null,
      amount: null,
      date: t.due_date,
      clientEmail: null,
      clientName: t.chantier?.title ?? null,
      chantierId: t.chantier?.id ?? null,
    })),
    ...filteredTodayPlanningSlots.map((slot: any) => ({
      id: `planning-${slot.id}`,
      type: 'planning_slot' as const,
      label: slot.start_time ? `${slot.label} - ${slot.start_time.slice(0, 5)}` : slot.label,
      title: slot.chantier?.title ?? null,
      amount: null,
      date: slot.planned_date,
      clientEmail: null,
      clientName: slot.chantier?.title ?? null,
      chantierId: slot.chantier?.id ?? null,
    })),
    ...(pastPlanningSlots ?? [])
      .filter((slot: any) => {
        const pointageKeys = new Set((pastPointages ?? []).map((p: any) => `${p.chantier_id}:${p.date}:${p.member_id ?? '*'}`))
        const pointageDayKeys = new Set((pastPointages ?? []).map((p: any) => `${p.chantier_id}:${p.date}`))
        const directKey = `${slot.chantier_id}:${slot.planned_date}:${slot.member_id ?? '*'}`
        const dayKey = `${slot.chantier_id}:${slot.planned_date}`
        if (isAbsentOn(slot.member_id ?? null, slot.planned_date)) return false
        return !pointageKeys.has(directKey) && !pointageDayKeys.has(dayKey)
      })
      .map((slot: any) => ({
        id: `missing-pointage-${slot.id}`,
        type: 'missing_pointage' as const,
        label: `Pointage à vérifier - ${slot.label}`,
        title: slot.chantier?.title ?? null,
        amount: null,
        date: slot.planned_date,
        clientEmail: null,
        clientName: slot.chantier?.title ?? null,
        chantierId: slot.chantier?.id ?? null,
      })),
    ...chantierRiskItems,
    ...(pendingRequests ?? []).map((r: any) => ({
      id: `request-${r.id}`,
      type: 'new_request' as const,
      label: r.subject?.trim() ? r.subject.trim() : 'Demande de devis',
      title: null,
      amount: null,
      date: r.created_at,
      clientEmail: null,
      clientName: r.company_name?.trim() || r.name,
      requestId: r.id,
    })),
  ]

  return {
    caMois,
    encaisseMois,
    devisEnAttente,
    facturesEnRetard: payableOverdueInvoices.filter(inv => inv.status === 'overdue' || (inv.due_date && inv.due_date < today)).length,
    urgentItems,
  }
}

export async function getDashboardSetupReadiness(deps?: QueryDeps): Promise<DashboardSetupReadiness | null> {
  const supabase = deps?.client ?? await createClient()
  const orgId = deps?.orgId ?? await getCurrentOrganizationId()
  if (!orgId) return null

  const [
    { data: org, error: orgError },
    { count: clientsCount },
    { count: quotesCount },
    { count: prestationCount },
    { count: materialsCount },
    { count: laborCount },
    { count: teamCount },
  ] = await Promise.all([
    supabase
      .from('organizations')
      .select(`
        name, email, business_activity_id, address_line1, postal_code, city,
        siret, vat_number, is_vat_subject, iban, payment_terms_days, forme_juridique,
        decennale_enabled, decennale_assureur, decennale_police, decennale_couverture,
        signatory_name, signatory_role, signature_image, public_form_enabled,
        setup_checklist_dismissed
      `)
      .eq('id', orgId)
      .single(),
    supabase
      .from('clients')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .eq('is_archived', false),
    supabase
      .from('quotes')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .eq('is_archived', false),
    supabase
      .from('prestation_types')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .eq('is_active', true),
    supabase
      .from('materials')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .eq('is_active', true),
    supabase
      .from('labor_rates')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .eq('is_active', true),
    supabase
      .from('memberships')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .eq('is_active', true),
  ])

  if (orgError || !org) {
    console.error('[getDashboardSetupReadiness]', orgError)
    return null
  }

  const catalogItems = (prestationCount ?? 0) + (materialsCount ?? 0) + (laborCount ?? 0)
  const isVatSubject = org.is_vat_subject !== false
  const identityReady = Boolean(
    org.name?.trim() && org.address_line1?.trim() && /^\d{5}$/.test(org.postal_code ?? '') &&
    org.city?.trim() && org.siret?.trim() && !normalizeSiret(org.siret).error &&
    (!isVatSubject || (org.vat_number?.trim() && !normalizeFrenchVatNumber(org.vat_number).error))
  )
  const legalReady = Boolean(org.forme_juridique?.trim() && (!org.decennale_enabled ||
    (org.decennale_assureur?.trim() && org.decennale_police?.trim() && org.decennale_couverture?.trim())))
  const bankReady = !normalizeIban(org.iban).error

  return {
    dismissed: org.setup_checklist_dismissed === true,
    organizationName: org.name ?? null,
    businessActivityId: org.business_activity_id ?? null,
    companyIdentityReady: Boolean(org.name?.trim() && org.email && org.business_activity_id),
    documentDetailsReady: identityReady && legalReady && bankReady,
    documentSettingsTab: !identityReady ? 'entreprise' : !legalReady ? 'legal' : 'paiement',
    paymentReady: bankReady && org.payment_terms_days !== null,
    signatureReady: Boolean(org.signatory_name && org.signatory_role && org.signature_image),
    catalogReady: catalogItems > 0,
    firstClientReady: (clientsCount ?? 0) > 0,
    firstQuoteReady: (quotesCount ?? 0) > 0,
    teamReady: (teamCount ?? 0) > 1,
    publicFormReady: org.public_form_enabled === true,
    counts: {
      clients: clientsCount ?? 0,
      quotes: quotesCount ?? 0,
      catalogItems,
      teamMembers: teamCount ?? 0,
    },
  }
}

export async function getPrevMonthKPIs(month?: string, deps?: QueryDeps): Promise<Pick<DashboardStats, 'caMois' | 'encaisseMois'>> {
  const supabase = deps?.client ?? await createClient()
  const orgId = deps?.orgId ?? await getCurrentOrganizationId()

  if (!orgId) return { caMois: 0, encaisseMois: 0 }

  const now = new Date()
  const selectedMonth = month && /^\d{4}-\d{2}$/.test(month)
    ? month
    : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  const { firstDay, nextMonthFirstDay } = monthDateRange(selectedMonth)

  const { data: monthInvoices } = await supabase
    .from('invoices')
    .select('issue_date, invoice_type, total_ttc, total_paid, status')
    .eq('organization_id', orgId)
    .gte('issue_date', firstDay)
    .lt('issue_date', nextMonthFirstDay)
    .in('status', ['sent', 'viewed', 'partial', 'paid', 'overdue'])

  const billing = aggregateBillingByMonth(
    [selectedMonth],
    (monthInvoices ?? []) as BillingInvoice[],
  )[0]
  return { caMois: billing.caMois, encaisseMois: billing.encaisseMois }
}


// ─── Tendance de facturation ─────────────────────────────────────────────────

export type MonthBilling = { month: string; caMois: number; encaisseMois: number }

/** Les `count` mois se terminant par `month` (AAAA-MM), du plus ancien au plus récent. */
export function monthsEndingAt(month: string, count: number): string[] {
  const [year, mon] = month.split('-').map(Number)
  return Array.from({ length: count }, (_, i) => {
    const index = year * 12 + (mon - 1) - (count - 1 - i)
    const y = Math.floor(index / 12)
    return `${y}-${String((index % 12) + 1).padStart(2, '0')}`
  })
}

type BillingInvoice = {
  issue_date: string | null
  invoice_type?: string | null
  total_ttc: number | null
  total_paid: number | null
  status: string
}

/** Facturé TTC = factures moins avoirs émis sur le mois d’émission ; encaissé sans remboursement inféré. */
export function aggregateBillingByMonth(months: string[], invoices: BillingInvoice[]): MonthBilling[] {
  const byMonth = new Map(months.map(m => [m, { month: m, caMois: 0, encaisseMois: 0 }]))
  for (const inv of invoices) {
    const bucket = inv.issue_date ? byMonth.get(inv.issue_date.slice(0, 7)) : undefined
    if (!bucket) continue
    const totalCents = Math.round((inv.total_ttc ?? 0) * 100)
    bucket.caMois += inv.invoice_type === 'avoir' ? -Math.abs(totalCents) : totalCents
    if (inv.invoice_type !== 'avoir' && (inv.status === 'paid' || inv.status === 'partial')) {
      bucket.encaisseMois += Math.round((inv.total_paid ?? 0) * 100)
    }
  }
  for (const bucket of byMonth.values()) {
    bucket.caMois /= 100
    bucket.encaisseMois /= 100
  }
  return months.map(m => byMonth.get(m)!)
}

export async function getBillingTrend(month: string, count = 6, deps?: QueryDeps): Promise<MonthBilling[]> {
  const supabase = deps?.client ?? await createClient()
  const orgId = deps?.orgId ?? await getCurrentOrganizationId()
  const months = monthsEndingAt(month, count)
  if (!orgId) return months.map(m => ({ month: m, caMois: 0, encaisseMois: 0 }))

  const firstRange = monthDateRange(months[0])
  const lastRange = monthDateRange(months[months.length - 1])
  const { data } = await supabase
    .from('invoices')
    .select('issue_date, invoice_type, total_ttc, total_paid, status')
    .eq('organization_id', orgId)
    .gte('issue_date', firstRange.firstDay)
    .lt('issue_date', lastRange.nextMonthFirstDay)
    .in('status', ['sent', 'viewed', 'partial', 'paid', 'overdue'])

  return aggregateBillingByMonth(months, (data ?? []) as BillingInvoice[])
}
