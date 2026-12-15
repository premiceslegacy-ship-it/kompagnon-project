import { NextResponse } from 'next/server'
import { MAX_REPRISE_FILE_BYTES, MAX_REPRISE_FILES, MAX_REPRISE_PROPOSAL_BYTES, MAX_REPRISE_QUOTE_LINES, MAX_REPRISE_RECORDS, MAX_REPRISE_TOTAL_BYTES, REPRISE_PROTOCOL } from '@/lib/setup/reprise-types'
import { loadRepriseSources, resolveHermesJobCapability } from '@/lib/setup/reprise-service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function GET(request: Request, context: { params: Promise<{ jobId: string }> }) {
  const { jobId } = await context.params
  if (!uuidPattern.test(jobId)) return NextResponse.json({ code: 'not_found' }, { status: 404 })
  const access = await resolveHermesJobCapability(request, jobId)
  if (!access) return NextResponse.json({ code: 'unauthorized' }, { status: 401 })
  const { job, organizationId } = access
  if (Date.parse(job.expires_at) <= Date.now()) return NextResponse.json({ code: 'expired' }, { status: 410 })
  if (job.status !== 'processing' || !job.external_consent_at || !job.provider_name) {
    return NextResponse.json({ code: 'job_not_available' }, { status: 409 })
  }
  const { data: sources, error } = await loadRepriseSources(organizationId, jobId)
  if (error || !sources || sources.length < 1 || sources.length > MAX_REPRISE_FILES) {
    return NextResponse.json({ code: 'source_manifest_unavailable' }, { status: 503 })
  }
  const totalBytes = sources.reduce((total, source) => total + source.size_bytes, 0)
  if (totalBytes > MAX_REPRISE_TOTAL_BYTES || sources.some((source) => source.size_bytes > MAX_REPRISE_FILE_BYTES)) {
    return NextResponse.json({ code: 'source_limit_exceeded' }, { status: 413 })
  }
  const sourceHashes = sources.map((source) => ({ sourceId: source.id, sha256: source.sha256 }))
  return NextResponse.json({
    protocol: REPRISE_PROTOCOL,
    jobId,
    expectedRevision: job.revision,
    expiresAt: job.expires_at,
    providerName: job.provider_name,
    limits: {
      maxFiles: MAX_REPRISE_FILES,
      maxFileBytes: MAX_REPRISE_FILE_BYTES,
      maxTotalBytes: MAX_REPRISE_TOTAL_BYTES,
      maxProposalBytes: MAX_REPRISE_PROPOSAL_BYTES,
      maxRecords: MAX_REPRISE_RECORDS,
      maxQuoteLines: MAX_REPRISE_QUOTE_LINES,
    },
    sourceHashes,
    sources: sources.map((source) => ({
      sourceId: source.id,
      filename: source.filename,
      mimeType: source.mime_type,
      kindHint: source.kind_hint,
      sizeBytes: source.size_bytes,
      sha256: source.sha256,
      downloadPath: source.mime_type === 'application/pdf'
        ? `/api/setup/reprise/hermes/jobs/${jobId}/sources/${source.id}`
        : null,
    })),
  }, { headers: { 'cache-control': 'no-store' } })
}
