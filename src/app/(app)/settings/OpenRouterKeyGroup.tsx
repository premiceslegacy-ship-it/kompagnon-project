'use client'
// @atelier-migrated
// Clé OpenRouter du client : jamais réaffichée une fois enregistrée (seule sa présence est connue ici).

import { useEffect, useState, useTransition } from 'react'
import { AlertDialog } from '@/components/ui/AlertDialog'
import { Field } from '@/components/ui/Field'
import { ListGroup, ListRow } from '@/components/ui/ListGroup'
import { StatusPill } from '@/components/ui/StatusPill'
import { getAICredentialsState, removeOpenRouterKey, saveOpenRouterKey, type AICredentialsState } from '@/lib/data/mutations/ai-credentials'
import screen from '@/components/layout/Screen.module.css'
import styles from '../finances/quote-editor/QuoteEditor.module.css'
import settings from './Settings.module.css'

function openRouterMessage(code: unknown): string {
  if (code === 'denied') return 'Connexion annulée. Vous pouvez réessayer ou saisir une clé manuellement.'
  if (code === 'expired') return 'La demande de connexion a expiré. Recommencez la connexion : cela ne prend que quelques instants.'
  if (code === 'session') return 'Votre session Atelier a expiré. Reconnectez-vous, puis relancez la connexion.'
  if (code === 'owner_required') return 'Seul le propriétaire de cet espace peut activer l’assistance.'
  return 'Connexion impossible. Réessayez ou saisissez une clé manuellement.'
}

export default function OpenRouterKeyGroup({ initialState = null, showGuideLink = true }: {
  initialState?: AICredentialsState | null
  showGuideLink?: boolean
}) {
  const [state, setState] = useState<AICredentialsState | null>(initialState)
  const [keyInput, setKeyInput] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [oauthFeedback, setOAuthFeedback] = useState<string | null>(null)
  const [oauthPending, setOAuthPending] = useState(false)
  const [manualOpen, setManualOpen] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [pending, startTransition] = useTransition()

  useEffect(() => {
    let cancelled = false
    if (!initialState) {
      void getAICredentialsState().then(next => {
        if (!cancelled) setState(next)
      })
    }

    const url = new URL(window.location.href)
    const result = url.searchParams.get('openrouter')
    if (!result) return () => { cancelled = true }

    url.searchParams.delete('openrouter')
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)

    if (result !== 'complete') {
      setError(openRouterMessage(result))
      setManualOpen(true)
      return () => { cancelled = true }
    }

    setOAuthPending(true)
    void fetch('/api/openrouter/oauth/complete', { method: 'POST', credentials: 'same-origin' })
      .then(async response => {
        const payload: unknown = await response.json().catch(() => null)
        const connected = response.ok && payload !== null && typeof payload === 'object'
          && (payload as Record<string, unknown>).connected === true
        if (!connected) {
          const code = payload && typeof payload === 'object'
            ? (payload as Record<string, unknown>).error
            : null
          if (!cancelled) {
            setError(openRouterMessage(code))
            setManualOpen(true)
          }
          return
        }

        if (!cancelled) {
          setState(previous => previous ? { ...previous, hasOwnKey: true } : previous)
          setOAuthFeedback('L’assistance est activée. Vos prochaines demandes seront déduites de votre solde.')
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError(openRouterMessage('exchange_failed'))
          setManualOpen(true)
        }
      })
      .finally(() => {
        if (!cancelled) setOAuthPending(false)
      })

    return () => { cancelled = true }
  }, [initialState])

  if (!state || state.aiBillingMode !== 'client_owned') return null

  async function connectOpenRouter() {
    setError(null)
    setOAuthFeedback(null)
    setOAuthPending(true)

    try {
      const response = await fetch('/api/openrouter/oauth/start', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      })
      const payload: unknown = await response.json().catch(() => null)
      const authorizationUrl = payload && typeof payload === 'object'
        ? (payload as Record<string, unknown>).authorizationUrl
        : null
      if (!response.ok || typeof authorizationUrl !== 'string') {
        const code = payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>).error
          : null
        setError(openRouterMessage(code))
        setManualOpen(true)
        setOAuthPending(false)
        return
      }

      const destination = new URL(authorizationUrl)
      if (destination.origin !== 'https://openrouter.ai' || destination.pathname !== '/auth') {
        throw new Error('Invalid OpenRouter authorization destination')
      }
      window.location.assign(destination.toString())
    } catch {
      setError(openRouterMessage('exchange_failed'))
      setManualOpen(true)
      setOAuthPending(false)
    }
  }

  function save() {
    setError(null)
    setOAuthFeedback(null)
    setSaved(false)
    const formData = new FormData()
    formData.set('openrouterKey', keyInput)
    startTransition(async () => {
      const result = await saveOpenRouterKey(formData)
      if (result.error) {
        setError(result.error)
        return
      }
      setKeyInput('')
      setSaved(true)
      setState(previous => previous ? { ...previous, hasOwnKey: true } : previous)
    })
  }

  function remove() {
    setError(null)
    setOAuthFeedback(null)
    setSaved(false)
    startTransition(async () => {
      const result = await removeOpenRouterKey()
      setConfirmRemove(false)
      if (result.error) {
        setError(result.error)
        return
      }
      setState(previous => previous ? { ...previous, hasOwnKey: false } : previous)
      setOAuthFeedback('Connexion retirée. Pour désactiver la clé, supprimez-la aussi sur le site partenaire.')
    })
  }

  return (
    <div id="openrouter-key">
      <ListGroup
        title="Mon budget IA"
        description="Votre consommation est payée avec votre solde, à part du prix d’Atelier."
      >
        {state.hasOwnKey ? (
          <>
            <ListRow title="Assistance activée" trailing={<StatusPill status="success">Active</StatusPill>} />
            <ListRow title="Gérer mes clés" href="https://openrouter.ai/keys" target="_blank" rel="noreferrer" />
            <ListRow title="Retirer de cet Atelier" className={styles.destructiveRow} disabled={pending} onClick={() => setConfirmRemove(true)} />
          </>
        ) : (
          state.canConnectWithOAuth ? (
            <ListRow
              title={oauthPending ? 'Connexion en cours…' : 'Connecter mon compte'}
              description="Vous allez sur openrouter.ai, le site qui gère votre solde. Atelier ne vous demande pas votre mot de passe."
              className={styles.accentRow}
              disabled={oauthPending}
              onClick={() => void connectOpenRouter()}
            />
          ) : (
            <ListRow title="Assistance à activer" description="Seul le propriétaire de cet espace peut la connecter." />
          )
        )}
      </ListGroup>
      {showGuideLink && (
        <p className={screen.note}>
          <a className={settings.linkPill} href="/cle-en-main/sarah">Voir le guide pas à pas</a>
        </p>
      )}

      {state.hasOwnKey && (
        <p className={settings.notice} data-tone="warn">
          Fixez un plafond pour limiter vos dépenses, même si les recharges automatiques sont activées.
        </p>
      )}

      {!state.hasOwnKey && (
        <details className={settings.manual} open={manualOpen} onToggle={event => setManualOpen(event.currentTarget.open)}>
          <summary className={settings.groupAction}>Saisir une clé manuellement</summary>
          <p className={screen.note}>
            Collez la clé du site partenaire. Après enregistrement, Atelier ne l’affichera plus.
          </p>
          <div className={styles.fields} style={{ marginTop: 16 }}>
            <Field type="text" inputType="password" label="Clé de connexion" autoComplete="off" placeholder="sk-or-v1-…" value={keyInput} onChange={event => setKeyInput(event.target.value)} />
          </div>
          <ListGroup>
            <ListRow title={pending ? 'Enregistrement…' : 'Enregistrer la clé'} className={styles.accentRow} disabled={pending || !keyInput} onClick={save} />
          </ListGroup>
        </details>
      )}

      {saved && <p className={screen.ok} role="status">Clé enregistrée.</p>}
      {oauthFeedback && <p className={screen.ok} role="status">{oauthFeedback}</p>}
      {error && <p className={screen.error} role="alert">{error}</p>}
      <AlertDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title="Retirer la clé de cet Atelier ?"
        description="L’assistance sera suspendue dans Atelier. Pour désactiver la clé, supprimez-la aussi sur le site partenaire."
        confirmLabel="Retirer la clé"
        confirmLoading={pending}
        onConfirm={remove}
      />
    </div>
  )
}
