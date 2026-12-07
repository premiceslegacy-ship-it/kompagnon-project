import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { getCurrentOrganizationId } from '@/lib/data/queries/clients'
import { hasPermission } from '@/lib/data/queries/membership'
import {
  isReceivedInvoiceSourcePath,
  RECEIVED_INVOICE_SOURCE_BUCKET,
  RECEIVED_INVOICE_SOURCE_MAX_BYTES,
  safeReceivedInvoiceSourceName,
  verifiedReceivedInvoiceProviderUrl,
} from '@/lib/received-invoice-allocations'

export const dynamic = 'force-dynamic'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PROVIDER_ENDPOINT = () => process.env.SUPER_PDP_API_ENDPOINT?.trim() ?? ''

function notFound() {
  return new NextResponse('Pièce introuvable.', {
    status: 404,
    headers: { 'Cache-Control': 'private, no-store' },
  })
}

function contentDisposition(filename: string | null): string {
  const safe = safeReceivedInvoiceSourceName(filename) ?? 'facture-fournisseur.pdf'
  const fallback = safe.replace(/[^\x20-\x7e]|["\\;]/g, '_') || 'facture-fournisseur.pdf'
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  return `inline; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

export async function GET(_request: NextRequest, { params }: { params: Promise<{ invoiceId: string }> }) {
  const { invoiceId } = await params
  if (!UUID_RE.test(invoiceId)) return notFound()

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) {
    return new NextResponse('Non authentifié.', { status: 401, headers: { 'Cache-Control': 'private, no-store' } })
  }

  const organizationId = await getCurrentOrganizationId()
  if (!organizationId) {
    return new NextResponse('Organisation introuvable.', { status: 403, headers: { 'Cache-Control': 'private, no-store' } })
  }
  if (!await hasPermission('received_invoices.view')) {
    return new NextResponse('Action non autorisée.', { status: 403, headers: { 'Cache-Control': 'private, no-store' } })
  }

  const admin = createAdminClient()
  const { data: invoice, error } = await admin.from('received_invoices')
    .select('id, organization_id, facturx_url, original_source_storage_path, original_source_name')
    .eq('id', invoiceId)
    .eq('organization_id', organizationId)
    .maybeSingle()
  if (error || !invoice) return notFound()

  if (invoice.original_source_storage_path) {
    if (!isReceivedInvoiceSourcePath(invoice.original_source_storage_path, organizationId, invoiceId)) return notFound()
    const { data: file, error: downloadError } = await admin.storage
      .from(RECEIVED_INVOICE_SOURCE_BUCKET)
      .download(invoice.original_source_storage_path)
    if (downloadError || !file || file.size < 5 || file.size > RECEIVED_INVOICE_SOURCE_MAX_BYTES) return notFound()

    const signature = new Uint8Array(await file.slice(0, 5).arrayBuffer())
    if (signature[0] !== 0x25 || signature[1] !== 0x50 || signature[2] !== 0x44 || signature[3] !== 0x46 || signature[4] !== 0x2d) {
      return notFound()
    }

    return new Response(file, {
      status: 200,
      headers: {
        'Cache-Control': 'private, no-store',
        'Content-Disposition': contentDisposition(safeReceivedInvoiceSourceName(invoice.original_source_name)),
        'Content-Length': String(file.size),
        'Content-Type': 'application/pdf',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  }

  const providerUrl = verifiedReceivedInvoiceProviderUrl(invoice.facturx_url, PROVIDER_ENDPOINT())
  if (!providerUrl) return notFound()
  // The provider link is redirected only when it stays on the configured HTTPS
  // API origin. The application never fetches a user/provider-supplied URL.
  return NextResponse.redirect(providerUrl, {
    status: 302,
    headers: {
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
    },
  })
}
