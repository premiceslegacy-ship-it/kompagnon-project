import type { ChantierExpenseCategory } from '@/lib/chantier-expense-categories'
import { getCachedUser } from './session-cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { getCurrentOrganizationId } from './clients'
import { canManageLaborRates, hasPermission } from './membership'
import { getChantierContractBudget, type ChantierContractBudget } from './chantier-contract-budget'
import {
  centsToMoney,
  isReceivedInvoiceSourcePath,
  verifiedReceivedInvoiceProviderUrl,
} from '@/lib/received-invoice-allocations'
import { selectIssuedProfitabilityInvoices, signedProfitabilityInvoiceHt, sumSupplierCostsByCategory } from '@/lib/chantier-profitability-model'
import { fetchReceivedInvoiceCostRows, type ReceivedInvoiceCostRow } from './received-invoice-costs'

const COST_PAGE_SIZE = 500
const UUID_FILTER_BATCH_SIZE = 100

export type ChantierExpense = {
  id: string
  chantier_id: string
  category: ChantierExpenseCategory
  label: string
  amount_ht: number
  vat_rate: number
  expense_date: string
  supplier_name: string | null
  received_invoice_id: string | null
  receipt_storage_path: string | null
  notes: string | null
  created_by: string | null
  created_by_name?: string | null
  created_at: string
}

export type SupplierInvoiceCost = {
  invoiceId: string
  invoiceNumber: string
  supplierName: string
  label: string
  amountHt: number
  category: ChantierExpenseCategory
  vatRate: number | null
  invoiceDate: string
  sourceExists: boolean | null
  sourceAvailable: boolean
}

type PointageCostRow = {
  id: string
  user_id: string | null
  member_id: string | null
  date: string
  hours: number | null
  rate_snapshot: number | null
}
type ProfitabilityInvoiceRow = {
  id: string
  total_ht: number | null
  total_ttc: number | null
  total_paid: number | null
  invoice_type: string | null
  is_credit_note: boolean | null
  status: string
  issue_date: string | null
}

export type LaborByMemberEntry = {
  user_id: string | null
  member_id: string | null   // pour les membres fantômes (sans compte auth)
  membership_id: string
  full_name: string | null
  hours: number
  ratePerHour: number | null
  cost: number
  rateEdit: {
    membershipRatePerHour: number | null
    teamRatePerHour: number | null
    organizationRatePerHour: number | null
  } | null
}

export type ChantierProfitabilityPeriod = {
  period: string
  label: string
  revenueHt: number
  collectedRevenueHt: number
  expensesHt: number
  laborCost: number
  costTotal: number
  marginEur: number
  marginPct: number
  hoursLogged: number
}

export type ChantierProfitability = {
  budgetHt: number
  budgetCostMaterial: number  // coût d'achat budgété (unit_cost_ht × qty) lignes material du devis
  budgetCostLabor: number     // coût interne budgété (unit_cost_ht × qty) lignes labor du devis
  budgetCostTotal: number     // tous les coûts budgétés du devis avec unit_cost_ht
  revenueHt: number           // factures émises liées au devis
  collectedRevenueHt: number  // part HT encaissée des factures liées
  costMaterial: number        // dépenses catégorie materiel
  costLabor: number           // somme des coûts par membre
  costSubcontract: number     // sous_traitance
  costOther: number           // location + transport + autre
  costTotal: number
  marginEur: number           // revenueHt - costTotal
  marginPct: number           // marginEur / revenueHt (0 si facturé = 0)
  hoursLogged: number
  expenses: ChantierExpense[]
  laborByMember: LaborByMemberEntry[]
  periods: ChantierProfitabilityPeriod[]
  ownExpensesOnly?: boolean   // vrai si l'utilisateur ne voit que ses propres dépenses
  budgetIsContract?: boolean
  budgetAmendmentCount?: number
  budgetAmendmentsHt?: number
  supplierInvoiceCosts?: SupplierInvoiceCost[]
  budgetQuoteIds?: string[]
}

function monthKey(date: string | null | undefined) {
  return date ? date.slice(0, 7) : null
}

function monthLabel(key: string) {
  const [year, month] = key.split('-').map(Number)
  return new Date(year, month - 1, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' })
}

function paidHt(inv: {
  status: string
  total_ht: number | null
  total_ttc: number | null
  total_paid: number | null
  invoice_type: string | null
  is_credit_note?: boolean | null
}) {
  if (inv.invoice_type === 'avoir' || inv.is_credit_note) return 0
  const totalHt = inv.total_ht ?? 0
  const totalTtc = inv.total_ttc ?? 0
  if (inv.status === 'paid') return totalHt
  if (inv.status === 'partial' && totalTtc > 0) return ((inv.total_paid ?? 0) / totalTtc) * totalHt
  return 0
}

export async function getChantierProfitability(chantierId: string): Promise<ChantierProfitability | null> {
  const [canView, canCreate, canViewReceivedInvoices, canEditLaborRates] = await Promise.all([
    hasPermission('chantiers.expenses.view'),
    hasPermission('chantiers.expenses.create'),
    hasPermission('received_invoices.view'),
    canManageLaborRates(),
  ])
  if (!canView && !canCreate) return null

  const supabase = await createClient()
  const orgId = await getCurrentOrganizationId()
  if (!orgId) return null

  // Si l'utilisateur peut créer des dépenses mais pas les voir toutes, on filtre sur ses propres dépenses
  const user = await getCachedUser()
  const ownExpensesOnly = !canView && canCreate

  // 1. Budget + devis lié
  const { data: chantier } = await supabase
    .from('chantiers')
    .select('budget_ht, quote_id, organization_id')
    .eq('id', chantierId)
    .eq('organization_id', orgId)
    .single()

  if (!chantier) return null
  const budgetClient = canView ? createAdminClient() : supabase
  let contractBudget: ChantierContractBudget
  try {
    contractBudget = await getChantierContractBudget(budgetClient, orgId, chantier)
  } catch (error) {
    console.error('[getChantierProfitability] contract budget unavailable', error)
    return null
  }


  // 2. Budgets de coûts réels depuis les lignes du devis (unit_cost_ht × quantity)
  let budgetCostMaterial = 0
  let budgetCostLabor = 0
  let budgetCostOther = 0
  if (contractBudget.quoteIds.length > 0) {
    for (let idsOffset = 0; idsOffset < contractBudget.quoteIds.length; idsOffset += UUID_FILTER_BATCH_SIZE) {
      const quoteIds = contractBudget.quoteIds.slice(idsOffset, idsOffset + UUID_FILTER_BATCH_SIZE)
      for (let offset = 0; ; offset += COST_PAGE_SIZE) {
        const { data, error } = await budgetClient
          .from('quote_items')
          .select('id, type, quantity, unit_cost_ht')
          .in('quote_id', quoteIds)
          .not('unit_cost_ht', 'is', null)
          .order('id', { ascending: true })
          .range(offset, offset + COST_PAGE_SIZE - 1)
        if (error) {
          console.error('[getChantierProfitability] quote item lookup failed', { code: error.code })
          return null
        }
        const page = (data ?? []) as Array<{ id: string; type: string; quantity: number; unit_cost_ht: number }>
        for (const item of page) {
          const cost = item.unit_cost_ht * item.quantity
          if (item.type === 'material') budgetCostMaterial += cost
          else if (item.type === 'labor') budgetCostLabor += cost
          else budgetCostOther += cost
        }
        if (page.length < COST_PAGE_SIZE) break
      }
    }
  }
  const budgetCostTotal = budgetCostMaterial + budgetCostLabor + budgetCostOther

  // 3. Taux horaire org (fallback si membre sans taux défini)
  const { data: org } = await supabase
    .from('organizations')
    .select('default_labor_cost_per_hour, default_hourly_rate')
    .eq('id', orgId)
    .single()

  const orgFallback: number | null = org?.default_labor_cost_per_hour
    ?? (org?.default_hourly_rate ? org.default_hourly_rate * 0.5 : null)

  // Read every pointage page in stable primary-key order before aggregating hours/costs.
  const pointages: PointageCostRow[] = []
  for (let offset = 0; ; offset += COST_PAGE_SIZE) {
    const { data, error } = await supabase
      .from('chantier_pointages')
      .select('id, user_id, member_id, date, hours, rate_snapshot')
      .eq('chantier_id', chantierId)
      .order('id', { ascending: true })
      .range(offset, offset + COST_PAGE_SIZE - 1)
    if (error) {
      console.error('[getChantierProfitability] pointage lookup failed', { code: error.code })
      return null
    }
    const page = (data ?? []) as PointageCostRow[]
    pointages.push(...page)
    if (page.length < COST_PAGE_SIZE) break
  }
  // Agréger heures et coût par user_id / member_id
  // rate_snapshot prioritaire — fallback dynamique pour les anciens pointages
  const hoursByUser: Record<string, number> = {}
  const costByUser: Record<string, number> = {}
  const hoursByMember: Record<string, number> = {}
  const costByMember: Record<string, number> = {}

  // Identifiants sans snapshot (besoin du taux dynamique)
  const userIdsNoSnapshot = new Set<string>()
  const memberIdsNoSnapshot = new Set<string>()

  for (const p of pointages ?? []) {
    const hrs = p.hours ?? 0
    if (p.user_id) {
      hoursByUser[p.user_id] = (hoursByUser[p.user_id] ?? 0) + hrs
      if (p.rate_snapshot != null) {
        costByUser[p.user_id] = (costByUser[p.user_id] ?? 0) + hrs * p.rate_snapshot
      } else {
        userIdsNoSnapshot.add(p.user_id)
      }
    } else if (p.member_id) {
      hoursByMember[p.member_id] = (hoursByMember[p.member_id] ?? 0) + hrs
      if (p.rate_snapshot != null) {
        costByMember[p.member_id] = (costByMember[p.member_id] ?? 0) + hrs * p.rate_snapshot
      } else {
        memberIdsNoSnapshot.add(p.member_id)
      }
    }
  }
  const userIds   = Object.keys(hoursByUser)
  const memberIds = Object.keys(hoursByMember)

  // Fetch taux membership + noms pour les users auth
  // + taux horaire des membres d'équipe assignés à ce chantier (profile_id → taux_horaire)
  // + noms + taux des membres fantômes
  const [membershipsRes, profilesRes, equipesMembresRes, fantomeMembresRes] = await Promise.all([
    userIds.length > 0
      ? supabase.from('memberships')
          .select('id, user_id, labor_cost_per_hour')
          .eq('organization_id', orgId)
          .in('user_id', userIds)
      : Promise.resolve({ data: [] as Array<{ id: string; user_id: string; labor_cost_per_hour: number | null }> }),
    userIds.length > 0
      ? supabase.from('profiles')
          .select('id, full_name')
          .in('id', userIds)
      : Promise.resolve({ data: [] as Array<{ id: string; full_name: string | null }> }),
    supabase
      .from('chantier_equipe_chantiers')
      .select('equipe:chantier_equipes(membres:chantier_equipe_membres(profile_id, taux_horaire))')
      .eq('chantier_id', chantierId),
    memberIds.length > 0
      ? supabase.from('chantier_equipe_membres')
          .select('id, prenom, name, taux_horaire, profile_id')
          .in('id', memberIds)
      : Promise.resolve({ data: [] as Array<{ id: string; prenom: string | null; name: string; taux_horaire: number | null; profile_id: string | null }> }),
  ])

  // Taux horaire par user_id depuis les membres d'équipe du chantier (profile_id → taux_horaire)
  const equipeTauxByUserId: Record<string, number> = {}
  for (const row of (equipesMembresRes.data ?? []) as any[]) {
    for (const m of (row.equipe?.membres ?? [])) {
      if (m.profile_id && m.taux_horaire != null) {
        equipeTauxByUserId[m.profile_id] = m.taux_horaire
      }
    }
  }

  const memberRateMap: Record<string, { membership_id: string; rate: number | null }> = {}
  for (const m of (membershipsRes.data ?? []) as Array<{ id: string; user_id: string; labor_cost_per_hour: number | null }>) {
    memberRateMap[m.user_id] = { membership_id: m.id, rate: m.labor_cost_per_hour ?? null }
  }
  const nameMap: Record<string, string | null> = {}
  for (const p of (profilesRes.data ?? []) as Array<{ id: string; full_name: string | null }>) {
    nameMap[p.id] = p.full_name ?? null
  }

  // Entrées pour les users auth
  // rate_snapshot couvre les pointages récents ; fallback dynamique pour les anciens
  const laborByMember: LaborByMemberEntry[] = Object.entries(hoursByUser).map(([uid, hrs]) => {
    const memberInfo = memberRateMap[uid]
    const dynamicRate: number | null = equipeTauxByUserId[uid] ?? memberInfo?.rate ?? orgFallback
    // Coût = snapshot accumulé + heures sans snapshot × taux dynamique actuel
    const costFromSnapshot = costByUser[uid] ?? 0
    const hrsNoSnapshot = userIdsNoSnapshot.has(uid)
      ? (pointages ?? []).filter(p => p.user_id === uid && p.rate_snapshot == null).reduce((s, p) => s + (p.hours ?? 0), 0)
      : 0
    const cost = costFromSnapshot + (dynamicRate != null ? hrsNoSnapshot * dynamicRate : 0)
    return {
      user_id: uid,
      member_id: null,
      membership_id: memberInfo?.membership_id ?? '',
      full_name: nameMap[uid] ?? null,
      hours: hrs,
      ratePerHour: dynamicRate,
      rateEdit: canEditLaborRates && memberInfo ? {
        membershipRatePerHour: memberInfo.rate,
        teamRatePerHour: equipeTauxByUserId[uid] ?? null,
        organizationRatePerHour: orgFallback,
      } : null,
      cost,
    }
  })

  // Entrées pour les membres fantômes
  // Si un membre fantôme a un profile_id lié à un user déjà présent, on fusionne pour éviter le doublon
  for (const fm of (fantomeMembresRes.data ?? []) as Array<{ id: string; prenom: string | null; name: string; taux_horaire: number | null; profile_id: string | null }>) {
    const hrs = hoursByMember[fm.id]
    if (!hrs) continue
    const dynamicRate: number | null = fm.taux_horaire ?? orgFallback
    const costFromSnapshot = costByMember[fm.id] ?? 0
    const hrsNoSnapshot = memberIdsNoSnapshot.has(fm.id)
      ? (pointages ?? []).filter(p => p.member_id === fm.id && p.rate_snapshot == null).reduce((s, p) => s + (p.hours ?? 0), 0)
      : 0
    const cost = costFromSnapshot + (dynamicRate != null ? hrsNoSnapshot * dynamicRate : 0)

    // Fusion avec la ligne user_id existante si ce membre fantôme est lié au même profil
    if (fm.profile_id) {
      const existing = laborByMember.find(e => e.user_id === fm.profile_id)
      if (existing) {
        existing.hours += hrs
        existing.cost += cost
        continue
      }
    }

    laborByMember.push({
      user_id: fm.profile_id ?? null,
      member_id: fm.id,
      membership_id: '',
      full_name: fm.profile_id ? (nameMap[fm.profile_id] ?? `${fm.prenom ?? ''} ${fm.name}`.trim()) : `${fm.prenom ?? ''} ${fm.name}`.trim(),
      hours: hrs,
      ratePerHour: dynamicRate,
      rateEdit: null,
      cost,
    })
  }

  const hoursLogged = laborByMember.reduce((s, e) => s + e.hours, 0)
  const costLabor   = laborByMember.reduce((s, e) => s + e.cost, 0)

  // Read every expense page in a stable date/id order; otherwise a large chantier
  // would silently stop at PostgREST's default row limit.
  const expenses: ChantierExpense[] = []
  for (let offset = 0; ; offset += COST_PAGE_SIZE) {
    let expensesQuery = supabase
      .from('chantier_expenses')
      .select('*')
      .eq('chantier_id', chantierId)
      .order('expense_date', { ascending: false })
      .order('id', { ascending: true })
      .range(offset, offset + COST_PAGE_SIZE - 1)
    if (ownExpensesOnly && user?.id) expensesQuery = expensesQuery.eq('created_by', user.id)
    const { data, error } = await expensesQuery
    if (error) {
      console.error('[getChantierProfitability] expense lookup failed', { code: error.code })
      return null
    }
    const page = (data ?? []) as ChantierExpense[]
    expenses.push(...page)
    if (page.length < COST_PAGE_SIZE) break
  }

  let receivedInvoiceCostRows: ReceivedInvoiceCostRow[] = []
  if (!ownExpensesOnly) {
    try {
      receivedInvoiceCostRows = await fetchReceivedInvoiceCostRows(supabase, [chantierId], orgId)
    } catch (error) {
      console.error('[getChantierProfitability] received invoice cost lookup failed', error)
      return null
    }
  }
  const invoiceSourceById = new Map<string, boolean>()
  const invoiceSourceExistsById = new Map<string, boolean | null>()
  const sourceInvoiceIds = [...new Set(receivedInvoiceCostRows
    .filter((row) => row.include_cost)
    .map((row) => row.invoice_id))]
  if (sourceInvoiceIds.length > 0) {
    const admin = createAdminClient()
    const sourceById = new Map<string, { id: string; original_source_storage_path: string | null; facturx_url: string | null }>()
    for (let offset = 0; offset < sourceInvoiceIds.length; offset += 500) {
      const batch = sourceInvoiceIds.slice(offset, offset + 500)
      const { data: sourceRows, error: sourceError } = await admin
        .from('received_invoices')
        .select('id, original_source_storage_path, facturx_url')
        .eq('organization_id', orgId)
        .in('id', batch)
      if (sourceError) {
        console.error('[getChantierProfitability] received invoice source lookup failed', { code: sourceError.code })
        continue
      }
      for (const source of (sourceRows ?? []) as Array<{ id: string; original_source_storage_path: string | null; facturx_url: string | null }>) {
        sourceById.set(source.id, source)
      }
    }
    const providerEndpoint = process.env.SUPER_PDP_API_ENDPOINT?.trim() ?? ''
    for (const invoiceId of sourceInvoiceIds) {
      const source = sourceById.get(invoiceId)
      if (!source) {
        invoiceSourceExistsById.set(invoiceId, null)
        continue
      }
      const storagePath = source.original_source_storage_path
      const hasStoragePath = typeof storagePath === 'string'
      const providerUrlPresent = typeof source.facturx_url === 'string' && source.facturx_url.trim().length > 0
      const storageAvailable = hasStoragePath
        && isReceivedInvoiceSourcePath(storagePath, orgId, invoiceId)
      const providerAvailable = !hasStoragePath
        && verifiedReceivedInvoiceProviderUrl(source.facturx_url, providerEndpoint) !== null
      const available = storageAvailable || providerAvailable
      invoiceSourceExistsById.set(invoiceId, available ? true : hasStoragePath || providerUrlPresent ? null : false)
      invoiceSourceById.set(invoiceId, canViewReceivedInvoices && available)
    }
  }
  const linkedInvoiceIds = new Set(
    receivedInvoiceCostRows.filter((row) => row.exclude_expenses).map((row) => row.invoice_id),
  )
  const expenseRows = (expenses ?? []) as ChantierExpense[]
  const visibleExpenses = expenseRows.filter((expense) =>
    ownExpensesOnly || !expense.received_invoice_id || !linkedInvoiceIds.has(expense.received_invoice_id),
  )

  // Résoudre les noms des créateurs de dépenses
  const creatorIds = [...new Set(visibleExpenses.map((expense) => expense.created_by).filter((id): id is string => id !== null))]
  const creatorNameMap: Record<string, string | null> = {}
  if (creatorIds.length > 0) {
    const { data: profiles } = await supabase
      .from('profiles')
      .select('id, full_name')
      .in('id', creatorIds)
    for (const profile of (profiles ?? []) as Array<{ id: string; full_name: string | null }>) {
      creatorNameMap[profile.id] = profile.full_name
    }
  }

  const expenseList: ChantierExpense[] = visibleExpenses.map((expense) => ({
    id: expense.id,
    chantier_id: expense.chantier_id,
    category: expense.category,
    label: expense.label,
    amount_ht: expense.amount_ht,
    vat_rate: expense.vat_rate,
    expense_date: expense.expense_date,
    supplier_name: expense.supplier_name,
    received_invoice_id: expense.received_invoice_id,
    receipt_storage_path: expense.receipt_storage_path,
    notes: expense.notes,
    created_by: expense.created_by,
    created_by_name: expense.created_by ? (creatorNameMap[expense.created_by] ?? null) : null,
    created_at: expense.created_at,
  }))

  const supplierInvoiceCosts: SupplierInvoiceCost[] = receivedInvoiceCostRows
    .filter((row) => row.include_cost && row.chantier_id === chantierId && Number(row.amount_ht_cents) > 0)
    .map((row) => ({
      invoiceId: row.invoice_id,
      invoiceNumber: row.invoice_number,
      supplierName: row.supplier_name,
      label: row.label ?? 'Facture non ventilée',
      amountHt: centsToMoney(Number(row.amount_ht_cents)),
      category: row.category as ChantierExpenseCategory,
      vatRate: row.vat_rate === null ? null : Number(row.vat_rate),
      sourceExists: invoiceSourceExistsById.get(row.invoice_id) ?? null,
      invoiceDate: row.invoice_date,
      sourceAvailable: invoiceSourceById.get(row.invoice_id) ?? false,
    }))

  const supplierCostsByCategory = sumSupplierCostsByCategory(supplierInvoiceCosts)
  const costMaterial = expenseList.filter((expense) => expense.category === 'materiel').reduce((sum, expense) => sum + expense.amount_ht, supplierCostsByCategory.materiel)
  const costSubcontract = expenseList.filter((expense) => expense.category === 'sous_traitance').reduce((sum, expense) => sum + expense.amount_ht, supplierCostsByCategory.sous_traitance)
  const costOther = expenseList.filter((expense) => ['location', 'transport', 'autre'].includes(expense.category)).reduce((sum, expense) => sum + expense.amount_ht, supplierCostsByCategory.location + supplierCostsByCategory.transport + supplierCostsByCategory.autre)

  // 5. CA réellement facturé : factures émises du chantier/de ses devis contractuels.
  let revenueHt = 0
  let collectedRevenueHt = 0
  let revenueInvoices: ProfitabilityInvoiceRow[] = []
  {
    const invoiceById = new Map<string, ProfitabilityInvoiceRow>()
    const rememberInvoices = (rows: ProfitabilityInvoiceRow[]) => {
      for (const invoice of rows) {
        if (!invoiceById.has(invoice.id)) invoiceById.set(invoice.id, invoice)
      }
    }

    // Load direct chantier invoices and every contracted quote's invoices independently,
    // then deduplicate by invoice identity because a row may satisfy both relations.
    for (let offset = 0; ; offset += COST_PAGE_SIZE) {
      const { data, error } = await supabase
        .from('invoices')
        .select('id, total_ht, total_ttc, total_paid, invoice_type, is_credit_note, status, issue_date')
        .eq('organization_id', orgId)
        .eq('chantier_id', chantierId)
        .in('status', ['sent', 'viewed', 'partial', 'paid', 'overdue'])
        .order('id', { ascending: true })
        .range(offset, offset + COST_PAGE_SIZE - 1)
      if (error) {
        console.error('[getChantierProfitability] chantier invoice lookup failed', { code: error.code })
        return null
      }
      const page = (data ?? []) as ProfitabilityInvoiceRow[]
      rememberInvoices(page)
      if (page.length < COST_PAGE_SIZE) break
    }

    for (let idsOffset = 0; idsOffset < contractBudget.quoteIds.length; idsOffset += UUID_FILTER_BATCH_SIZE) {
      const quoteIds = contractBudget.quoteIds.slice(idsOffset, idsOffset + UUID_FILTER_BATCH_SIZE)
      for (let offset = 0; ; offset += COST_PAGE_SIZE) {
        const { data, error } = await supabase
          .from('invoices')
          .select('id, total_ht, total_ttc, total_paid, invoice_type, is_credit_note, status, issue_date')
          .eq('organization_id', orgId)
          .in('quote_id', quoteIds)
          .in('status', ['sent', 'viewed', 'partial', 'paid', 'overdue'])
          .order('id', { ascending: true })
          .range(offset, offset + COST_PAGE_SIZE - 1)
        if (error) {
          console.error('[getChantierProfitability] quote invoice lookup failed', { code: error.code })
          return null
        }
        const page = (data ?? []) as ProfitabilityInvoiceRow[]
        rememberInvoices(page)
        if (page.length < COST_PAGE_SIZE) break
      }
    }

    // Drafts and cancelled documents are not billed revenue; issued credit notes
    // remain so their signed amounts can reduce revenue.
    revenueInvoices = selectIssuedProfitabilityInvoices([...invoiceById.values()])
    revenueHt = revenueInvoices.reduce((sum, invoice) => sum + signedProfitabilityInvoiceHt(invoice), 0)
    collectedRevenueHt = revenueInvoices.reduce((sum, invoice) => {
      const totalHt = invoice.total_ht ?? 0
      const totalTtc = invoice.total_ttc ?? 0
      if (invoice.invoice_type === 'avoir' || invoice.is_credit_note) return sum
      if (invoice.status === 'paid') return sum + totalHt
      if (invoice.status === 'partial' && totalTtc > 0) return sum + ((invoice.total_paid ?? 0) / totalTtc) * totalHt
      return sum
    }, 0)
  }

  // En mode "propres dépenses uniquement", on ne calcule pas les agrégats financiers globaux
  if (ownExpensesOnly) {
    return {
      budgetHt: 0,
      budgetCostMaterial: 0,
      budgetCostLabor: 0,
      budgetCostTotal: 0,
      revenueHt: 0,
      collectedRevenueHt: 0,
      costMaterial: 0,
      costLabor: 0,
      costSubcontract: 0,
      costOther: 0,
      costTotal: 0,
      marginEur: 0,
      marginPct: 0,
      hoursLogged,
      expenses: expenseList,
      laborByMember: [],
      periods: [],
      ownExpensesOnly: true,
      budgetIsContract: false,
      budgetAmendmentCount: 0,
      budgetAmendmentsHt: 0,
      supplierInvoiceCosts: [],
      budgetQuoteIds: [],
    }
  }

  const costTotal = costMaterial + costLabor + costSubcontract + costOther
  const marginEur = revenueHt - costTotal
  const marginPct = revenueHt > 0 ? marginEur / revenueHt : 0
  const periodMap: Record<string, ChantierProfitabilityPeriod> = {}
  const ensurePeriod = (key: string) => {
    periodMap[key] ??= {
      period: key,
      label: monthLabel(key),
      revenueHt: 0,
      collectedRevenueHt: 0,
      expensesHt: 0,
      laborCost: 0,
      costTotal: 0,
      marginEur: 0,
      marginPct: 0,
      hoursLogged: 0,
    }
    return periodMap[key]
  }

  for (const invoice of revenueInvoices) {
    const key = monthKey(invoice.issue_date)
    if (!key) continue
    const period = ensurePeriod(key)
    period.revenueHt += signedProfitabilityInvoiceHt(invoice)
    period.collectedRevenueHt += paidHt(invoice)
  }
  for (const expense of expenseList) {
    const key = monthKey(expense.expense_date)
    if (!key) continue
    ensurePeriod(key).expensesHt += expense.amount_ht ?? 0
  }
  for (const invoiceCost of supplierInvoiceCosts) {
    const key = monthKey(invoiceCost.invoiceDate)
    if (!key) continue
    ensurePeriod(key).expensesHt += invoiceCost.amountHt
  }
  const fantomeRateByMemberId: Record<string, number | null> = {}
  for (const fm of (fantomeMembresRes.data ?? []) as Array<{ id: string; taux_horaire: number | null }>) {
    fantomeRateByMemberId[fm.id] = fm.taux_horaire ?? null
  }

  for (const p of pointages ?? []) {
    const key = monthKey((p as any).date)
    if (!key) continue
    const hours = p.hours ?? 0
    const dynamicRate = p.user_id
      ? (equipeTauxByUserId[p.user_id] ?? memberRateMap[p.user_id]?.rate ?? orgFallback ?? 0)
      : p.member_id
      ? (fantomeRateByMemberId[p.member_id] ?? orgFallback ?? 0)
      : orgFallback ?? 0
    const laborCostForPointage = hours * (p.rate_snapshot ?? dynamicRate)
    const period = ensurePeriod(key)
    period.hoursLogged += hours
    period.laborCost += laborCostForPointage
  }

  const periods = Object.values(periodMap)
    .map(p => {
      const costTotal = p.expensesHt + p.laborCost
      const marginEur = p.revenueHt - costTotal
      return {
        ...p,
        costTotal,
        marginEur,
        marginPct: p.revenueHt > 0 ? marginEur / p.revenueHt : 0,
      }
    })
    .sort((a, b) => b.period.localeCompare(a.period))

  return {
    budgetHt: contractBudget.budgetHt,
    budgetCostMaterial,
    budgetCostLabor,
    budgetCostTotal,
    revenueHt,
    collectedRevenueHt,
    costMaterial,
    costLabor,
    costSubcontract,
    costOther,
    costTotal,
    marginEur,
    marginPct,
    hoursLogged,
    expenses: expenseList,
    laborByMember,
    periods,
    ownExpensesOnly: false,
    budgetIsContract: contractBudget.isContract,
    budgetAmendmentCount: contractBudget.amendmentCount,
    budgetAmendmentsHt: contractBudget.amendmentsHt,
    supplierInvoiceCosts,
    budgetQuoteIds: contractBudget.quoteIds,
  }
}
