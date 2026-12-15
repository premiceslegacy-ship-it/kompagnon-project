'use client'

import { startTransition, useActionState, useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { ChevronRight } from 'lucide-react'
import { AuthLayout } from '@/components/auth/AuthLayout'
import { AuthCenter, AuthError, AuthFields, AuthLinkButton, AuthNotice, AuthSubmit } from '@/components/auth/AuthParts'
import { Field } from '@/components/ui/Field'
import { CheckRow, ListGroup, ListRow } from '@/components/ui/ListGroup'
import { BUSINESS_ACTIVITIES } from '@/lib/catalog-context'
import { formatIbanInput, formatPostalCodeInput, formatSiretInput, formatVatNumberInput, normalizeEmail, normalizeSiret, normalizeFrenchVatNumber, normalizeIban } from '@/lib/validations/organization'
import styles from './Setup.module.css'

const NAME_MAX_LENGTH = 120
const LOGO_TYPES = ['image/png', 'image/jpeg']
const LOGO_MAX_BYTES = 750 * 1024

const STEPS = [
  { title: 'Votre entreprise', subtitle: 'Seul le nom est obligatoire.' },
  { title: 'Mentions légales', subtitle: 'Nécessaires pour envoyer un devis ou une facture.' },
  { title: 'TVA et paiement', subtitle: 'Choisissez ce qui figure sur vos documents.' },
] as const
const LAST_STEP = STEPS.length - 1
const LEGAL_FORMS = ['Entreprise individuelle', 'Micro-entreprise', 'EURL', 'SARL', 'SASU', 'SAS']
const DOCUMENT_KEYS = ['forme_juridique', 'siret', 'address_line1', 'postal_code', 'city', 'email', 'vat_number', 'iban'] as const

type DocumentKey = (typeof DOCUMENT_KEYS)[number]
type Documents = Record<DocumentKey, string>

type CompanyDetails = {
  siret: string | null
  address_line1: string | null
  postal_code: string | null
  city: string | null
  vat_number: string | null
  iban: string | null
  is_vat_subject: boolean
  email: string | null
  forme_juridique: string | null
}

const FORMATTERS: Partial<Record<DocumentKey, (value: string) => string>> = {
  siret: formatSiretInput,
  postal_code: formatPostalCodeInput,
  vat_number: formatVatNumberInput,
  iban: formatIbanInput,
}

function initialDocuments(company: CompanyDetails): Documents {
  return Object.fromEntries(DOCUMENT_KEYS.map((key) => [key, company[key] ?? ''])) as Documents
}

function joinFr(items: string[]) {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} et ${items[items.length - 1]}`
}

/** Ce qui manque pour émettre un devis ou une facture ; les brouillons restent possibles. */
function missingDetails(documents: Documents, vatSubject: boolean) {
  const filled = (key: DocumentKey) => documents[key].trim() !== ''
  const items: Array<string | false> = [
    !filled('forme_juridique') && 'la forme juridique',
    !filled('siret') && 'le SIRET',
    !(filled('address_line1') && filled('postal_code') && filled('city')) && 'l’adresse complète',
    vatSubject && !filled('vat_number') && 'le numéro de TVA',
  ]
  return items.filter((label): label is string => label !== false)
}

/** Premier écran : reprise de fichiers existants ou démarrage direct. */
export function SetupStartView() {
  return (
    <AuthLayout title="Des fichiers à reprendre ?">
      <ListGroup>
        <ListRow
          href="/cle-en-main/reprise"
          title="Importer mes fichiers"
          description="Clients, anciens devis, tarifs"
          trailing={<ChevronRight size={20} aria-hidden="true" />}
        />
        <ListRow
          href="/cle-en-main/demarrer?etape=entreprise"
          title="Commencer sans"
          description="Vous pourrez importer plus tard"
          trailing={<ChevronRight size={20} aria-hidden="true" />}
        />
      </ListGroup>
    </AuthLayout>
  )
}

type CompanyFormProps = {
  name: string
  activityId: string | null
  organizationId: string
  company: CompanyDetails
  save: (previous: { error: string }, form: FormData) => Promise<{ error: string }>
}

function formatSize(bytes: number) {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} Ko`
    : `${(bytes / (1024 * 1024)).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Mo`
}

/** Second écran : l'entreprise en trois étapes courtes, sur place. Seul le nom est obligatoire. */
export function CompanyForm({ name, activityId, organizationId, company, save }: CompanyFormProps) {
  const [state, formAction, pending] = useActionState(save, { error: '' })
  const logoInputId = useId()
  const legalFormsId = useId()
  const logoInput = useRef<HTMLInputElement>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const focusName = useRef<string | null>(null)
  const [logo, setLogo] = useState<{ name: string; size: number } | null>(null)
  const [logoError, setLogoError] = useState('')
  const [step, setStep] = useState(0)
  const [announcement, setAnnouncement] = useState('')
  const [companyName, setCompanyName] = useState(name)
  const [nameError, setNameError] = useState('')
  const [errors, setErrors] = useState<Partial<Record<DocumentKey, string>>>({})
  const [documents, setDocuments] = useState(() => initialDocuments(company))
  const [vatSubject, setVatSubject] = useState(company.is_vat_subject)

  // Chaque nouvelle étape reçoit le focus clavier : son premier champ, ou le champ à corriger.
  useEffect(() => {
    if (!announcement) return
    const fieldset = formRef.current?.querySelector('fieldset:not([hidden])')
    const target = focusName.current
    focusName.current = null
    const control = target
      ? fieldset?.querySelector<HTMLElement>(`[name="${target}"]`)
      : fieldset?.querySelector<HTMLElement>('input:not([type="hidden"]):not([hidden]), select')
    control?.focus()
  }, [step, announcement])

  function goTo(next: number) {
    setStep(next)
    setAnnouncement(`Étape ${next + 1} sur ${STEPS.length} : ${STEPS[next].title}`)
  }

  // Les étapes masquées restent montées : rien n'est perdu en avançant ou en revenant.
  function stepProps(index: number) {
    return {
      className: styles.step,
      hidden: step !== index,
      disabled: pending,
      'aria-label': STEPS[index].title,
    }
  }

  function documentField(key: DocumentKey) {
    return {
      name: key,
      value: documents[key],
      error: errors[key],
      maxLength: key === 'forme_juridique' ? 80 : key === 'address_line1' ? 200 : key === 'city' ? 100 : 254,
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        const raw = event.currentTarget.value
        const format = FORMATTERS[key]
        const value = format ? format(raw) : raw
        if (errors[key]) setErrors(current => ({ ...current, [key]: undefined }))
        setDocuments((current) => ({ ...current, [key]: value }))
      },
    }
  }

  function clearLogo() {
    if (logoInput.current) logoInput.current.value = ''
    setLogo(null)
  }

  function onLogoChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0]
    if (!file) {
      setLogo(null)
      return
    }
    if (!LOGO_TYPES.includes(file.type)) {
      clearLogo()
      setLogoError('Le logo doit être une image PNG ou JPEG.')
      return
    }
    if (file.size > LOGO_MAX_BYTES) {
      clearLogo()
      setLogoError(`Ce fichier pèse ${formatSize(file.size)}. Le logo doit faire 750 Ko au maximum.`)
      return
    }
    setLogoError('')
    setLogo({ name: file.name, size: file.size })
  }


  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const target = event.currentTarget
    if (!companyName.trim()) {
      setNameError('Indiquez le nom de votre entreprise.')
      if (step === 0) target.querySelector<HTMLInputElement>('[name="name"]')?.focus()
      else goTo(0)
      return
    }
    const issues = {
      siret: normalizeSiret(documents.siret).error,
      postal_code: documents.postal_code && !/^\d{5}$/.test(documents.postal_code) ? 'Indiquez les 5 chiffres du code postal.' : undefined,
      email: normalizeEmail(documents.email).error,
      vat_number: vatSubject ? normalizeFrenchVatNumber(documents.vat_number).error : undefined,
      iban: normalizeIban(documents.iban).error,
    }
    const first = Object.entries(issues).find(([, error]) => error)?.[0]
    const badStep = first === 'vat_number' || first === 'iban' ? LAST_STEP : 1
    if (first && badStep <= step) {
      setErrors(issues)
      if (badStep === step) target.querySelector<HTMLInputElement>(`[name="${first}"]`)?.focus()
      else {
        focusName.current = first
        goTo(badStep)
      }
      return
    }
    if (step < LAST_STEP) {
      goTo(step + 1)
      return
    }
    const data = new FormData(target)
    if (!logoInput.current?.files?.length) data.delete('logo')
    startTransition(() => formAction(data))
  }

  const current = STEPS[step]
  const missing = missingDetails(documents, vatSubject)

  return (
    <AuthLayout
      title={current.title}
      subtitle={current.subtitle}
      backHref={step === 0 ? '/cle-en-main/demarrer' : undefined}
      onBack={step === 0 || pending ? undefined : () => goTo(step - 1)}
      backLabel={step === 0 ? 'Retour' : STEPS[step - 1].title}
      steps={{ current: step, total: STEPS.length }}
    >
      <form ref={formRef} action={formAction} onSubmit={onSubmit} noValidate>
        <input type="hidden" name="organizationId" value={organizationId} />
        <input type="hidden" name="is_vat_subject" value={vatSubject ? 'true' : 'false'} />
        <p className={styles.srOnly} aria-live="polite">{announcement}</p>

        <fieldset {...stepProps(0)}>
          <AuthFields>
            <Field
              type="text"
              name="name"
              label="Nom de l’entreprise"
              error={nameError || undefined}
              value={companyName}
              onChange={(event) => {
                setCompanyName(event.currentTarget.value)
                setNameError('')
              }}
              maxLength={NAME_MAX_LENGTH}
              required
              autoComplete="organization"
              autoCapitalize="words"
              enterKeyHint="next"
            />
            <Field
              type="select"
              name="activity"
              label="Activité (facultatif)"
              defaultValue={activityId ?? ''}
            >
              <option value="">{activityId ? 'Conserver mon activité actuelle' : 'Non précisée'}</option>
              {BUSINESS_ACTIVITIES.map((activity) => (
                <option key={activity.id} value={activity.id}>
                  {activity.label}
                </option>
              ))}
            </Field>
          </AuthFields>

          <input
            ref={logoInput}
            id={logoInputId}
            type="file"
            name="logo"
            accept="image/png,image/jpeg"
            hidden
            aria-label="Logo de l’entreprise"
            onChange={onLogoChange}
          />
          <ListGroup
            title="Logo (facultatif)"
            description="PNG ou JPEG, 750 Ko max. Visible sur vos devis et factures."
          >
            <ListRow
              title={logo ? logo.name : 'Ajouter un logo'}
              description={logo ? `Changer le logo (${formatSize(logo.size)})` : undefined}
              onClick={() => logoInput.current?.click()}
              disabled={pending}
              trailing={
                logo ? (
                  <AuthLinkButton quiet onClick={clearLogo} disabled={pending} aria-label={`Retirer ${logo.name}`}>
                    Retirer
                  </AuthLinkButton>
                ) : (
                  <ChevronRight size={20} aria-hidden="true" />
                )
              }
            />
          </ListGroup>
          <AuthError>{logoError}</AuthError>
        </fieldset>

        <fieldset {...stepProps(1)}>
          <AuthFields>
            <Field type="text" label="Forme juridique" list={legalFormsId} autoComplete="off" enterKeyHint="next" {...documentField('forme_juridique')} />
            <Field type="text" label="SIRET" inputMode="numeric" autoComplete="off" enterKeyHint="next" {...documentField('siret')} />
            <Field type="text" label="Adresse" autoComplete="address-line1" enterKeyHint="next" {...documentField('address_line1')} />
            <Field type="text" label="Code postal" inputMode="numeric" autoComplete="postal-code" enterKeyHint="next" {...documentField('postal_code')} />
            <Field type="text" label="Ville" autoComplete="address-level2" autoCapitalize="words" enterKeyHint="next" {...documentField('city')} />
            <Field
              type="email"
              label="E-mail de contact (facultatif)"
              inputMode="email"
              autoComplete="email"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="next"
              {...documentField('email')}
            />
          </AuthFields>
          <datalist id={legalFormsId}>
            {LEGAL_FORMS.map((legalForm) => (
              <option key={legalForm} value={legalForm} />
            ))}
          </datalist>
        </fieldset>

        <fieldset {...stepProps(2)}>
          <ListGroup description="Décochez si vous êtes en franchise de TVA.">
            <CheckRow title="Je facture la TVA" checked={vatSubject} onCheckedChange={setVatSubject} disabled={pending} />
          </ListGroup>
          <AuthFields>
            {vatSubject && (
              <Field type="text" label="N° de TVA" autoComplete="off" autoCapitalize="characters" spellCheck={false} enterKeyHint="next" {...documentField('vat_number')} />
            )}
            <Field
              type="text"
              label="IBAN"
              hint="Facultatif, pour être payé par virement."
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              enterKeyHint="done"
              {...documentField('iban')}
            />
          </AuthFields>
          <AuthNotice tone={missing.length ? 'neutral' : 'success'}>
            {missing.length
              ? `Pour envoyer, il manque ${joinFr(missing)}. Vous pouvez déjà préparer vos brouillons.`
              : 'Ces informations figureront sur vos documents.'}
          </AuthNotice>
        </fieldset>

        <AuthError>{state.error}</AuthError>
        <AuthSubmit pending={pending} pendingLabel="Enregistrement…">
          {step === LAST_STEP ? 'Terminer' : 'Continuer'}
        </AuthSubmit>
        {step === 1 && (
          <AuthCenter>
            <AuthLinkButton
              quiet
              disabled={pending}
              onClick={() => goTo(LAST_STEP)}
            >
              Compléter plus tard
            </AuthLinkButton>
          </AuthCenter>
        )}
      </form>
    </AuthLayout>
  )
}
