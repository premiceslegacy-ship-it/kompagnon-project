'use client'
// @atelier-migrated

import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { cleanMarkdown } from '@/lib/utils'
import { AI_NAME } from '@/lib/brand'
import { Sheet } from '@/components/ui/Sheet'
import { SarahOrb, ThinkingBlock } from '@/components/sarah/SarahCockpit'
import styles from './AssistantChat.module.css'

type Message = {
  id: string
  role: 'user' | 'assistant'
  content: string
  toolsExecuted?: string | null
  deliveryStatus?: 'sending' | 'sent' | 'failed' | 'uncertain'
}

type Props = {
  chantierId: string
  chantierTitle: string
  onClose: () => void
  onPlanningCreated?: () => void
}

const QUICK = [
  'Quelles tâches sont en cours ?',
  'Combien reste-t-il sur le budget ?',
  'Quels pointages sont saisis aujourd’hui ?',
  'Comment évolue la rentabilité ?',
]

/** Conversation avec l'assistante sur un chantier : tâches, pointages, budget. */
export default function ChantierAIAssistant({ chantierId, chantierTitle, onClose, onPlanningCreated }: Props) {
  const [messages, setMessages] = useState<Message[]>([
    {
      id: 'welcome',
      role: 'assistant',
      content: `Bonjour, je suis ${AI_NAME}. Je peux faire le point sur les tâches, les heures enregistrées, la rentabilité ou le budget de ${chantierTitle}. Par où souhaitez-vous commencer ?`,
    },
  ])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [uncertainSubmission, setUncertainSubmission] = useState(false)
  const [resendAuthorizedAfterCheck, setResendAuthorizedAfterCheck] = useState(false)
  const [briefBanner, setBriefBanner] = useState<string | null>(null)
  const failedSubmissionRef = useRef<{ text: string; messageId: string; uncertain: boolean } | null>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  function updateInput(value: string) {
    setInput(value)
    const failed = failedSubmissionRef.current
    if (failed && value !== failed.text && !failed.uncertain) {
      failedSubmissionRef.current = null
      setError(null)
    }
  }
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    })
  }, [messages, loading])


  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  // Si l'assistante a préparé un contexte sur ce chantier, il devient le premier message.
  useEffect(() => {
    fetch('/api/sarah/briefs?target=marco')
      .then(r => r.json())
      .then(({ brief }: { brief: { id: string; payload: { description?: string; chantier_id?: string; chantier_title?: string } } | null }) => {
        if (!brief?.payload?.description?.trim()) return
        if (brief.payload.chantier_id && brief.payload.chantier_id !== chantierId) return
        setBriefBanner('Un message préparé par l’assistante a été ajouté ci-dessous.')
        setInput(brief.payload.description.trim())
        fetch('/api/sarah/briefs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ briefId: brief.id }),
        }).catch(() => {})
      })
      .catch(() => {})
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const textarea = inputRef.current
    if (!textarea) return
    textarea.style.height = 'auto'
    textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`
  }, [input])

  async function handleSend(override?: string) {
    const text = (override ?? input).trim()
    if (!text || loading || (uncertainSubmission && !resendAuthorizedAfterCheck)) return

    const failed = failedSubmissionRef.current
    const retry = failed !== null && failed.text === text
    const userMsg: Message = {
      id: retry && failed ? failed.messageId : crypto.randomUUID(),
      role: 'user',
      content: text,
      deliveryStatus: 'sending',
    }
    if (retry) {
      setMessages(prev => prev.map(message => message.id === userMsg.id ? userMsg : message))
    } else {
      setMessages(prev => [...prev, userMsg])
    }
    setInput('')
    setLoading(true)
    setError(null)
    setUncertainSubmission(false)
    setResendAuthorizedAfterCheck(false)

    const historyMessages = retry ? messages : [...messages, userMsg]
    const history = historyMessages
      .filter(message => message.id !== 'welcome')
      .map(message => ({ role: message.role, content: message.content }))

    try {
      const res = await fetch('/api/ai/chantier-assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chantierId, messages: history }),
      })
      const data = await res.json()
      if (!res.ok || typeof data?.reply !== 'string') {
        const code = typeof data?.code === 'string' ? data.code : null
        const isQuotaError = res.status === 402 && typeof data?.error === 'string' && data.error.toLowerCase().includes('quota')
        const isOrganizationMissing = res.status === 403 && data?.error === 'Organisation introuvable'
        const isKnownPreflightFailure = res.status === 400 || res.status === 401 || res.status === 404
          || (res.status === 403 && (code === 'permission_denied' || isOrganizationMissing))
        const message = code === 'permission_denied' || isOrganizationMissing
          ? 'L’assistant chantier n’est pas disponible pour ce compte.'
          : res.status === 401
            ? 'Votre session a expiré. Rechargez la page pour vous reconnecter.'
            : isQuotaError
              ? data.error
              : res.status === 402
                ? 'Sarah est indisponible pour le moment. Vérifiez l’offre ou le crédit de l’entreprise.'
                : res.status === 429
                  ? 'Trop de demandes pour le moment.'
                  : res.status >= 500 || res.ok
                    ? 'L’assistant n’a pas confirmé le résultat.'
                    : typeof data?.error === 'string'
                      ? data.error
                      : 'La demande n’a pas pu être traitée.'
        const isUncertain = !isKnownPreflightFailure
        failedSubmissionRef.current = { text, messageId: userMsg.id, uncertain: isUncertain }
        setMessages(prev => prev.map(message => message.id === userMsg.id
          ? { ...message, deliveryStatus: isUncertain ? 'uncertain' : 'failed' }
          : message))
        setInput(text)
        setError(message)
        setUncertainSubmission(isUncertain)
        return
      }

      failedSubmissionRef.current = null
      setMessages(prev => [
        ...prev.map((message): Message => message.id === userMsg.id ? { ...message, deliveryStatus: 'sent' } : message),
        {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: data.reply,
          toolsExecuted: data.toolsExecuted ?? null,
        },
      ])
      setInput('')
      if (data.planningCreated) onPlanningCreated?.()
    } catch {
      failedSubmissionRef.current = { text, messageId: userMsg.id, uncertain: true }
      setMessages(prev => prev.map(message => message.id === userMsg.id ? { ...message, deliveryStatus: 'uncertain' } : message))
      setInput(text)
      setError('La connexion a été interrompue sans confirmation.')
      setUncertainSubmission(true)
    } finally {
      setLoading(false)
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !(uncertainSubmission && !resendAuthorizedAfterCheck)) {
      e.preventDefault()
      handleSend()
    }
  }

  return (
    <Sheet
      open
      onOpenChange={open => { if (!open) onClose() }}
      title={AI_NAME}
      description={chantierTitle}
      cancelLabel="Fermer"
    >
      <div className={styles.chat}>
        {briefBanner && <p className={styles.banner} role="status">{briefBanner}</p>}

        <div className={styles.messages} role="log" aria-label={`Conversation sur le chantier ${chantierTitle}`} aria-live="polite">
          {messages.map(msg => (
            <div key={msg.id} className={msg.role === 'user' ? styles.userRow : styles.assistantRow}>
              {msg.role === 'assistant' && <SarahOrb size={28} />}
              <p className={`${styles.bubble} ${msg.role === 'user' ? styles.user : styles.assistant}`}>
              {msg.role === 'assistant' ? cleanMarkdown(msg.content) : msg.content}
              {msg.deliveryStatus && (
                <span className={styles.deliveryStatus} data-status={msg.deliveryStatus}>
                  {msg.deliveryStatus === 'sending' ? 'Envoi en cours' : msg.deliveryStatus === 'uncertain' ? 'Réponse non reçue' : msg.deliveryStatus === 'failed' ? 'Refusée' : 'Envoyé'}
                </span>
              )}
              {msg.toolsExecuted && <span className={styles.tools}>{msg.toolsExecuted}</span>}
              </p>
            </div>
          ))}
          {loading && <ThinkingBlock label={`${AI_NAME} consulte ce chantier`} />}
          {error && (
            <div className={styles.error} role="alert">
              <p>{error}</p>
              {uncertainSubmission && (
                <>
                  <p>Le chantier a peut-être déjà été modifié. Vérifiez les tâches, les notes, les pointages et le planning avant toute nouvelle demande.</p>
                  {resendAuthorizedAfterCheck
                    ? <p>Vérification confirmée. L’envoi reste à votre initiative.</p>
                    : (
                      <button
                        type="button"
                        className={styles.verify}
                        onClick={() => setResendAuthorizedAfterCheck(true)}
                        aria-label="J’ai vérifié le chantier et je peux décider d’envoyer une nouvelle demande."
                        title="Cette confirmation autorise seulement un nouvel envoi ; elle ne le déclenche pas."
                      >
                        J’ai vérifié
                      </button>
                    )}
                </>
              )}
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        {messages.length <= 2 && !loading && !input.trim() && (
          <div className={styles.chips} role="group" aria-label="Questions sur ce chantier">
            {QUICK.map(q => (
              <button
                key={q}
                type="button"
                className={styles.chip}
                onClick={() => { void handleSend(q) }}
                disabled={uncertainSubmission && !resendAuthorizedAfterCheck}
              >
                {q}
              </button>
            ))}
          </div>
        )}

        <label className={styles.composerLabel} htmlFor="chantier-assistant-message">Votre demande</label>
        <p className={styles.composerHelp} id="chantier-assistant-help">
          {uncertainSubmission
            ? resendAuthorizedAfterCheck
              ? 'Vérification confirmée. Vous pouvez envoyer une nouvelle demande si nécessaire.'
              : 'Vérifiez les modifications du chantier avant toute nouvelle demande.'
            : 'Questions sur les tâches, les heures, la rentabilité ou le budget du chantier.'}
        </p>
        <div className={styles.composer} data-state={loading ? 'sending' : uncertainSubmission ? 'uncertain' : error ? 'error' : 'ready'}>
          <textarea
            id="chantier-assistant-message"
            ref={inputRef}
            value={input}
            onChange={e => updateInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Ex. : quelles tâches restent à faire ?"
            aria-describedby="chantier-assistant-help"
            disabled={loading}
            rows={2}
          />
          <button type="button" className={styles.send} onClick={() => { void handleSend() }} disabled={!input.trim() || loading || (uncertainSubmission && !resendAuthorizedAfterCheck)}>
            Envoyer la demande
          </button>
        </div>
        <p className={styles.fine}>
          {uncertainSubmission && !resendAuthorizedAfterCheck
            ? 'Vérifiez le résultat avant de renvoyer.'
            : 'Entrée pour envoyer - Maj + Entrée pour un saut de ligne'}
        </p>
      </div>
    </Sheet>
  )
}
