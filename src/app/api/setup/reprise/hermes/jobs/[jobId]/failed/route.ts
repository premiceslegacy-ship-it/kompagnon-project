import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { readBoundedJson } from '@/lib/setup/reprise-http'
import { loadRepriseSources, resolveHermesJobCapability } from '@/lib/setup/reprise-service'
import { repriseFailureSchema } from '@/lib/setup/reprise-types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function callbackDigest(payload: {
  protocol: string
  jobId: string
  expectedRevision: number
  sourceHashes: Array<{ sourceId: string; sha256: string }>
  code: string
}): string {
  const normalized = {
    ...payload,
    sourceHashes: [...payload.sourceHashes].sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
  }
  return createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex')
}

export async function POST(request: Request, context: { params: Promise<{ jobId: string }> }) {
  const { jobId } = await context.params
  if (!uuidPattern.test(jobId)) return NextResponse.json({ code: 'not_found' }, { status: 404 })
  const access = await resolveHermesJobCapability(request, jobId)
  if (!access) return NextResponse.json({ code: 'unauthorized' }, { status: 401 })
  const { organizationId, job } = access
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return NextResponse.json({ code: 'content_type_required' }, { status: 415 })
  }
  const body = await readBoundedJson(request, 16_384)
  if (!body.ok) return NextResponse.json({ code: body.status === 413 ? 'failure_too_large' : 'invalid_json' }, { status: body.status })
  const parsed = repriseFailureSchema.safeParse(body.value)
  if (!parsed.success || parsed.data.jobId !== jobId) return NextResponse.json({ code: 'invalid_failure' }, { status: 400 })
  if (!job.external_consent_at || !job.provider_name) return NextResponse.json({ code: 'job_not_available' }, { status: 409 })
  if (Date.parse(job.expires_at) <= Date.now()) return NextResponse.json({ code: 'expired' }, { status: 410 })
  const digest = callbackDigest(parsed.data)
  if (job.status === 'failed' && !job.reviewed_at && !job.confirmed_at && job.hermes_payload_digest === digest) {
    return NextResponse.json({ code: 'already_applied', revision: job.revision }, { headers: { 'cache-control': 'no-store' } })
  }
  if (job.status !== 'processing' || job.revision !== parsed.data.expectedRevision || job.reviewed_at || job.confirmed_at || job.deferred_at) {
    return NextResponse.json({ code: 'stale_failure' }, { status: 409 })
  }
  const { data: sources, error: sourceError } = await loadRepriseSources(organizationId, jobId)
  if (sourceError || !sources || sources.length < 1 || sources.length > 5 || !sources.some((source) => source.mime_type === 'application/pdf')) {
    return NextResponse.json({ code: 'source_manifest_unavailable' }, { status: 503 })
  }
  const expectedHashes = new Map(sources.map((source) => [source.id, source.sha256]))
  if (parsed.data.sourceHashes.length !== sources.length
    || new Set(parsed.data.sourceHashes.map((source) => source.sourceId)).size !== parsed.data.sourceHashes.length
    || parsed.data.sourceHashes.some((source) => expectedHashes.get(source.sourceId) !== source.sha256)) {
    return NextResponse.json({ code: 'source_manifest_mismatch' }, { status: 409 })
  }
  const admin = createAdminClient()
  const { data: saved, error: saveError } = await admin.from('setup_reprise_jobs')
    .update({ status: 'failed', revision: job.revision + 1, failure_code: parsed.data.code, hermes_payload_digest: digest, updated_at: new Date().toISOString() })
    .eq('organization_id', organizationId)
    .eq('id', jobId)
    .eq('revision', parsed.data.expectedRevision)
    .eq('status', 'processing')
    .is('reviewed_at', null)
    .is('confirmed_at', null)
    .gt('expires_at', new Date().toISOString())
    .select('id, revision')
    .maybeSingle()
  if (saveError || !saved) {
    const { data: latest } = await admin.from('setup_reprise_jobs')
      .select('status, revision, reviewed_at, confirmed_at, hermes_payload_digest')
      .eq('organization_id', organizationId)
      .eq('id', jobId)
      .maybeSingle()
    if (latest?.status === 'failed' && !latest.reviewed_at && !latest.confirmed_at && latest.hermes_payload_digest === digest) {
      return NextResponse.json({ code: 'already_applied', revision: latest.revision }, { headers: { 'cache-control': 'no-store' } })
    }
    return NextResponse.json({ code: 'stale_failure' }, { status: 409 })
  }
  return NextResponse.json({ code: 'accepted', revision: saved.revision }, { headers: { 'cache-control': 'no-store' } })
}
