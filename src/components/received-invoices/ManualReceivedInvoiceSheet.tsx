'use client'
/* @atelier-migrated */

import { useEffect, useId, useState, type ChangeEvent, type FormEvent } from 'react'
import { Button } from '@/components/ui/Button'
import { Field } from '@/components/ui/Field'
import { Sheet } from '@/components/ui/Sheet'
import { createManualReceivedInvoice } from '@/lib/data/mutations/received-invoice-allocations'
import { RECEIVED_INVOICE_SOURCE_MAX_BYTES } from '@/lib/received-invoice-allocations'
import styles from './ReceivedInvoiceAllocation.module.css'

const currency = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' })

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (invoiceId: string) => void
}

export default function ManualReceivedInvoiceSheet({ open, onOpenChange, onCreated }: Props) {
  const [file, setFile] = useState<File | null>(null)
  const [supplierName, setSupplierName] = useState('')
  const [invoiceNumber, setInvoiceNumber] = useState('')
  const [invoiceDate, setInvoiceDate] = useState('')
  const [totalHt, setTotalHt] = useState<number | null>(null)
  const [totalTva, setTotalTva] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [created, setCreated] = useState(false)
  const fileInputId = useId()
  const fileHintId = `${fileInputId}-hint`

  useEffect(() => {
    if (!open && created) {
      setFile(null)
      setSupplierName('')
      setInvoiceNumber('')
      setInvoiceDate('')
      setTotalHt(null)
      setTotalTva(null)
      setError(null)
      setFileError(null)
      setCreated(false)
    }
  }, [open, created])

  const totalTtc = totalHt !== null && totalTva !== null ? totalHt + totalTva : null
  const canSubmit = Boolean(
    file &&
    supplierName.trim() &&
    invoiceNumber.trim() &&
    invoiceDate &&
    totalHt !== null && Number.isFinite(totalHt) && totalHt > 0 &&
    totalTva !== null && Number.isFinite(totalTva) && totalTva >= 0 &&
    !fileError &&
    !saving &&
    !created
  )

  const handleFile = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = event.currentTarget.files?.[0] ?? null
    if (!selected) return
    if ((selected.type !== 'application/pdf' && !selected.name.toLowerCase().endsWith('.pdf')) || selected.size === 0 || selected.size > RECEIVED_INVOICE_SOURCE_MAX_BYTES) {
      event.currentTarget.value = ''
      setFile(null)
      setFileError(selected.size > RECEIVED_INVOICE_SOURCE_MAX_BYTES ? 'Le PDF ne doit pas dépasser 10 Mo.' : selected.size === 0 ? 'Ce fichier est vide.' : 'Choisissez un fichier PDF.')
      setError(null)
      setCreated(false)
      return
    }
    setFile(selected)
    setFileError(null)
    setError(null)
    setCreated(false)
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSubmit || !file || totalHt === null || totalTva === null) return

    const formData = new FormData()
    formData.append('supplierName', supplierName.trim())
    formData.append('invoiceNumber', invoiceNumber.trim())
    formData.append('invoiceDate', invoiceDate)
    formData.append('totalHt', String(totalHt))
    formData.append('totalTva', String(totalTva))
    formData.append('file', file)

    setSaving(true)
    setError(null)
    let createdInvoiceId: string | undefined
    try {
      const result = await createManualReceivedInvoice(formData)
      if (result.error) {
        setError(result.error)
        return
      }
      createdInvoiceId = result.invoiceId
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Impossible d’ajouter cette facture.')
      return
    } finally {
      setSaving(false)
    }

    if (!createdInvoiceId) {
      setError('La facture n’a pas été créée. Réessayez.')
      return
    }
    setCreated(true)
    onCreated(createdInvoiceId)
  }

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="Ajouter une facture fournisseur"
      description="Importez le PDF original, puis recopiez le fournisseur, le numéro, la date et les montants. Vous pourrez ensuite répartir le HT par chantier."
      dismissible={!saving}
    >
      <form className={styles.form} onSubmit={submit} aria-busy={saving || undefined}>
        <div className={styles.uploadBlock}>
          <label className={styles.fileLabel} htmlFor={fileInputId}>PDF original (obligatoire)</label>
          <input
            className={styles.fileInput}
            id={fileInputId}
            type="file"
            accept="application/pdf,.pdf"
            required={!file}
            onChange={handleFile}
            disabled={saving}
            aria-describedby={fileHintId}
          />
          <p className={styles.help} id={fileHintId}>
            PDF de 10 Mo maximum, conservé avec la facture pour contrôle.
          </p>
          {file && <p className={styles.help}>Fichier choisi : {file.name}</p>}
          {fileError && <p className={styles.error} role="alert">{fileError}</p>}
        </div>

        <div className={styles.manualFields}>
          <Field
            type="text"
            label="Fournisseur"
            value={supplierName}
            onChange={(event) => { setSupplierName(event.target.value); setError(null); setCreated(false) }}
            disabled={saving}
            required
            autoComplete="organization"
          />
          <Field
            type="text"
            label="N° de facture"
            value={invoiceNumber}
            onChange={(event) => { setInvoiceNumber(event.target.value); setError(null); setCreated(false) }}
            disabled={saving}
            required
          />
          <Field
            type="date"
            label="Date de facture"
            value={invoiceDate}
            onChange={(event) => { setInvoiceDate(event.target.value); setError(null); setCreated(false) }}
            disabled={saving}
            required
          />
          <Field
            type="number"
            label="Montant HT (€)"
            value={totalHt}
            onChange={(value) => { setTotalHt(value); setError(null); setCreated(false) }}
            min={0.01}
            decimals={2}
            allowEmpty
            inputMode="decimal"
            disabled={saving}
            required
            hint="Montant HT indiqué sur le PDF original."
          />
          <Field
            hint="Montant de TVA indiqué sur le PDF original."
            type="number"
            label="Montant de TVA (€)"
            value={totalTva}
            onChange={(value) => { setTotalTva(value); setError(null); setCreated(false) }}
            min={0}
            decimals={2}
            allowEmpty
            inputMode="decimal"
            disabled={saving}
            required
          />
        </div>

        <p className={styles.totalTtc} aria-live="polite">
          <span>Total TTC</span>
          <strong>{totalTtc === null ? 'À compléter' : currency.format(totalTtc)}</strong>
        </p>

        {error && (
          <>
            <p className={styles.error} role="alert">{error}</p>
            <p className={styles.help}>Vos informations et le PDF restent saisis. Corrigez-les si besoin, puis réessayez.</p>
          </>
        )}
        {created && <p className={styles.status} role="status">Facture ajoutée.</p>}
        <Button className={styles.saveButton} type="submit" loading={saving} loadingText="Ajout en cours…" disabled={!canSubmit}>
          Ajouter la facture
        </Button>
      </form>
    </Sheet>
  )
}
