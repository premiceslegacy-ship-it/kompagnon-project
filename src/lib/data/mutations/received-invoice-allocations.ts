'use server'

import { revalidatePath } from 'next/cache'
import type { ChantierExpenseCategory } from '@/lib/chantier-expense-categories'
import { z } from 'zod'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { getCurrentOrganizationId } from '@/lib/data/queries/clients'
import { hasPermission } from '@/lib/data/queries/membership'
import {
  centsToMoney,
  isReceivedInvoiceSourcePath,
  moneyToCents,
  parseMoneyInputToCents,
  providerReceivedInvoiceSourceName,
  RECEIVED_INVOICE_MAX_HT_CENTS,
  RECEIVED_INVOICE_SOURCE_BUCKET,
  RECEIVED_INVOICE_SOURCE_MAX_BYTES,
  receivedInvoiceAllocationsSchema,
  safeReceivedInvoiceSourceName,
  verifiedReceivedInvoiceProviderUrl,
  type ReceivedInvoiceAllocation,
  type LoadedReceivedInvoiceAllocation,
} from '@/lib/received-invoice-allocations'

const UUID_SCHEMA = z.string().uuid()
const PROVIDER_ENDPOINT = () => process.env.SUPER_PDP_API_ENDPOINT?.trim() ?? ''
const MANUAL_SOURCE_FIELDS = ['supplierName', 'invoiceNumber', 'invoiceDate', 'totalHt', 'totalTva', 'file'] as const
const MANUAL_INVOICE_TEXT_SCHEMA = z.object({
  supplierName: z.string().trim().min(1).max(200),
  invoiceNumber: z.string().trim().min(1).max(100),
  invoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`)
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
  }),
}).strict()

function oneText(formData: FormData, key: string): string | null {
  const values = formData.getAll(key)
  if (values.length !== 1 || typeof values[0] !== 'string') return null
  return values[0]
}

function hasOnlyFields(formData: FormData, allowed: readonly string[]): boolean {
  return [...formData.keys()].every((key) => allowed.includes(key))
}


async function hasPdfSignature(file: File): Promise<boolean> {
  if (file.size < 5 || file.size > RECEIVED_INVOICE_SOURCE_MAX_BYTES) return false
  const bytes = new Uint8Array(await file.slice(0, 5).arrayBuffer())
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d
}

function fileFromFormData(formData: FormData): File | null {
  if (!hasOnlyFields(formData, ['file'])) return null
  const values = formData.getAll('file')
  return values.length === 1 && values[0] instanceof File ? values[0] : null
}

function uploadPath(organizationId: string, invoiceId: string): string {
  return `${organizationId}/received-invoices/${invoiceId}/${crypto.randomUUID()}.pdf`
}

async function removeOwnedSourceObject(path: string): Promise<void> {
  const admin = createAdminClient()
  const { error } = await admin.storage.from(RECEIVED_INVOICE_SOURCE_BUCKET).remove([path])
  if (error) console.error('[received-invoice-source] cleanup failed', { error: error.message })
}

export async function loadReceivedInvoiceAllocation(invoiceId: string): Promise<{
  error: string | null
  allocations: LoadedReceivedInvoiceAllocation[]
  sourceAvailable: boolean
  sourceName: string | null
}> {
  if (!UUID_SCHEMA.safeParse(invoiceId).success) {
    return { error: 'Facture introuvable.', allocations: [], sourceAvailable: false, sourceName: null }
  }
  if (!await hasPermission('received_invoices.view')) {
    return { error: 'Action non autorisée.', allocations: [], sourceAvailable: false, sourceName: null }
  }

  const organizationId = await getCurrentOrganizationId()
  if (!organizationId) return { error: 'Organisation introuvable.', allocations: [], sourceAvailable: false, sourceName: null }

  const supabase = await createClient()
  const [{ data: invoice, error: invoiceError }, { data: rows, error: allocationError }] = await Promise.all([
    supabase.from('received_invoices')
      .select('id, organization_id, chantier_id, total_ht, original_source_storage_path, original_source_name, facturx_url')
      .eq('id', invoiceId)
      .eq('organization_id', organizationId)
      .maybeSingle(),
    supabase.from('received_invoice_allocations')
      .select('id, chantier_id, category, label, amount_ht_cents, vat_rate')
      .eq('received_invoice_id', invoiceId)
      .eq('organization_id', organizationId)
      .order('position', { ascending: true }),
  ])

  if (invoiceError || allocationError) {
    console.error('[loadReceivedInvoiceAllocation]', { invoiceError, allocationError })
    return { error: 'Impossible de charger la ventilation de la facture.', allocations: [], sourceAvailable: false, sourceName: null }
  }
  if (!invoice) return { error: 'Facture introuvable ou non autorisée.', allocations: [], sourceAvailable: false, sourceName: null }

  const providerUrl = verifiedReceivedInvoiceProviderUrl(invoice.facturx_url, PROVIDER_ENDPOINT())
  const hasStoragePath = typeof invoice.original_source_storage_path === 'string'
  const validStoragePath = hasStoragePath
    && isReceivedInvoiceSourcePath(invoice.original_source_storage_path, organizationId, invoiceId)
  const sourceName = hasStoragePath
    ? validStoragePath ? safeReceivedInvoiceSourceName(invoice.original_source_name) : null
    : providerReceivedInvoiceSourceName(invoice.facturx_url, PROVIDER_ENDPOINT())
  const allocationRows = rows?.length ? rows : invoice.chantier_id ? [{
    id: undefined,
    chantier_id: invoice.chantier_id,
    category: 'autre' as const,
    label: 'Facture non ventilée',
    amount_ht_cents: Math.round((invoice.total_ht ?? 0) * 100),
    vat_rate: null,
  }] : []
  return {
    error: null,
    allocations: allocationRows.map((row) => ({
      id: row.id,
      chantierId: row.chantier_id,
      category: row.category as ChantierExpenseCategory,
      label: row.label,
      amountHt: centsToMoney(Number(row.amount_ht_cents)),
      vatRate: row.vat_rate === null ? null : Number(row.vat_rate),
    })),
    sourceAvailable: hasStoragePath ? validStoragePath : providerUrl !== null,
    sourceName,
  }
}

export async function saveReceivedInvoiceAllocation(
  invoiceId: string,
  allocations: ReceivedInvoiceAllocation[],
): Promise<{ error: string | null }> {
  if (!UUID_SCHEMA.safeParse(invoiceId).success) return { error: 'Facture introuvable.' }
  const parsed = receivedInvoiceAllocationsSchema.safeParse(allocations)
  if (!parsed.success) return { error: 'Vérifiez les lignes de ventilation et leurs montants.' }

  const normalized: Array<{
    chantier_id: string
    category: ChantierExpenseCategory
    label: string
    amount_ht_cents: number
    vat_rate: number
  }> = []
  for (const allocation of parsed.data) {
    const amountHtCents = moneyToCents(allocation.amountHt)
    if (amountHtCents === null) return { error: 'Un montant de ventilation est invalide.' }
    normalized.push({
      chantier_id: allocation.chantierId,
      category: allocation.category,
      label: allocation.label.trim(),
      amount_ht_cents: amountHtCents,
      vat_rate: allocation.vatRate,
    })
  }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Non authentifié.' }
  const organizationId = await getCurrentOrganizationId()
  if (!organizationId) return { error: 'Organisation introuvable.' }
  if (!await hasPermission('received_invoices.process') || !await hasPermission('chantiers.expenses.edit')) {
    return { error: 'Action non autorisée.' }
  }

  const { error } = await supabase.rpc('save_received_invoice_allocations', {
    p_invoice_id: invoiceId,
    p_allocations: normalized,
  })
  if (error) {
    console.error('[saveReceivedInvoiceAllocation]', { code: error.code })
    if (error.code === '42501') return { error: 'Action non autorisée ou organisation indisponible.' }
    if (error.code === 'P0002') return { error: 'Facture introuvable ou non autorisée.' }
    if (error.code === '23514' || error.code === '22023' || error.code === '23503') {
      return { error: 'Les montants, la TVA ou les chantiers ne correspondent pas à la facture.' }
    }
    return { error: 'Impossible d’enregistrer la ventilation de la facture.' }
  }

  revalidatePath('/finances')
  revalidatePath('/chantiers')
  revalidatePath('/chantiers/[chantierId]', 'page')
  return { error: null }
}

export async function uploadReceivedInvoiceSource(
  invoiceId: string,
  formData: FormData,
): Promise<{ error: string | null }> {
  if (!UUID_SCHEMA.safeParse(invoiceId).success) return { error: 'Facture introuvable.' }
  const file = fileFromFormData(formData)
  if (!file) return { error: 'Sélectionnez un seul fichier PDF.' }
  if (!await hasPdfSignature(file)) return { error: 'Le fichier doit être un PDF valide de 10 Mo maximum.' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Non authentifié.' }
  const organizationId = await getCurrentOrganizationId()
  if (!organizationId) return { error: 'Organisation introuvable.' }
  if (!await hasPermission('received_invoices.process')) return { error: 'Action non autorisée.' }

  const admin = createAdminClient()
  const { data: invoice, error: invoiceError } = await admin.from('received_invoices')
    .select('id, original_source_storage_path')
    .eq('id', invoiceId)
    .eq('organization_id', organizationId)
    .maybeSingle()
  if (invoiceError || !invoice) return { error: 'Facture introuvable ou non autorisée.' }
  if (invoice.original_source_storage_path) return { error: 'Une pièce PDF originale est déjà enregistrée.' }

  const sourceName = safeReceivedInvoiceSourceName(file.name) ?? 'facture-fournisseur.pdf'
  const path = uploadPath(organizationId, invoiceId)
  const { error: uploadError } = await admin.storage.from(RECEIVED_INVOICE_SOURCE_BUCKET).upload(path, file, {
    upsert: false,
    contentType: 'application/pdf',
    cacheControl: '0',
  })
  if (uploadError) {
    console.error('[uploadReceivedInvoiceSource] storage upload failed', { organizationId })
    return { error: 'Impossible d’enregistrer la pièce PDF.' }
  }

  const { data: updated, error: updateError } = await admin.from('received_invoices')
    .update({ original_source_storage_path: path, original_source_name: sourceName })
    .eq('id', invoiceId)
    .eq('organization_id', organizationId)
    .is('original_source_storage_path', null)
    .select('id')
    .maybeSingle()

  if (updateError || !updated) {
    const { data: committed, error: verifyError } = await admin.from('received_invoices')
      .select('id')
      .eq('id', invoiceId)
      .eq('organization_id', organizationId)
      .eq('original_source_storage_path', path)
      .maybeSingle()
    if (verifyError) {
      console.error('[uploadReceivedInvoiceSource] commit verification failed', { organizationId, code: verifyError.code })
      return { error: 'Impossible de confirmer l’association de la pièce; elle a été conservée par sécurité.' }
    }
    if (!committed) await removeOwnedSourceObject(path)
    if (committed) {
      revalidatePath('/finances')
      revalidatePath('/chantiers')
      revalidatePath('/chantiers/[chantierId]', 'page')
      return { error: null }
    }
    return { error: 'Impossible d’associer la pièce à la facture.' }
  }

  revalidatePath('/finances')
  revalidatePath('/chantiers')
  revalidatePath('/chantiers/[chantierId]', 'page')
  return { error: null }
}

export async function createManualReceivedInvoice(formData: FormData): Promise<{
  error: string | null
  invoiceId?: string
}> {
  if (!hasOnlyFields(formData, MANUAL_SOURCE_FIELDS)) {
    return { error: 'Le formulaire de facture est invalide.' }
  }
  const textFields = {
    supplierName: oneText(formData, 'supplierName'),
    invoiceNumber: oneText(formData, 'invoiceNumber'),
    invoiceDate: oneText(formData, 'invoiceDate'),
  }
  const textParsed = MANUAL_INVOICE_TEXT_SCHEMA.safeParse(textFields)
  const totalHtText = oneText(formData, 'totalHt')
  const totalTvaText = oneText(formData, 'totalTva')
  const totalHtCents = totalHtText === null ? null : parseMoneyInputToCents(totalHtText)
  const totalTvaCents = totalTvaText === null ? null : parseMoneyInputToCents(totalTvaText)
  const fileValues = formData.getAll('file')
  const file = fileValues.length === 1 && fileValues[0] instanceof File ? fileValues[0] : null

  if (!textParsed.success || totalHtCents === null || totalHtCents <= 0
    || totalHtCents > RECEIVED_INVOICE_MAX_HT_CENTS
    || totalTvaCents === null || totalTvaCents < 0
    || totalHtCents + totalTvaCents > RECEIVED_INVOICE_MAX_HT_CENTS
    || !file || !await hasPdfSignature(file)) {
    return { error: 'Renseignez une facture valide et joignez son PDF original (10 Mo maximum).' }
  }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Non authentifié.' }
  const organizationId = await getCurrentOrganizationId()
  if (!organizationId) return { error: 'Organisation introuvable.' }
  if (!await hasPermission('received_invoices.process')) return { error: 'Action non autorisée.' }

  const invoiceId = crypto.randomUUID()
  const sourceName = safeReceivedInvoiceSourceName(file.name) ?? 'facture-fournisseur.pdf'
  const path = uploadPath(organizationId, invoiceId)
  const admin = createAdminClient()
  const { error: uploadError } = await admin.storage.from(RECEIVED_INVOICE_SOURCE_BUCKET).upload(path, file, {
    upsert: false,
    contentType: 'application/pdf',
    cacheControl: '0',
  })
  if (uploadError) {
    console.error('[createManualReceivedInvoice] storage upload failed', { organizationId })
    return { error: 'Impossible d’enregistrer la pièce PDF.' }
  }

  const { data: inserted, error: insertError } = await admin.from('received_invoices')
    .insert({
      id: invoiceId,
      organization_id: organizationId,
      source_type: 'manual',
      pa_message_id: null,
      pa_received_at: null,
      supplier_siren: null,
      supplier_siret: null,
      supplier_name: textParsed.data.supplierName,
      supplier_vat: null,
      invoice_number: textParsed.data.invoiceNumber,
      invoice_date: textParsed.data.invoiceDate,
      due_date: null,
      total_ht: centsToMoney(totalHtCents),
      total_tva: centsToMoney(totalTvaCents),
      total_ttc: centsToMoney(totalHtCents + totalTvaCents),
      status: 'received',
      rejection_reason: null,
      accounted_at: null,
      accounted_by: null,
      facturx_url: null,
      original_source_storage_path: path,
      original_source_name: sourceName,
    })
    .select('id')
    .single()

  if (insertError || !inserted) {
    console.error('[createManualReceivedInvoice] database insert failed', { organizationId, code: insertError?.code })
    const { data: committed, error: verifyError } = await admin.from('received_invoices')
      .select('id')
      .eq('id', invoiceId)
      .eq('organization_id', organizationId)
      .eq('original_source_storage_path', path)
      .maybeSingle()
    if (verifyError) {
      console.error('[createManualReceivedInvoice] commit verification failed', { organizationId, code: verifyError.code })
      return { error: 'Impossible de confirmer la facture; la pièce a été conservée par sécurité.' }
    }
    if (committed) {
      revalidatePath('/finances')
      return { error: null, invoiceId }
    }
    await removeOwnedSourceObject(path)
    return { error: 'Impossible d’enregistrer la facture fournisseur.' }
  }

  revalidatePath('/finances')
  return { error: null, invoiceId: inserted.id }
}
