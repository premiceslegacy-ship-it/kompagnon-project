import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { REPRISE_BUCKET, MAX_REPRISE_FILE_BYTES } from '@/lib/setup/reprise-types'
import { loadRepriseSources, resolveHermesJobCapability, sha256Bytes } from '@/lib/setup/reprise-service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function GET(request: Request, context: { params: Promise<{ jobId: string; sourceId: string }> }) {
  const { jobId, sourceId } = await context.params
  if (!uuidPattern.test(jobId) || !uuidPattern.test(sourceId)) return NextResponse.json({ code: 'not_found' }, { status: 404 })
  const access = await resolveHermesJobCapability(request, jobId)
  if (!access) return NextResponse.json({ code: 'unauthorized' }, { status: 401 })
  const { job, organizationId } = access
  if (Date.parse(job.expires_at) <= Date.now()) return NextResponse.json({ code: 'expired' }, { status: 410 })
  if (job.status !== 'processing' || !job.external_consent_at || !job.provider_name) {
    return NextResponse.json({ code: 'job_not_available' }, { status: 409 })
  }
  const { data: sources, error: sourceError } = await loadRepriseSources(organizationId, jobId)
  if (sourceError) return NextResponse.json({ code: 'source_unavailable' }, { status: 503 })
  const source = (sources ?? []).find((item) => item.id === sourceId)
  if (!source || source.mime_type !== 'application/pdf' || source.excluded_at || source.size_bytes > MAX_REPRISE_FILE_BYTES) {
    return NextResponse.json({ code: 'source_not_available' }, { status: 404 })
  }
  const admin = createAdminClient()
  const { data: blob, error: downloadError } = await admin.storage.from(REPRISE_BUCKET).download(source.storage_path)
  if (downloadError || !blob || blob.size !== source.size_bytes) {
    return NextResponse.json({ code: 'source_unavailable' }, { status: 503 })
  }
  const bytes = new Uint8Array(await blob.arrayBuffer())
  if (bytes.byteLength !== source.size_bytes || sha256Bytes(bytes) !== source.sha256) {
    return NextResponse.json({ code: 'source_integrity_failed' }, { status: 503 })
  }
  const safeName = encodeURIComponent(source.filename).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': 'application/pdf',
      'content-length': String(bytes.byteLength),
      'content-disposition': `attachment; filename*=UTF-8''${safeName}`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}
