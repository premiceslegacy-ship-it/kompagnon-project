'use client'
// Le devis à la demande : l'artisan dit les travaux, le devis s'écrit devant lui.
// Présentation seule : l'appel IA, la dictée et la création sont fournis par l'écran.

import { useEffect, useRef, useState } from 'react'
import { animate, motion, useReducedMotion } from 'motion/react'
import { Mic, Pause } from 'lucide-react'
import type { AIQuoteResult } from '@/app/api/ai/analyze-quote/route'
import { MagicRing } from '@/components/auth/AtelierReady'
import { Button } from '@/components/ui/Button'
import { getMotionTransition, motionSprings } from '@/lib/motion'
import styles from './QuoteOnDemand.module.css'

const EXAMPLE = 'Repeindre un salon de 25 m², murs et plafond, deux couches, protection des sols comprise.'
const SHOWN_LINES = 6

const euros = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' })

type Props = {
  companyName: string
  generate: (text: string, signal: AbortSignal) => Promise<{ quotes: AIQuoteResult[] } | { error: string }>
  /** Crée le devis et ouvre l'éditeur ; renvoie un message en cas d'échec. */
  open: (quotes: AIQuoteResult[]) => Promise<string | null>
  transcribe?: (audio: Blob) => Promise<{ text: string } | { error: string }>
  /** Ouvert d'emblée à l'arrivée ; au quotidien, replié en une entrée. */
  startOpen?: boolean
}

function visibleLines(quote: AIQuoteResult) {
  return quote.sections.flatMap(section => section.items).filter(item => !item.is_internal)
}

/** Le total monte jusqu'à sa valeur en moins d'une seconde. */
function Total({ value, delay }: { value: number; delay: number }) {
  const ref = useRef<HTMLSpanElement>(null)
  const reduce = Boolean(useReducedMotion())

  useEffect(() => {
    const node = ref.current
    if (!node || reduce) return
    const controls = animate(0, value, {
      delay,
      duration: 0.6,
      ease: [0.25, 0.1, 0.25, 1],
      onUpdate: latest => { node.textContent = euros.format(latest) },
    })
    return () => {
      controls.stop()
      node.textContent = euros.format(value)
    }
  }, [value, delay, reduce])

  return <span ref={ref}>{euros.format(value)}</span>
}

export function QuoteOnDemand({ companyName, generate, open, transcribe, startOpen = false }: Props) {
  const reduce = Boolean(useReducedMotion())
  const [expanded, setExpanded] = useState(startOpen)
  // Une fois ouverte, la scène reste montée : replier garde la demande et le devis écrit.
  const [mounted, setMounted] = useState(startOpen)
  const [text, setText] = useState('')
  const [asked, setAsked] = useState('')
  const [writing, setWriting] = useState(false)
  const [quotes, setQuotes] = useState<AIQuoteResult[] | null>(null)
  const [opening, setOpening] = useState(false)
  const [recording, setRecording] = useState(false)
  const [listening, setListening] = useState(false)
  // Ce que dit la ligne d'aide : rien de dicté encore, dictée à vérifier, ou demande à corriger.
  const [step, setStep] = useState<'start' | 'heard' | 'fixing'>('start')
  const writingRef = useRef<AbortController | null>(null)
  const [error, setError] = useState<string | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      writingRef.current?.abort()
      recorderRef.current?.stream.getTracks().forEach(track => track.stop())
    }
  }, [])

  async function toggleDictation() {
    if (recording) {
      recorderRef.current?.stop()
      setRecording(false)
      return
    }
    if (!transcribe) return
    setError(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : 'audio/mp4'
      const recorder = new MediaRecorder(stream, { mimeType })
      const chunks: Blob[] = []
      recorder.ondataavailable = event => { if (event.data.size > 0) chunks.push(event.data) }
      recorder.onstop = async () => {
        stream.getTracks().forEach(track => track.stop())
        if (!aliveRef.current) return
        setListening(true)
        const result = await transcribe(new Blob(chunks, { type: mimeType }))
        if (!aliveRef.current) return
        setListening(false)
        if ('error' in result) setError(result.error)
        else {
          setText(previous => [previous.trim(), result.text.trim()].filter(Boolean).join(' '))
          setStep('heard')
        }
      }
      recorderRef.current = recorder
      recorder.start()
      setRecording(true)
    } catch {
      setError('Ton micro est bloqué. Autorise-le dans ton navigateur ou écris ta demande.')
    }
  }

  async function write() {
    const demand = text.trim()
    setAsked(demand)
    setWriting(true)
    setError(null)
    const run = new AbortController()
    writingRef.current = run
    const result = await generate(demand, run.signal)
    // Arrêtée entre-temps : la réponse ne remplace pas ce que l'artisan corrige.
    if (!aliveRef.current || run.signal.aborted) return
    setWriting(false)
    if ('error' in result) setError(result.error)
    else if (!result.quotes.some(quote => visibleLines(quote).length > 0)) {
      setError('Aucune ligne trouvée. Précise les travaux et les quantités.')
    } else setQuotes(result.quotes)
  }

  function stopWriting() {
    writingRef.current?.abort()
    setWriting(false)
    setStep('fixing')
  }

  async function openQuote() {
    // Seul le devis affiché est créé : rien de caché ne part dans Finances.
    const shownQuote = quotes?.find(candidate => visibleLines(candidate).length > 0)
    if (!shownQuote) return
    setOpening(true)
    setError(null)
    const failure = await open([shownQuote])
    if (!aliveRef.current || !failure) return
    setOpening(false)
    setError(failure)
  }

  const quote = quotes?.find(candidate => visibleLines(candidate).length > 0)
  const lines = quote ? visibleLines(quote) : []
  const total = lines.reduce((sum, item) => sum + (Number(item.quantity) || 0) * (Number(item.unit_price) || 0), 0)
  const shown = lines.slice(0, SHOWN_LINES)
  const lineDelay = (index: number) => (reduce ? 0 : 0.15 + index * 0.09)
  const hint = recording ? 'Je t’écoute. Touche pause pour vérifier.'
    : listening ? 'J’écris ce que tu as dit.'
    : step === 'fixing' ? 'Ajoute ta correction à la suite : la dernière précision l’emporte.'
    : step === 'heard' && text ? `Voilà ce que j’ai compris. Corrige, ou touche le micro pour continuer.`
    : transcribe ? 'Fais des pauses, reprends-toi : ta dernière précision compte.'
    : 'Reprends-toi librement : ta dernière précision compte.'

  const entry = !expanded && (
    <div className={styles.entry}>
      <MagicRing>
        <button type="button" className={styles.entryButton} onClick={() => { setMounted(true); setExpanded(true) }}>
          <span className={styles.entryMic} aria-hidden="true"><Mic size={20} /></span>
          <span className={styles.entryText}>
            <b>{quote ? 'Reprendre mon devis' : 'Dis ce que tu as à chiffrer'}</b>
            <small>{quote ? 'Les lignes sont prêtes.' : 'Ton devis s’écrit devant toi.'}</small>
          </span>
        </button>
      </MagicRing>
    </div>
  )

  if (!mounted) return entry

  return (
    <>
    {entry}
    <section className={`at-feutre ${styles.stage}`} aria-label="Ton devis à la demande" hidden={!expanded}>
      <h2 className={styles.title}>{quote ? 'Ton devis est écrit' : writing ? 'Ton devis s’écrit' : 'Dis ce que tu as à chiffrer'}</h2>
      <p className={styles.lead} aria-live="polite">
        {quote ? 'Relis les prix avant de l’envoyer.' : writing ? 'Garde cet écran ouvert.' : 'Parle comme au client. Les lignes se posent toutes seules.'}
      </p>

      {!writing && !quote && (
        <>
          <div className={`at-verre ${styles.field}`}>
            <textarea
              className={styles.input}
              aria-label="Travaux à chiffrer"
              placeholder={recording ? 'Je t’écoute' : listening ? 'J’écris ce que tu as dit' : EXAMPLE}
              rows={4}
              value={text}
              onChange={event => setText(event.target.value)}
            />
            {transcribe && (
              <button
                type="button"
                className={styles.mic}
                data-recording={recording || undefined}
                onClick={toggleDictation}
                disabled={listening}
                aria-label={recording ? 'Faire une pause et vérifier' : text ? 'Continuer la dictée' : 'Dicter les travaux'}
              >
                {recording ? <Pause size={20} aria-hidden="true" /> : <Mic size={20} aria-hidden="true" />}
              </button>
            )}
          </div>
          <p className={styles.hint} aria-live="polite">{hint}</p>
          {!recording && !listening && (
            <button type="button" className={styles.quiet} onClick={() => { setText(text ? '' : EXAMPLE); setStep('start'); setError(null) }}>
              {text ? 'Tout effacer' : 'Essayer avec cet exemple'}
            </button>
          )}
          <MagicRing>
            <Button size="lg" onClick={write} disabled={text.trim().length < 5 || recording || listening}>
              Écrire mon devis
            </Button>
          </MagicRing>
        </>
      )}

      {(writing || quote) && (
        <motion.article
          className={styles.paper}
          initial={reduce ? { opacity: 0 } : { opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={reduce ? getMotionTransition('apparition', true) : motionSprings.doux}
          aria-busy={writing}
        >
          <header className={styles.head}>
            <span className={styles.company}>{companyName}</span>
            <span className={styles.kind}>Devis</span>
          </header>
          {quote ? (
            <>
              <h3 className={styles.subject}>{quote.title}</h3>
              <ul className={styles.lines}>
                {shown.map((item, index) => {
                  const amount = (Number(item.quantity) || 0) * (Number(item.unit_price) || 0)
                  return (
                    <motion.li
                      key={index}
                      className={styles.line}
                      initial={reduce ? false : { opacity: 0, x: -12 }}
                      animate={{ opacity: 1, x: 0 }}
                      transition={{ delay: lineDelay(index), duration: 0.24 }}
                    >
                      <span>
                        {item.designation || item.description}
                        <small>{item.quantity} {item.unit}{item.is_estimated ? ' · prix estimé' : ''}</small>
                      </span>
                      <b>{amount > 0 ? euros.format(amount) : 'À chiffrer'}</b>
                    </motion.li>
                  )
                })}
              </ul>
              {lines.length > shown.length && <p className={styles.more}>Lignes suivantes dans le devis : {lines.length - shown.length}</p>}
              <p className={styles.total}>
                <span>Total HT</span>
                <b><Total value={total} delay={lineDelay(shown.length)} /></b>
              </p>
            </>
          ) : (
            <>
              <p className={styles.asked}>« {asked} »</p>
              <div className={styles.pen} aria-hidden="true"><i /><i /><i /><i /></div>
            </>
          )}
        </motion.article>
      )}

      {error && <p className={styles.error} role="alert">{error}</p>}

      {writing && (
        <button type="button" className={styles.quiet} onClick={stopWriting}>
          Arrêter et corriger
        </button>
      )}

      {quote && (
        <>
          <MagicRing>
            <Button size="lg" onClick={openQuote} loading={opening} loadingText="Ouverture en cours">
              Ouvrir mon devis
            </Button>
          </MagicRing>
          <button type="button" className={styles.quiet} onClick={() => { setQuotes(null); setStep('fixing'); setError(null) }} disabled={opening}>
            Corriger ma demande
          </button>
        </>
      )}
      {!writing && !recording && !listening && !opening && (
        <button type="button" className={styles.quiet} onClick={() => setExpanded(false)}>
          {startOpen ? 'Plus tard' : 'Fermer'}
        </button>
      )}
    </section>
    </>
  )
}
