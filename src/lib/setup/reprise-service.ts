import 'server-only'

import { createHash, randomBytes } from 'node:crypto'
import type { CurrentMembershipContext } from '@/lib/data/queries/membership'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { getSetupOwner } from '@/lib/setup/access'
import { type RepriseJobStatus } from './reprise-types'

export type SetupOwner = CurrentMembershipContext

export type RepriseJobRow = {
  id: string
  organization_id: string
  created_by: string | null
  idempotency_key: string
  status: RepriseJobStatus
  revision: number
  proposal: unknown
  provider_name: string | null
  external_consent_at: string | null
  failure_code: string | null
  result: Record<string, number> | null
  expires_at: string
  reviewed_at: string | null
  confirmed_at: string | null
  deferred_at: string | null
  hermes_payload_digest: string | null
  created_at: string
  updated_at: string
}

export type RepriseSourceRow = {
  id: string
  job_id: string
  organization_id: string
  filename: string
  mime_type: string
  kind_hint: string
  size_bytes: number
  sha256: string
  storage_path: string
  failure_code: string | null
  excluded_at: string | null
  created_at: string
}

export function newJobCapability(): string {
  return randomBytes(32).toString('base64url')
}

export function hashJobCapability(capability: string): string {
  return createHash('sha256').update(capability, 'utf8').digest('hex')
}


export function sha256Bytes(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

export async function getSetupOwnerSession(): Promise<{ owner: SetupOwner; user: { id: string } } | null> {
  const owner = await getSetupOwner()
  if (!owner) return null
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user || user.id !== owner.userId) return null
  return { owner, user: { id: user.id } }
}

export function getHermesReaderConfiguration(): { enabled: boolean; providerName: string | null } {
  const providerName = process.env.ATELIER_HERMES_READER_PROVIDER?.trim() || null
  const dispatchUrl = process.env.ATELIER_HERMES_DISPATCH_URL?.trim()
  const dispatchSecret = process.env.ATELIER_HERMES_DISPATCH_SECRET
  if (!providerName || providerName.length > 100 || /[\u0000-\u001f\u007f]/.test(providerName) || !dispatchUrl || !dispatchSecret) {
    return { enabled: false, providerName: null }
  }
  try {
    const url = new URL(dispatchUrl)
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      return { enabled: false, providerName: null }
    }
  } catch {
    return { enabled: false, providerName: null }
  }
  return { enabled: true, providerName }
}

export async function dispatchHermesJob(jobId: string, capability: string): Promise<'accepted' | 'rejected' | 'uncertain'> {
  const configuration = getHermesReaderConfiguration()
  const rawUrl = process.env.ATELIER_HERMES_DISPATCH_URL?.trim()
  const secret = process.env.ATELIER_HERMES_DISPATCH_SECRET
  if (!configuration.enabled || !rawUrl || !secret) return 'rejected'
  try {
    const endpoint = new URL('/v1/jobs', rawUrl)
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'idempotency-key': jobId,
      },
      body: JSON.stringify({ jobId, capability }),
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    })
    return response.status === 202 ? 'accepted' : 'rejected'
  } catch {
    return 'uncertain'
  }
}

export async function loadRepriseJob(organizationId: string, jobId: string) {
  const admin = createAdminClient()
  return admin.from('setup_reprise_jobs')
    .select('id, organization_id, created_by, idempotency_key, status, revision, proposal, provider_name, external_consent_at, failure_code, result, expires_at, reviewed_at, confirmed_at, deferred_at, hermes_payload_digest, created_at, updated_at')
    .eq('organization_id', organizationId)
    .eq('id', jobId)
    .maybeSingle()
}

export async function loadRepriseSources(organizationId: string, jobId: string) {
  const admin = createAdminClient()
  return admin.from('setup_reprise_job_sources')
    .select('id, job_id, organization_id, filename, mime_type, kind_hint, size_bytes, sha256, storage_path, failure_code, excluded_at, created_at')
    .eq('organization_id', organizationId)
    .eq('job_id', jobId)
    .order('created_at', { ascending: true })
}
export async function resolveHermesJobCapability(request: Request, jobId: string): Promise<{ organizationId: string; job: RepriseJobRow } | null> {
  const token = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1]
  if (!token) return null
  const admin = createAdminClient()
  const { data: capability, error: capabilityError } = await admin.from('setup_reprise_job_capabilities')
    .select('organization_id')
    .eq('job_id', jobId)
    .eq('token_hash', hashJobCapability(token))
    .is('revoked_at', null)
    .gt('expires_at', new Date().toISOString())
    .maybeSingle()
  if (capabilityError || !capability) return null
  const { data: rawJob, error: jobError } = await loadRepriseJob(capability.organization_id, jobId)
  if (jobError || !rawJob?.created_by) return null
  return { organizationId: capability.organization_id, job: rawJob as RepriseJobRow }
}

