import 'server-only'

import { createAdminClient } from '@/lib/supabase/admin'
import { getSetupOwnerSession, getHermesReaderConfiguration, loadRepriseJob, loadRepriseSources, type RepriseJobRow } from './reprise-service'
import { repriseStoredRecordSchema, type RepriseStoredRecord } from './reprise-types'

export type RepriseSourceView = {
  id: string
  filename: string
  mimeType: string
  kindHint: string
  sizeBytes: number
  failureCode: string | null
  excluded: boolean
}

export type RepriseSnapshot = {
  job: RepriseJobRow | null
  records: RepriseStoredRecord[]
  sources: RepriseSourceView[]
  readerEnabled: boolean
  readerProvider: string | null
  now: string
}

export async function getRepriseSnapshot(jobId?: string): Promise<RepriseSnapshot | null> {
  const session = await getSetupOwnerSession()
  if (!session) return null
  const admin = createAdminClient()
  let selectedJobId = jobId
  if (!selectedJobId) {
    const { data: latest, error: latestError } = await admin.from('setup_reprise_jobs')
      .select('id')
      .eq('organization_id', session.owner.organizationId)
      .eq('created_by', session.user.id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (latestError) throw new Error('Unable to load reprise state.')
    selectedJobId = latest?.id
  }
  if (!selectedJobId) {
    const configuration = getHermesReaderConfiguration()
    return { job: null, records: [], sources: [], readerEnabled: configuration.enabled, readerProvider: configuration.providerName, now: new Date().toISOString() }
  }
  const { data: rawJob, error: jobError } = await loadRepriseJob(session.owner.organizationId, selectedJobId)
  if (jobError || !rawJob || rawJob.created_by !== session.user.id) return null
  const job = rawJob as RepriseJobRow
  if (!['confirmed', 'deferred', 'expired'].includes(job.status) && Date.parse(job.expires_at) <= Date.now()) {
    job.status = 'expired'
    job.proposal = []
  }
  const rawRecords = repriseStoredRecordSchema.array().safeParse(job.proposal)
  if (!rawRecords.success) throw new Error('Stored reprise proposal is invalid.')
  const { data: rawSources, error: sourcesError } = await loadRepriseSources(session.owner.organizationId, job.id)
  if (sourcesError) throw new Error('Unable to load reprise sources.')
  const sources: RepriseSourceView[] = (rawSources ?? []).map((source) => ({
    id: source.id,
    filename: source.filename,
    mimeType: source.mime_type,
    kindHint: source.kind_hint,
    sizeBytes: source.size_bytes,
    failureCode: source.failure_code ?? (job.status === 'failed' && source.mime_type === 'application/pdf' ? job.failure_code : null),
    excluded: Boolean(source.excluded_at),
  }))
  const configuration = getHermesReaderConfiguration()
  return { job, records: rawRecords.data, sources, readerEnabled: configuration.enabled, readerProvider: configuration.providerName, now: new Date().toISOString() }
}
