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
  if (code === 'denied') return 'Connexion annulée sur OpenRouter. Aucune clé n’a été enregistrée. Vous pouvez réessayer ou saisir une clé manuellement.'
  if (code === 'expired') return 'La demande de connexion a expiré. Recommencez la connexion : cela ne prend que quelques instants.'
  if (code === 'session') return 'Votre session Atelier a expiré. Reconnectez-vous, puis relancez la connexion.'
  if (code === 'owner_required') return 'Seul le propriétaire du compte Atelier peut connecter OpenRouter.'
  return 'OpenRouter n’a pas pu finaliser la connexion. Aucune clé n’a été enregistrée. Réessayez, ou saisissez une clé manuellement.'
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
          setOAuthFeedback('OpenRouter est connecté. Les appels IA d’Atelier utilisent désormais votre solde OpenRouter.')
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
      setOAuthFeedback('Clé retirée de cet Atelier. Elle reste valide chez OpenRouter tant que vous ne la supprimez pas là-bas.')
    })
  }

  return (
    <div id="openrouter-key">
      <ListGroup
        title="Clé OpenRouter"
        description="Les fonctions IA d’Atelier sont payées avec votre solde OpenRouter, séparément des crédits partagés d’Atelier."
      >
        {state.hasOwnKey ? (
          <>
            <ListRow title="Clé OpenRouter active" trailing={<StatusPill status="success">Active</StatusPill>} />
            <ListRow title="Gérer mes clés sur OpenRouter" href="https://openrouter.ai/keys" target="_blank" rel="noreferrer" />
            <ListRow title="Retirer de cet Atelier" className={styles.destructiveRow} disabled={pending} onClick={() => setConfirmRemove(true)} />
          </>
        ) : (
          state.canConnectWithOAuth ? (
            <ListRow
              title={oauthPending ? 'Redirection vers OpenRouter…' : 'Connecter OpenRouter'}
              description="Vous vous connectez sur le site d’OpenRouter. Atelier ne vous demande jamais votre mot de passe OpenRouter."
              className={styles.accentRow}
              disabled={oauthPending}
              onClick={() => void connectOpenRouter()}
            />
          ) : (
            <ListRow title="Aucune clé enregistrée" description="Seul le propriétaire du compte Atelier peut connecter OpenRouter." />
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
          Fixez un plafond de dépense sur OpenRouter. Sans plafond, cette clé peut utiliser tout votre solde, y compris les recharges automatiques.
        </p>
      )}

      {!state.hasOwnKey && (
        <details className={settings.manual} open={manualOpen} onToggle={event => setManualOpen(event.currentTarget.open)}>
          <summary className={settings.groupAction}>Saisir une clé manuellement</summary>
          <p className={screen.note}>
            Collez ici la clé créée sur OpenRouter. Atelier la conserve de façon sécurisée et ne l’affiche plus ensuite.
          </p>
          <div className={styles.fields} style={{ marginTop: 16 }}>
            <Field type="text" inputType="password" label="Clé API" autoComplete="off" placeholder="sk-or-v1-…" value={keyInput} onChange={event => setKeyInput(event.target.value)} />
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
        description="Les fonctions IA s’arrêteront dans cet Atelier jusqu’à une nouvelle connexion. La clé reste valide chez OpenRouter : pour l’arrêter, supprimez-la aussi sur OpenRouter."
        confirmLabel="Retirer la clé"
        confirmLoading={pending}
        onConfirm={remove}
      />
    </div>
  )
}
