'use client'
// @atelier-migrated

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Check } from 'lucide-react'
import type { DashboardSetupReadiness } from '@/lib/data/queries/dashboard'
import { Button } from '@/components/ui/Button'
import { dismissSetupChecklist } from './actions'
import styles from '@/components/layout/Screen.module.css'

/** Carte « Mise en route » du propriétaire : 4 étapes, puis disparaît. */
export default function SetupChecklist({ readiness }: { readiness: DashboardSetupReadiness | null }) {
  const router = useRouter()
  const [hidden, setHidden] = useState(false)
  const [pending, startTransition] = useTransition()
  const [failed, setFailed] = useState(false)
  const [opening, startOpening] = useTransition()

  if (!readiness || readiness.dismissed || hidden) return null

  const steps = [
    { label: 'Identité', done: readiness.companyIdentityReady },
    { label: 'Documents', done: readiness.documentDetailsReady },
    { label: 'Paiement', done: readiness.paymentReady },
    { label: 'Signature', done: readiness.signatureReady },
  ]
  const completed = steps.filter(step => step.done).length
  if (completed === steps.length) return null

  const progress = Math.round((completed / steps.length) * 100)
  const tab = !readiness.documentDetailsReady ? readiness.documentSettingsTab
    : !readiness.companyIdentityReady ? 'entreprise' : !readiness.paymentReady ? 'paiement' : 'legal'
  const label = { entreprise: 'Compléter mon profil', legal: 'Compléter mes mentions légales', paiement: 'Régler les paiements' }[tab]

  function dismiss() {
    setFailed(false)
    startTransition(async () => {
      try {
        if (await dismissSetupChecklist()) setHidden(true)
        else setFailed(true)
      } catch {
        setFailed(true)
      }
    })
  }

  return (
    <section className={styles.card} aria-labelledby="today-setup">
      <div className={styles.setupText}>
        <div className={styles.label}>
          <span>Mise en route</span>
          <span className={styles.amount}>{completed} sur {steps.length}</span>
        </div>
        <div className={styles.progress} role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100} aria-label="Mise en route">
          <i style={{ width: `${progress}%` }} />
        </div>
        <h2 className={styles.setupTitle} id="today-setup">{readiness.documentDetailsReady ? 'Personnalisez votre espace' : 'Préparez vos premiers envois'}</h2>
        {!readiness.documentDetailsReady && <p className={styles.sub}>Vous pouvez déjà préparer vos brouillons.</p>}
        {failed && <p role="alert">Impossible de masquer ce rappel. Réessayez.</p>}
        <ul className={styles.chips}>
          {steps.map(step => (
            <li key={step.label} data-done={step.done ? 'true' : 'false'}>
              {step.done ? <Check size={13} aria-hidden="true" /> : null}
              {step.label}
              {step.done ? <span className="sr-only">, fait</span> : null}
            </li>
          ))}
        </ul>
      </div>
      <div className={styles.setupFoot}>
        <div className={styles.setupActions}>
          <Button size="md" loading={opening} onClick={() => startOpening(() => router.push('/settings?tab=' + tab))}>{label}</Button>
          <button type="button" className={styles.link} onClick={dismiss} disabled={pending}>{pending ? 'Enregistrement…' : 'Plus tard'}</button>
        </div>
      </div>
    </section>
  )
}
