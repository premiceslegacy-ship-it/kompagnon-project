'use client'
// @atelier-migrated

import React, { useEffect, useState, useTransition } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import type { Quote } from '@/lib/data/queries/quotes'
import type { Invoice } from '@/lib/data/queries/invoices'
import type { ReceivedInvoice } from '@/lib/data/queries/received-invoices'
import { formatCurrency } from '@/components/shared'
import { archiveQuote, markQuoteAccepted, duplicateQuote } from '@/lib/data/mutations/quotes'
import { archiveInvoice, markInvoicePaid, generateDepositInvoice, recordScheduledPayment } from '@/lib/data/mutations/invoices'
import { createInvoiceCreditNote, createQuoteBalanceInvoice } from '@/lib/data/mutations/invoice-adjustments'
import { createChantierFromQuote } from '@/lib/data/mutations/chantiers'
import ReceivedInvoiceAllocation, { type ReceivedInvoiceAllocationDraft } from '@/components/received-invoices/ReceivedInvoiceAllocation'
import ManualReceivedInvoiceSheet from '@/components/received-invoices/ManualReceivedInvoiceSheet'
import ImportDocumentsModal from './ImportDocumentsModal'
import SituationsSection from '@/components/situations/SituationsSection'
import { loadSituationsSummary } from './actions'
import type { SituationsSummary } from '@/lib/data/queries/invoices'
import { todayParis } from '@/lib/utils'
import { roundMoney } from '@/lib/utils/money'
import { getClientDisplayName } from '@/lib/client'
import { ChevronDown, ChevronLeft, ChevronRight, MoreHorizontal, Plus, Check } from 'lucide-react'
import { Avatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { Hud } from '@/components/ui/Hud'
import { ListGroup, ListRow } from '@/components/ui/ListGroup'
import { Menu } from '@/components/ui/Menu'
import { SearchField } from '@/components/ui/SearchField'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { SplitBar } from '@/components/ui/SplitBar'
import { ProgressRing } from '@/components/ui/ProgressRing'
import { Sheet } from '@/components/ui/Sheet'
import { StatusPill, type StatusPillStatus } from '@/components/ui/StatusPill'
import screen from '@/components/layout/Screen.module.css'
import { invoicesSplit, quotesSplit } from './documentsSplit'
import styles from './Documents.module.css'

const NB = ' '

// ─── Helpers mois ─────────────────────────────────────────────────────────────

const MONTHS_FR = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre']

function getCurrentYM() {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

function offsetYM(ym: string, delta: number): string {
  const [y, m] = ym.split('-').map(Number)
  const d = new Date(y, m - 1 + delta, 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function fmtYM(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  return `${MONTHS_FR[m - 1]} ${y}`
}

const MONTHS_SHORT = ['Janv.', 'Févr.', 'Mars', 'Avr.', 'Mai', 'Juin', 'Juil.', 'Août', 'Sept.', 'Oct.', 'Nov.', 'Déc.']

function fmtShortYM(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  return `${MONTHS_SHORT[m - 1]} ${y}`
}

function pct(current: number, prev: number): string {
  if (prev === 0 || current === 0) return ''
  const p = Math.round(((current - prev) / prev) * 100)
  if (p === 0) return ''
  return ` (${p > 0 ? '+' : '−'}${Math.abs(p)}${NB}% vs mois précédent)`
}

type Status = { label: string; status: StatusPillStatus }

const STATUS: Record<string, Status> = {
  draft:          { label: 'Brouillon', status: 'neutral' },
  sent:           { label: 'Envoyé',    status: 'wait' },
  viewed:         { label: 'Consulté',  status: 'wait' },
  accepted:       { label: 'Accepté',   status: 'success' },
  refused:        { label: 'Refusé',    status: 'danger' },
  expired:        { label: 'Expiré',    status: 'neutral' },
  converted:      { label: 'Converti',  status: 'success' },
  fully_invoiced: { label: 'Facturé',   status: 'success' },
}

const INVOICE_STATUS: Record<string, Status> = {
  draft:     { label: 'Brouillon',           status: 'neutral' },
  sending:   { label: 'Émission en cours',   status: 'wait' },
  sent:      { label: 'Envoyée',             status: 'wait' },
  viewed:    { label: 'Consultée',           status: 'wait' },
  partial:   { label: 'Partiellement payée', status: 'wait' },
  overdue:   { label: 'En retard',           status: 'danger' },
  paid:      { label: 'Payée',               status: 'success' },
  cancelled: { label: 'Annulée',             status: 'danger' },
}

const RECEIVED_INVOICE_STATUS: Record<string, Status> = {
  received:  { label: 'Reçue',   status: 'wait' },
  verified:  { label: 'À payer', status: 'wait' },
  accounted: { label: 'Payée',   status: 'success' },
  rejected:  { label: 'Rejetée', status: 'danger' },
}

const shortDate = (iso: string) => new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })

function buildEditorHref(path: string, params: Record<string, string | null | undefined> = {}) {
  const query = new URLSearchParams()
  Object.entries(params).forEach(([key, value]) => {
    if (value) query.set(key, value)
  })
  const qs = query.toString()
  return qs ? `${path}?${qs}` : path
}

type Selected =
  | { kind: 'quote'; id: string }
  | { kind: 'invoice'; id: string }
  | { kind: 'received'; id: string }

export default function FinancesClient({
  initialQuotes, initialInvoices,
  canCreateQuote, canEditQuote, canSendQuote, canDeleteQuote,
  canCreateInvoice, canSendInvoice, canRecordPayment, canDeleteInvoice,
  canCreateSituation = false, canCreateSolde = false, canCreateCredit = false,
  canViewReceivedInvoices = false, initialReceivedInvoices = [],
  linkableChantiers = [], canProcessReceivedInvoices = false, canAllocateReceivedInvoices = false,
}: {
  initialQuotes: Quote[]
  initialInvoices: Invoice[]
  canCreateQuote: boolean
  canEditQuote: boolean
  canSendQuote: boolean
  canDeleteQuote: boolean
  canCreateInvoice: boolean
  canSendInvoice: boolean
  canRecordPayment: boolean
  canDeleteInvoice: boolean
  canCreateSituation?: boolean
  canCreateSolde?: boolean
  canCreateCredit?: boolean
  canViewReceivedInvoices?: boolean
  initialReceivedInvoices?: ReceivedInvoice[]
  linkableChantiers?: { id: string; title: string }[]
  canProcessReceivedInvoices?: boolean
  canAllocateReceivedInvoices?: boolean
}) {
  const [selected, setSelected] = useState<Selected | null>(null)
  const [notice, setNotice] = useState<{ message: string; error?: boolean } | null>(null)
  const router = useRouter()
  const searchParams = useSearchParams()
  const [activeTab, setActiveTab] = useState<'quotes' | 'invoices' | 'received'>(
    searchParams.get('tab') === 'invoices' ? 'invoices'
      : searchParams.get('tab') === 'received' && canViewReceivedInvoices ? 'received'
      : 'quotes'
  )
  const [receivedInvoices, setReceivedInvoices] = useState(initialReceivedInvoices)
  const [receivedAllocationDrafts, setReceivedAllocationDrafts] = useState<Record<string, ReceivedInvoiceAllocationDraft>>({})
  const [receivedAllocationBusy, setReceivedAllocationBusy] = useState<Record<string, boolean>>({})
  const requestedReceivedId = searchParams.get('received')
  useEffect(() => {
    if (canViewReceivedInvoices && requestedReceivedId) {
      setActiveTab('received')
      setSelected({ kind: 'received', id: requestedReceivedId })
    }
  }, [canViewReceivedInvoices, requestedReceivedId])
  const [manualReceivedInvoiceOpen, setManualReceivedInvoiceOpen] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [quotes, setQuotes] = useState(initialQuotes)
  const [invoices, setInvoices] = useState(initialInvoices)
  const [isNavigating, startNavigation] = useTransition()
  const [savingAction, setSavingAction] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [isRefreshing, startRefresh] = useTransition()
  const [loadingScheduleId, setLoadingScheduleId] = useState<string | null>(null)
  const [depositModal, setDepositModal] = useState<{ quoteId: string; quoteTitle: string | null; quoteTtc: number | null } | null>(null)
  const [balanceLoadingId, setBalanceLoadingId] = useState<string | null>(null)
  const [creditNoteModal, setCreditNoteModal] = useState<{ invoiceId: string; invoiceNumber: string | null; invoiceTitle: string | null } | null>(null)
  const [creditNoteReason, setCreditNoteReason] = useState('')
  const [creditNoteLoading, setCreditNoteLoading] = useState(false)
  const [creditNoteError, setCreditNoteError] = useState<string | null>(null)
  const [situationsPanel, setSituationsPanel] = useState<{ quoteId: string; quoteTitle: string | null; chantierId: string | null } | null>(null)
  const [situationsSummary, setSituationsSummary] = useState<SituationsSummary | null>(null)
  const [situationsSummaryLoading, setSituationsSummaryLoading] = useState(false)
  const [statsMonth, setStatsMonth] = useState(() => {
    const m = searchParams.get('month')
    return m && /^\d{4}-\d{2}$/.test(m) ? m : getCurrentYM()
  })
  const [quoteStatsMonth, setQuoteStatsMonth] = useState(() => {
    const m = searchParams.get('month')
    return m && /^\d{4}-\d{2}$/.test(m) ? m : getCurrentYM()
  })
  const [depositRate, setDepositRate] = useState(30)
  const [depositDueDate, setDepositDueDate] = useState('')
  const [depositBalanceDueDate, setDepositBalanceDueDate] = useState('')
  const [depositLoading, setDepositLoading] = useState(false)
  const [depositError, setDepositError] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [importDefaultType, setImportDefaultType] = useState<'invoices' | 'quotes'>('invoices')
  const [reportLoading, setReportLoading] = useState(false)
  const [paymentModal, setPaymentModal] = useState<{
    invoiceId: string
    invoiceNumber: string | null
    schedule: {
      id: string
      label: string
      due_date: string
      amount: number
      amount_type?: 'amount' | 'percentage'
      percentage?: number | null
      paid_amount: number
      remaining_amount: number
      is_paid: boolean
    }[]
  } | null>(null)
  const [paymentScheduleItemId, setPaymentScheduleItemId] = useState('')
  const [paymentAmount, setPaymentAmount] = useState('')
  const [paymentDate, setPaymentDate] = useState('')
  const [paymentMethod, setPaymentMethod] = useState('virement')
  const [paymentRef, setPaymentRef] = useState('')
  const [paymentLoading, setPaymentLoading] = useState(false)
  const [paymentError, setPaymentError] = useState<string | null>(null)
  const [page, setPage] = useState(1)
  const PAGE_SIZE = 10
  const returnTo = activeTab === 'quotes'
    ? `/finances?tab=quotes&month=${quoteStatsMonth}`
    : `/finances?tab=invoices&month=${statsMonth}`
  const quoteEditorHref = (id?: string) => buildEditorHref('/finances/quote-editor', { id, returnTo })
  const invoiceEditorHref = (id?: string) => buildEditorHref('/finances/invoice-editor', { id, returnTo })

  // ── Quote filters & stats ────────────────────────────────────────────────────

  const filtered = quotes.filter(q => {
    const clientName = q.client ? `${getClientDisplayName(q.client)} ${q.client.email ?? ''}` : ''
    const matchSearch = !searchTerm ||
      clientName.toLowerCase().includes(searchTerm.toLowerCase()) ||
      (q.number ?? '').toLowerCase().includes(searchTerm.toLowerCase()) ||
      (q.title ?? '').toLowerCase().includes(searchTerm.toLowerCase())
    const matchStatus = statusFilter === 'all' || q.status === statusFilter
    const matchMonth = q.created_at.startsWith(quoteStatsMonth)
    return matchSearch && matchStatus && matchMonth
  })

  const sentCount = quotes.filter(q => q.status === 'sent' || q.status === 'viewed').length
  const acceptedCount = quotes.filter(q => q.status === 'accepted').length
  const conversionRate = quotes.length > 0 ? Math.round((acceptedCount / quotes.length) * 100) : 0
  // Total accepté en HT (référence professionnelle BTP)
  const acceptedTotal = quotes.filter(q => q.status === 'accepted').reduce((sum, q) => sum + (q.total_ht ?? 0), 0)

  // ── Stats mensuelles devis ───────────────────────────────────────────────────
  const prevQuoteStatsMonth = offsetYM(quoteStatsMonth, -1)
  const isCurrentQuoteMonth = quoteStatsMonth === getCurrentYM()

  const quotesOfMonth = quotes.filter(q => q.created_at.startsWith(quoteStatsMonth))
  const quotesOfPrevMonth = quotes.filter(q => q.created_at.startsWith(prevQuoteStatsMonth))
  const emittedQuoteStatuses = ['sent', 'viewed', 'accepted', 'refused', 'expired', 'converted', 'fully_invoiced']
  const emittedQuotesOfMonth = quotesOfMonth.filter(q => emittedQuoteStatuses.includes(q.status))
  const emittedQuotesOfPrevMonth = quotesOfPrevMonth.filter(q => emittedQuoteStatuses.includes(q.status))

  const qEmisCount = emittedQuotesOfMonth.length
  const qEmisCountPrev = emittedQuotesOfPrevMonth.length
  const qEmisHt = emittedQuotesOfMonth.reduce((s, q) => s + (q.total_ht ?? 0), 0)
  const qEmisHtPrev = emittedQuotesOfPrevMonth.reduce((s, q) => s + (q.total_ht ?? 0), 0)
  const qAcceptedCount = quotesOfMonth.filter(q => q.status === 'accepted').length
  const qAcceptedHt = quotesOfMonth.filter(q => q.status === 'accepted').reduce((s, q) => s + (q.total_ht ?? 0), 0)
  const qAcceptedHtPrev = quotesOfPrevMonth.filter(q => q.status === 'accepted').reduce((s, q) => s + (q.total_ht ?? 0), 0)
  const qConvBase = quotesOfMonth.filter(q => ['sent', 'viewed', 'accepted', 'refused', 'expired'].includes(q.status)).length
  const qConvRate = qConvBase > 0 ? Math.round((qAcceptedCount / qConvBase) * 100) : 0
  const qConvBasePrev = quotesOfPrevMonth.filter(q => ['sent', 'viewed', 'accepted', 'refused', 'expired'].includes(q.status)).length
  const qAcceptedCountPrev = quotesOfPrevMonth.filter(q => q.status === 'accepted').length
  const qConvRatePrev = qConvBasePrev > 0 ? Math.round((qAcceptedCountPrev / qConvBasePrev) * 100) : 0

  // ── Invoice filters & stats ──────────────────────────────────────────────────

  const today = todayParis()
  const prevStatsMonth = offsetYM(statsMonth, -1)
  const isCurrentMonth = statsMonth === getCurrentYM()
  const invDate = (inv: Invoice) => inv.issue_date ?? inv.sent_at ?? inv.created_at

  const filteredInvoices = invoices.filter(inv => {
    const clientName = inv.client ? `${getClientDisplayName(inv.client)} ${inv.client.email ?? ''}` : ''
    const matchSearch = !searchTerm ||
      clientName.toLowerCase().includes(searchTerm.toLowerCase()) ||
      (inv.number ?? '').toLowerCase().includes(searchTerm.toLowerCase()) ||
      (inv.title ?? '').toLowerCase().includes(searchTerm.toLowerCase())
    const matchStatus = statusFilter === 'all' || inv.status === statusFilter
    const matchMonth = invDate(inv).startsWith(statsMonth)
    return matchSearch && matchStatus && matchMonth
  })

  // ── Received invoice filters ─────────────────────────────────────────────────

  const filteredReceivedInvoices = receivedInvoices.filter(ri => {
    const matchSearch = !searchTerm ||
      ri.supplier_name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      ri.invoice_number.toLowerCase().includes(searchTerm.toLowerCase())
    const matchStatus = statusFilter === 'all' || ri.status === statusFilter
    return matchSearch && matchStatus
  })

  const receivedToPayCount = receivedInvoices.filter(ri => ri.status === 'verified').length
  const receivedToPayTotal = receivedInvoices.filter(ri => ri.status === 'verified').reduce((s, ri) => s + ri.total_ttc, 0)
  const receivedOverdueCount = receivedInvoices.filter(
    ri => ri.status === 'verified' && ri.due_date != null && ri.due_date < today
  ).length

  const activeFilteredCount = activeTab === 'quotes' ? filtered.length : activeTab === 'invoices' ? filteredInvoices.length : filteredReceivedInvoices.length
  const totalPages = Math.max(1, Math.ceil(activeFilteredCount / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const pageStart = (currentPage - 1) * PAGE_SIZE
  const paginatedQuotes = filtered.slice(pageStart, pageStart + PAGE_SIZE)
  const paginatedInvoices = filteredInvoices.slice(pageStart, pageStart + PAGE_SIZE)
  const paginatedReceivedInvoices = filteredReceivedInvoices.slice(pageStart, pageStart + PAGE_SIZE)

  // Stats globales (toutes périodes) - pour les lignes de la table
  // Stats par mois sélectionné - pour les KPI cards
  const invOfMonth = invoices.filter(inv => invDate(inv).startsWith(statsMonth))
  const invOfPrevMonth = invoices.filter(inv => invDate(inv).startsWith(prevStatsMonth))

  const invoicePaidAmount = (inv: Invoice) =>
    inv.invoice_type === 'avoir'
      ? 0
      : inv.status === 'partial' ? (inv.total_paid ?? 0) : inv.status === 'paid' ? (inv.total_ttc ?? 0) : 0
  const invoiceRemainingAmount = (inv: Invoice) =>
    inv.invoice_type === 'avoir' || !['partial', 'sent', 'viewed', 'overdue'].includes(inv.status)
      ? 0
      : Math.max(0, (inv.total_ttc ?? 0) - (inv.total_paid ?? 0) - (inv.credited_ttc ?? 0))

  const totalEncaisse = invOfMonth.reduce((s, inv) => s + invoicePaidAmount(inv), 0)
  const totalEncaissePrev = invOfPrevMonth.reduce((s, inv) => s + invoicePaidAmount(inv), 0)

  const resteARecouvrer = invOfMonth.reduce((s, inv) => s + invoiceRemainingAmount(inv), 0)

  const enRetardCount = invoices.filter(
    inv => invoiceRemainingAmount(inv) > 0
      && (inv.status === 'overdue' || (['sent', 'viewed', 'partial'].includes(inv.status) && inv.due_date != null && inv.due_date < today))
  ).length

  // Montant facturé du mois = factures émises, payées ou échues HT.
  const invoiceBilledAmount = (inv: Invoice) =>
    inv.invoice_type === 'avoir' ? -Math.abs(inv.total_ht ?? 0) : (inv.total_ht ?? 0)
  const caMois = invOfMonth.filter(inv => ['sent', 'viewed', 'partial', 'paid', 'overdue'].includes(inv.status)).reduce((s, inv) => s + invoiceBilledAmount(inv), 0)
  const caMoisPrev = invOfPrevMonth.filter(inv => ['sent', 'viewed', 'partial', 'paid', 'overdue'].includes(inv.status)).reduce((s, inv) => s + invoiceBilledAmount(inv), 0)

  // ── Handlers ────────────────────────────────────────────────────────────────

  const handleArchiveQuote = async (id: string) => {
    const { error } = await archiveQuote(id)
    if (error) return error
    setQuotes(prev => prev.filter(q => q.id !== id))
  }

  const handleArchiveInvoice = async (id: string) => {
    const { error } = await archiveInvoice(id)
    if (error) return error
    setInvoices(prev => prev.filter(inv => inv.id !== id))
  }

  const handleMarkPaid = async (id: string) => {
    const res = await markInvoicePaid(id)
    if (res.error) return res.error
    setInvoices(prev => prev.map(inv =>
      inv.id === id
        ? { ...inv, status: 'paid' as const, total_paid: res.total_paid ?? inv.total_ttc, paid_at: res.paid_at ?? inv.paid_at }
        : inv
    ))
  }

  const handleRecordScheduledPayment = async () => {
    if (!paymentModal || !paymentScheduleItemId) return
    setPaymentLoading(true)
    setPaymentError(null)

    // Cas sans échéancier : le RPC enregistre le solde réel de la facture.
    if (paymentScheduleItemId === '__full__') {
      const res = await markInvoicePaid(paymentModal.invoiceId, {
        payment_date: paymentDate || todayParis(),
        method: paymentMethod || undefined,
        reference: paymentRef || undefined,
      })
      setPaymentLoading(false)
      if (res.error) { setPaymentError(res.error); return }
      setInvoices(prev => prev.map(inv =>
        inv.id === paymentModal.invoiceId
          ? { ...inv, status: 'paid' as const, total_paid: res.total_paid ?? inv.total_ttc, paid_at: res.paid_at ?? inv.paid_at }
          : inv
      ))
      setPaymentModal(null)
      router.refresh()
      return
    }

    const scheduleItem = paymentModal.schedule.find(s => s.id === paymentScheduleItemId)
    const enteredAmount = Number(paymentAmount)
    const amount = roundMoney(enteredAmount)
    if (!scheduleItem) { setPaymentError('Échéance introuvable. Recharge la page.'); setPaymentLoading(false); return }
    if (!Number.isFinite(amount) || amount <= 0 || amount !== enteredAmount || amount > scheduleItem.remaining_amount) {
      setPaymentError('Le montant doit être positif, exprimé au centime et ne peut pas dépasser le reste dû de cette échéance.')
      setPaymentLoading(false)
      return
    }
    const res = await recordScheduledPayment(paymentModal.invoiceId, paymentScheduleItemId, {
      amount,
      payment_date: paymentDate || todayParis(),
      method: paymentMethod || undefined,
      reference: paymentRef || undefined,
    })
    setPaymentLoading(false)
    if (res.error) { setPaymentError(res.error); return }
    setInvoices(prev => prev.map(inv =>
      inv.id === paymentModal.invoiceId
        ? { ...inv, status: res.status ?? 'partial' as const, total_paid: res.total_paid ?? inv.total_paid }
        : inv
    ))
    setPaymentModal(null)
    router.refresh()
  }

  useEffect(() => {
    setQuotes(initialQuotes)
    setInvoices(initialInvoices)
    setReceivedInvoices(initialReceivedInvoices)
  }, [initialQuotes, initialInvoices, initialReceivedInvoices])

  const handleRefresh = () => {
    startRefresh(() => router.refresh())
  }

  const handleMarkQuoteAccepted = async (id: string) => {
    const { error } = await markQuoteAccepted(id)
    if (error) return error
    setQuotes(prev => prev.map(q => q.id === id ? { ...q, status: 'accepted' as const } : q))
  }

  const handleDuplicateQuote = async (id: string) => {
    const { quoteId, error } = await duplicateQuote(id)
    if (error || !quoteId) return error || 'La copie n’a pas été créée. Réessaie.'
    go(quoteEditorHref(quoteId))
  }

  const handleCreateChantierFromQuote = async (quoteId: string) => {
    const { chantierId, error } = await createChantierFromQuote(quoteId)
    if (error || !chantierId) return error || 'Le chantier n’a pas été créé. Réessaie.'
    go(`/chantiers/${chantierId}`)
  }

  const handleOpenSituations = async (quoteId: string, quoteTitle: string | null) => {
    setSituationsPanel({ quoteId, quoteTitle, chantierId: null })
    setSituationsSummary(null)
    setSituationsSummaryLoading(true)
    const { summary, chantierId } = await loadSituationsSummary(quoteId)
    setSituationsPanel({ quoteId, quoteTitle, chantierId })
    setSituationsSummary(summary)
    setSituationsSummaryLoading(false)
  }

  const handleGenerateDeposit = async () => {
    if (!depositModal) return
    setDepositLoading(true)
    setDepositError(null)
    const { invoiceId, error } = await generateDepositInvoice(
      depositModal.quoteId,
      depositRate,
      depositDueDate || null,
      depositBalanceDueDate || null,
    )
    setDepositLoading(false)
    if (error) { setDepositError(error); return }
    setDepositModal(null)
    if (invoiceId) go(invoiceEditorHref(invoiceId))
  }
  const handleCreateBalance = async (quoteId: string) => {
    if (balanceLoadingId) return
    setBalanceLoadingId(quoteId)
    const result = await createQuoteBalanceInvoice(quoteId)
    setBalanceLoadingId(null)
    if (result.error) {
      setNotice({ message: result.error, error: true })
      return
    }
    if (result.invoiceId) {
      go(invoiceEditorHref(result.invoiceId))
    }
  }

  const openCreditNote = (invoice: Invoice) => {
    setSelected(null)
    setCreditNoteReason('')
    setCreditNoteError(null)
    setCreditNoteModal({ invoiceId: invoice.id, invoiceNumber: invoice.number, invoiceTitle: invoice.title })
  }

  const handleCreateCreditNote = async () => {
    if (!creditNoteModal || creditNoteLoading) return
    setCreditNoteLoading(true)
    setCreditNoteError(null)
    const result = await createInvoiceCreditNote(creditNoteModal.invoiceId, creditNoteReason)
    setCreditNoteLoading(false)
    if (result.error) {
      setCreditNoteError(result.error)
      return
    }
    setCreditNoteModal(null)
    if (result.invoiceId) {
      go(invoiceEditorHref(result.invoiceId))
    }
  }

  const handleDownloadMonthlyReport = async () => {
    setReportLoading(true)
    try {
      const res = await fetch(`/api/finances/monthly-report?month=${statsMonth}`)
      if (!res.ok) {
        setNotice({ message: 'Rapport indisponible. Réessaie dans un instant.', error: true })
        return
      }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = res.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] ?? `rapport-${statsMonth}.zip`
      a.click()
      URL.revokeObjectURL(url)
    } catch {
      setNotice({ message: 'Téléchargement interrompu. Vérifie ta connexion.', error: true })
    } finally {
      setReportLoading(false)
    }
  }

  // Reset status filter when switching tabs + sync URL
  const handleTabChange = (tab: 'quotes' | 'invoices' | 'received') => {
    setActiveTab(tab)
    setStatusFilter('all')
    setSearchTerm('')
    setPage(1)
    router.replace(`/finances?tab=${tab}`, { scroll: false })
  }


  // ── Retours d'action et détail ───────────────────────────────────────────────

  const activeStatusMap = activeTab === 'quotes' ? STATUS : activeTab === 'invoices' ? INVOICE_STATUS : RECEIVED_INVOICE_STATUS

  const depositPreview = depositModal
    ? Math.round((depositModal.quoteTtc ?? 0) * depositRate / 100 * 100) / 100
    : 0

  const go = (href: string) => startNavigation(() => router.push(href))

  const openPayment = async (inv: Invoice) => {
    setLoadingScheduleId(inv.id)
    try {
      const res = await fetch(`/api/invoices/${inv.id}/schedule`)
      const data = await res.json()
      if (!res.ok) {
        setNotice({ message: data.error ?? 'Les échéances ne se chargent pas. Réessaie.', error: true })
        return
      }
      const scheduleRows = (data.schedule ?? []) as NonNullable<typeof paymentModal>['schedule']
      const apiOutstanding = Number(data.invoice_outstanding)
      const invoiceOutstanding = Number.isFinite(apiOutstanding)
        ? roundMoney(Math.max(0, apiOutstanding))
        : roundMoney(Math.max(0, (inv.total_ttc ?? 0) - (inv.total_paid ?? 0)))
      if (invoiceOutstanding <= 0) {
        setNotice({ message: 'Cette facture ne présente plus de solde à encaisser.', error: true })
        return
      }
      const unpaid = scheduleRows.filter(s => !s.is_paid && s.remaining_amount > 0)
      const scheduleToShow = unpaid.length > 0 ? unpaid : [{
        id: '__full__',
        label: 'Paiement intégral',
        due_date: todayParis(),
        amount: invoiceOutstanding,
        amount_type: 'amount' as const,
        percentage: null,
        paid_amount: 0,
        remaining_amount: invoiceOutstanding,
        is_paid: false,
      }]
      setPaymentAmount(String(scheduleToShow[0].remaining_amount))
      setPaymentDate(todayParis())
      setPaymentMethod('virement')
      setPaymentRef('')
      setPaymentError(null)
      setSelected(null)
      setPaymentModal({ invoiceId: inv.id, invoiceNumber: inv.number, schedule: scheduleToShow })
    } finally {
      setLoadingScheduleId(null)
    }
  }

  const openDeposit = (q: Quote) => {
    setDepositRate(30); setDepositDueDate(''); setDepositBalanceDueDate(''); setDepositError(null)
    setSelected(null)
    setDepositModal({ quoteId: q.id, quoteTitle: q.title, quoteTtc: q.total_ttc })
  }

  const run = async (fn: () => Promise<void | string>, message?: string) => {
    if (savingAction) return
    setSavingAction(true)
    setActionError(null)
    try {
      const error = await fn()
      if (error) {
        if (selected) setActionError(error)
        else setNotice({ message: error, error: true })
        return
      }
      setSelected(null)
      if (message) setNotice({ message })
    } catch {
      const warning = 'Enregistrement non confirmé. Actualise avant de réessayer.'
      if (selected) setActionError(warning)
      else setNotice({ message: warning, error: true })
    } finally {
      setSavingAction(false)
    }
  }

  const selectedQuote = selected?.kind === 'quote' ? quotes.find(q => q.id === selected.id) ?? null : null
  const selectedInvoice = selected?.kind === 'invoice' ? invoices.find(i => i.id === selected.id) ?? null : null
  const selectedReceived = selected?.kind === 'received' ? receivedInvoices.find(r => r.id === selected.id) ?? null : null

  const acceptedLike = (s: string) => s === 'accepted' || s === 'converted' || s === 'fully_invoiced'

  // Action principale du détail, d'après la maquette (un seul bouton plein).
  function quotePrimary(q: Quote): { label: string; onClick: () => void } | null {
    if (q.status === 'draft' && canEditQuote) return { label: 'Modifier le devis', onClick: () => go(quoteEditorHref(q.id)) }
    if ((q.status === 'sent' || q.status === 'viewed') && canSendQuote) return { label: 'Marquer accepté', onClick: () => run(() => handleMarkQuoteAccepted(q.id), `${q.number ?? 'Devis'} accepté`) }
    if (q.status === 'accepted' && canCreateInvoice) return { label: "Générer l'acompte", onClick: () => openDeposit(q) }
    if ((q.status === 'converted' || q.status === 'fully_invoiced') && (canCreateSituation || canCreateSolde)) return { label: 'Situations de travaux', onClick: () => { setSelected(null); handleOpenSituations(q.id, q.title) } }
    if ((q.status === 'refused' || q.status === 'expired') && canCreateQuote) return { label: 'Dupliquer', onClick: () => run(() => handleDuplicateQuote(q.id)) }
    return null
  }

  function invoicePrimary(inv: Invoice): { label: string; onClick: () => void; loading?: boolean } | null {
    if (inv.invoice_type === 'avoir') return null
    if (inv.status === 'draft' && canSendInvoice) return { label: 'Valider et envoyer', onClick: () => go(invoiceEditorHref(inv.id)) }
    if (['sent', 'viewed', 'partial', 'overdue'].includes(inv.status) && canRecordPayment && invoiceRemainingAmount(inv) > 0) return { label: 'Encaisser un versement', onClick: () => openPayment(inv), loading: loadingScheduleId === inv.id }
    return null
  }

  const clientOf = (doc: Quote | Invoice) => doc.client ? getClientDisplayName(doc.client) : 'Sans client'

  // ── Résumé du segment, dans l'en-tête de la liste ────────────────────────────
  const summary = activeTab === 'quotes'
    ? `${qEmisCount} émis, ${qAcceptedCount} accepté${qAcceptedCount > 1 ? 's' : ''} - ${formatCurrency(qEmisHt)} HT${pct(qEmisHt, qEmisHtPrev)}`
    : activeTab === 'invoices'
      ? `${formatCurrency(caMois)} HT facturé${pct(caMois, caMoisPrev)} - ${formatCurrency(totalEncaisse)} encaissé${pct(totalEncaisse, totalEncaissePrev)}`
      : `${receivedToPayTotal > 0 ? `${formatCurrency(receivedToPayTotal)} à payer` : 'Rien à payer'}${receivedOverdueCount > 0 ? ` - ${receivedOverdueCount} en retard` : ''}`

  // Répartition du mois, sous le résumé : qui attend, qui est payé, qui est en retard.
  const splitSegments = activeTab === 'quotes'
    ? quotesSplit(quotesOfMonth)
    : activeTab === 'invoices'
      ? invoicesSplit(invoices.filter(inv => invDate(inv).startsWith(statsMonth)), today, formatCurrency)
      : []
  const splitLabel = activeTab === 'quotes' ? 'Répartition des devis du mois' : 'Répartition des factures du mois'

  const noun = activeTab === 'quotes' ? 'devis' : activeTab === 'invoices' ? 'facture' : 'facture reçue'
  const listIsEmpty = activeFilteredCount === 0
  const filtersActive = statusFilter !== 'all' || searchTerm.trim() !== ''

  const segments = [
    { value: 'quotes', label: 'Devis' },
    { value: 'invoices', label: 'Factures' },
    ...(canViewReceivedInvoices ? [{ value: 'received', label: 'Reçues' }] : []),
  ]

  const listMenu = [
    { label: isRefreshing ? 'Actualisation en cours' : 'Actualiser', onSelect: handleRefresh },
    { label: 'Importer des documents', onSelect: () => { setImportDefaultType(activeTab === 'invoices' ? 'invoices' : 'quotes'); setImportOpen(true) } },
    { label: 'Factures récurrentes', onSelect: () => router.push('/finances/recurring') },
    { label: 'Contrats', onSelect: () => router.push('/contracts') },
    ...(activeTab === 'invoices' ? [{ label: reportLoading ? 'Préparation du rapport' : `Rapport ${fmtYM(statsMonth).toLocaleLowerCase('fr-FR')} (PDF)`, onSelect: handleDownloadMonthlyReport, disabled: reportLoading }] : []),
  ]

  const month = activeTab === 'quotes' ? quoteStatsMonth : statsMonth
  const setMonth = (delta: number | 'now') => {
    const update = (m: string) => delta === 'now' ? getCurrentYM() : offsetYM(m, delta)
    if (activeTab === 'quotes') setQuoteStatsMonth(update)
    else setStatsMonth(update)
    setPage(1)
  }
  const atCurrentMonth = activeTab === 'quotes' ? isCurrentQuoteMonth : isCurrentMonth

  const statusItems = [
    { label: 'Tous les statuts', onSelect: () => { setStatusFilter('all'); setPage(1) }, checked: statusFilter === 'all' },
    ...Object.entries(activeStatusMap).map(([key, s]) => ({ label: s.label, onSelect: () => { setStatusFilter(key); setPage(1) }, checked: statusFilter === key })),
  ]

  const createPrimary = activeTab === 'invoices'
    ? (canCreateInvoice ? { label: 'Nouvelle facture', onClick: () => go(invoiceEditorHref()) } : null)
    : activeTab === 'quotes'
      ? (canCreateQuote ? { label: 'Nouveau devis', onClick: () => go(quoteEditorHref()) } : null)
      : (canProcessReceivedInvoices ? { label: 'Ajouter une facture fournisseur', onClick: () => setManualReceivedInvoiceOpen(true) } : null)

  return (
    <main className={screen.root}>
      <div className={screen.page}>
        {(isNavigating || isRefreshing || reportLoading || (savingAction && !selected)) && (
          <div className={styles.navigating} role="status">
            <span className={styles.spinner} aria-hidden="true" />
            <span>{reportLoading ? 'Préparation du rapport' : savingAction ? 'Enregistrement en cours' : 'Chargement en cours'}</span>
          </div>
        )}

        <ImportDocumentsModal
          isOpen={importOpen}
          onClose={() => setImportOpen(false)}
          defaultType={importDefaultType}
        />

        <header className={screen.header}>
          <div>
            <p className={screen.kicker}>{activeTab === 'received' ? 'Factures fournisseurs' : fmtYM(month)}</p>
            <h1 className={screen.title}>Documents</h1>
          </div>
          <div className={styles.actions}>
            <Menu
              title="Documents"
              items={listMenu}
              trigger={<button type="button" className={screen.round} aria-label="Plus d'options"><MoreHorizontal size={20} aria-hidden="true" /></button>}
            />
            {createPrimary ? (
              <>
                <Button size="md" className={styles.createWide} onClick={createPrimary.onClick}>{createPrimary.label}</Button>
                <button type="button" className={styles.createRound} onClick={createPrimary.onClick} aria-label={createPrimary.label}>
                  <Plus size={20} aria-hidden="true" />
                </button>
              </>
            ) : null}
          </div>
        </header>

        <div className={styles.segmentRow}>
          <SegmentedControl
            label="Type de document"
            fullWidth
            options={segments}
            value={activeTab}
            onChange={(v) => handleTabChange(v as 'quotes' | 'invoices' | 'received')}
          />
          <p className={styles.summary}>{summary}</p>
        </div>
        {activeTab === 'received' && (
          <p className={screen.note}>
            {canAllocateReceivedInvoices
              ? 'Si le PDF original est disponible, compare-le aux montants HT et à la TVA par chantier. Pour corriger, choisis « Modifier la répartition ».'
              : 'Ouvre une facture pour consulter ses montants HT et sa TVA par chantier, ainsi que son PDF original s’il est disponible.'}
          </p>
        )}
        {splitSegments.some(seg => seg.value > 0) && <SplitBar className={styles.split} label={splitLabel} segments={splitSegments} />}

        <div className={styles.searchRow}>
          <SearchField
            value={searchTerm}
            onChange={(v) => { setSearchTerm(v); setPage(1) }}
            label="Rechercher"
            placeholder={activeTab === 'received' ? 'Fournisseur ou numéro' : 'Client, numéro ou titre'}
          />
        </div>

        <div className={styles.chips}>
          {activeTab !== 'received' ? (
            <div className={styles.monthChip}>
              <button type="button" className={styles.chipIcon} onClick={() => setMonth(-1)} aria-label="Mois précédent"><ChevronLeft size={16} aria-hidden="true" /></button>
              <button type="button" className={styles.chipLabel} onClick={() => setMonth('now')} disabled={atCurrentMonth} aria-label={atCurrentMonth ? fmtYM(month) : `${fmtYM(month)}, revenir au mois en cours`}><span className={styles.longMonth}>{fmtYM(month)}</span><span className={styles.shortMonth} aria-hidden="true">{fmtShortYM(month)}</span></button>
              <button type="button" className={styles.chipIcon} onClick={() => setMonth(1)} disabled={atCurrentMonth} aria-label="Mois suivant"><ChevronRight size={16} aria-hidden="true" /></button>
            </div>
          ) : null}
          <Menu
            title="Statut"
            items={statusItems}
            trigger={
              <button type="button" className={styles.chip} data-on={statusFilter !== 'all' ? 'true' : 'false'}>
                {statusFilter === 'all' ? 'Tous les statuts' : activeStatusMap[statusFilter]?.label ?? 'Statut'}
                <ChevronDown size={14} aria-hidden="true" />
              </button>
            }
          />
          {activeTab === 'invoices' && enRetardCount > 0 ? (
            <span className={styles.lateNote}>{enRetardCount} en retard</span>
          ) : null}
        </div>

        {listIsEmpty ? (
          <div className={`${screen.empty} ${styles.emptyBlock}`}>
            <b>{filtersActive ? `Aucun ${noun} ne correspond` : activeTab === 'received' ? "Aucune facture reçue pour l'instant" : `Aucun${activeTab === 'invoices' ? 'e' : ''} ${noun} ce mois-ci`}</b>
            {filtersActive
              ? 'Essaie un autre statut ou une autre recherche.'
              : activeTab === 'received'
                ? canProcessReceivedInvoices
                  ? 'Ajoute une facture fournisseur avec son PDF original, puis répartis son montant HT par chantier.'
                  : 'Les factures reçues par ta plateforme de facturation électronique apparaîtront ici.'
                : 'Change de mois, ou crée un document.'}
            {filtersActive ? (
              <div className={styles.emptyAction}>
                <Button variant="secondary" size="md" onClick={() => { setStatusFilter('all'); setSearchTerm(''); setPage(1) }}>Effacer les filtres</Button>
              </div>
            ) : null}
          </div>
        ) : (
          <section className={screen.group} aria-label={`Liste des ${noun}s`}>
            <ul className={screen.list}>
              {activeTab === 'quotes' && paginatedQuotes.map(q => {
                const st = STATUS[q.status] ?? STATUS.draft
                const client = clientOf(q)
                return (
                  <li key={q.id}>
                    <button type="button" className={screen.row} onClick={() => setSelected({ kind: 'quote', id: q.id })} aria-haspopup="dialog">
                      <span aria-hidden="true"><Avatar name={client} size={34} /></span>
                      <span className={screen.mid}>
                        <span className={screen.rowTitle}>{client}</span>
                        <span className={screen.rowSub}>{[q.number ?? 'Sans numéro', q.title ?? 'Sans titre'].join(' - ')}</span>
                      </span>
                      <span className={screen.rowEnd}>
                        <span className={screen.amount}>{q.total_ttc != null ? formatCurrency(q.total_ttc) : '/'}</span>
                        <StatusPill status={st.status}>{st.label}</StatusPill>
                      </span>
                    </button>
                  </li>
                )
              })}
              {activeTab === 'invoices' && paginatedInvoices.map(inv => {
                const st = INVOICE_STATUS[inv.status] ?? INVOICE_STATUS.draft
                const client = clientOf(inv)
                const isOverdue = inv.status === 'overdue' || (['sent', 'viewed', 'partial'].includes(inv.status) && inv.due_date != null && inv.due_date < today)
                const kind = inv.invoice_type === 'avoir' ? 'Avoir' : inv.invoice_type === 'acompte' ? 'Acompte' : inv.invoice_type === 'solde' ? 'Solde' : inv.invoice_type === 'situation' ? 'Situation' : null
                return (
                  <li key={inv.id}>
                    <button type="button" className={screen.row} onClick={() => setSelected({ kind: 'invoice', id: inv.id })} aria-haspopup="dialog">
                      <span aria-hidden="true"><Avatar name={client} size={34} /></span>
                      <span className={screen.mid}>
                        <span className={screen.rowTitle}>{client}</span>
                        <span className={screen.rowSub}>
                          {[inv.number ?? 'Sans numéro', kind, inv.title].filter(Boolean).join(' - ')}
                          {isOverdue && inv.due_date ? <span className={styles.late}> - échue le {shortDate(inv.due_date)}</span> : null}
                        </span>
                      </span>
                      <span className={screen.rowEnd}>
                        <span className={screen.amount}>{inv.total_ttc != null ? formatCurrency(inv.total_ttc) : '/'}</span>
                        <StatusPill status={isOverdue ? 'danger' : st.status}>{isOverdue ? 'En retard' : st.label}</StatusPill>
                      </span>
                    </button>
                  </li>
                )
              })}
              {activeTab === 'received' && paginatedReceivedInvoices.map(ri => {
                const st = RECEIVED_INVOICE_STATUS[ri.status] ?? RECEIVED_INVOICE_STATUS.received
                const isOverdue = ri.status === 'verified' && ri.due_date != null && ri.due_date < today
                return (
                  <li key={ri.id}>
                    <button type="button" className={screen.row} onClick={() => setSelected({ kind: 'received', id: ri.id })} aria-haspopup="dialog">
                      <span aria-hidden="true"><Avatar name={ri.supplier_name} size={34} /></span>
                      <span className={screen.mid}>
                        <span className={screen.rowTitle}>{ri.supplier_name}</span>
                        <span className={screen.rowSub}>
                          {[ri.invoice_number, shortDate(ri.invoice_date), ri.chantier_title].filter(Boolean).join(' - ')}
                          {isOverdue && ri.due_date ? <span className={styles.late}> - échue le {shortDate(ri.due_date)}</span> : null}
                        </span>
                      </span>
                      <span className={screen.rowEnd}>
                        <span className={screen.amount}>{formatCurrency(ri.total_ttc)}</span>
                        <StatusPill status={isOverdue ? 'danger' : st.status}>{isOverdue ? 'En retard' : st.label}</StatusPill>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
            {totalPages > 1 ? (
              <div className={styles.pager}>
                <button type="button" className={screen.round} onClick={() => setPage(p => Math.max(1, p - 1))} disabled={currentPage === 1} aria-label="Page précédente"><ChevronLeft size={18} aria-hidden="true" /></button>
                <span className={styles.pagerLabel}>Page {currentPage} sur {totalPages}</span>
                <button type="button" className={screen.round} onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={currentPage === totalPages} aria-label="Page suivante"><ChevronRight size={18} aria-hidden="true" /></button>
              </div>
            ) : null}
          </section>
        )}
      </div>

      {/* ── Détail d'un devis ── */}
      <Sheet
        open={selectedQuote !== null}
        onOpenChange={(open) => { if (!open && !savingAction) { setSelected(null); setActionError(null) } }}
        title={selectedQuote ? `Devis ${selectedQuote.number ?? ''}`.trim() : 'Devis'}
        description={selectedQuote ? clientOf(selectedQuote) : undefined}
      >
        {actionError && <p className={screen.error} role="alert">{actionError}</p>}
        {savingAction && <p role="status">Enregistrement en cours</p>}
        {selectedQuote ? (() => {
          const q = selectedQuote
          const st = STATUS[q.status] ?? STATUS.draft
          const primary = quotePrimary(q)
          const next: React.ReactNode[] = []
          if (canSendQuote && (q.status === 'sent' || q.status === 'viewed') && primary?.label !== 'Marquer accepté') next.push(<ListRow key="acc" title="Marquer accepté" description="Le client a donné son accord" onClick={() => run(() => handleMarkQuoteAccepted(q.id), `${q.number ?? 'Devis'} accepté`)} />)
          if (canCreateInvoice && acceptedLike(q.status)) {
            if (primary?.label !== "Générer l'acompte") next.push(<ListRow key="dep" title="Générer l'acompte" description="Taux et échéances au choix" onClick={() => openDeposit(q)} />)
            next.push(<ListRow key="ch" title="Créer le chantier" description="À partir de ce devis" onClick={() => run(() => handleCreateChantierFromQuote(q.id))} />)
          }
          if (canCreateSolde && acceptedLike(q.status)) {
            next.push(<ListRow key="balance" title="Créer le solde" description="Calculé sur les lignes du devis et les factures déjà émises" pending={balanceLoadingId === q.id} onClick={() => { void handleCreateBalance(q.id) }} />)
          }
          const edit: React.ReactNode[] = []
          if (canEditQuote && primary?.label !== 'Modifier le devis') edit.push(<ListRow key="ed" title="Modifier" onClick={() => go(quoteEditorHref(q.id))} />)
          if (canCreateQuote && primary?.label !== 'Dupliquer') edit.push(<ListRow key="dup" title="Dupliquer" description="Nouveau brouillon avec les mêmes lignes" onClick={() => run(() => handleDuplicateQuote(q.id))} />)
          return (
            <div className={styles.detail} inert={savingAction} aria-busy={savingAction}>
              <section className={`at-feutre ${screen.card} ${screen.hero}`}>
                <div className={screen.label}><span>Total TTC</span><StatusPill status={st.status}>{st.label}</StatusPill></div>
                <div className={screen.big}>{q.total_ttc != null ? formatCurrency(q.total_ttc) : '/'}</div>
                <div className={screen.sub}>{q.total_ht != null ? `${formatCurrency(q.total_ht)} HT` : ''}{q.title ? ` - ${q.title}` : ''}</div>
              </section>
              {primary ? <Button size="lg" className={styles.primary} onClick={primary.onClick}>{primary.label}</Button> : null}
              <ListGroup title="Informations">
                <ListRow title="Créé le" trailing={<span className={styles.value}>{shortDate(q.created_at)}</span>} />
                {q.valid_until ? <ListRow title="Valable jusqu'au" trailing={<span className={styles.value}>{shortDate(q.valid_until)}</span>} /> : null}
              </ListGroup>
              <ListGroup title="Document">
                <ListRow title="Aperçu du PDF" href={`/api/pdf/quote/${q.id}`} />
                <ListRow title="Télécharger le PDF" href={`/api/pdf/quote/${q.id}?download=1`} />
              </ListGroup>
              {next.length ? <ListGroup title="Ensuite">{next}</ListGroup> : null}
              {edit.length ? <ListGroup>{edit}</ListGroup> : null}
              {canDeleteQuote ? (
                <ListGroup>
                  <li className={styles.destructiveRow}>
                    <button type="button" onClick={() => run(() => handleArchiveQuote(q.id), `${q.number ?? 'Devis'} archivé`)}>Archiver le devis</button>
                  </li>
                </ListGroup>
              ) : null}
            </div>
          )
        })() : null}
      </Sheet>

      {/* ── Détail d'une facture ── */}
      <Sheet
        open={selectedInvoice !== null}
        onOpenChange={(open) => { if (!open && !savingAction) { setSelected(null); setActionError(null) } }}
        title={selectedInvoice ? `${selectedInvoice.invoice_type === 'avoir' ? 'Avoir' : 'Facture'} ${selectedInvoice.number ?? ''}`.trim() : 'Facture'}
        description={selectedInvoice ? clientOf(selectedInvoice) : undefined}
      >
        {actionError && <p className={screen.error} role="alert">{actionError}</p>}
        {savingAction && <p role="status">Enregistrement en cours</p>}
        {selectedInvoice ? (() => {
          const inv = selectedInvoice
          const st = INVOICE_STATUS[inv.status] ?? INVOICE_STATUS.draft
          const isOverdue = inv.invoice_type !== 'avoir'
            && (inv.status === 'overdue' || (['sent', 'viewed', 'partial'].includes(inv.status) && inv.due_date != null && inv.due_date < today))
          const primary = invoicePrimary(inv)
          const next: React.ReactNode[] = []
          if (inv.invoice_type !== 'avoir' && canRecordPayment
              && ['sent', 'viewed', 'overdue'].includes(inv.status)
              && invoiceRemainingAmount(inv as Invoice) > 0) {
            next.push(<ListRow key="paid" title="Marquer payée" description="Paiement intégral reçu" onClick={() => run(() => handleMarkPaid(inv.id), `${inv.number ?? 'Facture'} marquée payée`)} />)
          }
          if (canCreateCredit && inv.invoice_type !== 'avoir' && ['sent', 'viewed', 'partial', 'paid', 'overdue'].includes(inv.status)) {
            next.push(<ListRow key="credit" title="Créer un avoir" description="Corriger cette facture émise" onClick={() => openCreditNote(inv)} />)
          }
          const remaining = inv.invoice_type === 'avoir'
            ? 0
            : Math.max(0, (inv.total_ttc ?? 0) - (inv.total_paid ?? 0) - (inv.credited_ttc ?? 0))
          return (
            <div className={styles.detail} inert={savingAction} aria-busy={savingAction}>
              <section className={`at-feutre ${screen.card} ${screen.hero}`}>
                <div className={screen.label}><span>Total TTC</span><StatusPill status={isOverdue ? 'danger' : st.status}>{isOverdue ? 'En retard' : st.label}</StatusPill></div>
                <div className={screen.withRing}>
                  <div className={screen.big}>{inv.total_ttc != null ? formatCurrency(inv.total_ttc) : '/'}</div>
                  {inv.invoice_type !== 'avoir' && (inv.total_paid ?? 0) > 0 && (inv.total_ttc ?? 0) > 0 && (
                    <ProgressRing
                      value={Math.round(((inv.total_paid ?? 0) / (inv.total_ttc ?? 1)) * 100)}
                      size={56} tone="success"
                      label={`Encaissé : ${formatCurrency(inv.total_paid ?? 0)} sur ${formatCurrency(inv.total_ttc ?? 0)}`}
                    >
                      <Check size={20} aria-hidden="true" />
                    </ProgressRing>
                  )}
                </div>
                <div className={screen.sub}>
                  {inv.total_ht != null ? `${formatCurrency(inv.total_ht)} HT` : ''}
                  {inv.invoice_type !== 'avoir' && (inv.credited_ttc ?? 0) > 0
                    ? ` - avoirs émis ${formatCurrency(inv.credited_ttc ?? 0)}`
                    : ''}
                  {inv.invoice_type !== 'avoir' && ['sent', 'viewed', 'partial', 'overdue'].includes(inv.status)
                    ? ` - reste à encaisser ${formatCurrency(remaining)}`
                    : ''}
                </div>
              </section>
              {primary ? <Button size="lg" className={styles.primary} onClick={primary.onClick} loading={primary.loading}>{primary.label}</Button> : null}
              <ListGroup title="Informations">
                <ListRow title="Émise le" trailing={<span className={styles.value}>{shortDate(invDate(inv))}</span>} />
                {inv.due_date ? <ListRow title="Échéance" trailing={<span className={`${styles.value}${isOverdue ? ` ${styles.late}` : ''}`}>{shortDate(inv.due_date)}</span>} /> : null}
                {inv.title ? <ListRow title="Objet" trailing={<span className={styles.value}>{inv.title}</span>} /> : null}
              </ListGroup>
              <ListGroup title="Document">
                <ListRow title="Aperçu du PDF" href={`/api/pdf/invoice/${inv.id}`} />
                <ListRow title="Télécharger le PDF" href={`/api/pdf/invoice/${inv.id}?download=1`} />
              </ListGroup>
              {next.length ? <ListGroup title="Ensuite">{next}</ListGroup> : null}
              {canSendInvoice && inv.status !== 'draft' ? <ListGroup><ListRow title="Modifier" onClick={() => go(invoiceEditorHref(inv.id))} /></ListGroup> : null}
              {canDeleteInvoice ? (
                <ListGroup>
                  <li className={styles.destructiveRow}>
                    <button type="button" onClick={() => run(() => handleArchiveInvoice(inv.id), `${inv.number ?? 'Facture'} archivée`)}>Archiver la facture</button>
                  </li>
                </ListGroup>
              ) : null}
            </div>
          )
        })() : null}
      </Sheet>

      {/* ── Détail d'une facture reçue ── */}
      <Sheet
        open={selectedReceived !== null}
        onOpenChange={(open) => { if (!open) setSelected(null) }}
        title={selectedReceived ? `Facture ${selectedReceived.invoice_number}` : 'Facture reçue'}
        dismissible={!selectedReceived || !receivedAllocationBusy[selectedReceived.id]}
        description={selectedReceived?.supplier_name}
      >
        {selectedReceived ? (() => {
          const ri = selectedReceived
          const st = RECEIVED_INVOICE_STATUS[ri.status] ?? RECEIVED_INVOICE_STATUS.received
          return (
            <div className={styles.detail}>
              <section className={`at-feutre ${screen.card} ${screen.hero}`}>
                <div className={screen.label}><span>Montant TTC</span><StatusPill status={st.status}>{st.label}</StatusPill></div>
                <div className={screen.big}>{formatCurrency(ri.total_ttc)}</div>
                <div className={screen.sub}>{formatCurrency(ri.total_ht)} HT - TVA {formatCurrency(ri.total_tva)}</div>
              </section>
              <ListGroup title="Informations">
                <ListRow title="Date de facture" trailing={<span className={styles.value}>{shortDate(ri.invoice_date)}</span>} />
                {ri.due_date ? <ListRow title="Échéance" trailing={<span className={styles.value}>{shortDate(ri.due_date)}</span>} /> : null}
                {ri.status === 'rejected' && ri.rejection_reason ? <ListRow title="Motif du rejet" description={ri.rejection_reason} /> : null}
              </ListGroup>
              <ReceivedInvoiceAllocation
                key={ri.id}
                invoiceId={ri.id}
                totalHt={ri.total_ht}
                totalTva={ri.total_tva}
                chantiers={linkableChantiers}
                canEdit={canAllocateReceivedInvoices && ri.status !== 'rejected'}
                initialDraft={receivedAllocationDrafts[ri.id]}
                onDraftChange={(draft) => {
                  setReceivedAllocationDrafts((current) => {
                    if (draft) return { ...current, [ri.id]: draft }
                    if (!Object.hasOwn(current, ri.id)) return current
                    const next = { ...current }
                    delete next[ri.id]
                    return next
                  })
                }}
                onBusyChange={(busy) => {
                  setReceivedAllocationBusy((current) => {
                    if (Boolean(current[ri.id]) === busy) return current
                    const next = { ...current }
                    if (busy) next[ri.id] = true
                    else delete next[ri.id]
                    return next
                  })
                }}
                onSaved={handleRefresh}
              />
            </div>
          )
        })() : null}
      </Sheet>

      <ManualReceivedInvoiceSheet
        open={manualReceivedInvoiceOpen}
        onOpenChange={setManualReceivedInvoiceOpen}
        onCreated={(invoiceId) => {
          setManualReceivedInvoiceOpen(false)
          setSelected({ kind: 'received', id: invoiceId })
          handleRefresh()
        }}
      />

      {/* ── Encaisser un versement ── */}
      <Sheet
        open={paymentModal !== null}
        onOpenChange={(open) => { if (!open && !paymentLoading) setPaymentModal(null) }}
        title="Encaisser un versement"
        description={paymentModal?.invoiceNumber ?? undefined}
        onConfirm={handleRecordScheduledPayment}
        confirmLabel="Encaisser"
        confirmLoading={paymentLoading}
        confirmDisabled={!paymentScheduleItemId || (paymentScheduleItemId !== '__full__' && (!Number.isFinite(Number(paymentAmount)) || Number(paymentAmount) <= 0))}
      >
        {paymentModal ? (
          <div className={styles.detail}>
            <ListGroup title="Échéance à solder">
              {paymentModal.schedule.map(s => (
                <ListRow
                  key={s.id}
                  title={s.label}
                  description={`${s.amount_type === 'percentage' && s.percentage ? `${s.percentage}${NB}% - ` : ''}${shortDate(s.due_date)} - reste ${formatCurrency(s.remaining_amount)} sur ${formatCurrency(s.amount)}`}
                  trailing={<span className={styles.value}>{formatCurrency(s.remaining_amount)}{paymentScheduleItemId === s.id ? <span className={styles.tick} aria-label=", sélectionnée"> ✓</span> : null}</span>}
                  onClick={() => { setPaymentScheduleItemId(s.id); setPaymentAmount(String(s.remaining_amount)) }}
                />
              ))}
            </ListGroup>
            {paymentScheduleItemId !== '__full__' ? (
              <label className={styles.field}>
                <span>Montant reçu - reste {formatCurrency(paymentModal.schedule.find(s => s.id === paymentScheduleItemId)?.remaining_amount ?? 0)}</span>
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  max={paymentModal.schedule.find(s => s.id === paymentScheduleItemId)?.remaining_amount}
                  value={paymentAmount}
                  onChange={e => setPaymentAmount(e.target.value)}
                />
              </label>
            ) : null}
            <div className={styles.fields}>
              <label className={styles.field}>
                <span>Date de réception</span>
                <input type="date" value={paymentDate} onChange={e => setPaymentDate(e.target.value)} />
              </label>
              <label className={styles.field}>
                <span>Mode de paiement</span>
                <select value={paymentMethod} onChange={e => setPaymentMethod(e.target.value)}>
                  <option value="virement">Virement</option>
                  <option value="cheque">Chèque</option>
                  <option value="cb">Carte</option>
                  <option value="especes">Espèces</option>
                </select>
              </label>
              <label className={styles.field}>
                <span>Référence</span>
                <input type="text" value={paymentRef} onChange={e => setPaymentRef(e.target.value)} placeholder="Facultatif" />
              </label>
            </div>
            {paymentError ? <p className={screen.error} role="alert">{paymentError}</p> : null}
          </div>
        ) : null}
      </Sheet>

      <Sheet
        open={creditNoteModal !== null}
        onOpenChange={(open) => { if (!open && !creditNoteLoading) { setCreditNoteModal(null); setCreditNoteError(null) } }}
        title="Créer un avoir"
        description={creditNoteModal?.invoiceNumber ? `Facture ${creditNoteModal.invoiceNumber}` : creditNoteModal?.invoiceTitle ?? undefined}
        onConfirm={handleCreateCreditNote}
        confirmLabel="Créer le brouillon"
        confirmLoading={creditNoteLoading}
        confirmDisabled={!creditNoteReason.trim() || creditNoteLoading}
      >
        {creditNoteModal ? (
          <div className={styles.detail}>
            <p>Le brouillon reprendra les lignes de la facture émise. Aucun envoi ne sera effectué.</p>
            <label>
              Motif de l&apos;avoir
              <textarea
                value={creditNoteReason}
                onChange={event => setCreditNoteReason(event.target.value)}
                maxLength={500}
                rows={4}
                required
              />
            </label>
            {creditNoteError ? <p className={screen.error} role="alert">{creditNoteError}</p> : null}
          </div>
        ) : null}
      </Sheet>

      {/* ── Facture d'acompte ── */}
      <Sheet
        open={depositModal !== null}
        onOpenChange={(open) => { if (!open && !depositLoading) { setDepositModal(null); setDepositError(null) } }}
        title="Facture d'acompte"
        description={depositModal?.quoteTitle ?? undefined}
        onConfirm={handleGenerateDeposit}
        confirmLabel="Créer l’acompte"
        confirmLoading={depositLoading}
      >
        {depositModal ? (
          <div className={styles.detail}>
            {depositModal.quoteTtc != null ? (
              <div className={styles.total}>
                <small>Montant de l&apos;acompte</small>
                <b>{formatCurrency(depositPreview)}</b>
              </div>
            ) : null}
            <SegmentedControl
              label="Taux d'acompte"
              options={[20, 30, 40, 50].map(p => ({ value: String(p), label: `${p}${NB}%` }))}
              value={[20, 30, 40, 50].includes(depositRate) ? String(depositRate) : ''}
              onChange={(v) => setDepositRate(Number(v))}
            />
            <div className={styles.fields}>
              <label className={styles.field}>
                <span>Autre taux (% du TTC)</span>
                <input type="number" min={1} max={100} inputMode="numeric" value={depositRate} onChange={e => setDepositRate(Math.min(100, Math.max(1, Number(e.target.value))))} />
              </label>
              <label className={styles.field}>
                <span>Échéance de l&apos;acompte</span>
                <input type="date" value={depositDueDate} onChange={e => setDepositDueDate(e.target.value)} />
              </label>
              <label className={styles.field}>
                <span>Échéance du solde</span>
                <input type="date" value={depositBalanceDueDate} onChange={e => setDepositBalanceDueDate(e.target.value)} />
              </label>
            </div>
            {depositError ? <p className={screen.error} role="alert">{depositError}</p> : null}
          </div>
        ) : null}
      </Sheet>

      {/* ── Situations de travaux ── */}
      <Sheet
        open={situationsPanel !== null}
        onOpenChange={(open) => { if (!open) { setSituationsPanel(null); setSituationsSummary(null) } }}
        title="Situations de travaux"
        description={situationsPanel?.quoteTitle ?? undefined}
      >
        {situationsPanel ? (
          <div className={styles.detail}>
            {situationsSummaryLoading ? <p className={screen.sub} role="status">Chargement des situations</p> : null}
            {!situationsSummaryLoading && !situationsSummary ? <p className={screen.sub}>Les situations de ce devis ne se chargent pas. Réessaie.</p> : null}
            {!situationsSummaryLoading && situationsSummary && situationsPanel.chantierId ? (
              <SituationsSection
                chantierId={situationsPanel.chantierId}
                summary={situationsSummary}
                canCreateSituation={canCreateSituation}
                canCreateSolde={canCreateSolde}
                returnTo="/finances?tab=quotes"
              />
            ) : null}
            {!situationsSummaryLoading && situationsSummary && !situationsPanel.chantierId ? (
              <>
                <SituationsSection
                  chantierId=""
                  summary={situationsSummary}
                  canCreateSituation={false}
                  canCreateSolde={false}
                  returnTo="/finances?tab=quotes"
                />
                <p className={screen.sub}>Pour créer une situation, ce devis doit être lié à un chantier.</p>
                <Button variant="secondary" size="md" onClick={() => { const id = situationsPanel.quoteId; setSituationsPanel(null); void run(() => handleCreateChantierFromQuote(id)) }}>Créer le chantier</Button>
              </>
            ) : null}
          </div>
        ) : null}
      </Sheet>

      <Hud
        open={notice !== null && !notice.error}
        onOpenChange={(open) => { if (!open) setNotice(null) }}
        message={notice && !notice.error ? notice.message : ''}
      />
      <Hud
        open={notice !== null && notice.error === true}
        onOpenChange={(open) => { if (!open) setNotice(null) }}
        variant="error"
        message={notice?.error ? notice.message : ''}
        onRetry={() => { setNotice(null); handleRefresh() }}
      />
    </main>
  )
}
