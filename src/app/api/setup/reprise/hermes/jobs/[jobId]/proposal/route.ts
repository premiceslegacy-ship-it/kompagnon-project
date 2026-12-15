import { createHash, randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { annotateRepriseAmbiguities } from '@/lib/setup/reprise-review'
import { readBoundedJson } from '@/lib/setup/reprise-http'
import { loadRepriseSources, resolveHermesJobCapability, type RepriseJobRow } from '@/lib/setup/reprise-service'
import {
  MAX_REPRISE_PROPOSAL_BYTES,
  MAX_REPRISE_RECORDS,
  repriseProposalPayloadSchema,
  repriseStoredRecordSchema,
  type RepriseProposalPayload,
  type RepriseProposalRecord,
  type RepriseStoredRecord,
} from '@/lib/setup/reprise-types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function callbackDigest(payload: RepriseProposalPayload): string {
  const normalized = {
    ...payload,
    sourceHashes: [...payload.sourceHashes].sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
    records: [...payload.records].sort((a, b) => a.id.localeCompare(b.id)),
  }
  return createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex')
}

function ensureRecordQuestions(record: RepriseProposalRecord): RepriseProposalRecord {
  const questions = [...record.questions]
  const ask = (fieldPath: string, text: string) => {
    if (!questions.some((question) => question.fieldPath === fieldPath)) {
      questions.push({ id: randomUUID(), fieldPath, question: text })
    }
  }
  if (record.kind === 'client') {
    if (!record.data.company_name?.trim() && !record.data.first_name?.trim() && !record.data.last_name?.trim()) {
      ask('company_name', 'Le nom du client manque. Renseignez-le depuis le document ou excluez la fiche.')
    }
  } else if (record.kind === 'quote') {
    if (!record.data.number?.trim()) ask('number', 'Le numéro d’origine du devis manque. Renseignez-le depuis le document ou excluez le devis.')
    if (!record.data.title?.trim()) ask('title', 'Le titre du devis manque. Renseignez-le depuis le document ou excluez le devis.')
    if (!record.data.issue_date?.trim()) ask('issue_date', 'La date d’émission manque. Renseignez-la depuis le document ou excluez le devis.')
    if (!record.data.client.name?.trim()) ask('client.name', 'Le nom du client manque. Renseignez-le depuis le document ou excluez le devis.')
    if (!record.data.client.type) ask('client.type', 'Le type de client n’est pas établi. Choisissez entreprise ou particulier, ou excluez le devis.')
    if (!record.data.status) ask('status', 'Le statut historique du devis n’est pas établi. Choisissez-le depuis la source ou excluez le devis.')
    if (!record.data.items.length) ask('items', 'Aucune ligne détaillée n’a été extraite. Vérifiez le devis et excluez-le si les lignes ne sont pas lisibles.')
    record.data.items.forEach((item, index) => {
      if (!item.description?.trim()) ask(`items.${index}.description`, 'La désignation de cette ligne manque. Renseignez-la depuis le document ou excluez le devis.')
      if (item.quantity === null || item.quantity === undefined || item.quantity <= 0) ask(`items.${index}.quantity`, 'La quantité de cette ligne manque. Renseignez-la depuis le document ou excluez le devis.')
      if (!item.unit?.trim()) ask(`items.${index}.unit`, 'L’unité de cette ligne manque. Renseignez-la depuis le document ou excluez le devis.')
      if (item.unit_price === null || item.unit_price === undefined) ask(`items.${index}.unit_price`, 'Le prix HT manque. N’inventez pas de prix : renseignez la valeur d’origine ou excluez le devis.')
      if (item.vat_rate === null || item.vat_rate === undefined) ask(`items.${index}.vat_rate`, 'Le taux de TVA manque. Renseignez-le depuis la source ou excluez le devis.')
    })
  } else if (record.kind === 'catalog_material') {
    if (!record.data.name?.trim()) ask('name', 'La désignation manque. Renseignez-la depuis la source ou excluez cette ligne.')
    if (!record.data.item_kind) ask('item_kind', 'Le type de catalogue manque. Choisissez article ou service, ou excluez cette ligne.')
  } else if (!record.data.designation?.trim()) {
    ask('designation', 'La désignation manque. Renseignez-la depuis la source ou excluez cette ligne.')
  }
  return { ...record, questions }
}

function matchesManifest(
  actual: Array<{ sourceId: string; sha256: string }>,
  expected: Array<{ sourceId: string; sha256: string }>,
): boolean {
  if (actual.length !== expected.length) return false
  const actualById = new Map(actual.map((source) => [source.sourceId, source.sha256]))
  return actualById.size === actual.length && expected.every((source) => actualById.get(source.sourceId) === source.sha256)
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
  const body = await readBoundedJson(request, MAX_REPRISE_PROPOSAL_BYTES)
  if (!body.ok) return NextResponse.json({ code: body.status === 413 ? 'proposal_too_large' : 'invalid_json' }, { status: body.status })
  const parsed = repriseProposalPayloadSchema.safeParse(body.value)
  if (!parsed.success || parsed.data.jobId !== jobId) return NextResponse.json({ code: 'invalid_proposal' }, { status: 400 })
  if (!job.external_consent_at || !job.provider_name) return NextResponse.json({ code: 'job_not_available' }, { status: 409 })
  const digest = callbackDigest(parsed.data)
  if (job.status === 'ready' && !job.reviewed_at && !job.confirmed_at && job.hermes_payload_digest === digest) {
    return NextResponse.json({ code: 'already_applied', revision: job.revision }, { headers: { 'cache-control': 'no-store' } })
  }
  if (job.status !== 'processing' || job.revision !== parsed.data.expectedRevision || job.reviewed_at || job.confirmed_at || job.deferred_at) {
    return NextResponse.json({ code: 'stale_proposal' }, { status: 409 })
  }
  const { data: sources, error: sourceError } = await loadRepriseSources(organizationId, jobId)
  if (sourceError || !sources || sources.length > 5 || !sources.some((source) => source.mime_type === 'application/pdf')) return NextResponse.json({ code: 'source_manifest_unavailable' }, { status: 503 })
  const manifest = sources.map((source) => ({ sourceId: source.id, sha256: source.sha256 }))
  if (!matchesManifest(parsed.data.sourceHashes, manifest)) return NextResponse.json({ code: 'source_manifest_mismatch' }, { status: 409 })
  const sourceById = new Map(sources.map((source) => [source.id, source]))
  const deterministic = repriseStoredRecordSchema.array().safeParse(job.proposal)
  if (!deterministic.success) return NextResponse.json({ code: 'stored_proposal_invalid' }, { status: 500 })
  if (deterministic.data.length + parsed.data.records.length > MAX_REPRISE_RECORDS) {
    return NextResponse.json({ code: 'record_limit_exceeded' }, { status: 413 })
  }
  const existingIds = new Set(deterministic.data.map((record) => record.id))
  const additions: RepriseStoredRecord[] = []
  for (const rawRecord of parsed.data.records) {
    if (existingIds.has(rawRecord.id)) return NextResponse.json({ code: 'duplicate_record_id' }, { status: 400 })
    existingIds.add(rawRecord.id)
    const source = sourceById.get(rawRecord.source.sourceId)
    if (!source || source.mime_type !== 'application/pdf' || source.excluded_at || rawRecord.source.location.page === undefined) {
      return NextResponse.json({ code: 'invalid_record_source' }, { status: 400 })
    }
    const expectedKind = source.kind_hint === 'clients' ? 'client'
      : source.kind_hint === 'quotes' ? 'quote'
        : source.kind_hint === 'catalog_material' ? 'catalog_material'
          : source.kind_hint === 'catalog_labor' ? 'catalog_labor' : null
    if (expectedKind && rawRecord.kind !== expectedKind) return NextResponse.json({ code: 'record_kind_mismatch' }, { status: 400 })
    const record = ensureRecordQuestions(rawRecord)
    const stored = repriseStoredRecordSchema.safeParse({
      ...record,
      source: { ...record.source, sourceName: source.filename, sourceSha256: source.sha256 },
      questions: record.questions.map((question) => ({ ...question, resolved: false })),
      excluded: false,
      edited: false,
      confidenceAcknowledged: false,
    })
    if (!stored.success) return NextResponse.json({ code: 'invalid_record' }, { status: 400 })
    additions.push(stored.data)
  }
  const combined = [...deterministic.data, ...additions]
  if (new TextEncoder().encode(JSON.stringify(combined)).byteLength > MAX_REPRISE_PROPOSAL_BYTES) {
    return NextResponse.json({ code: 'proposal_too_large' }, { status: 413 })
  }
  let proposal: RepriseStoredRecord[]
  try {
    proposal = await annotateRepriseAmbiguities(organizationId, combined)
  } catch {
    return NextResponse.json({ code: 'proposal_validation_unavailable' }, { status: 503 })
  }
  const admin = createAdminClient()
  const { data: saved, error: saveError } = await admin.from('setup_reprise_jobs')
    .update({ proposal, status: 'ready', revision: job.revision + 1, failure_code: null, hermes_payload_digest: digest, updated_at: new Date().toISOString() })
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
    if (latest?.status === 'ready' && !latest.reviewed_at && !latest.confirmed_at && latest.hermes_payload_digest === digest) {
      return NextResponse.json({ code: 'already_applied', revision: latest.revision }, { headers: { 'cache-control': 'no-store' } })
    }
    return NextResponse.json({ code: 'stale_proposal' }, { status: 409 })
  }
  return NextResponse.json({ code: 'accepted', revision: saved.revision }, { headers: { 'cache-control': 'no-store' } })
}
