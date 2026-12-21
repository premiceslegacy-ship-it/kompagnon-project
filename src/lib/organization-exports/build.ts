import JSZip from 'jszip'
import { z } from 'zod'
import { createAdminClient } from '@/lib/supabase/admin'
import { InvoiceIssuanceAuthorityError, renderChantierPdfBufferById, renderContractPdfBufferById, renderInvoicePdfBufferById, renderQuotePdfBufferById } from '@/lib/pdf/server'
import {
  ORGANIZATION_EXPORT_BUCKET,
  ORGANIZATION_EXPORT_KEEP_COUNT,
  ORGANIZATION_EXPORT_MAX_CONTENT_BYTES,
  ORGANIZATION_EXPORT_RETENTION_DAYS,
  type OrganizationExportSummary,
} from './shared'
import type { InvoicePdfResult } from '@/lib/pdf/server'
import { rowsToCsv, sanitizeFileName } from './csv'
import { assertSafeExternalFetchUrl } from '@/lib/security'
import { isValidQuoteAttachmentStoragePath } from '@/lib/quote-attachments'
import {
  isReceivedInvoiceSourcePath,
  RECEIVED_INVOICE_SOURCE_BUCKET,
  RECEIVED_INVOICE_SOURCE_MAX_BYTES,
  safeReceivedInvoiceSourceName,
} from '@/lib/received-invoice-allocations'

type AdminClient = ReturnType<typeof createAdminClient>

type BuildOrganizationExportBundleParams = {
  organizationId: string
  exportId: string
  maxContentBytes?: number
}

type ExportBudget = { usedBytes: number; limitBytes: number }

export class OrganizationExportTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Export trop volumineux : la limite de ${Math.ceil(limitBytes / (1024 * 1024))} Mo est dépassée.`)
    this.name = 'OrganizationExportTooLargeError'
  }
}

function beginExportBudget(limitBytes = ORGANIZATION_EXPORT_MAX_CONTENT_BYTES): ExportBudget {
  return { usedBytes: 0, limitBytes }
}

function reserveExportBytes(budget: ExportBudget, bytes: number) {
  if (budget.usedBytes + bytes > budget.limitBytes) {
    throw new OrganizationExportTooLargeError(budget.limitBytes)
  }
  budget.usedBytes += bytes
}

type BuildOrganizationExportBundleResult = {
  buffer: Buffer
  bundlePath: string
  fileName: string
  summary: OrganizationExportSummary
  sizeBytes: number
}

type ExportAttachment = {
  bucket: string
  storagePath: string
  zipPath: string
  organizationId?: string
}

function isoNow() {
  return new Date().toISOString()
}

function stripSensitiveOrganizationFields(row: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!row) return null
  return {
    ...row,
    pa_api_key_encrypted: row.pa_api_key_encrypted ? '[redacted]' : null,
    pa_webhook_secret: row.pa_webhook_secret ? '[redacted]' : null,
  }
}

function stripCompanyMemoryEmbeddings(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return rows.map((row) => {
    const { embedding: _embedding, ...rest } = row
    return rest
  })
}

function basename(path: string): string {
  const parts = path.split('/')
  return parts[parts.length - 1] || 'file'
}

function extensionFromContentType(contentType: string | null): string {
  if (!contentType) return 'bin'
  if (contentType.includes('png')) return 'png'
  if (contentType.includes('jpeg')) return 'jpg'
  if (contentType.includes('svg')) return 'svg'
  if (contentType.includes('pdf')) return 'pdf'
  if (contentType.includes('json')) return 'json'
  return 'bin'
}

async function blobToBuffer(blob: Blob): Promise<Buffer> {
  return Buffer.from(await blob.arrayBuffer())
}

const MAX_PUBLIC_ASSET_BYTES = 10 * 1024 * 1024

async function downloadFromPublicUrl(url: string): Promise<{ buffer: Buffer; contentType: string | null } | null> {
  const safeUrl = assertSafeExternalFetchUrl(url)
  if (!safeUrl) return null

  try {
    // Manual redirects remain visible as non-2xx responses, keeping the
    // request inside the already validated URL. Count bytes while streaming
    // because Content-Length can be absent or inaccurate.
    const res = await fetch(safeUrl, { signal: AbortSignal.timeout(10_000), redirect: 'manual' })
    if (!res.ok) {
      await res.body?.cancel()
      return null
    }
    if (Number(res.headers.get('content-length') ?? 0) > MAX_PUBLIC_ASSET_BYTES) {
      await res.body?.cancel()
      return null
    }
    if (!res.body) {
      return { buffer: Buffer.alloc(0), contentType: res.headers.get('content-type') }
    }

    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > MAX_PUBLIC_ASSET_BYTES) {
          await reader.cancel()
          return null
        }
        chunks.push(value)
      }

      return {
        buffer: Buffer.concat(chunks, size),
        contentType: res.headers.get('content-type'),
      }
    } catch {
      await reader.cancel().catch(() => {})
      return null
    } finally {
      reader.releaseLock()
    }
  } catch {
    return null
  }
}

async function downloadFromStorage(
  admin: AdminClient,
  budget: ExportBudget,
  bucket: string,
  storagePath: string,
): Promise<{ buffer: Buffer; contentType: string | null } | null> {
  const { data, error } = await admin.storage.from(bucket).download(storagePath)
  if (error || !data) return null
  reserveExportBytes(budget, data.size)
  return {
    buffer: await blobToBuffer(data),
    contentType: data.type || null,
  }
}

const EXPORT_PAGE_SIZE = 500
const EXPORT_ID_BATCH_SIZE = 100
const CHANTIER_RECEIPT_MAX_BYTES = 10 * 1024 * 1024
const CHANTIER_RECEIPTS_BUCKET = 'chantier-photos'

const EXPORT_READ_CONCURRENCY = 4

async function runExportReads<T>(tasks: Array<() => Promise<T>>): Promise<T[]> {
  const results = new Array<T>(tasks.length)
  let nextIndex = 0
  let failed = false
  let failure: unknown

  await Promise.all(Array.from(
    { length: Math.min(EXPORT_READ_CONCURRENCY, tasks.length) },
    async () => {
      while (!failed) {
        const index = nextIndex++
        if (index >= tasks.length) return
        try {
          results[index] = await tasks[index]()
        } catch (error) {
          failed = true
          failure = error
        }
      }
    },
  ))

  if (failed) throw failure
  return results
}

function trackExportRows(budget: ExportBudget, rows: Array<Record<string, unknown>>) {
  for (const row of rows) {
    reserveExportBytes(budget, Buffer.byteLength(JSON.stringify(row) ?? ''))
  }
}


async function fetchOrgRows(
  admin: AdminClient,
  budget: ExportBudget,
  table: string,
  organizationId: string,
  orderBy: string | undefined,
  onError: (message: string) => void,
  select = '*',
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = []
  for (let offset = 0; ; offset += EXPORT_PAGE_SIZE) {
    let query = admin.from(table).select(select).eq('organization_id', organizationId)
    if (orderBy && orderBy !== 'id') query = query.order(orderBy, { ascending: true })
    const { data, error } = await query.order('id', { ascending: true })
      .range(offset, offset + EXPORT_PAGE_SIZE - 1)
      .overrideTypes<Array<Record<string, unknown>>, { merge: false }>()
    if (error) {
      console.error(`[organization-exports] ${table}:`, error.message)
      onError(error.message)
      return rows
    }
    const page = data ?? []
    trackExportRows(budget, page)
    rows.push(...page)
    if (page.length < EXPORT_PAGE_SIZE) return rows
  }
}

async function fetchRowsByForeignKey(
  admin: AdminClient,
  budget: ExportBudget,
  table: string,
  foreignKey: string,
  ids: string[],
  orderBy: string | undefined,
  onError: (message: string) => void,
  select = '*',
): Promise<Array<Record<string, unknown>>> {
  if (ids.length === 0) return []
  const rows: Array<Record<string, unknown>> = []
  for (let idOffset = 0; idOffset < ids.length; idOffset += EXPORT_ID_BATCH_SIZE) {
    const idBatch = ids.slice(idOffset, idOffset + EXPORT_ID_BATCH_SIZE)
    for (let rowOffset = 0; ; rowOffset += EXPORT_PAGE_SIZE) {
      let query = admin.from(table).select(select).in(foreignKey, idBatch)
      if (orderBy && orderBy !== 'id') query = query.order(orderBy, { ascending: true })
      const { data, error } = await query.order('id', { ascending: true })
        .range(rowOffset, rowOffset + EXPORT_PAGE_SIZE - 1)
        .overrideTypes<Array<Record<string, unknown>>, { merge: false }>()
      if (error) {
        console.error(`[organization-exports] ${table}:`, error.message)
        onError(error.message)
        return rows
      }
      const page = data ?? []
      trackExportRows(budget, page)
      rows.push(...page)
      if (page.length < EXPORT_PAGE_SIZE) break
    }
  }
  return rows
}

function addCsvFile(
  zip: JSZip,
  budget: ExportBudget,
  path: string,
  rows: Array<Record<string, unknown>>,
  summary: OrganizationExportSummary,
) {
  const csv = rowsToCsv(rows)
  reserveExportBytes(budget, Buffer.byteLength(csv))
  zip.file(path, csv)
  const key = path.replace(/^csv\//, '').replace(/\.csv$/, '')
  summary.counts[key] = rows.length
}

async function addFileToZip(
  zip: JSZip,
  admin: AdminClient,
  budget: ExportBudget,
  attachment: ExportAttachment,
  summary: OrganizationExportSummary,
  warnings: string[],
) {
  if (attachment.bucket === 'quote-attachments') {
    if (!attachment.organizationId) {
      warnings.push(`Impossible de verifier la propriete de ${attachment.zipPath}.`)
      return
    }
    const { data: ownership, error: ownershipError } = await admin
      .from('quote_attachment_object_ownership')
      .select('object_path')
      .eq('object_path', attachment.storagePath)
      .eq('organization_id', attachment.organizationId)
      .maybeSingle()
    if (ownershipError || !ownership) {
      warnings.push(`Impossible de verifier la propriete de ${attachment.zipPath}.`)
      return
    }
  }
  let result: { buffer: Buffer; contentType: string | null } | null = null

  if (attachment.storagePath) {
    result = await downloadFromStorage(admin, budget, attachment.bucket, attachment.storagePath)
  }

  if (!result) {
    warnings.push(`Impossible de telecharger ${attachment.zipPath}.`)
    return
  }

  zip.file(attachment.zipPath, result.buffer)
  const folder = attachment.zipPath.split('/').slice(0, -1).join('/')
  summary.files[folder] = (summary.files[folder] ?? 0) + 1
}
async function fetchReceivedInvoiceAllocations(
  admin: AdminClient,
  budget: ExportBudget,
  organizationId: string,
  invoiceIds: string[],
  onError: (message: string) => void,
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = []
  for (let idOffset = 0; idOffset < invoiceIds.length; idOffset += EXPORT_ID_BATCH_SIZE) {
    const invoiceIdBatch = invoiceIds.slice(idOffset, idOffset + EXPORT_ID_BATCH_SIZE)
    for (let rowOffset = 0; ; rowOffset += EXPORT_PAGE_SIZE) {
      const { data, error } = await admin.from('received_invoice_allocations')
        .select('*')
        .eq('organization_id', organizationId)
        .in('received_invoice_id', invoiceIdBatch)
        .order('received_invoice_id', { ascending: true })
        .order('position', { ascending: true })
        .order('id', { ascending: true })
        .range(rowOffset, rowOffset + EXPORT_PAGE_SIZE - 1)
      if (error) {
        console.error('[organization-exports] received_invoice_allocations:', error.message)
        onError(error.message)
        return rows
      }
      const page = (data ?? []) as Array<Record<string, unknown>>
      trackExportRows(budget, page)
      rows.push(...page)
      if (page.length < EXPORT_PAGE_SIZE) break
    }
  }
  return rows
}

async function addReceivedInvoiceSourceFile(
  zip: JSZip,
  admin: AdminClient,
  budget: ExportBudget,
  invoice: Record<string, unknown>,
  organizationId: string,
  summary: OrganizationExportSummary,
  warnings: string[],
) {
  const invoiceId = typeof invoice.id === 'string' ? invoice.id : ''
  const storagePath = typeof invoice.original_source_storage_path === 'string'
    ? invoice.original_source_storage_path
    : null
  if (!storagePath) {
    summary.received_invoice_documents_complete = false
    if (typeof invoice.facturx_url === 'string' && invoice.facturx_url.trim()) {
      warnings.push(`La piece originale de la facture ${invoiceId || 'fournisseur'} reste hébergee chez la PDP et n'a pas ete incluse dans l'export.`)
    } else {
      warnings.push(`Aucune pièce originale fournie pour la facture fournisseur ${invoiceId || 'sans identifiant'}.`)
    }
    return
  }
  if (!invoiceId || !isReceivedInvoiceSourcePath(storagePath, organizationId, invoiceId)) {
    summary.received_invoice_documents_complete = false
    warnings.push('Une piece originale de facture fournisseur a un chemin de stockage invalide.')
    return
  }
  const { data: file, error } = await admin.storage.from(RECEIVED_INVOICE_SOURCE_BUCKET).download(storagePath)
  if (error || !file || file.size < 5 || file.size > RECEIVED_INVOICE_SOURCE_MAX_BYTES) {
    summary.received_invoice_documents_complete = false
    warnings.push(`Impossible de telecharger la piece originale de la facture ${invoiceId}.`)
    return
  }
  const signature = new Uint8Array(await file.slice(0, 5).arrayBuffer())
  if (signature[0] !== 0x25 || signature[1] !== 0x50 || signature[2] !== 0x44
    || signature[3] !== 0x46 || signature[4] !== 0x2d) {
    summary.received_invoice_documents_complete = false
    warnings.push(`La piece originale de la facture ${invoiceId} n'est pas un PDF valide.`)
    return
  }
  const sourceName = safeReceivedInvoiceSourceName(typeof invoice.original_source_name === 'string'
    ? invoice.original_source_name
    : null) ?? 'facture-fournisseur.pdf'
  const zipPath = `files/received-invoice-sources/${sanitizeFileName(invoiceId, 'facture')}/${sanitizeFileName(sourceName, 'facture-fournisseur.pdf')}`
  reserveExportBytes(budget, file.size)
  const sourceBuffer = await blobToBuffer(file)
  zip.file(zipPath, sourceBuffer)
  const folder = zipPath.split('/').slice(0, -1).join('/')
  summary.files[folder] = (summary.files[folder] ?? 0) + 1
}
function isValidChantierExpenseReceiptPath(
  path: string,
  organizationId: string,
  chantierId: string,
): boolean {
  const parts = path.split('/')
  return parts.length === 4
    && parts[0] === organizationId
    && parts[1] === 'receipts'
    && parts[2] === chantierId
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.[^/\\\u0000-\u001f]{0,215})?$/i.test(parts[3])
}

async function addChantierExpenseReceiptFile(
  zip: JSZip,
  admin: AdminClient,
  budget: ExportBudget,
  expense: Record<string, unknown>,
  organizationId: string,
  ownedChantierIds: Set<string>,
  summary: OrganizationExportSummary,
  warnings: string[],
) {
  const storagePath = typeof expense.receipt_storage_path === 'string'
    ? expense.receipt_storage_path
    : null
  if (!storagePath) {
    if (expense.receipt_storage_path != null) {
      summary.data_complete = false
      warnings.push(`Le justificatif de la dépense ${String(expense.id ?? '')} a un chemin invalide.`)
    }
    return
  }

  const expenseId = typeof expense.id === 'string' ? expense.id : ''
  const chantierId = typeof expense.chantier_id === 'string' ? expense.chantier_id : ''
  if (expense.organization_id !== organizationId
    || !ownedChantierIds.has(chantierId)
    || !isValidChantierExpenseReceiptPath(storagePath, organizationId, chantierId)) {
    summary.data_complete = false
    warnings.push(`Le justificatif de la dépense ${expenseId || 'sans identifiant'} n'appartient pas à un chantier de l'organisation.`)
    return
  }

  const { data: file, error } = await admin.storage.from(CHANTIER_RECEIPTS_BUCKET).download(storagePath)
  if (error || !file || file.size === 0 || file.size > CHANTIER_RECEIPT_MAX_BYTES) {
    summary.data_complete = false
    warnings.push(`Impossible de télécharger le justificatif de la dépense ${expenseId}.`)
    return
  }

  const zipPath = `files/chantier-expense-receipts/${sanitizeFileName(chantierId, 'chantier')}/${sanitizeFileName(expenseId, 'depense')}-${sanitizeFileName(basename(storagePath), 'justificatif')}`
  reserveExportBytes(budget, file.size)
  const receiptBuffer = await blobToBuffer(file)
  zip.file(zipPath, receiptBuffer)
  const folder = zipPath.split('/').slice(0, -1).join('/')
  summary.files[folder] = (summary.files[folder] ?? 0) + 1
}


function parseQuoteRequestAttachments(
  request: Record<string, unknown>,
  organizationId: string,
): ExportAttachment[] {
  const requestId = String(request.id ?? 'request')
  const rows = Array.isArray(request.attachments) ? request.attachments : []
  const parsed: ExportAttachment[] = []

  rows.forEach((attachment, index) => {
    if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) return
    const row = attachment as Record<string, unknown>
    const candidatePath = typeof row.storage_path === 'string' ? row.storage_path : null
    if (!candidatePath || !isValidQuoteAttachmentStoragePath(candidatePath, organizationId)) return
    const filename = typeof row.filename === 'string' && row.filename.trim()
      ? row.filename.trim()
      : candidatePath.split('/').pop() ?? `piece-jointe-${index + 1}`

    parsed.push({
      bucket: 'quote-attachments',
      storagePath: candidatePath,
      zipPath: `files/quote-attachments/${requestId}/${sanitizeFileName(filename, `piece-jointe-${index + 1}`)}`,
      organizationId,
    })
  })

  return parsed
}

const teamExportProfilesSchema = z.array(z.object({
  id: z.string(),
  full_name: z.string().nullable(),
  email: z.string().nullable(),
  job_title: z.string().nullable(),
}))

async function fetchTeamMembers(
  admin: AdminClient,
  budget: ExportBudget,
  organizationId: string,
  onError: (message: string) => void,
): Promise<Array<Record<string, unknown>>> {
  const memberships = await fetchOrgRows(
    admin,
    budget,
    'memberships',
    organizationId,
    'accepted_at',
    onError,
    `id, organization_id, user_id, role_id, invited_by, accepted_at, is_active, notes, created_at, updated_at, roles ( id, name, slug )`,
  )
  const userIds = memberships
    .map((membership) => membership.user_id)
    .filter((userId): userId is string => typeof userId === 'string')
  const profilesById = new Map<string, z.infer<typeof teamExportProfilesSchema>[number]>()
  if (userIds.length > 0) {
    const profiles = await fetchRowsByForeignKey(
      admin,
      budget,
      'profiles',
      'id',
      userIds,
      'id',
      onError,
      'id, full_name, email, job_title',
    )
    for (const profile of teamExportProfilesSchema.parse(profiles)) {
      profilesById.set(profile.id, profile)
    }
  }

  return memberships.map((row) => {
    const rawRole = row.roles
    const roleValue = Array.isArray(rawRole) ? rawRole[0] : rawRole
    const role = roleValue && typeof roleValue === 'object' && !Array.isArray(roleValue)
      ? roleValue as Record<string, unknown>
      : null
    const profile = typeof row.user_id === 'string' ? profilesById.get(row.user_id) : undefined

    return {
      membership_id: row.id,
      organization_id: row.organization_id,
      user_id: row.user_id,
      role_id: row.role_id,
      role_name: typeof role?.name === 'string' ? role.name : null,
      role_slug: typeof role?.slug === 'string' ? role.slug : null,
      invited_by: row.invited_by,
      accepted_at: row.accepted_at,
      is_active: row.is_active,
      notes: row.notes,
      created_at: row.created_at,
      updated_at: row.updated_at,
      full_name: profile?.full_name ?? null,
      email: profile?.email ?? null,
      job_title: profile?.job_title ?? null,
    }
  })
}

async function fetchOrganizationRecord(
  admin: AdminClient,
  organizationId: string,
): Promise<Record<string, unknown> | null> {
  const { data, error } = await admin.from('organizations').select('*').eq('id', organizationId).single()
  if (error || !data) {
    console.error('[organization-exports] organizations:', error?.message)
    return null
  }
  return stripSensitiveOrganizationFields(data as Record<string, unknown>)
}

async function fetchCompanyMemoryRows(
  admin: AdminClient,
  budget: ExportBudget,
  organizationId: string,
  onError: (message: string) => void,
): Promise<Array<Record<string, unknown>>> {
  const rows = await fetchOrgRows(
    admin,
    budget,
    'company_memory',
    organizationId,
    'created_at',
    onError,
    'id, organization_id, type, content, metadata, source, confidence, is_active, created_at, updated_at',
  )
  return stripCompanyMemoryEmbeddings(rows)
}

async function fetchPdfArtifacts(
  zip: JSZip,
  budget: ExportBudget,
  organizationId: string,
  quoteIds: string[],
  invoiceIds: string[],
  contractIds: string[],
  chantierIds: string[],
  summary: OrganizationExportSummary,
  warnings: string[],
) {
  for (const quoteId of quoteIds) {
    const rendered = await renderQuotePdfBufferById(quoteId, organizationId)
    if (!rendered) {
      warnings.push(`Impossible de regenerer le PDF du devis ${quoteId}.`)
      continue
    }
    reserveExportBytes(budget, rendered.buffer.byteLength)
    zip.file(`pdfs/quotes/${rendered.fileName}`, rendered.buffer)
    summary.files['pdfs/quotes'] = (summary.files['pdfs/quotes'] ?? 0) + 1
  }

  for (const invoiceId of invoiceIds) {
    let rendered: InvoicePdfResult | null
    try {
      rendered = await renderInvoicePdfBufferById(invoiceId, organizationId)
    } catch (error) {
      summary.invoice_documents_complete = false
      if (error instanceof InvoiceIssuanceAuthorityError) {
        warnings.push(`Facture ${invoiceId} : ${error.message}`)
      } else {
        warnings.push(`Impossible de regenerer le PDF de la facture ${invoiceId}.`)
      }
      continue
    }
    if (!rendered) {
      summary.invoice_documents_complete = false
      warnings.push(`Impossible de regenerer le PDF de la facture ${invoiceId}.`)
      continue
    }
    reserveExportBytes(budget, rendered.buffer.byteLength)
    zip.file(`pdfs/invoices/${rendered.fileName}`, rendered.buffer)
    summary.files['pdfs/invoices'] = (summary.files['pdfs/invoices'] ?? 0) + 1
  }

  for (const contractId of contractIds) {
    const rendered = await renderContractPdfBufferById(contractId, organizationId)
    if (!rendered) continue
    reserveExportBytes(budget, rendered.buffer.byteLength)
    zip.file(`pdfs/contracts/${rendered.fileName}`, rendered.buffer)
    summary.files['pdfs/contracts'] = (summary.files['pdfs/contracts'] ?? 0) + 1
  }

  for (const chantierId of chantierIds) {
    const rendered = await renderChantierPdfBufferById(chantierId, organizationId)
    if (!rendered) {
      warnings.push(`Impossible de regenerer le PDF du chantier ${chantierId}.`)
      continue
    }
    reserveExportBytes(budget, rendered.buffer.byteLength)
    zip.file(`pdfs/chantiers/${rendered.fileName}`, rendered.buffer)
    summary.files['pdfs/chantiers'] = (summary.files['pdfs/chantiers'] ?? 0) + 1
  }
}

export async function cleanupOrganizationExports(
  admin: AdminClient,
  organizationId: string,
) {
  const { data, error } = await admin
    .from('organization_exports')
    .select('id, status, bundle_path, created_at, expires_at')
    .eq('organization_id', organizationId)
    .order('created_at', { ascending: false })

  if (error || !data) {
    if (error) console.error('[organization-exports] cleanup:', error.message)
    return
  }

  const now = Date.now()
  const readyRows = data.filter((row) => row.status === 'ready')
  const rowsToExpire = readyRows.filter((row, index) => {
    const expiresAt = row.expires_at ? new Date(row.expires_at).getTime() : null
    const isPastRetention = expiresAt !== null && expiresAt <= now
    const exceedsKeepCount = index >= ORGANIZATION_EXPORT_KEEP_COUNT
    return isPastRetention || exceedsKeepCount
  })

  for (const row of rowsToExpire) {
    if (row.bundle_path) {
      await admin.storage.from(ORGANIZATION_EXPORT_BUCKET).remove([row.bundle_path])
    }

    await admin
      .from('organization_exports')
      .update({
        status: 'expired',
        bundle_path: null,
      })
      .eq('id', row.id)
  }
}

export async function buildOrganizationExportBundle({
  organizationId,
  exportId,
  maxContentBytes,
}: BuildOrganizationExportBundleParams): Promise<BuildOrganizationExportBundleResult> {
  const admin = createAdminClient()
  const zip = new JSZip()
  const budget = beginExportBudget(maxContentBytes)
  const fetchOrgRowsForExport = (
    table: string,
    organizationId: string,
    orderBy: string | undefined,
    onError: (message: string) => void,
    select?: string,
  ) => fetchOrgRows(admin, budget, table, organizationId, orderBy, onError, select)
  const fetchRowsByForeignKeyForExport = (
    table: string,
    foreignKey: string,
    ids: string[],
    orderBy: string | undefined,
    onError: (message: string) => void,
    select?: string,
  ) => fetchRowsByForeignKey(admin, budget, table, foreignKey, ids, orderBy, onError, select)
  const summary: OrganizationExportSummary = {
    counts: {},
    files: {},
    warnings: [],
    data_complete: true,
    received_invoice_documents_complete: true,
    invoice_documents_complete: true,
  }
  const recordIncompleteRead = (table: string, errorMessage: string) => {
    summary.data_complete = false
    const warning = `Impossible de verifier l’integralite des donnees exportees (${table}).`
    if (!summary.warnings.includes(warning)) summary.warnings.push(warning)
    console.error(`[organization-exports] ${table}:`, errorMessage)
  }
  const onReadError = (table: string) => (errorMessage: string) => recordIncompleteRead(table, errorMessage)

  const organization = await fetchOrganizationRecord(admin, organizationId)
  if (!organization) {
    throw new Error('Organisation introuvable pour cet export.')
  }
  trackExportRows(budget, [organization])


  const [
    roles,
    invitations,
    clients,
    quoteRequests,
    quotes,
    invoices,
    reminders,
    reminderDispatches,
    payments,
    recurringInvoices,
    invoiceSchedules,
    contracts,
    chantiers,
    chantierExpenses,
    chantierEquipes,
    materials,
    laborRates,
    prestationTypes,
    materialPriceVariants,
    emailTemplates,
    importJobs,
    activityLog,
    companyMemory,
    goals,
    receivedInvoices,
    paStatusEvents,
    teamMembers,
  ] = await runExportReads([
    () => fetchOrgRowsForExport('roles', organizationId, 'position', onReadError('roles')),
    () => fetchOrgRowsForExport('invitations', organizationId, 'created_at', onReadError('invitations')),
    () => fetchOrgRowsForExport('clients', organizationId, 'created_at', onReadError('clients')),
    () => fetchOrgRowsForExport('quote_requests', organizationId, 'created_at', onReadError('quote_requests')),
    () => fetchOrgRowsForExport('quotes', organizationId, 'created_at', onReadError('quotes')),
    () => fetchOrgRowsForExport('invoices', organizationId, 'created_at', (errorMessage) => {
      summary.invoice_documents_complete = false
      recordIncompleteRead('invoices', errorMessage)
    }),
    () => fetchOrgRowsForExport('reminders', organizationId, 'created_at', onReadError('reminders')),
    () => fetchOrgRowsForExport('document_reminder_dispatches', organizationId, 'created_at', onReadError('document_reminder_dispatches')),
    () => fetchOrgRowsForExport('payments', organizationId, 'created_at', onReadError('payments')),
    () => fetchOrgRowsForExport('recurring_invoices', organizationId, 'created_at', onReadError('recurring_invoices')),
    () => fetchOrgRowsForExport('invoice_schedules', organizationId, 'created_at', onReadError('invoice_schedules')),
    () => fetchOrgRowsForExport('contracts', organizationId, 'created_at', onReadError('contracts')),
    () => fetchOrgRowsForExport('chantiers', organizationId, 'created_at', onReadError('chantiers')),
    () => fetchOrgRowsForExport('chantier_expenses', organizationId, 'expense_date', onReadError('chantier_expenses')),
    () => fetchOrgRowsForExport('chantier_equipes', organizationId, 'created_at', onReadError('chantier_equipes')),
    () => fetchOrgRowsForExport('materials', organizationId, 'created_at', onReadError('materials')),
    () => fetchOrgRowsForExport('labor_rates', organizationId, 'created_at', onReadError('labor_rates')),
    () => fetchOrgRowsForExport('prestation_types', organizationId, 'created_at', onReadError('prestation_types')),
    () => fetchOrgRowsForExport('material_price_variants', organizationId, 'position', onReadError('material_price_variants')),
    () => fetchOrgRowsForExport('email_templates', organizationId, 'created_at', onReadError('email_templates')),
    () => fetchOrgRowsForExport('import_jobs', organizationId, 'created_at', onReadError('import_jobs')),
    () => fetchOrgRowsForExport('activity_log', organizationId, 'created_at', onReadError('activity_log')),
    () => fetchCompanyMemoryRows(admin, budget, organizationId, onReadError('company_memory')),
    () => fetchOrgRowsForExport('goals', organizationId, 'created_at', onReadError('goals')),
    () => fetchOrgRowsForExport('received_invoices', organizationId, 'created_at', (errorMessage) => {
      summary.received_invoice_documents_complete = false
      recordIncompleteRead('received_invoices', errorMessage)
    }),
    () => fetchOrgRowsForExport('pa_status_events', organizationId, 'created_at', onReadError('pa_status_events')),
    () => fetchTeamMembers(admin, budget, organizationId, (errorMessage) => {
      recordIncompleteRead('memberships or profiles', errorMessage)
    }),
  ])

  const quoteIds = quotes.map((row) => String(row.id))
  const invoiceIds = invoices.map((row) => String(row.id))
  const contractIds = contracts.map((row) => String(row.id))
  const recurringInvoiceIds = recurringInvoices.map((row) => String(row.id))
  const chantierIds = chantiers.map((row) => String(row.id))
  const chantierEquipeIds = chantierEquipes.map((row) => String(row.id))
  const prestationTypeIds = prestationTypes.map((row) => String(row.id))
  const receivedInvoiceIds = receivedInvoices.map((row) => String(row.id))
  const ownedChantierIds = new Set(
    chantiers
      .map((chantier) => chantier.id)
      .filter((id): id is string => typeof id === 'string'),
  )

  const [
    quoteSections,
    quoteItems,
    invoiceItems,
    recurringInvoiceItems,
    chantierTaches,
    chantierPointages,
    chantierNotes,
    chantierPhotos,
    chantierEquipeMembres,
    chantierEquipeChantiers,
    chantierPlannings,
    prestationTypeItems,
    receivedInvoiceAllocations,
  ] = await runExportReads([
    () => fetchRowsByForeignKeyForExport('quote_sections', 'quote_id', quoteIds, 'position', onReadError('quote_sections')),
    () => fetchRowsByForeignKeyForExport('quote_items', 'quote_id', quoteIds, 'position', onReadError('quote_items')),
    () => fetchRowsByForeignKeyForExport('invoice_items', 'invoice_id', invoiceIds, 'position', onReadError('invoice_items')),
    () => fetchRowsByForeignKeyForExport('recurring_invoice_items', 'recurring_invoice_id', recurringInvoiceIds, 'position', onReadError('recurring_invoice_items')),
    () => fetchRowsByForeignKeyForExport('chantier_taches', 'chantier_id', chantierIds, 'position', onReadError('chantier_taches')),
    () => fetchRowsByForeignKeyForExport('chantier_pointages', 'chantier_id', chantierIds, 'date', onReadError('chantier_pointages')),
    () => fetchRowsByForeignKeyForExport('chantier_notes', 'chantier_id', chantierIds, 'created_at', onReadError('chantier_notes')),
    () => fetchRowsByForeignKeyForExport('chantier_photos', 'chantier_id', chantierIds, 'created_at', onReadError('chantier_photos')),
    () => fetchRowsByForeignKeyForExport('chantier_equipe_membres', 'equipe_id', chantierEquipeIds, 'created_at', onReadError('chantier_equipe_membres')),
    () => fetchRowsByForeignKeyForExport('chantier_equipe_chantiers', 'equipe_id', chantierEquipeIds, 'created_at', onReadError('chantier_equipe_chantiers')),
    () => fetchRowsByForeignKeyForExport('chantier_plannings', 'chantier_id', chantierIds, 'planned_date', onReadError('chantier_plannings')),
    () => fetchRowsByForeignKeyForExport('prestation_type_items', 'prestation_type_id', prestationTypeIds, 'position', onReadError('prestation_type_items')),
    () => fetchReceivedInvoiceAllocations(admin, budget, organizationId, receivedInvoiceIds, (errorMessage) => {
      summary.received_invoice_documents_complete = false
      recordIncompleteRead('received_invoice_allocations', errorMessage)
    }),
  ])

  addCsvFile(zip, budget, 'csv/organization.csv', organization ? [organization] : [], summary)
  addCsvFile(zip, budget, 'csv/team_members.csv', teamMembers, summary)
  addCsvFile(zip, budget, 'csv/roles.csv', roles, summary)
  addCsvFile(zip, budget, 'csv/invitations.csv', invitations, summary)
  addCsvFile(zip, budget, 'csv/clients.csv', clients, summary)
  addCsvFile(zip, budget, 'csv/quote_requests.csv', quoteRequests, summary)
  addCsvFile(zip, budget, 'csv/quotes.csv', quotes, summary)
  addCsvFile(zip, budget, 'csv/quote_sections.csv', quoteSections, summary)
  addCsvFile(zip, budget, 'csv/quote_items.csv', quoteItems, summary)
  addCsvFile(zip, budget, 'csv/invoices.csv', invoices, summary)
  addCsvFile(zip, budget, 'csv/invoice_items.csv', invoiceItems, summary)
  addCsvFile(zip, budget, 'csv/reminders.csv', reminders, summary)
  addCsvFile(zip, budget, 'csv/document_reminder_dispatches.csv', reminderDispatches, summary)
  addCsvFile(zip, budget, 'csv/payments.csv', payments, summary)
  addCsvFile(zip, budget, 'csv/recurring_invoices.csv', recurringInvoices, summary)
  addCsvFile(zip, budget, 'csv/recurring_invoice_items.csv', recurringInvoiceItems, summary)
  addCsvFile(zip, budget, 'csv/invoice_schedules.csv', invoiceSchedules, summary)
  addCsvFile(zip, budget, 'csv/contracts.csv', contracts, summary)
  addCsvFile(zip, budget, 'csv/chantiers.csv', chantiers, summary)
  addCsvFile(zip, budget, 'csv/chantier_expenses.csv', chantierExpenses, summary)
  addCsvFile(zip, budget, 'csv/chantier_taches.csv', chantierTaches, summary)
  addCsvFile(zip, budget, 'csv/chantier_pointages.csv', chantierPointages, summary)
  addCsvFile(zip, budget, 'csv/chantier_notes.csv', chantierNotes, summary)
  addCsvFile(zip, budget, 'csv/chantier_photos.csv', chantierPhotos, summary)
  addCsvFile(zip, budget, 'csv/chantier_equipes.csv', chantierEquipes, summary)
  addCsvFile(zip, budget, 'csv/chantier_equipe_membres.csv', chantierEquipeMembres, summary)
  addCsvFile(zip, budget, 'csv/chantier_equipe_chantiers.csv', chantierEquipeChantiers, summary)
  addCsvFile(zip, budget, 'csv/chantier_plannings.csv', chantierPlannings, summary)
  addCsvFile(zip, budget, 'csv/catalog_materials.csv', materials, summary)
  addCsvFile(zip, budget, 'csv/catalog_labor_rates.csv', laborRates, summary)
  addCsvFile(zip, budget, 'csv/catalog_prestation_types.csv', prestationTypes, summary)
  addCsvFile(zip, budget, 'csv/catalog_prestation_type_items.csv', prestationTypeItems, summary)
  addCsvFile(zip, budget, 'csv/catalog_material_price_variants.csv', materialPriceVariants, summary)
  addCsvFile(zip, budget, 'csv/email_templates.csv', emailTemplates, summary)
  addCsvFile(zip, budget, 'csv/import_jobs.csv', importJobs, summary)
  addCsvFile(zip, budget, 'csv/activity_log.csv', activityLog, summary)
  addCsvFile(zip, budget, 'csv/company_memory.csv', companyMemory, summary)
  addCsvFile(zip, budget, 'csv/goals.csv', goals, summary)
  addCsvFile(zip, budget, 'csv/received_invoices.csv', receivedInvoices, summary)
  addCsvFile(zip, budget, 'csv/received_invoice_allocations.csv', receivedInvoiceAllocations, summary)
  addCsvFile(zip, budget, 'csv/pa_status_events.csv', paStatusEvents, summary)

  const warnings = summary.warnings

  const logoUrl = typeof organization.logo_url === 'string' ? organization.logo_url : null
  if (logoUrl) {
    const logoResult = await downloadFromPublicUrl(logoUrl)
    if (logoResult) {
      const ext = extensionFromContentType(logoResult.contentType)
      reserveExportBytes(budget, logoResult.buffer.byteLength)
      zip.file(`files/logos/${sanitizeFileName(String(organization.name ?? 'logo'), 'logo')}.${ext}`, logoResult.buffer)
      summary.files['files/logos'] = (summary.files['files/logos'] ?? 0) + 1
    } else {
      warnings.push('Impossible de telecharger le logo de l organisation.')
    }
  }

  for (const photo of chantierPhotos) {
    const storagePath = typeof photo.storage_path === 'string' ? photo.storage_path : null
    if (!storagePath) continue
    await addFileToZip(
      zip,
      admin,
      budget,
      {
        bucket: 'chantier-photos',
        storagePath,
        zipPath: `files/chantier-photos/${String(photo.chantier_id ?? 'chantier')}/${sanitizeFileName(basename(storagePath), 'photo')}`,
      },
      summary,
      warnings,
    )
  }
  for (const expense of chantierExpenses) {
    await addChantierExpenseReceiptFile(
      zip,
      admin,
      budget,
      expense,
      organizationId,
      ownedChantierIds,
      summary,
      warnings,
    )
  }


  for (const quoteRequest of quoteRequests) {
    const rawAttachments = Array.isArray(quoteRequest.attachments) ? quoteRequest.attachments : []
    const attachments = parseQuoteRequestAttachments(quoteRequest, organizationId)
    const hasUnresolvedReference = (typeof quoteRequest.attachment_url === 'string' && quoteRequest.attachment_url.length > 0)
      || rawAttachments.some((attachment) => {
        if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) return true
        const row = attachment as Record<string, unknown>
        return typeof row.public_url === 'string'
          || (typeof row.storage_path === 'string' && !isValidQuoteAttachmentStoragePath(row.storage_path, organizationId))
      })
    if (hasUnresolvedReference) {
      warnings.push(`Une piece jointe historique de la demande ${String(quoteRequest.id ?? '')} requiert une migration verifiee.`)
    }
    for (const attachment of attachments) {
      await addFileToZip(zip, admin, budget, attachment, summary, warnings)
    }
  }
  for (const invoice of receivedInvoices) {
    await addReceivedInvoiceSourceFile(zip, admin, budget, invoice, organizationId, summary, warnings)
  }

  await fetchPdfArtifacts(zip, budget, organizationId, quoteIds, invoiceIds, contractIds, chantierIds, summary, warnings)

  summary.warnings = warnings

  const generatedAt = isoNow()
  const fileName = `${sanitizeFileName(String(organization.name ?? organizationId), 'organisation')}-export-${generatedAt.slice(0, 10)}.zip`
  const bundlePath = `${organizationId}/${generatedAt}/${sanitizeFileName(exportId, 'export')}-${fileName}`

  const manifest = JSON.stringify(
    {
      export_id: exportId,
      organization_id: organizationId,
      organization_name: organization.name ?? null,
      generated_at: generatedAt,
      retention_days: ORGANIZATION_EXPORT_RETENTION_DAYS,
      counts: summary.counts,
      files: summary.files,
      data_complete: summary.data_complete,
      invoice_documents_complete: summary.invoice_documents_complete,
      received_invoice_documents_complete: summary.received_invoice_documents_complete,
      warnings: summary.warnings,
    },
    null,
    2,
  )
  reserveExportBytes(budget, Buffer.byteLength(manifest))
  zip.file('manifest.json', manifest)

  const uint8Array = await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  })

  const buffer = Buffer.from(uint8Array.buffer, uint8Array.byteOffset, uint8Array.byteLength)
  return {
    buffer,
    bundlePath,
    fileName,
    summary,
    sizeBytes: buffer.byteLength,
  }
}
