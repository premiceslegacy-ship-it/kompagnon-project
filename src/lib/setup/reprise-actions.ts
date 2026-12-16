'use server'

import { randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { checkRateLimit } from '@/lib/rate-limit'
import { createAdminClient } from '@/lib/supabase/admin'
import { annotateRepriseAmbiguities } from './reprise-review'
import { buildDeterministicRecords, type RepriseSourceDescriptor } from './reprise-parse'
import { getRepriseSnapshot, type RepriseSnapshot } from './reprise-queries'
import {
  REPRISE_BUCKET,
  MAX_REPRISE_FILE_BYTES,
  MAX_REPRISE_FILES,
  MAX_REPRISE_PROPOSAL_BYTES,
  MAX_REPRISE_RECORDS,
  MAX_REPRISE_TOTAL_BYTES,
  REPRISE_JOB_TTL_MS,
  repriseDataByKind,
  repriseFileMimeSchema,
  repriseStoredRecordSchema,
  type RepriseStoredRecord,
  type RepriseSourceKind,
} from './reprise-types'
import {
  dispatchHermesJob,
  getHermesReaderConfiguration,
  getSetupOwnerSession,
  hashJobCapability,
  loadRepriseJob,
  loadRepriseSources,
  newJobCapability,
  sha256Bytes,
} from './reprise-service'

const uuidSchema = z.string().uuid()
const revisionSchema = z.number().int().min(0)
const noJobMessage = 'Cette reprise n’est plus disponible. Rechargez la page.'
const expiredMessage = 'Cette proposition a expiré. Déposez à nouveau vos fichiers.'
const sourceKinds = ['auto', 'clients', 'quotes', 'catalog_material', 'catalog_labor'] as const
const sourceKindSchema = z.enum(sourceKinds)
const editInputSchema = z.object({
  jobId: uuidSchema,
  expectedRevision: revisionSchema,
  recordId: uuidSchema,
  data: z.unknown(),
  excluded: z.boolean(),
  resolveBlankQuestionIds: z.array(uuidSchema).max(510),
  acknowledgeQuestionIds: z.array(uuidSchema).max(510),
}).strict()
const confirmInputSchema = z.object({ jobId: uuidSchema, expectedRevision: revisionSchema }).strict()
const retryInputSchema = z.object({ jobId: uuidSchema, expectedRevision: revisionSchema }).strict()
const excludeSourceInputSchema = z.object({ jobId: uuidSchema, expectedRevision: revisionSchema, sourceId: uuidSchema }).strict()
const deferInputSchema = z.object({ jobId: uuidSchema.nullable(), expectedRevision: revisionSchema.optional() }).strict()

export type RepriseActionResult<T = undefined> =
  | { ok: true; value: T }
  | { ok: false; error: string }

function fileExtension(name: string): 'csv' | 'xlsx' | 'pdf' | null {
  const match = name.toLowerCase().match(/\.([a-z0-9]+)$/)
  if (!match) return null
  return match[1] === 'csv' || match[1] === 'xlsx' || match[1] === 'pdf' ? match[1] : null
}

function safeFilename(name: string, extension: string): string | null {
  const cleaned = name.replace(/[\\/\u0000-\u001f\u007f]/g, '_').trim()
  if (!cleaned || new TextEncoder().encode(cleaned).byteLength > 255) return null
  return cleaned.toLowerCase().endsWith(`.${extension}`) ? cleaned : `${cleaned}.${extension}`
}

function failureMessage(code: string, row?: number): string {
  if (code === 'invalid_record') return `La ligne ${row ?? '?'} ne respecte pas le format attendu. Le fichier entier a été refusé, sans reprise partielle. Corrigez la ligne et déposez-le à nouveau.`
  if (code === 'invalid_utf8') return 'Le CSV doit être encodé en UTF-8.'
  if (code === 'limit_exceeded') return 'Le fichier dépasse les limites de lecture autorisées.'
  if (code === 'empty_file' || code === 'no_rows') return 'Aucune ligne exploitable n’a été trouvée dans ce fichier.'
  if (code === 'unreadable_file') return 'Ce fichier ne peut pas être lu. Vérifiez son format et réessayez.'
  return 'Choisissez un CSV, un fichier Excel (.xlsx) ou un PDF.'
}

function meaningful(value: unknown): boolean {
  if (value === null || value === undefined) return false
  return typeof value === 'string' ? value.trim().length > 0 : true
}

function questionHasValue(record: RepriseStoredRecord, fieldPath: string): boolean {
  if (fieldPath === 'company_name' && record.kind === 'client') {
    return Boolean(record.data.company_name?.trim() || record.data.first_name?.trim() || record.data.last_name?.trim())
  }
  if (fieldPath === 'items' && record.kind === 'quote') return record.data.items.length > 0
  let value: unknown = record.data
  for (const part of fieldPath.split('.')) {
    if (value === null || value === undefined || typeof value !== 'object') return false
    value = (value as Record<string, unknown>)[part]
  }
  if (fieldPath.endsWith('.quantity')) return typeof value === 'number' && value > 0
  return meaningful(value)
}

function resolveRecordQuestions(
  record: RepriseStoredRecord,
  blankQuestionIds: Set<string>,
  acknowledgedQuestionIds: Set<string>,
): RepriseStoredRecord {
  const questions = record.questions.map((question) => {
    if (['_duplicate_client', '_duplicate_quote', '_ambiguous_quote_client'].includes(question.fieldPath)) return question
    if (question.fieldPath.startsWith('_')) {
      const resolved = acknowledgedQuestionIds.has(question.id) || question.resolved
      return { ...question, resolved, ...(resolved ? { resolution: 'value' as const } : { resolution: undefined }) }
    }
    if (questionHasValue(record, question.fieldPath)) return { ...question, resolved: true, resolution: 'value' as const }
    if (question.allowBlank && blankQuestionIds.has(question.id)) return { ...question, resolved: true, resolution: 'blank' as const }
    return { ...question, resolved: false, resolution: undefined }
  })
  const confidenceQuestion = questions.find((question) => question.fieldPath === '_confidence')
  return {
    ...record,
    questions,
    confidenceAcknowledged: record.confidenceAcknowledged || Boolean(confidenceQuestion && acknowledgedQuestionIds.has(confidenceQuestion.id)),
  }
}

function editedRecordWithData(record: RepriseStoredRecord, rawData: unknown, excluded: boolean): RepriseStoredRecord | null {
  if (record.kind === 'client') {
    const data = repriseDataByKind.client.safeParse(rawData)
    return data.success ? { ...record, data: data.data, excluded, edited: true } : null
  }
  if (record.kind === 'quote') {
    const data = repriseDataByKind.quote.safeParse(rawData)
    return data.success ? { ...record, data: data.data, excluded, edited: true } : null
  }
  if (record.kind === 'catalog_material') {
    const data = repriseDataByKind.catalog_material.safeParse(rawData)
    return data.success ? { ...record, data: data.data, excluded, edited: true } : null
  }
  const data = repriseDataByKind.catalog_labor.safeParse(rawData)
  return data.success ? { ...record, data: data.data, excluded, edited: true } : null
}

async function removeStoredSources(organizationId: string, jobId: string): Promise<void> {
  const admin = createAdminClient()
  const { data: sources } = await loadRepriseSources(organizationId, jobId)
  const paths = (sources ?? []).map((source) => source.storage_path)
  if (paths.length) await admin.storage.from(REPRISE_BUCKET).remove(paths)
}

async function markExpired(organizationId: string, jobId: string): Promise<void> {
  const admin = createAdminClient()
  await admin.from('setup_reprise_jobs')
    .update({ status: 'expired', failure_code: 'expired', updated_at: new Date().toISOString() })
    .eq('organization_id', organizationId)
    .eq('id', jobId)
    .not('status', 'in', '(confirmed,deferred,expired)')
  await admin.from('setup_reprise_job_capabilities')
    .update({ revoked_at: new Date().toISOString() })
    .eq('organization_id', organizationId)
    .eq('job_id', jobId)
    .is('revoked_at', null)
  await removeStoredSources(organizationId, jobId)
}

export async function createRepriseJob(formData: FormData): Promise<RepriseActionResult<RepriseSnapshot | null>> {
  const session = await getSetupOwnerSession()
  if (!session) return { ok: false, error: 'Cette reprise est réservée au propriétaire de l’organisation pendant sa configuration.' }
  const rawIdempotencyKey = formData.get('idempotencyKey')
  const idempotencyKey = uuidSchema.safeParse(rawIdempotencyKey)
  if (!idempotencyKey.success) return { ok: false, error: 'Rechargez le formulaire avant de déposer les fichiers.' }
  const uploaded = formData.getAll('files').filter((value): value is File => value instanceof File && value.name.length > 0)
  if (uploaded.some((file) => file.size === 0)) return { ok: false, error: 'Un fichier déposé est vide.' }
  const files = uploaded
  if (files.length < 1 || files.length > MAX_REPRISE_FILES) return { ok: false, error: `Déposez entre 1 et ${MAX_REPRISE_FILES} fichiers.` }

  const drafts: Array<{
    file: File
    bytes: Uint8Array
    filename: string
    extension: 'csv' | 'xlsx' | 'pdf'
    mimeType: string
    kindHint: RepriseSourceKind
    source: RepriseSourceDescriptor
  }> = []
  let totalBytes = 0
  let includesPdf = false
  for (const [index, file] of files.entries()) {
    if (file.size < 1 || file.size > MAX_REPRISE_FILE_BYTES) return { ok: false, error: 'Chaque fichier doit peser au plus 10 Mo.' }
    totalBytes += file.size
    if (totalBytes > MAX_REPRISE_TOTAL_BYTES) return { ok: false, error: 'Le dépôt complet ne peut pas dépasser 10 Mo.' }
    const extension = fileExtension(file.name)
    if (!extension) return { ok: false, error: failureMessage('unsupported_file') }
    const mimeType = extension === 'pdf'
      ? 'application/pdf'
      : extension === 'xlsx'
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : 'text/csv'
    if (!repriseFileMimeSchema.safeParse(mimeType).success) return { ok: false, error: failureMessage('unsupported_file') }
    const filename = safeFilename(file.name, extension)
    if (!filename) return { ok: false, error: 'Le nom du fichier est trop long ou invalide.' }
    const kind = sourceKindSchema.safeParse(formData.get(`kind_${index}`))
    if (!kind.success || (extension !== 'pdf' && kind.data === 'auto')) {
      return { ok: false, error: 'Précisez le type de données de chaque fichier tabulaire.' }
    }
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (bytes.byteLength !== file.size) return { ok: false, error: 'Le fichier est incomplet. Réessayez le dépôt.' }
    if (extension === 'pdf' && new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') {
      return { ok: false, error: 'Le contenu de ce fichier ne correspond pas à un PDF.' }
    }
    if (extension === 'xlsx' && (bytes[0] !== 0x50 || bytes[1] !== 0x4b)) {
      return { ok: false, error: 'Le contenu de ce fichier ne correspond pas à un fichier Excel .xlsx.' }
    }
    const source: RepriseSourceDescriptor = {
      id: randomUUID(),
      filename,
      sha256: sha256Bytes(bytes),
      mimeType,
      kindHint: kind.data,
    }
    if (extension === 'pdf') includesPdf = true
    drafts.push({ file, bytes, filename, extension, mimeType, kindHint: kind.data, source })
  }
  const sourceIdentities = drafts.map((draft) => `${draft.source.sha256}|${draft.kindHint}`)
  if (new Set(sourceIdentities).size !== sourceIdentities.length) return { ok: false, error: 'Un même fichier ne peut être déposé qu’une fois dans cette reprise.' }

  const configuration = getHermesReaderConfiguration()
  if (includesPdf && !configuration.enabled) {
    return { ok: false, error: 'La lecture externe des PDF n’est pas configurée. Aucun PDF n’a été transmis.' }
  }
  if (includesPdf && (formData.get('pdfConsent') !== 'yes' || formData.get('readerProvider') !== configuration.providerName)) {
    return { ok: false, error: 'Confirmez votre accord pour transmettre les PDF au service de lecture indiqué avant de continuer.' }
  }

  const admin = createAdminClient()
  const { data: existingJob, error: existingJobError } = await admin.from('setup_reprise_jobs')
    .select('id, created_by')
    .eq('organization_id', session.owner.organizationId)
    .eq('idempotency_key', idempotencyKey.data)
    .maybeSingle()
  if (existingJobError) return { ok: false, error: 'Impossible de vérifier le dépôt. Réessayez.' }
  if (existingJob) {
    if (existingJob.created_by !== session.user.id) return { ok: false, error: noJobMessage }
    const { data: existingSources, error: existingSourcesError } = await loadRepriseSources(session.owner.organizationId, existingJob.id)
    if (existingSourcesError) return { ok: false, error: 'Impossible de reprendre le dépôt précédent.' }
    const prior = (existingSources ?? []).map((source) => `${source.filename}|${source.mime_type}|${source.kind_hint}|${source.size_bytes}|${source.sha256}`).sort()
    const current = drafts.map((draft) => `${draft.filename}|${draft.mimeType}|${draft.kindHint}|${draft.bytes.length}|${draft.source.sha256}`).sort()
    if (JSON.stringify(prior) !== JSON.stringify(current)) return { ok: false, error: 'Cette clé de dépôt correspond déjà à d’autres fichiers.' }
    return { ok: true, value: await getRepriseSnapshot(existingJob.id) }
  }

  const records: RepriseStoredRecord[] = []
  for (const draft of drafts) {
    if (draft.extension === 'pdf') continue
    const parsed = await buildDeterministicRecords(draft.file, draft.source)
    if (!parsed.ok) return {
      ok: false,
      error: `${draft.filename} : ${failureMessage(parsed.code, parsed.code === 'invalid_record' ? parsed.row : undefined)}`,
    }
    records.push(...parsed.records)
    if (records.length > MAX_REPRISE_RECORDS) return { ok: false, error: `Le dépôt dépasse la limite de ${MAX_REPRISE_RECORDS} enregistrements.` }
  }
  if (!includesPdf && !records.length) return { ok: false, error: 'Aucune donnée exploitable n’a été trouvée.' }
  let annotated: RepriseStoredRecord[]
  try {
    annotated = await annotateRepriseAmbiguities(session.owner.organizationId, records)
  } catch {
    return { ok: false, error: 'Impossible de vérifier les correspondances. Réessayez.' }
  }
  if (new TextEncoder().encode(JSON.stringify(annotated)).byteLength > MAX_REPRISE_PROPOSAL_BYTES) {
    return { ok: false, error: 'La proposition dépasse la taille maximale. Déposez moins de données à la fois.' }
  }
  if (includesPdf) {
    const rateLimit = await checkRateLimit({
      scope: 'ai:setup-reprise-hermes',
      identifier: session.owner.organizationId,
      limit: 10,
      windowSeconds: 60 * 60,
    })
    if (!rateLimit.allowed) return { ok: false, error: 'La limite de lectures PDF est atteinte pour cette organisation. Réessayez plus tard.' }
  }

  const jobId = randomUUID()
  const storagePaths = drafts.map((draft) => `${session.owner.organizationId}/${jobId}/${draft.source.id}.${draft.extension}`)
  const jobInsert = await admin.from('setup_reprise_jobs').insert({
    id: jobId,
    organization_id: session.owner.organizationId,
    created_by: session.user.id,
    idempotency_key: idempotencyKey.data,
    status: includesPdf ? 'processing' : 'ready',
    proposal: annotated,
    provider_name: includesPdf ? configuration.providerName : null,
    external_consent_at: includesPdf ? new Date().toISOString() : null,
    expires_at: new Date(Date.now() + REPRISE_JOB_TTL_MS).toISOString(),
  })
  if (jobInsert.error) {
    if (jobInsert.error.code === '23505') return { ok: false, error: 'Une reprise est déjà en cours pour cette organisation.' }
    return { ok: false, error: 'Impossible de créer la proposition. Réessayez.' }
  }
  const sourceRows = drafts.map((draft, index) => ({
    id: draft.source.id,
    job_id: jobId,
    organization_id: session.owner.organizationId,
    filename: draft.filename,
    mime_type: draft.mimeType,
    kind_hint: draft.kindHint,
    size_bytes: draft.bytes.length,
    sha256: draft.source.sha256,
    storage_path: storagePaths[index],
  }))
  const sourceInsert = await admin.from('setup_reprise_job_sources').insert(sourceRows)
  if (sourceInsert.error) {
    await admin.from('setup_reprise_jobs').delete().eq('organization_id', session.owner.organizationId).eq('id', jobId)
    return { ok: false, error: 'Impossible de préparer les fichiers déposés.' }
  }

  const uploadedPaths: string[] = []
  for (const [index, draft] of drafts.entries()) {
    const { error } = await admin.storage.from(REPRISE_BUCKET).upload(storagePaths[index], draft.bytes, {
      contentType: draft.mimeType,
      cacheControl: '3600',
      upsert: false,
    })
    if (error) {
      if (uploadedPaths.length) await admin.storage.from(REPRISE_BUCKET).remove(uploadedPaths)
      await admin.from('setup_reprise_jobs').delete().eq('organization_id', session.owner.organizationId).eq('id', jobId)
      return { ok: false, error: 'Un fichier n’a pas pu être placé dans l’espace privé de reprise.' }
    }
    uploadedPaths.push(storagePaths[index])
  }

  if (includesPdf) {
    const capability = newJobCapability()
    const capabilityInsert = await admin.from('setup_reprise_job_capabilities').insert({
      job_id: jobId,
      organization_id: session.owner.organizationId,
      token_hash: hashJobCapability(capability),
      expires_at: new Date(Date.now() + REPRISE_JOB_TTL_MS).toISOString(),
    })
    if (capabilityInsert.error) {
      await admin.from('setup_reprise_jobs').delete().eq('organization_id', session.owner.organizationId).eq('id', jobId)
      await admin.storage.from(REPRISE_BUCKET).remove(uploadedPaths)
      return { ok: false, error: 'Impossible de sécuriser la lecture des PDF.' }
    }
    const dispatch = await dispatchHermesJob(jobId, capability)
    if (dispatch === 'rejected') {
      await admin.from('setup_reprise_jobs').update({ status: 'dispatch_failed', failure_code: 'dispatch_unavailable', updated_at: new Date().toISOString() })
        .eq('organization_id', session.owner.organizationId).eq('id', jobId).eq('revision', 0).eq('status', 'processing')
    }
  }
  revalidatePath('/cle-en-main/reprise')
  return { ok: true, value: await getRepriseSnapshot(jobId) }
}

export async function updateRepriseRecord(input: unknown): Promise<RepriseActionResult<RepriseSnapshot | null>> {
  const parsedInput = editInputSchema.safeParse(input)
  if (!parsedInput.success) return { ok: false, error: 'La modification est invalide. Rechargez la proposition.' }
  const session = await getSetupOwnerSession()
  if (!session) return { ok: false, error: noJobMessage }
  const { jobId, expectedRevision, recordId, excluded, resolveBlankQuestionIds, acknowledgeQuestionIds } = parsedInput.data
  const { data: rawJob, error: jobError } = await loadRepriseJob(session.owner.organizationId, jobId)
  if (jobError || !rawJob || rawJob.created_by !== session.user.id) return { ok: false, error: noJobMessage }
  const job = rawJob as { status: string; revision: number; proposal: unknown; expires_at: string; reviewed_at: string | null }
  if (Date.parse(job.expires_at) <= Date.now()) {
    await markExpired(session.owner.organizationId, jobId)
    return { ok: false, error: expiredMessage }
  }
  if (job.status !== 'ready' || job.revision !== expectedRevision) return { ok: false, error: 'La proposition a changé. Rechargez-la avant de poursuivre.' }
  const proposal = repriseStoredRecordSchema.array().safeParse(job.proposal)
  if (!proposal.success) return { ok: false, error: 'La proposition ne peut pas être modifiée.' }
  const index = proposal.data.findIndex((record) => record.id === recordId)
  if (index < 0) return { ok: false, error: 'Cet enregistrement n’existe plus dans la proposition.' }
  const previous = proposal.data[index]
  const updatedRecord = editedRecordWithData(previous, parsedInput.data.data, excluded)
  if (!updatedRecord) return { ok: false, error: 'Corrigez les valeurs avant de les enregistrer.' }
  const updated = [...proposal.data]
  updated[index] = updatedRecord
  let annotated: RepriseStoredRecord[]
  try {
    annotated = await annotateRepriseAmbiguities(session.owner.organizationId, updated)
  } catch {
    return { ok: false, error: 'Impossible de vérifier les correspondances. Réessayez avant de confirmer.' }
  }
  const targetIndex = annotated.findIndex((record) => record.id === recordId)
  const blankIds = new Set(resolveBlankQuestionIds)
  const acknowledgeIds = new Set(acknowledgeQuestionIds)
  annotated[targetIndex] = resolveRecordQuestions(annotated[targetIndex], blankIds, acknowledgeIds)
  const admin = createAdminClient()
  const { data: saved, error: saveError } = await admin.from('setup_reprise_jobs')
    .update({ proposal: annotated, revision: expectedRevision + 1, reviewed_at: new Date().toISOString(), reviewed_by: session.user.id, updated_at: new Date().toISOString() })
    .eq('organization_id', session.owner.organizationId)
    .eq('id', jobId)
    .eq('revision', expectedRevision)
    .eq('status', 'ready')
    .select('id')
    .maybeSingle()
  if (saveError || !saved) return { ok: false, error: 'La proposition a changé. Rechargez-la avant de poursuivre.' }
  revalidatePath('/cle-en-main/reprise')
  return { ok: true, value: await getRepriseSnapshot(jobId) }
}

export async function retryRepriseJob(input: unknown): Promise<RepriseActionResult<RepriseSnapshot | null>> {
  const parsedInput = retryInputSchema.safeParse(input)
  if (!parsedInput.success) return { ok: false, error: 'Cette demande de reprise est invalide.' }
  const session = await getSetupOwnerSession()
  if (!session) return { ok: false, error: noJobMessage }
  const { jobId, expectedRevision } = parsedInput.data
  const { data: rawJob, error } = await loadRepriseJob(session.owner.organizationId, jobId)
  if (error || !rawJob || rawJob.created_by !== session.user.id) return { ok: false, error: noJobMessage }
  const job = rawJob as { status: string; revision: number; expires_at: string; reviewed_at: string | null; external_consent_at: string | null; provider_name: string | null }
  if (Date.parse(job.expires_at) <= Date.now()) {
    await markExpired(session.owner.organizationId, jobId)
    return { ok: false, error: expiredMessage }
  }
  if (!['processing', 'dispatch_failed'].includes(job.status) || job.revision !== expectedRevision || job.reviewed_at || !job.external_consent_at) {
    return { ok: false, error: 'Cette lecture ne peut plus être relancée.' }
  }
  const configuration = getHermesReaderConfiguration()
  if (!configuration.enabled) return { ok: false, error: 'L’assistance d’Atelier est indisponible pour le moment.' }
  if (job.provider_name !== configuration.providerName) {
    return { ok: false, error: 'Le service de lecture a changé. Recommencez le dépôt pour donner votre accord.' }
  }
  const capability = newJobCapability()
  const admin = createAdminClient()
  // A later successful retry may already be in progress when this one finishes.
  // Never revoke a capability created after our snapshot.
  const { data: previous, error: lookupError } = await admin.from('setup_reprise_job_capabilities')
    .select('id').eq('organization_id', session.owner.organizationId).eq('job_id', jobId).is('revoked_at', null)
  if (lookupError) return { ok: false, error: 'Impossible de relancer la lecture. Réessayez.' }
  const capabilityInsert = await admin.from('setup_reprise_job_capabilities').insert({
    job_id: jobId,
    organization_id: session.owner.organizationId,
    token_hash: hashJobCapability(capability),
    expires_at: job.expires_at,
  })
  if (capabilityInsert.error) return { ok: false, error: 'Impossible de sécuriser la nouvelle tentative.' }
  const { data: updatedJob, error: updateError } = await admin.from('setup_reprise_jobs')
    .update({ status: 'processing', failure_code: null, provider_name: configuration.providerName, revision: expectedRevision + 1, updated_at: new Date().toISOString() })
    .eq('organization_id', session.owner.organizationId)
    .eq('id', jobId)
    .eq('revision', expectedRevision)
    .in('status', ['processing', 'dispatch_failed'])
    .select('id')
    .maybeSingle()
  if (updateError || !updatedJob) {
    await admin.from('setup_reprise_job_capabilities').update({ revoked_at: new Date().toISOString() })
      .eq('organization_id', session.owner.organizationId).eq('job_id', jobId).eq('token_hash', hashJobCapability(capability))
    return { ok: false, error: 'La proposition a changé. Rechargez-la.' }
  }
  if (previous.length) {
    await admin.from('setup_reprise_job_capabilities').update({ revoked_at: new Date().toISOString() })
      .eq('organization_id', session.owner.organizationId).eq('job_id', jobId)
      .in('id', previous.map(({ id }) => id)).is('revoked_at', null)
  }
  const dispatch = await dispatchHermesJob(jobId, capability)
  if (dispatch === 'rejected') {
    await admin.from('setup_reprise_jobs').update({ status: 'dispatch_failed', failure_code: 'dispatch_unavailable', updated_at: new Date().toISOString() })
      .eq('organization_id', session.owner.organizationId).eq('id', jobId).eq('revision', expectedRevision + 1)
  }
  revalidatePath('/cle-en-main/reprise')
  return { ok: true, value: await getRepriseSnapshot(jobId) }
}

export async function excludeFailedRepriseSource(input: unknown): Promise<RepriseActionResult<RepriseSnapshot | null>> {
  const parsedInput = excludeSourceInputSchema.safeParse(input)
  if (!parsedInput.success) return { ok: false, error: 'Cette exclusion est invalide.' }
  const session = await getSetupOwnerSession()
  if (!session) return { ok: false, error: noJobMessage }
  const { jobId, sourceId, expectedRevision } = parsedInput.data
  const { data: rawJob, error } = await loadRepriseJob(session.owner.organizationId, jobId)
  if (error || !rawJob || rawJob.created_by !== session.user.id) return { ok: false, error: noJobMessage }
  const job = rawJob as { status: string; revision: number; proposal: unknown; expires_at: string }
  if (Date.parse(job.expires_at) <= Date.now()) {
    await markExpired(session.owner.organizationId, jobId)
    return { ok: false, error: expiredMessage }
  }
  if (!['failed', 'ready'].includes(job.status) || job.revision !== expectedRevision) return { ok: false, error: 'La proposition a changé. Rechargez-la avant de poursuivre.' }
  const proposal = repriseStoredRecordSchema.array().safeParse(job.proposal)
  if (!proposal.success) return { ok: false, error: 'La proposition ne peut pas être modifiée.' }
  const records = proposal.data.map((record) => record.source.sourceId === sourceId ? { ...record, excluded: true, edited: true } : record)
  let annotated: RepriseStoredRecord[]
  try {
    annotated = await annotateRepriseAmbiguities(session.owner.organizationId, records)
  } catch {
    return { ok: false, error: 'Impossible de vérifier les correspondances avant l’exclusion.' }
  }
  const admin = createAdminClient()
  const { data: excluded, error: exclusionError } = await admin.rpc('exclude_setup_reprise_source', {
    p_organization_id: session.owner.organizationId,
    p_job_id: jobId,
    p_actor_id: session.user.id,
    p_expected_revision: expectedRevision,
    p_source_id: sourceId,
    p_proposal: annotated,
  })
  if (exclusionError || excluded !== true) return { ok: false, error: 'La proposition a changé. Rechargez-la avant de poursuivre.' }
  revalidatePath('/cle-en-main/reprise')
  return { ok: true, value: await getRepriseSnapshot(jobId) }
}

export async function confirmReprise(input: unknown): Promise<RepriseActionResult<{ result: Record<string, number>; snapshot: RepriseSnapshot | null }>> {
  const parsedInput = confirmInputSchema.safeParse(input)
  if (!parsedInput.success) return { ok: false, error: 'La confirmation est invalide.' }
  const session = await getSetupOwnerSession()
  if (!session) return { ok: false, error: noJobMessage }
  const { jobId, expectedRevision } = parsedInput.data
  const { data: rawJob, error: jobError } = await loadRepriseJob(session.owner.organizationId, jobId)
  if (jobError || !rawJob || rawJob.created_by !== session.user.id) return { ok: false, error: noJobMessage }
  const job = rawJob as { status: string; revision: number; proposal: unknown; result: Record<string, number> | null; expires_at: string }
  if (job.status === 'confirmed' && job.result) {
    return { ok: true, value: { result: job.result, snapshot: await getRepriseSnapshot(jobId) } }
  }
  if (Date.parse(job.expires_at) <= Date.now()) {
    await markExpired(session.owner.organizationId, jobId)
    return { ok: false, error: expiredMessage }
  }
  if (job.status !== 'ready' || job.revision !== expectedRevision) return { ok: false, error: 'La proposition a changé. Rechargez-la avant de confirmer.' }
  const proposal = repriseStoredRecordSchema.array().safeParse(job.proposal)
  if (!proposal.success) return { ok: false, error: 'La proposition ne peut pas être confirmée.' }
  const included = proposal.data.filter((record) => !record.excluded)
  if (!included.length) return { ok: false, error: 'Aucun enregistrement n’est sélectionné.' }
  if (included.some((record) => record.questions.some((question) => !question.resolved))) {
    return { ok: false, error: 'Répondez aux questions encore ouvertes ou excluez ces enregistrements.' }
  }
  const { data: sources, error: sourceError } = await loadRepriseSources(session.owner.organizationId, jobId)
  if (sourceError) return { ok: false, error: 'Impossible de vérifier les fichiers de la proposition.' }
  if ((sources ?? []).some((source) => source.failure_code && !source.excluded_at)) {
    return { ok: false, error: 'Excluez les fichiers qui n’ont pas pu être lus avant de confirmer.' }
  }
  let annotated: RepriseStoredRecord[]
  try {
    annotated = await annotateRepriseAmbiguities(session.owner.organizationId, proposal.data)
  } catch {
    return { ok: false, error: 'Impossible de vérifier les correspondances. Réessayez avant de confirmer.' }
  }
  if (JSON.stringify(annotated) !== JSON.stringify(proposal.data)) {
    const admin = createAdminClient()
    await admin.from('setup_reprise_jobs').update({ proposal: annotated, revision: expectedRevision + 1, updated_at: new Date().toISOString() })
      .eq('organization_id', session.owner.organizationId).eq('id', jobId).eq('revision', expectedRevision).eq('status', 'ready')
    return { ok: false, error: 'Une correspondance a changé. Relisez la proposition avant de confirmer.' }
  }
  const currentSession = await getSetupOwnerSession()
  if (!currentSession || currentSession.user.id !== session.user.id || currentSession.owner.organizationId !== session.owner.organizationId) {
    return { ok: false, error: 'Votre accès a changé. Rechargez la page.' }
  }
  const admin = createAdminClient()
  const { data: result, error: confirmError } = await admin.rpc('confirm_setup_reprise', {
    p_organization_id: currentSession.owner.organizationId,
    p_job_id: jobId,
    p_actor_id: currentSession.user.id,
    p_expected_revision: expectedRevision,
  })
  if (confirmError) {
    const message = confirmError.message.toLowerCase()
    if (message.includes('quote number already exists')) return { ok: false, error: 'Un devis porte déjà ce numéro dans votre organisation. Corrigez la référence d’origine ou excluez ce devis.' }
    if (message.includes('client match is ambiguous')) return { ok: false, error: 'Plusieurs clients correspondent à ce devis. Corrigez le nom ou l’e-mail depuis la source, ou excluez le devis.' }
    if (message.includes('revision changed')) return { ok: false, error: 'La proposition a changé. Rechargez-la avant de confirmer.' }
    if (message.includes('actor is not the active organization owner')) return { ok: false, error: 'Votre accès de propriétaire a changé. Rechargez la page.' }
    if (message.includes('unresolved questions')) return { ok: false, error: 'Répondez aux questions encore ouvertes ou excluez ces enregistrements.' }
    return { ok: false, error: 'La reprise n’a pas pu être enregistrée. Vos données existantes n’ont pas été modifiées.' }
  }
  const resultObject = result && typeof result === 'object' ? result as Record<string, number> : {}
  await removeStoredSources(session.owner.organizationId, jobId)
  revalidatePath('/clients')
  revalidatePath('/quotes')
  revalidatePath('/catalog')
  revalidatePath('/cle-en-main/reprise')
  return { ok: true, value: { result: resultObject, snapshot: await getRepriseSnapshot(jobId) } }
}

export async function deferReprise(input: unknown): Promise<RepriseActionResult<{ href: string }>> {
  const parsedInput = deferInputSchema.safeParse(input)
  if (!parsedInput.success) return { ok: false, error: 'Cette demande de report est invalide.' }
  const { jobId, expectedRevision } = parsedInput.data
  if (jobId) {
    const session = await getSetupOwnerSession()
    if (!session) return { ok: false, error: noJobMessage }
    const { data: rawJob, error } = await loadRepriseJob(session.owner.organizationId, jobId)
    if (error || !rawJob || rawJob.created_by !== session.user.id) return { ok: false, error: noJobMessage }
    const job = rawJob as { status: string; revision: number }
    if (job.status === 'confirmed') return { ok: false, error: 'Cette reprise est déjà confirmée.' }
    if (job.status !== 'deferred') {
      if (expectedRevision === undefined || job.revision !== expectedRevision) return { ok: false, error: 'La proposition a changé. Rechargez-la avant de la reporter.' }
      const admin = createAdminClient()
      const now = new Date().toISOString()
      const { data: updated, error: updateError } = await admin.from('setup_reprise_jobs')
        .update({ status: 'deferred', deferred_at: now, revision: expectedRevision + 1, updated_at: now })
        .eq('organization_id', session.owner.organizationId)
        .eq('id', jobId)
        .eq('revision', expectedRevision)
        .not('status', 'eq', 'confirmed')
        .select('id')
        .maybeSingle()
      if (updateError || !updated) return { ok: false, error: 'La reprise n’a pas pu être reportée.' }
      await admin.from('setup_reprise_job_capabilities').update({ revoked_at: now })
        .eq('organization_id', session.owner.organizationId).eq('job_id', jobId).is('revoked_at', null)
      await removeStoredSources(session.owner.organizationId, jobId)
    }
  }
  return { ok: true, value: { href: '/cle-en-main/demarrer?etape=entreprise' } }
}
