'use client'
/* @atelier-migrated */

import { useCallback, useEffect, useId, useRef, useState, type ChangeEvent } from 'react'
import { Button } from '@/components/ui/Button'
import { Field } from '@/components/ui/Field'
import { ListGroup } from '@/components/ui/ListGroup'
import {
  loadReceivedInvoiceAllocation,
  saveReceivedInvoiceAllocation,
  uploadReceivedInvoiceSource,
} from '@/lib/data/mutations/received-invoice-allocations'
import styles from './ReceivedInvoiceAllocation.module.css'
import { LEGAL_VAT_RATES } from '@/lib/utils'
import { EXPENSE_CATEGORIES, type ChantierExpenseCategory } from '@/lib/chantier-expense-categories'
import { RECEIVED_INVOICE_MAX_LINES, RECEIVED_INVOICE_SOURCE_MAX_BYTES, type ReceivedInvoiceAllocation as Allocation } from '@/lib/received-invoice-allocations'

const VAT_RATES: readonly number[] = LEGAL_VAT_RATES
const currency = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' })
const rateFormatter = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 2 })

export type ReceivedInvoiceAllocationDraftLine = Omit<Allocation, 'amountHt' | 'vatRate'> & {
  amountHt: number | null
  vatRate: number | null
  clientKey: string
}

export type ReceivedInvoiceAllocationDraft = {
  allocations: ReceivedInvoiceAllocationDraftLine[]
}

type Props = {
  invoiceId: string
  totalHt: number
  totalTva?: number
  chantiers: Array<{ id: string; title: string }>
  canEdit: boolean
  onSaved: () => void
  initialDraft?: ReceivedInvoiceAllocationDraft
  onDraftChange?: (draft: ReceivedInvoiceAllocationDraft | null) => void
  onBusyChange?: (busy: boolean) => void
}

function cents(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) : 0
}

function money(valueInCents: number): string {
  return currency.format(valueInCents / 100)
}

function formatRate(rate: number): string {
  return rateFormatter.format(rate)
}

export default function ReceivedInvoiceAllocation({
  invoiceId,
  totalHt,
  totalTva,
  chantiers,
  canEdit,
  onSaved,
  initialDraft,
  onDraftChange,
  onBusyChange,
}: Props) {
  const [allocations, setAllocations] = useState<ReceivedInvoiceAllocationDraftLine[]>([])
  const [editing, setEditing] = useState(false)
  const [resumedDraft, setResumedDraft] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadErrorInvoiceId, setLoadErrorInvoiceId] = useState<string | null>(null)
  const [loadedInvoiceId, setLoadedInvoiceId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [sourceAvailable, setSourceAvailable] = useState(false)
  const [sourceName, setSourceName] = useState<string | null>(null)
  const [pendingFile, setPendingFile] = useState<File | null>(null)
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [uploadSucceeded, setUploadSucceeded] = useState(false)
  const loadRequest = useRef(0)
  const initialDraftRef = useRef(initialDraft)
  const onDraftChangeRef = useRef(onDraftChange)
  const idPrefix = useId()
  useEffect(() => {
    initialDraftRef.current = initialDraft
    onDraftChangeRef.current = onDraftChange
  }, [initialDraft, onDraftChange])

  const newKey = () => `allocation-${crypto.randomUUID()}`

  const load = useCallback(async () => {
    const request = ++loadRequest.current
    setLoadedInvoiceId(null)
    setAllocations([])
    setSourceAvailable(false)
    setSourceName(null)
    setPendingFile(null)
    setUploadError(null)
    setUploadSucceeded(false)
    setLoading(true)
    setLoadError(null)
    setLoadErrorInvoiceId(null)

    try {
      const result = await loadReceivedInvoiceAllocation(invoiceId)
      if (request !== loadRequest.current) return
      if (result.error) {
        setLoadError(result.error)
        setLoadErrorInvoiceId(invoiceId)
        return
      }

      const loaded = result.allocations.map((allocation) => ({
        ...allocation, clientKey: allocation.id ?? newKey(),
      }))
      const cachedDraft = canEdit ? initialDraftRef.current : undefined
      setEditing(Boolean(canEdit && (cachedDraft || loaded.length === 0 || loaded.some((allocation) => allocation.vatRate === null))))
      setResumedDraft(Boolean(cachedDraft))
      setAllocations(cachedDraft
        ? cachedDraft.allocations.map((allocation) => ({ ...allocation }))
        : loaded.length > 0
          ? loaded
          : canEdit ? [{
            clientKey: newKey(),
            chantierId: '',
            label: 'Facture',
            amountHt: totalHt,
            vatRate: null,
            category: 'autre',
          }] : [])
      setLoadedInvoiceId(invoiceId)
      setSourceAvailable(result.sourceAvailable)
      setSourceName(result.sourceName)
    } catch (error) {
      if (request === loadRequest.current) {
        setLoadError(error instanceof Error ? error.message : 'Impossible de charger la répartition.')
        setLoadErrorInvoiceId(invoiceId)
      }
    } finally {
      if (request === loadRequest.current) setLoading(false)
    }
  }, [invoiceId, totalHt, canEdit])

  useEffect(() => {
    void load()
    return () => { loadRequest.current += 1 }
  }, [load])
  const currentLoadError = loadErrorInvoiceId === invoiceId ? loadError : null
  const isLoading = currentLoadError === null && (loading || loadedInvoiceId !== invoiceId)

  const discardChanges = () => {
    initialDraftRef.current = undefined
    onDraftChangeRef.current?.(null)
    setResumedDraft(false)
    setSaved(false)
    setSaveError(null)
    void load()
  }

  const publishDraft = (next: ReceivedInvoiceAllocationDraftLine[]) => {
    if (canEdit) onDraftChangeRef.current?.({ allocations: next.map((allocation) => ({ ...allocation })) })
  }

  const updateAllocation = (index: number, patch: Partial<ReceivedInvoiceAllocationDraftLine>) => {
    const next = allocations.map((allocation, row) => row === index ? { ...allocation, ...patch } : allocation)
    setAllocations(next)
    publishDraft(next)
    setSaveError(null)
    setSaved(false)
  }

  const addAllocation = () => {
    const commonCategory = allocations.length > 0 && allocations.every((allocation) => allocation.category === allocations[0].category)
      ? allocations[0].category
      : 'autre'
    const next = [...allocations, {
      clientKey: newKey(),
      chantierId: '',
      label: '',
      amountHt: remainingCents > 0 ? remainingCents / 100 : null,
      vatRate: null,
      category: commonCategory,
    }]
    setAllocations(next)
    publishDraft(next)
    setSaveError(null)
    setSaved(false)
  }

  const removeAllocation = (index: number) => {
    const next = allocations.filter((_, row) => row !== index)
    setAllocations(next)
    publishDraft(next)
    setSaveError(null)
    setSaved(false)
  }

  const totalCents = cents(totalHt)
  const allocatedCents = allocations.reduce((sum, allocation) => sum + cents(allocation.amountHt), 0)
  const remainingCents = totalCents - allocatedCents

  const vatBuckets = new Map<number, number>()
  for (const allocation of allocations) {
    if (
      allocation.vatRate === null ||
      !Number.isFinite(allocation.vatRate) ||
      !VAT_RATES.includes(allocation.vatRate) ||
      allocation.amountHt === null ||
      !Number.isFinite(allocation.amountHt)
    ) continue
    const bucketHtCents = (vatBuckets.get(allocation.vatRate) ?? 0) + cents(allocation.amountHt)
    vatBuckets.set(allocation.vatRate, bucketHtCents)
  }
  const vatSummary = Array.from(vatBuckets, ([rate, amountHtCents]) => ({
    rate,
    amountCents: Math.round(amountHtCents * rate / 100),
  }))
  const allocatedVatCents = vatSummary.reduce((sum, bucket) => sum + bucket.amountCents, 0)
  const remainingVatCents = totalTva === undefined ? null : cents(totalTva) - allocatedVatCents

  const rowsValid = allocations.length > 0 && allocations.every((allocation) =>
    allocation.chantierId !== '' &&
    chantiers.some((chantier) => chantier.id === allocation.chantierId) &&
    allocation.label.trim().length > 0 &&
    EXPENSE_CATEGORIES.some(({ value }) => value === allocation.category) &&
    allocation.amountHt !== null && Number.isFinite(allocation.amountHt) && allocation.amountHt > 0 &&
    allocation.vatRate !== null && VAT_RATES.includes(allocation.vatRate)
  )
  const allocationBalanced = rowsValid && allocatedCents === totalCents &&
    (remainingVatCents === null || remainingVatCents === 0)
  const canSave = canEdit && editing && !isLoading && !saving && !uploading && rowsValid && allocatedCents === totalCents &&
    (remainingVatCents === null || remainingVatCents === 0)

  const save = async () => {
    if (!canSave) return
    setSaving(true)
    onBusyChange?.(true)
    setSaveError(null)
    setSaved(false)
    try {
      const result = await saveReceivedInvoiceAllocation(invoiceId, allocations.map((allocation) => ({
        id: allocation.id,
        chantierId: allocation.chantierId,
        label: allocation.label,
        amountHt: allocation.amountHt!,
        vatRate: allocation.vatRate!,
        category: allocation.category,
      })))
      if (result.error) {
        setSaveError(result.error)
        return
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Impossible d’enregistrer la répartition.')
      return
    } finally {
      setSaving(false)
      onBusyChange?.(false)
    }
    onDraftChangeRef.current?.(null)
    setSaved(true)
    setResumedDraft(false)
    setEditing(false)
    onSaved()
  }

  const uploadSource = async (file: File) => {
    setUploading(true)
    onBusyChange?.(true)
    setUploadError(null)
    setUploadSucceeded(false)
    const formData = new FormData()
    formData.append('file', file)
    try {
      const result = await uploadReceivedInvoiceSource(invoiceId, formData)
      if (result.error) {
        setUploadError(result.error)
        return
      }
      setSourceAvailable(true)
      setSourceName(file.name)
      setPendingFile(null)
      setUploadSucceeded(true)
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : 'Impossible d’ajouter le PDF original.')
    } finally {
      setUploading(false)
      onBusyChange?.(false)
    }
  }

  const handleFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file) return
    if ((file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) || file.size === 0 || file.size > RECEIVED_INVOICE_SOURCE_MAX_BYTES) {
      setPendingFile(null)
      setUploadError(file.size > RECEIVED_INVOICE_SOURCE_MAX_BYTES ? 'Le PDF ne doit pas dépasser 10 Mo.' : file.size === 0 ? 'Ce fichier est vide.' : 'Choisissez un fichier PDF.')
      setUploadSucceeded(false)
      return
    }
    setPendingFile(file)
    setUploadError(null)
    setUploadSucceeded(false)
    void uploadSource(file)
  }


  return (
    <div className={styles.root} aria-busy={isLoading || saving || uploading || undefined}>
      {!isLoading && !currentLoadError && (
        <section className={styles.sourceSection} aria-labelledby={`${idPrefix}-source-heading`}>
          <h3 className={styles.sectionTitle} id={`${idPrefix}-source-heading`}>1 · Pièce d’origine</h3>
          {sourceAvailable ? (
            <a className={styles.sourceLink} href={`/api/received-invoices/${encodeURIComponent(invoiceId)}/source`} target="_blank" rel="noreferrer">
              <span>Ouvrir la pièce d’origine</span>
              {sourceName && <span className={styles.sourceName}>{sourceName}</span>}
            </a>
          ) : canEdit ? (
            <div className={styles.uploadBlock}>
              <label className={styles.fileLabel} htmlFor={`${idPrefix}-source-file`}>Ajouter le PDF original</label>
              <input
                className={styles.fileInput}
                id={`${idPrefix}-source-file`}
                type="file"
                accept="application/pdf,.pdf"
                onChange={handleFile}
                disabled={uploading || saving}
                aria-describedby={`${idPrefix}-source-hint`}
              />
              <p className={styles.help} id={`${idPrefix}-source-hint`}>PDF facultatif de 10 Mo maximum, conservé avec la facture pour contrôle.</p>
              {uploading && <p className={styles.status} role="status">Envoi du PDF en cours…</p>}
              {uploadError && (
                <div className={styles.inlineError}>
                  <p className={styles.error} role="alert">{uploadError}</p>
                  {pendingFile && <Button variant="text" size="sm" onClick={() => void uploadSource(pendingFile)} disabled={uploading || saving}>Réessayer l’envoi</Button>}
                </div>
              )}
              {uploadSucceeded && <p className={styles.status} role="status">PDF original ajouté.</p>}
            </div>
          ) : <p className={styles.help}>Aucun PDF original disponible.</p>}
        </section>
      )}
      {editing && !isLoading && !currentLoadError && (
        <p className={styles.help} role="status">{resumedDraft ? 'Brouillon non enregistré repris.' : 'Modifications non enregistrées.'}</p>
      )}
      <ListGroup
        className={styles.allocationGroup}
        title="2 · Répartition par chantier"
        description={editing
          ? 'Une ligne par chantier, avec son montant HT et son taux de TVA.'
          : canEdit
            ? 'Lecture seule. Choisissez « Modifier la répartition » pour corriger.'
            : 'Montants répartis par chantier.'}
        action={!isLoading && !currentLoadError && canEdit && editing ? (
          <Button variant="text" size="sm" onClick={addAllocation} disabled={saving || allocations.length >= RECEIVED_INVOICE_MAX_LINES}>
            Ajouter une ligne
          </Button>
        ) : undefined}
      >
        {isLoading ? (
          <li className={styles.state} role="status">Chargement de la répartition…</li>
        ) : currentLoadError ? (
          <li className={styles.state}>
            <p className={styles.error} role="alert">{currentLoadError}</p>
            <Button variant="secondary" size="sm" onClick={() => void load()}>Réessayer</Button>
          </li>
        ) : allocations.length === 0 ? (
          <li className={styles.state}>Cette facture n’est pas encore répartie sur un chantier.</li>
        ) : allocations.map((allocation, index) => {
          if (!editing) {
            const chantier = chantiers.find((candidate) => candidate.id === allocation.chantierId)
            return (
              <li className={styles.allocation} key={allocation.clientKey}>
                <div className={styles.allocationSummary}>
                  <h3>{chantier?.title ?? 'Chantier non disponible'}</h3>
                  <strong>{money(cents(allocation.amountHt))} HT</strong>
                </div>
                <p className={styles.help}>{allocation.label} · {allocation.vatRate === null ? 'TVA non renseignée' : `TVA ${formatRate(allocation.vatRate)} %`}</p>
              </li>
            )
          }
          const unknownChantier = allocation.chantierId && !chantiers.some((chantier) => chantier.id === allocation.chantierId)
          return (
            <li className={styles.allocation} key={allocation.clientKey}>
              <div className={styles.lineHeader}>
                <h3 className={styles.lineTitle}>Ligne {index + 1}</h3>
                {canEdit && (
                  <Button
                    variant="text"
                    size="sm"
                    className={styles.removeButton}
                    aria-label={`Supprimer la ligne ${index + 1}`}
                    onClick={() => removeAllocation(index)}
                    disabled={saving}
                  >
                    Supprimer
                  </Button>
                )}
              </div>
              <div className={styles.fields}>
                <Field
                  type="text"
                  label="Libellé"
                  value={allocation.label}
                  onChange={(event) => updateAllocation(index, { label: event.target.value })}
                  disabled={!canEdit || saving}
                  required
                  id={`${idPrefix}-${allocation.clientKey}-label`}
                />
                <Field
                  type="select"
                  label="Catégorie"
                  value={allocation.category}
                  onChange={(event) => updateAllocation(index, { category: event.target.value as ChantierExpenseCategory })}
                  disabled={!canEdit || saving}
                  required
                  id={`${idPrefix}-${allocation.clientKey}-category`}
                >
                  {EXPENSE_CATEGORIES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
                </Field>
                <Field
                  type="select"
                  label="Chantier"
                  value={allocation.chantierId}
                  onChange={(event) => updateAllocation(index, { chantierId: event.target.value })}
                  disabled={!canEdit || saving || chantiers.length === 0}
                  required
                  id={`${idPrefix}-${allocation.clientKey}-chantier`}
                >
                  <option value="">Sélectionner un chantier</option>
                  {unknownChantier && <option value={allocation.chantierId}>Chantier non disponible</option>}
                  {chantiers.map((chantier) => <option key={chantier.id} value={chantier.id}>{chantier.title}</option>)}
                </Field>
                <Field
                  type="number"
                  label="Montant HT (€)"
                  value={allocation.amountHt}
                  onChange={(amountHt) => updateAllocation(index, { amountHt })}
                  min={0.01}
                  decimals={2}
                  allowEmpty
                  inputMode="decimal"
                  disabled={!canEdit || saving}
                  required
                  id={`${idPrefix}-${allocation.clientKey}-amount`}
                />
                <Field
                  type="select"
                  label="Taux de TVA"
                  value={allocation.vatRate === null ? '' : String(allocation.vatRate)}
                  onChange={(event) => updateAllocation(index, { vatRate: event.target.value === '' ? null : Number(event.target.value) })}
                  disabled={!canEdit || saving}
                  error={allocation.vatRate !== null && !VAT_RATES.includes(allocation.vatRate) ? 'Taux non pris en charge, choisissez un autre taux.' : undefined}
                  required
                  id={`${idPrefix}-${allocation.clientKey}-vat`}
                >
                  <option value="">Choisir le taux</option>
                  {allocation.vatRate !== null && !VAT_RATES.includes(allocation.vatRate) && (
                    <option value={allocation.vatRate}>{formatRate(allocation.vatRate)} % · à remplacer</option>
                  )}
                  {VAT_RATES.map((rate) => <option key={rate} value={rate}>{formatRate(rate)} %</option>)}
                </Field>
              </div>
            </li>
          )
        })}
      </ListGroup>

      {!isLoading && !currentLoadError && (
        <div className={styles.summary} aria-live="polite">
          <h3 className={styles.sectionTitle}>3 · Vérifier les totaux</h3>
          <p className={allocationBalanced ? styles.status : styles.help}>
            {allocationBalanced
              ? totalTva === undefined ? 'Total HT équilibré.' : 'HT et TVA équilibrés.'
              : canEdit ? 'Ajustez les lignes avant d’enregistrer.' : 'Répartition à vérifier.'}
          </p>
          <p><span>Total réparti</span><strong>{money(allocatedCents)}</strong></p>
          <p className={remainingCents === 0 ? undefined : styles.over}>
            <span>{remainingCents < 0 ? 'Dépassement' : 'Reste à répartir'}</span>
            <strong>{money(remainingCents)}</strong>
          </p>
          {totalTva !== undefined && (
            <>
              {editing && vatSummary.map((bucket) => (
                <p key={bucket.rate}>
                  <span>TVA {formatRate(bucket.rate)} %</span>
                  <strong>{money(bucket.amountCents)}</strong>
                </p>
              ))}
              <p><span>TVA répartie</span><strong>{money(allocatedVatCents)}</strong></p>
              {editing && <p><span>TVA facture</span><strong>{money(cents(totalTva))}</strong></p>}
              <p className={remainingVatCents === 0 ? undefined : styles.over}>
                <span>TVA restante</span>
                <strong>{money(remainingVatCents ?? 0)}</strong>
              </p>
            </>
          )}
        </div>
      )}

      {canEdit && !isLoading && !currentLoadError && chantiers.length === 0 && (
        <p className={styles.help}>Aucun chantier disponible pour cette répartition.</p>
      )}

      {saved && <p className={styles.status} role="status">Répartition enregistrée.</p>}

      {canEdit && !isLoading && !currentLoadError && (
        editing ? (
          <>
            {saveError && <p className={styles.error} role="alert">{saveError}</p>}
            {saveError && <p className={styles.help}>Votre répartition reste saisie. Corrigez les lignes si nécessaire, puis réessayez.</p>}
            <Button className={styles.saveButton} onClick={() => void save()} loading={saving} loadingText="Enregistrement…" disabled={!canSave}>
              Enregistrer la répartition
            </Button>
            <Button variant="text" onClick={discardChanges} disabled={saving || uploading}>
              Annuler les modifications
            </Button>
          </>
        ) : (
          <Button className={styles.saveButton} variant="secondary" onClick={() => { setEditing(true); setSaved(false); setResumedDraft(false) }}>
            Modifier la répartition
          </Button>
        )
      )}
    </div>
  )
}
