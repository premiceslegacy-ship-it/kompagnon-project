'use client'

import { useEffect, useMemo, useRef, useState, useTransition, type ChangeEvent, type FormEvent, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { AlertCircle, ArrowRight, CheckCircle2, FileText, Pencil, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import { AuthLayout } from '@/components/auth/AuthLayout'
import { AlertDialog } from '@/components/ui/AlertDialog'
import { Button } from '@/components/ui/Button'
import { EmptyState } from '@/components/ui/EmptyState'
import { ErrorState } from '@/components/ui/ErrorState'
import { Field } from '@/components/ui/Field'
import { CheckRow, ListGroup } from '@/components/ui/ListGroup'
import { Sheet } from '@/components/ui/Sheet'
import { StatusPill } from '@/components/ui/StatusPill'
import {
  confirmReprise,
  createRepriseJob,
  deferReprise,
  excludeFailedRepriseSource,
  retryRepriseJob,
  updateRepriseRecord,
} from '@/lib/setup/reprise-actions'
import type { RepriseSnapshot } from '@/lib/setup/reprise-queries'
import type { RepriseRecordKind, RepriseSourceKind, RepriseStoredRecord } from '@/lib/setup/reprise-types'
import styles from './RepriseClient.module.css'

type Props = { initialSnapshot: RepriseSnapshot }
type BusyAction = 'upload' | 'record' | 'retry' | 'exclude' | 'confirm' | 'defer' | null
type EditField = { path: string; label: string; type?: 'text' | 'number' | 'email' | 'tel' | 'textarea' }

const KIND_CHOICES: Array<{ value: Exclude<RepriseSourceKind, 'auto'>; label: string }> = [
  { value: 'clients', label: 'Clients' },
  { value: 'quotes', label: 'Devis historiques' },
  { value: 'catalog_material', label: 'Catalogue · articles et services' },
  { value: 'catalog_labor', label: 'Catalogue · main-d’œuvre' },
]

const CLIENT_STATUS_OPTIONS: Array<[string, string]> = [
  ['active', 'Client'],
  ['prospect', 'Prospect'],
  ['lead_hot', 'Prospect à suivre'],
  ['lead_cold', 'Prospect à reprendre plus tard'],
  ['subcontractor', 'Sous-traitant'],
  ['inactive', 'Inactif'],
]
const QUOTE_STATUS_OPTIONS: Array<[string, string]> = [
  ['draft', 'Brouillon'],
  ['sent', 'Envoyé'],
  ['accepted', 'Accepté'],
  ['refused', 'Refusé'],
]
const LABOR_TYPE_OPTIONS: Array<[string, string]> = [
  ['human', 'Main-d’œuvre'],
  ['machine', 'Machine'],
  ['equipment', 'Équipement'],
  ['subcontractor', 'Sous-traitant'],
  ['other', 'Autre'],
]

function formatSize(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} Ko`
    : `${(bytes / (1024 * 1024)).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Mo`
}

function isPdf(file: File): boolean {
  return file.name.toLowerCase().endsWith('.pdf')
}

function sourceKindLabel(kind: string): string {
  return KIND_CHOICES.find((choice) => choice.value === kind)?.label ?? 'Type non précisé'
}

function recordKindLabel(kind: RepriseRecordKind): string {
  if (kind === 'client') return 'Client'
  if (kind === 'quote') return 'Devis historique'
  if (kind === 'catalog_material') return 'Article ou service'
  return 'Main-d’œuvre'
}

function getAtPath(value: unknown, path: string): unknown {
  let current = value
  for (const part of path.split('.')) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function setAtPath(value: unknown, path: string, nextValue: unknown): unknown {
  const [head, ...tail] = path.split('.')
  if (!head) return value
  if (Array.isArray(value)) {
    const index = Number(head)
    if (!Number.isInteger(index) || index < 0) return value
    const next = [...value]
    next[index] = tail.length ? setAtPath(next[index], tail.join('.'), nextValue) : nextValue
    return next
  }
  const object = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  return { ...object, [head]: tail.length ? setAtPath(object[head], tail.join('.'), nextValue) : nextValue }
}

function valueIsBlank(value: unknown): boolean {
  return value === null || value === undefined || value === ''
}

function recordTitle(record: RepriseStoredRecord): string {
  if (record.kind === 'client') {
    const person = [record.data.first_name, record.data.last_name].filter(Boolean).join(' ')
    return record.data.company_name?.trim() || person || 'Client à identifier'
  }
  if (record.kind === 'quote') return record.data.number?.trim() ? `Devis ${record.data.number}` : record.data.title?.trim() || 'Devis historique à identifier'
  if (record.kind === 'catalog_material') return record.data.name?.trim() || 'Article ou service à identifier'
  return record.data.designation?.trim() || 'Main-d’œuvre à identifier'
}

function recordSubtitle(record: RepriseStoredRecord): string | null {
  if (record.kind === 'client') return record.data.email || record.data.phone || record.data.city || null
  if (record.kind === 'quote') return [record.data.client.name, record.data.issue_date].filter(Boolean).join(' · ') || null
  if (record.kind === 'catalog_material') return [record.data.reference, record.data.category].filter(Boolean).join(' · ') || null
  return [record.data.reference, record.data.category].filter(Boolean).join(' · ') || null
}

function provenance(record: RepriseStoredRecord): string {
  const location = record.source.location
  if (location.page) return `${record.source.sourceName} · page ${location.page}`
  const sheet = location.sheet ? ` · ${location.sheet}` : ''
  return `${record.source.sourceName}${sheet} · ligne ${location.row ?? '—'}`
}

function failureMessage(code: string | null): string {
  if (code === 'pdf_no_text_layer') return 'Ce PDF ne contient pas de texte exploitable (par exemple, il peut s’agir d’un scan). Aucune donnée de ce fichier n’a été reprise.'
  if (code === 'provider_unavailable') return 'Le service de lecture n’a pas pu traiter ce PDF. Aucune donnée de ce fichier n’a été reprise.'
  if (code === 'limit_exceeded') return 'Le fichier dépasse les limites de lecture. Aucune donnée de ce fichier n’a été reprise.'
  if (code === 'unsupported_file') return 'Ce format de fichier ne peut pas être lu. Aucune donnée de ce fichier n’a été reprise.'
  return 'Ce fichier n’a pas pu être lu. Aucune donnée de ce fichier n’a été reprise.'
}

function fieldsFor(record: RepriseStoredRecord): EditField[] {
  if (record.kind === 'client') return [
    { path: 'company_name', label: 'Entreprise' },
    { path: 'first_name', label: 'Prénom' },
    { path: 'last_name', label: 'Nom' },
    { path: 'contact_name', label: 'Contact' },
    { path: 'email', label: 'E-mail', type: 'email' },
    { path: 'phone', label: 'Téléphone', type: 'tel' },
    { path: 'address_line1', label: 'Adresse' },
    { path: 'postal_code', label: 'Code postal' },
    { path: 'city', label: 'Ville' },
    { path: 'siret', label: 'SIRET' },
    { path: 'siren', label: 'SIREN' },
    { path: 'vat_number', label: 'N° de TVA' },
    { path: 'payment_terms_days', label: 'Délai de paiement (jours)', type: 'number' },
    { path: 'source', label: 'Origine' },
    { path: 'status', label: 'Statut' },
    { path: 'notes', label: 'Notes', type: 'textarea' },
  ]
  if (record.kind === 'quote') return [
    { path: 'number', label: 'Numéro d’origine' },
    { path: 'title', label: 'Titre' },
    { path: 'issue_date', label: 'Date d’émission' },
    { path: 'valid_until', label: 'Valable jusqu’au' },
    { path: 'status', label: 'Statut historique' },
    { path: 'client.name', label: 'Client' },
    { path: 'client.type', label: 'Type de client' },
    { path: 'client.email', label: 'E-mail du client', type: 'email' },
    { path: 'client.phone', label: 'Téléphone du client', type: 'tel' },
    { path: 'client.siret', label: 'SIRET du client' },
    { path: 'client.address_line1', label: 'Adresse du client' },
    ...record.data.items.flatMap((_, index): EditField[] => [
      { path: `items.${index}.description`, label: `Ligne ${index + 1} · désignation`, type: 'textarea' },
      { path: `items.${index}.quantity`, label: `Ligne ${index + 1} · quantité`, type: 'number' },
      { path: `items.${index}.unit`, label: `Ligne ${index + 1} · unité` },
      { path: `items.${index}.unit_price`, label: `Ligne ${index + 1} · prix HT`, type: 'number' },
      { path: `items.${index}.vat_rate`, label: `Ligne ${index + 1} · TVA (%)`, type: 'number' },
    ]),
    { path: 'notes', label: 'Notes', type: 'textarea' },
  ]
  if (record.kind === 'catalog_material') return [
    { path: 'name', label: 'Désignation' },
    { path: 'reference', label: 'Référence' },
    { path: 'item_kind', label: 'Type' },
    { path: 'unit', label: 'Unité' },
    { path: 'category', label: 'Catégorie' },
    { path: 'supplier', label: 'Fournisseur' },
    { path: 'purchase_price', label: 'Prix d’achat HT', type: 'number' },
    { path: 'margin_rate', label: 'Marge (%)', type: 'number' },
    { path: 'sale_price', label: 'Prix de vente HT', type: 'number' },
    { path: 'vat_rate', label: 'TVA (%)', type: 'number' },
  ]
  return [
    { path: 'designation', label: 'Désignation' },
    { path: 'reference', label: 'Référence' },
    { path: 'type', label: 'Type' },
    { path: 'unit', label: 'Unité' },
    { path: 'category', label: 'Catégorie' },
    { path: 'cost_rate', label: 'Coût horaire', type: 'number' },
    { path: 'rate', label: 'Tarif de vente', type: 'number' },
    { path: 'vat_rate', label: 'TVA (%)', type: 'number' },
  ]
}

function optionsFor(record: RepriseStoredRecord, path: string): Array<[string, string]> | null {
  if (record.kind === 'client' && path === 'status') return CLIENT_STATUS_OPTIONS
  if (record.kind === 'quote' && path === 'status') return QUOTE_STATUS_OPTIONS
  if (record.kind === 'quote' && path === 'client.type') return [['company', 'Entreprise'], ['individual', 'Particulier']]
  if (record.kind === 'catalog_material' && path === 'item_kind') return [['article', 'Article'], ['service', 'Service']]
  if (record.kind === 'catalog_labor' && path === 'type') return LABOR_TYPE_OPTIONS
  return null
}

function statusText(record: RepriseStoredRecord): { text: string; status: 'wait' | 'success' | 'neutral' } {
  if (record.excluded) return { text: 'Exclu', status: 'neutral' }
  if (record.questions.some((question) => !question.resolved)) return { text: 'À vérifier', status: 'wait' }
  return { text: 'Prêt', status: 'success' }
}

function RecordEditor({
  record,
  busy,
  onClose,
  onSave,
}: {
  record: RepriseStoredRecord | null
  busy: boolean
  onClose: () => void
  onSave: (record: RepriseStoredRecord, blankIds: string[], acknowledgedIds: string[]) => void
}) {
  const [draft, setDraft] = useState<RepriseStoredRecord | null>(record)
  const [blankIds, setBlankIds] = useState<string[]>([])
  const [acknowledgedIds, setAcknowledgedIds] = useState<string[]>([])

  useEffect(() => {
    setDraft(record)
    setBlankIds([])
    setAcknowledgedIds([])
  }, [record])

  if (!record || !draft) return null
  const activeDraft = draft
  const unresolved = activeDraft.questions.filter((question) => !question.resolved)
  const fields = fieldsFor(activeDraft)

  function updateField(path: string, value: unknown) {
    setDraft((current) => current ? { ...current, data: setAtPath(current.data, path, value) } as RepriseStoredRecord : current)
    setBlankIds((current) => current.filter((id) => {
      const question = activeDraft.questions.find((item) => item.id === id)
      return question?.fieldPath !== path
    }))
  }

  function renderField(field: EditField): ReactNode {
    const value = getAtPath(activeDraft.data, field.path)
    const choices = optionsFor(activeDraft, field.path)
    if (choices) {
      return (
        <Field
          key={field.path}
          type="select"
          label={field.label}
          value={typeof value === 'string' ? value : ''}
          onChange={(event: ChangeEvent<HTMLSelectElement>) => updateField(field.path, event.currentTarget.value || null)}
        >
          <option value="">À préciser</option>
          {choices.map(([choice, label]) => <option key={choice} value={choice}>{label}</option>)}
        </Field>
      )
    }
    if (field.type === 'number') {
      return (
        <Field
          key={field.path}
          type="number"
          label={field.label}
          value={typeof value === 'number' ? value : null}
          onChange={(next) => updateField(field.path, next)}
          allowEmpty
          min={0}
          decimals={field.path.endsWith('.quantity') ? 3 : 2}
        />
      )
    }
    if (field.type === 'textarea') {
      return (
        <Field
          key={field.path}
          type="textarea"
          label={field.label}
          value={typeof value === 'string' ? value : ''}
          onChange={(event: ChangeEvent<HTMLTextAreaElement>) => updateField(field.path, event.currentTarget.value || null)}
          rows={3}
        />
      )
    }
    return (
      <Field
        key={field.path}
        type={field.type ?? 'text'}
        label={field.label}
        value={typeof value === 'string' ? value : ''}
        onChange={(event: ChangeEvent<HTMLInputElement>) => updateField(field.path, event.currentTarget.value || null)}
        maxLength={field.path.includes('email') ? 255 : 500}
      />
    )
  }

  return (
    <Sheet
      open={Boolean(record)}
      onOpenChange={(open) => { if (!open && !busy) onClose() }}
      onCancel={onClose}
      onConfirm={() => onSave(activeDraft, blankIds.filter((id) => {
        const question = activeDraft.questions.find((item) => item.id === id)
        return question ? valueIsBlank(getAtPath(activeDraft.data, question.fieldPath)) : false
      }), acknowledgedIds)}
      title={`Modifier · ${recordKindLabel(activeDraft.kind)}`}
      description="Relisez les valeurs et leur provenance avant de les enregistrer dans la proposition."
      confirmLabel="Enregistrer les modifications"
      confirmLoading={busy}
      confirmDisabled={busy}
      cancelLabel="Fermer"
      dismissible={!busy}
      className={styles.editSheet}
    >
      {unresolved.length > 0 && (
        <section className={styles.questionPanel} aria-labelledby="reprise-questions-title">
          <h3 id="reprise-questions-title">Questions à résoudre</h3>
          <ul className={styles.questionList}>
            {unresolved.map((question) => (
              <li key={question.id}>
                <p>{question.question}</p>
                {question.fieldPath === '_confidence' ? (
                  <label className={styles.inlineCheck}>
                    <input
                      type="checkbox"
                      checked={acknowledgedIds.includes(question.id)}
                      onChange={(event) => setAcknowledgedIds((current) => event.currentTarget.checked
                        ? [...current, question.id]
                        : current.filter((id) => id !== question.id))}
                    />
                    <span>J’ai vérifié cette proposition à partir de la source.</span>
                  </label>
                ) : question.allowBlank && valueIsBlank(getAtPath(activeDraft.data, question.fieldPath)) ? (
                  <label className={styles.inlineCheck}>
                    <input
                      type="checkbox"
                      checked={blankIds.includes(question.id)}
                      onChange={(event) => setBlankIds((current) => event.currentTarget.checked
                        ? [...current, question.id]
                        : current.filter((id) => id !== question.id))}
                    />
                    <span>Cette information est absente de la source.</span>
                  </label>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      )}
      <p className={styles.provenanceLine}><FileText size={16} aria-hidden="true" /> {provenance(activeDraft)}</p>
      <blockquote className={styles.excerpt}>{activeDraft.source.excerpt}</blockquote>
      <div className={styles.editorGrid}>{fields.map(renderField)}</div>
      {activeDraft.kind === 'quote' && (
        <p className={styles.editorFootnote}>Ce devis sera conservé comme historique. Il ne sera ni modifié ni renvoyé.</p>
      )}
    </Sheet>
  )
}

export default function RepriseClient({ initialSnapshot }: Props) {
  const router = useRouter()
  const [opening, startOpening] = useTransition()
  const [refreshing, startRefresh] = useTransition()
  const fileInput = useRef<HTMLInputElement>(null)
  const [snapshot, setSnapshot] = useState(initialSnapshot)
  const lastSnapshot = useRef(initialSnapshot)
  const [files, setFiles] = useState<File[]>([])
  const [fileKinds, setFileKinds] = useState<Record<number, RepriseSourceKind>>({})
  const [pdfConsent, setPdfConsent] = useState(false)
  const [idempotencyKey, setIdempotencyKey] = useState('')
  const [busy, setBusy] = useState<BusyAction>(null)
  const [pageError, setPageError] = useState('')
  const [uploadError, setUploadError] = useState('')
  const [editingRecord, setEditingRecord] = useState<RepriseStoredRecord | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [deferOpen, setDeferOpen] = useState(false)
  const [confirmedCounts, setConfirmedCounts] = useState<Record<string, number> | null>(null)
  const [pollAttempts, setPollAttempts] = useState(0)
  const hasPdf = files.some(isPdf)
  const job = snapshot.job
  const records = snapshot.records
  const counts = useMemo(() => ({
    included: records.filter((record) => !record.excluded).length,
    excluded: records.filter((record) => record.excluded).length,
    questions: records.filter((record) => !record.excluded).reduce((total, record) => total + record.questions.filter((question) => !question.resolved).length, 0),
  }), [records])

  useEffect(() => setSnapshot(initialSnapshot), [initialSnapshot])
  useEffect(() => {
    setPollAttempts(0)
  }, [job?.id, job?.revision, job?.status])
  useEffect(() => {
    if (initialSnapshot !== lastSnapshot.current) {
      lastSnapshot.current = initialSnapshot
      setPollAttempts((current) => current + 1)
    }
  }, [initialSnapshot])
  useEffect(() => {
    if (job?.status !== 'processing' || pollAttempts >= 30) return
    const timer = window.setTimeout(() => router.refresh(), 3000)
    return () => window.clearTimeout(timer)
  }, [job?.id, job?.revision, job?.status, pollAttempts, router])

  function onFilesChanged(event: ChangeEvent<HTMLInputElement>) {
    const nextFiles = Array.from(event.currentTarget.files ?? [])
    event.currentTarget.value = ''
    setFiles(nextFiles)
    setFileKinds(Object.fromEntries(nextFiles.map((_, index) => [index, 'clients' as RepriseSourceKind])))
    setIdempotencyKey(globalThis.crypto.randomUUID())
    setPdfConsent(false)
    setUploadError('')
    setPageError('')
  }

  function removeFile(index: number) {
    const nextFiles = files.filter((_, current) => current !== index)
    setFiles(nextFiles)
    setFileKinds(Object.fromEntries(nextFiles.map((_, current) => [current, fileKinds[current < index ? current : current + 1] ?? 'clients'])))
    setIdempotencyKey(globalThis.crypto.randomUUID())
    setPdfConsent(false)
  }

  async function submitFiles(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setUploadError('')
    setPageError('')
    if (!files.length) {
      setUploadError('Ajoutez au moins un fichier pour commencer.')
      return
    }
    if (hasPdf && !snapshot.readerEnabled) {
      setUploadError('La lecture externe des PDF n’est pas configurée. Aucun PDF ne sera transmis.')
      return
    }
    if (hasPdf && !pdfConsent) {
      setUploadError('Confirmez votre accord pour la lecture des PDF par le prestataire indiqué.')
      return
    }
    const key = idempotencyKey || globalThis.crypto.randomUUID()
    setIdempotencyKey(key)
    const formData = new FormData()
    formData.set('idempotencyKey', key)
    files.forEach((file, index) => {
      formData.append('files', file)
      formData.set(`kind_${index}`, isPdf(file) ? 'auto' : fileKinds[index] ?? 'clients')
    })
    if (hasPdf && pdfConsent) formData.set('pdfConsent', 'yes')
    setBusy('upload')
    try {
      const result = await createRepriseJob(formData)
      if (!result.ok) {
        setUploadError(result.error)
        return
      }
      if (!result.value) {
        setUploadError('Le dépôt a été reçu, mais sa proposition ne peut pas être affichée. Rechargez la page.')
        return
      }
      setSnapshot(result.value)
      setFiles([])
      setPdfConsent(false)
      setUploadError('')
    } catch {
      setUploadError('Le dépôt n’a pas pu aboutir. Vos données métier n’ont pas été modifiées. Réessayez.')
    } finally {
      setBusy(null)
    }
  }

  async function saveRecord(record: RepriseStoredRecord, blankIds: string[], acknowledgedIds: string[]) {
    if (!job) return
    setPageError('')
    setBusy('record')
    try {
      const result = await updateRepriseRecord({
        jobId: job.id,
        expectedRevision: job.revision,
        recordId: record.id,
        data: record.data,
        excluded: record.excluded,
        resolveBlankQuestionIds: blankIds,
        acknowledgeQuestionIds: acknowledgedIds,
      })
      if (!result.ok) {
        setPageError(result.error)
        return
      }
      if (!result.value) {
        setPageError('La proposition ne peut pas être rechargée. Actualisez la page.')
        return
      }
      setSnapshot(result.value)
      setEditingRecord(null)
      setPageError('')
    } catch {
      setPageError('La modification n’a pas pu être enregistrée dans la proposition. Réessayez.')
    } finally {
      setBusy(null)
    }
  }

  async function toggleExcluded(record: RepriseStoredRecord) {
    if (!job) return
    setPageError('')
    setBusy('record')
    try {
      const result = await updateRepriseRecord({
        jobId: job.id,
        expectedRevision: job.revision,
        recordId: record.id,
        data: record.data,
        excluded: !record.excluded,
        resolveBlankQuestionIds: [],
        acknowledgeQuestionIds: [],
      })
      if (!result.ok) setPageError(result.error)
      else if (result.value) setSnapshot(result.value)
      else setPageError('La proposition ne peut pas être rechargée. Actualisez la page.')
    } catch {
      setPageError('Cette décision n’a pas pu être enregistrée. Réessayez.')
    } finally {
      setBusy(null)
    }
  }

  async function retryReading() {
    if (!job) return
    setPageError('')
    setBusy('retry')
    try {
      const result = await retryRepriseJob({ jobId: job.id, expectedRevision: job.revision })
      if (!result.ok) setPageError(result.error)
      else if (result.value) setSnapshot(result.value)
      else setPageError('La demande de lecture ne peut pas être rechargée. Actualisez la page.')
    } catch {
      setPageError('La lecture n’a pas pu être relancée. Réessayez.')
    } finally {
      setBusy(null)
    }
  }

  async function excludeSource(sourceId: string) {
    if (!job) return
    setPageError('')
    setBusy('exclude')
    try {
      const result = await excludeFailedRepriseSource({ jobId: job.id, expectedRevision: job.revision, sourceId })
      if (!result.ok) setPageError(result.error)
      else if (result.value) setSnapshot(result.value)
      else setPageError('La proposition ne peut pas être rechargée. Actualisez la page.')
    } catch {
      setPageError('Le fichier n’a pas pu être exclu de la proposition. Réessayez.')
    } finally {
      setBusy(null)
    }
  }

  async function confirmImport() {
    if (!job) return
    setPageError('')
    setBusy('confirm')
    try {
      const result = await confirmReprise({ jobId: job.id, expectedRevision: job.revision })
      if (!result.ok) {
        setPageError(result.error)
        return
      }
      setConfirmedCounts(result.value.result)
      if (result.value.snapshot) setSnapshot(result.value.snapshot)
      setConfirmOpen(false)
    } catch {
      setPageError('La reprise n’a pas pu être confirmée. Aucune donnée métier n’a été modifiée.')
    } finally {
      setBusy(null)
    }
  }

  async function deferImport() {
    setPageError('')
    setBusy('defer')
    try {
      const result = await deferReprise({ jobId: job?.id ?? null, expectedRevision: job?.revision })
      if (!result.ok) {
        setPageError(result.error)
        return
      }
      setDeferOpen(false)
      router.push(result.value.href)
    } catch {
      setPageError('La reprise n’a pas pu être reportée. Réessayez.')
    } finally {
      setBusy(null)
    }
  }

  const hasConfirmed = Boolean(confirmedCounts || job?.status === 'confirmed')
  const resultCounts = confirmedCounts ?? job?.result ?? {}
  const canRetry = job?.status === 'dispatch_failed' || (job?.status === 'processing' && pollAttempts >= 30)
  const canReview = job?.status === 'ready'
  const shouldShowUploader = !job || ['deferred', 'expired', 'confirmed'].includes(job.status)
  const pageSubtitle = 'Clients, devis ou tarifs. Vous vérifiez tout avant l’ajout.'

  return (
    <AuthLayout title="Reprendre vos données" subtitle={pageSubtitle} size="wide" backHref="/cle-en-main/demarrer" backLabel="Retour">
      <div className={styles.pageContent}>
        {pageError && <p className={styles.alert} role="alert"><AlertCircle size={18} aria-hidden="true" />{pageError}</p>}

        {hasConfirmed ? (
          <section className={styles.successCard} aria-live="polite">
            <CheckCircle2 className={styles.successIcon} size={36} aria-hidden="true" />
            <h2>Données reprises</h2>
            <p>Les éléments retenus ont été repris. Le détail distingue les fiches créées de celles déjà importées. Les devis sont conservés comme historique : aucun n’a été modifié ni renvoyé.</p>
            <ul className={styles.resultList}>
              <li><span>Clients</span><strong>{resultCounts.clients ?? 0}</strong></li>
              <li><span>Devis historiques</span><strong>{resultCounts.quotes ?? 0}</strong></li>
              <li><span>Articles et services</span><strong>{resultCounts.catalogMaterials ?? 0}</strong></li>
              <li><span>Main-d’œuvre</span><strong>{resultCounts.catalogLabor ?? 0}</strong></li>
              {(resultCounts.alreadyImported ?? 0) > 0 && <li><span>Déjà importés</span><strong>{resultCounts.alreadyImported}</strong></li>}
              {(resultCounts.excluded ?? 0) > 0 && <li><span>Éléments exclus</span><strong>{resultCounts.excluded}</strong></li>}
            </ul>
            <Button variant="primary" size="lg" loading={opening} onClick={() => startOpening(() => router.push('/cle-en-main/demarrer?etape=entreprise'))}>
              Continuer <ArrowRight size={18} aria-hidden="true" />
            </Button>
            <Button variant="text" onClick={() => {
              setConfirmedCounts(null)
              setFiles([])
              setFileKinds({})
              setPdfConsent(false)
              setIdempotencyKey('')
              setPageError('')
              setUploadError('')
              setSnapshot((previous) => ({ ...previous, job: null, records: [], sources: [] }))
            }}>Ajouter d’autres fichiers</Button>
          </section>
        ) : shouldShowUploader ? (
          <>
            {job?.status === 'expired' && (
              <div className={styles.notice} role="status">
                <AlertCircle size={18} aria-hidden="true" />
                <p>Cette proposition a expiré. Déposez à nouveau vos fichiers pour recommencer.</p>
              </div>
            )}
            {job?.status === 'deferred' && (
              <div className={styles.notice} role="status">
                <p>La reprise précédente a été reportée. Aucun élément métier n’a été ajouté.</p>
              </div>
            )}
            <UploadForm
              files={files}
              fileKinds={fileKinds}
              pdfConsent={pdfConsent}
              snapshot={snapshot}
              busy={busy === 'upload'}
              error={uploadError}
              fileInput={fileInput}
              onFilesChanged={onFilesChanged}
              onRemoveFile={removeFile}
              onKindChanged={(index, value) => setFileKinds((current) => ({ ...current, [index]: value }))}
              onPdfConsentChange={setPdfConsent}
              onSubmit={submitFiles}
            />
            <div className={styles.deferRow}>
              <Button variant="text" onClick={() => setDeferOpen(true)}>Reporter</Button>
            </div>
          </>
        ) : job?.status === 'processing' || job?.status === 'dispatch_failed' ? (
          <section className={styles.waitingCard} aria-live="polite">
            <div className={styles.waitingHeading}>
              <StatusPill status={job.status === 'dispatch_failed' ? 'danger' : 'wait'}>
                {job.status === 'dispatch_failed' ? 'Lecture non démarrée' : 'Lecture en cours'}
              </StatusPill>
              <h2>{job.status === 'dispatch_failed' ? 'Lecture en attente' : 'Vos fichiers sont en cours de lecture'}</h2>
            </div>
            <p>
              {job.status === 'dispatch_failed'
                ? 'Le service de reprise ne répond pas pour l’instant. Aucune donnée n’a été lue ni reprise.'
                : `Le service ${job.provider_name ?? snapshot.readerProvider ?? 'de lecture'} prépare une proposition. Aucune donnée n’a été ajoutée à vos clients, devis ou catalogue.`}
            </p>
            {job.provider_name && <p className={styles.providerLine}><ShieldCheck size={16} aria-hidden="true" /> Lecture PDF confiée à {job.provider_name}, après votre accord.</p>}
            <ul className={styles.sourceList}>
              {snapshot.sources.map((source) => (
                <li key={source.id}>
                  <FileText size={18} aria-hidden="true" />
                  <span><strong>{source.filename}</strong><small>{source.mimeType === 'application/pdf' ? 'PDF · lecture externe' : `${sourceKindLabel(source.kindHint)} · lu par Atelier`}</small></span>
                  <span className={styles.fileSize}>{formatSize(source.sizeBytes)}</span>
                </li>
              ))}
            </ul>
            {job.status === 'processing' && (
              <Button variant="secondary" loading={refreshing} onClick={() => startRefresh(() => router.refresh())}>Actualiser</Button>
            )}
            {canRetry && (
              <Button variant="primary" loading={busy === 'retry'} onClick={retryReading}>
                <RefreshCw size={17} aria-hidden="true" /> Réessayer
              </Button>
            )}
            <div className={styles.deferRow}><Button variant="text" onClick={() => setDeferOpen(true)}>Reporter</Button></div>
          </section>
        ) : job?.status === 'failed' ? (
          <section className={styles.waitingCard}>
            <ErrorState
              title="Lecture interrompue"
              description={failureMessage(job.failure_code)}
              retryLabel="Actualiser"
              onRetry={() => router.refresh()}
            />
            <ul className={styles.sourceList}>
              {snapshot.sources.map((source) => {
                const failed = Boolean(source.failureCode)
                return (
                  <li key={source.id}>
                    <FileText size={18} aria-hidden="true" />
                    <span><strong>{source.filename}</strong><small>{failed ? failureMessage(source.failureCode) : `${sourceKindLabel(source.kindHint)} · ${formatSize(source.sizeBytes)}`}</small></span>
                    {failed && !source.excluded && (
                      <Button variant="secondary" size="sm" loading={busy === 'exclude'} onClick={() => excludeSource(source.id)}>Exclure ce fichier</Button>
                    )}
                    {source.excluded && <StatusPill status="neutral">Exclu</StatusPill>}
                  </li>
                )
              })}
            </ul>
            <div className={styles.deferRow}><Button variant="text" onClick={() => setDeferOpen(true)}>Reporter</Button></div>
          </section>
        ) : canReview ? (
          <ReviewPanel
            snapshot={snapshot}
            busy={busy}
            counts={counts}
            onEdit={setEditingRecord}
            onExclude={toggleExcluded}
            onConfirm={() => setConfirmOpen(true)}
            onDefer={() => setDeferOpen(true)}
            onExcludeSource={excludeSource}
          />
        ) : (
          <section className={styles.waitingCard}>
            <p>La reprise est reportée. Vous pouvez continuer la configuration de votre entreprise.</p>
            <Button variant="primary" loading={opening} onClick={() => startOpening(() => router.push('/cle-en-main/demarrer?etape=entreprise'))}>
              Continuer <ArrowRight size={18} aria-hidden="true" />
            </Button>
          </section>
        )}
      </div>

      <RecordEditor
        record={editingRecord}
        busy={busy === 'record'}
        onClose={() => setEditingRecord(null)}
        onSave={saveRecord}
      />
      <AlertDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Reprendre ces données ?"
        description={`Vous allez ajouter ${counts.included} élément${counts.included > 1 ? 's' : ''}. ${counts.excluded} élément${counts.excluded > 1 ? 's' : ''} restera${counts.excluded > 1 ? 'ont' : ''} exclu${counts.excluded > 1 ? 's' : ''}. Les devis seront uniquement archivés pour consultation.`}
        confirmLabel="Reprendre"
        onConfirm={confirmImport}
        onCancel={() => setConfirmOpen(false)}
        cancelLabel="Revenir à la relecture"
        confirmLoading={busy === 'confirm'}
        confirmDisabled={busy === 'confirm' || counts.questions > 0}
      />
      <AlertDialog
        open={deferOpen}
        onOpenChange={setDeferOpen}
        title="Reporter la reprise ?"
        description="Rien ne sera ajouté à votre activité maintenant. La proposition en cours ne sera pas confirmée."
        confirmLabel="Reporter"
        onConfirm={deferImport}
        onCancel={() => setDeferOpen(false)}
        confirmLoading={busy === 'defer'}
        confirmDisabled={busy === 'defer'}
      />
    </AuthLayout>
  )
}

function UploadForm({
  files,
  fileKinds,
  pdfConsent,
  snapshot,
  busy,
  error,
  fileInput,
  onFilesChanged,
  onRemoveFile,
  onKindChanged,
  onPdfConsentChange,
  onSubmit,
}: {
  files: File[]
  fileKinds: Record<number, RepriseSourceKind>
  pdfConsent: boolean
  snapshot: RepriseSnapshot
  busy: boolean
  error: string
  fileInput: React.RefObject<HTMLInputElement | null>
  onFilesChanged: (event: ChangeEvent<HTMLInputElement>) => void
  onRemoveFile: (index: number) => void
  onKindChanged: (index: number, value: RepriseSourceKind) => void
  onPdfConsentChange: (value: boolean) => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
}) {
  const pdfSelected = files.some(isPdf)
  return (
    <form className={styles.uploadPanel} onSubmit={onSubmit}>
      <div className={styles.panelHeading}>
        <div>
          <h2>Ajouter des fichiers</h2>
          <p>Excel (.xlsx), CSV{snapshot.readerEnabled ? ' ou PDF' : ''} · 5 fichiers, 10 Mo au total.</p>
        </div>
        <Button type="button" variant={files.length ? 'secondary' : 'primary'} disabled={busy} onClick={() => fileInput.current?.click()}>
          <FileText size={17} aria-hidden="true" /> Choisir des fichiers
        </Button>
        <input ref={fileInput} className={styles.hiddenInput} type="file" accept={snapshot.readerEnabled ? '.csv,.xlsx,.pdf' : '.csv,.xlsx'} multiple onChange={onFilesChanged} aria-label="Choisir les fichiers à reprendre" />
      </div>

      {files.length ? (
        <ul className={styles.uploadList}>
          {files.map((file, index) => (
            <li key={`${file.name}-${index}`}>
              <FileText size={19} aria-hidden="true" />
              <div className={styles.uploadInfo}>
                <strong>{file.name}</strong>
                <small>{isPdf(file) ? 'PDF · lecture externe avec votre accord' : file.name.toLowerCase().endsWith('.xlsx') ? 'Excel' : 'CSV'}</small>
              </div>
              {!isPdf(file) && (
                <label className={styles.kindSelect}>
                  <span>Contenu</span>
                  <select value={fileKinds[index] ?? 'clients'} onChange={(event) => onKindChanged(index, event.currentTarget.value as RepriseSourceKind)}>
                    {KIND_CHOICES.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
                  </select>
                </label>
              )}
              <span className={styles.fileSize}>{formatSize(file.size)}</span>
              <Button type="button" variant="text" size="sm" aria-label={`Retirer ${file.name}`} onClick={() => onRemoveFile(index)}>
                <Trash2 size={17} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}

      <div className={styles.privacyNote}>
        <ShieldCheck size={18} aria-hidden="true" />
        <p>Vos fichiers Excel et CSV restent dans Atelier. Vous pourrez corriger ou écarter chaque ligne.</p>
      </div>
      {pdfSelected && snapshot.readerEnabled && snapshot.readerProvider && (
        <div className={styles.consentBox}>
          <CheckRow
            title={`J’accepte la lecture des PDF par ${snapshot.readerProvider}.`}
            description="Seuls les PDF seront transmis. Vous vérifierez le résultat avant de confirmer."
            checked={pdfConsent}
            onCheckedChange={onPdfConsentChange}
          />
        </div>
      )}
      {pdfSelected && !snapshot.readerEnabled && (
        <p className={styles.inlineWarning} role="status">La lecture des PDF est indisponible. Retirez-les pour continuer avec les autres fichiers.</p>
      )}
      {error && <p className={styles.alert} role="alert"><AlertCircle size={18} aria-hidden="true" />{error}</p>}
      {files.length > 0 && (
        <div className={styles.uploadFooter}>
          <p>Rien n’est ajouté sans votre accord.</p>
          <Button type="submit" variant="primary" size="lg" loading={busy} loadingText="Lecture des fichiers…" disabled={pdfSelected && (!snapshot.readerEnabled || !pdfConsent)}>
            Lire les fichiers
          </Button>
        </div>
      )}
    </form>
  )
}

function ReviewPanel({
  snapshot,
  busy,
  counts,
  onEdit,
  onExclude,
  onConfirm,
  onDefer,
  onExcludeSource,
}: {
  snapshot: RepriseSnapshot
  busy: BusyAction
  counts: { included: number; excluded: number; questions: number }
  onEdit: (record: RepriseStoredRecord) => void
  onExclude: (record: RepriseStoredRecord) => void
  onConfirm: () => void
  onDefer: () => void
  onExcludeSource: (sourceId: string) => void
}) {
  const job = snapshot.job
  const groups: Array<{ title: string; kinds: RepriseRecordKind[]; description?: string }> = [
    { title: 'Clients', kinds: ['client'] },
    { title: 'Devis historiques', kinds: ['quote'], description: 'Gardés en archive pour consultation. Ils ne seront ni modifiés ni renvoyés.' },
    { title: 'Catalogue', kinds: ['catalog_material', 'catalog_labor'] },
  ]
  const failedSources = snapshot.sources.filter((source) => source.failureCode && !source.excluded)
  return (
    <section className={styles.reviewPanel}>
      <div className={styles.reviewHeading}>
        <div>
          <h2>Vérifiez avant de reprendre</h2>
          <p>{counts.included} à reprendre · {counts.excluded} exclus · {counts.questions} questions</p>
        </div>
        <StatusPill status={counts.questions ? 'wait' : 'success'}>{counts.questions ? 'À vérifier' : 'Prêt'}</StatusPill>
      </div>
      <p className={styles.reviewNote}>Rien n’est encore ajouté à votre activité. La confirmation est nécessaire pour créer les fiches et archives.</p>

      {snapshot.sources.length > 0 && (
        <ListGroup title="Fichiers de la reprise" description="Atelier lit les tableaux. Seuls les PDF autorisés sont transmis au prestataire indiqué.">
          <ul className={styles.sourceList}>
            {snapshot.sources.map((source) => (
              <li key={source.id}>
                <FileText size={18} aria-hidden="true" />
                <span><strong>{source.filename}</strong><small>{sourceKindLabel(source.kindHint)} · {formatSize(source.sizeBytes)}</small></span>
                {source.excluded ? <StatusPill status="neutral">Exclu</StatusPill> : <StatusPill status="success">Relu</StatusPill>}
                {source.failureCode && !source.excluded && (
                  <Button variant="secondary" size="sm" loading={busy === 'exclude'} onClick={() => onExcludeSource(source.id)}>Exclure le fichier</Button>
                )}
              </li>
            ))}
          </ul>
        </ListGroup>
      )}

      {failedSources.length > 0 && (
        <div className={styles.inlineWarning} role="alert">
          <AlertCircle size={18} aria-hidden="true" />
          <p>Excluez les fichiers qui n’ont pas pu être lus avant de confirmer.</p>
        </div>
      )}
      {counts.questions > 0 && (
        <div className={styles.questionSummary} role="status">
          <AlertCircle size={18} aria-hidden="true" />
          <p>{counts.questions} question{counts.questions > 1 ? 's' : ''} à résoudre. Vous pouvez aussi exclure la fiche concernée.</p>
        </div>
      )}

      {groups.map((group) => {
        const groupRecords = snapshot.records
          .filter((record) => group.kinds.includes(record.kind))
          .sort((a, b) => Number(a.excluded) - Number(b.excluded) || Number(!a.questions.some((question) => !question.resolved)) - Number(!b.questions.some((question) => !question.resolved)))
        if (!groupRecords.length) return null
        return (
          <ListGroup key={group.title} title={`${group.title} (${groupRecords.length})`} description={group.description} className={styles.recordGroup}>
            <div className={styles.recordList}>
              {groupRecords.map((record) => {
                const status = statusText(record)
                return (
                  <article className={styles.recordCard} key={record.id} data-excluded={record.excluded || undefined}>
                    <div className={styles.recordHead}>
                      <div>
                        <p className={styles.recordType}>{recordKindLabel(record.kind)}</p>
                        <h3>{recordTitle(record)}</h3>
                        {recordSubtitle(record) && <p className={styles.recordSubtitle}>{recordSubtitle(record)}</p>}
                      </div>
                      <StatusPill status={status.status}>{status.text}</StatusPill>
                    </div>
                    <p className={styles.provenanceLine}><FileText size={15} aria-hidden="true" /> {record.edited ? `Modifié par vous · d’après ${provenance(record)}` : provenance(record)}</p>
                    <blockquote className={styles.excerpt}>{record.source.excerpt}</blockquote>
                    {!record.excluded && record.questions.some((question) => !question.resolved) && (
                      <div className={styles.cardQuestions}>
                        {record.questions.filter((question) => !question.resolved).slice(0, 3).map((question) => <p key={question.id}>{question.question}</p>)}
                        {record.questions.filter((question) => !question.resolved).length > 3 && <p>… et {record.questions.filter((question) => !question.resolved).length - 3} autre(s).</p>}
                      </div>
                    )}
                    <div className={styles.recordActions}>
                      <Button variant="secondary" size="sm" onClick={() => onEdit(record)} disabled={busy !== null}>
                        <Pencil size={16} aria-hidden="true" /> Modifier
                      </Button>
                      <Button variant="text" size="sm" onClick={() => onExclude(record)} loading={busy === 'record'} disabled={busy !== null}>
                        {record.excluded ? 'Réinclure' : 'Exclure'}
                      </Button>
                    </div>
                  </article>
                )
              })}
            </div>
          </ListGroup>
        )
      })}
      {!snapshot.records.length && (
        <div className={styles.emptyReview}>
          <EmptyState title="Aucune donnée à reprendre" description="Aucune ligne trouvée. Vous pouvez continuer sans importer." />
        </div>
      )}

      <div className={styles.reviewFooter}>
        <Button variant="text" onClick={onDefer} disabled={busy !== null}>Reporter</Button>
        <Button variant="primary" size="lg" onClick={onConfirm} disabled={busy !== null || counts.questions > 0 || failedSources.length > 0 || counts.included === 0}>
          Reprendre {counts.included} élément{counts.included > 1 ? 's' : ''}
        </Button>
      </div>
      {job?.provider_name && <p className={styles.providerLine}><ShieldCheck size={16} aria-hidden="true" /> Lecture PDF confiée à {job.provider_name}.</p>}
    </section>
  )
}
