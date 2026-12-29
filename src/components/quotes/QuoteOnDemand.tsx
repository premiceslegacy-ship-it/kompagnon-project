'use client'

import { useEffect, useId, useRef, useState, type DragEvent } from 'react'
import { animate, motion, useReducedMotion } from 'motion/react'
import { FileUp, Mic, Pause, PenLine, X } from 'lucide-react'
import Link from 'next/link'
import type { AIQuoteItem, AIQuoteResult } from '@/app/api/ai/analyze-quote/route'
import { DictationWave } from './DictationWave'
import { Button } from '@/components/ui/Button'
import { getMotionTransition, motionSprings } from '@/lib/motion'
import { MicrophonePicker } from '@/components/ai/MicrophonePicker'
import { microphoneError, openMicrophone } from '@/lib/ai/microphone'
import { Sheet } from '@/components/ui/Sheet'
import styles from './QuoteOnDemand.module.css'

const EXAMPLE = 'Ex. : repeindre un salon de 25 m², murs et plafond.'
const SHOWN_LINES = 6
const ACCEPTED_FILES = '.pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png'
export const QUOTE_REQUEST_TITLE = 'Quels travaux voulez-vous chiffrer ?'

const euros = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' })

type QuoteRequest = { text: string; file?: File }

type Props = {
  companyName: string
  generate: (input: QuoteRequest, signal: AbortSignal) => Promise<{ quotes: AIQuoteResult[] } | { error: string }>
  open?: (quotes: AIQuoteResult[]) => Promise<string | null>
  keep?: (quotes: AIQuoteResult[]) => Promise<string | null> | string | null
  transcribe?: (audio: Blob) => Promise<{ text: string } | { error: string }>
  startOpen?: boolean
  keepLabel?: string
  hideHeading?: boolean
  onTitleChange?: (title: string) => void
  manualHref?: string
  onManual?: () => void
  /** Chantiers à toucher pour écrire un devis sans rien taper. */
  examples?: readonly string[]
  /** La dictée terminée écrit le devis, sans autre geste. */
  writeAfterDictation?: boolean
}

function visibleLines(quote: AIQuoteResult) {
  return quote.sections.flatMap(section => section.items).filter(item => !item.is_internal)
}

function Total({ value, delay }: { value: number; delay: number }) {
  const ref = useRef<HTMLSpanElement>(null)
  const reduce = Boolean(useReducedMotion())
  const shownRef = useRef(0)

  useEffect(() => {
    const node = ref.current
    if (!node || reduce) return
    const from = shownRef.current
    shownRef.current = value
    node.textContent = euros.format(from)

    const controls = animate(from, value, {
      duration: 0.75,
      delay,
      ease: [0.2, 0.7, 0.1, 1],
      onUpdate: current => { node.textContent = euros.format(current) },
    })
    return () => controls.stop()
  }, [value, delay, reduce])

  return <span ref={ref}>{euros.format(value)}</span>
}

/** Le prix unitaire tel qu'il s'écrit dans le champ ; vide tant que rien n'est chiffré. */
function priceText(item: AIQuoteItem) {
  return Number.isFinite(item.unit_price) ? String(item.unit_price).replace('.', ',') : ''
}

/** « 1 200,50 € » donne 1200.5. Vide, lettres ou plus de deux décimales (« 1.200 ») : null. */
function readPrice(raw: string): number | null {
  const value = raw.replace(/[\s€]/g, '').replace(',', '.')
  return /^\d+(\.\d{0,2})?$/.test(value) ? Number(value) : null
}

export function QuoteOnDemand({
  companyName,
  generate,
  open,
  keep,
  transcribe,
  startOpen = false,
  keepLabel = 'Garder ce devis',
  hideHeading = false,
  onTitleChange,
  manualHref,
  onManual,
  examples,
  writeAfterDictation = false,
}: Props) {
  const reduce = Boolean(useReducedMotion())
  const [expanded, setExpanded] = useState(startOpen)
  const [mounted, setMounted] = useState(startOpen)
  const [requesting, setRequesting] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [text, setText] = useState('')
  const [asked, setAsked] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [writing, setWriting] = useState(false)
  const [quotes, setQuotes] = useState<AIQuoteResult[] | null>(null)
  const [opening, setOpening] = useState(false)
  const [recording, setRecording] = useState<MediaStream | null>(null)
  const [listening, setListening] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [seconds, setSeconds] = useState<number | null>(null)
  const [editing, setEditing] = useState<number | null>(null)
  const [priceError, setPriceError] = useState<string | null>(null)
  const priceId = useId()
  const writingRef = useRef<AbortController | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const microphoneRequest = useRef(0)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const aliveRef = useRef(true)
  const dictatedRef = useRef<(spoken: string) => void>(() => {})

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      writingRef.current?.abort()
      recorderRef.current?.stream.getTracks().forEach(track => track.stop())
    }
  }, [])

  const quote = quotes?.find(candidate => visibleLines(candidate).length > 0)
  const lines = quote ? visibleLines(quote) : []
  const total = lines.reduce((sum, item) => sum + (Number(item.quantity) || 0) * (Number(item.unit_price) || 0), 0)
  const shown = lines.slice(0, SHOWN_LINES)
  const title = quote ? 'Votre devis est prêt' : writing ? 'Sarah prépare votre devis' : QUOTE_REQUEST_TITLE
  const voiceStatus = recording ? 'Enregistrement en cours' : listening ? 'Transcription en cours…' : requesting ? 'Accès au micro…' : ''

  useEffect(() => {
    onTitleChange?.(title)
  }, [onTitleChange, title])

  // La dictée finit bien après son lancement : elle s'ajoute au texte et au fichier du moment.
  useEffect(() => {
    dictatedRef.current = spoken => {
      const demand = [text.trim(), spoken.trim()].filter(Boolean).join(' ')
      setText(demand)
      if (writeAfterDictation) void write(demand)
    }
  })

  function cancelMicrophoneRequest() {
    microphoneRequest.current++
    setRequesting(false)
  }

  async function toggleDictation() {
    if (recording) {
      recorderRef.current?.stop()
      setRecording(null)
      setListening(true)
      return
    }
    if (requesting) return cancelMicrophoneRequest()
    if (!transcribe || listening) return
    const requestId = ++microphoneRequest.current
    setRequesting(true)
    let stream: MediaStream | undefined
    setError(null)
    try {
      stream = await openMicrophone()
      if (!aliveRef.current || requestId !== microphoneRequest.current) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : 'audio/mp4'
      const recorder = new MediaRecorder(stream, { mimeType })
      const chunks: Blob[] = []
      recorder.ondataavailable = event => { if (event.data.size > 0) chunks.push(event.data) }
      recorder.onstop = async () => {
        recorder.stream.getTracks().forEach(track => track.stop())
        if (!aliveRef.current) return
        setRecording(null)
        setListening(true)
        const result = await transcribe(new Blob(chunks, { type: mimeType }))
        if (!aliveRef.current) return
        setListening(false)
        if ('error' in result) setError(result.error)
        else if (!result.text.trim()) setError('Aucune voix détectée. Vérifie le micro sélectionné.')
        else dictatedRef.current(result.text)
      }
      recorderRef.current = recorder
      recorder.start()
      setRecording(stream)
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop())
      if (!aliveRef.current || requestId !== microphoneRequest.current) return
      setError(microphoneError(error))
    } finally {
      if (aliveRef.current && requestId === microphoneRequest.current) setRequesting(false)
    }
  }

  async function write(spoken?: string) {
    const demand = (spoken ?? text).trim()
    const activeFile = file
    if (!activeFile && demand.length < 5) return
    if (requesting) cancelMicrophoneRequest()
    setAsked(demand || activeFile?.name || '')
    setWriting(true)
    setError(null)
    const run = new AbortController()
    writingRef.current = run
    const startedAt = performance.now()
    try {
      const result = await generate(activeFile ? { text: demand, file: activeFile } : { text: demand }, run.signal)
      if (!aliveRef.current || run.signal.aborted) return
      setWriting(false)
      if ('error' in result) setError(result.error)
      else if (!result.quotes.some(candidate => visibleLines(candidate).length > 0)) {
        setError('Aucune ligne trouvée. Précisez les travaux et les quantités.')
      } else {
        setQuotes(result.quotes)
        setSeconds(Math.max(1, Math.round((performance.now() - startedAt) / 1000)))
        navigator.vibrate?.(12)
      }
    } catch {
      if (!aliveRef.current || run.signal.aborted) return
      setWriting(false)
      setError('Pas de réponse. Vérifiez votre connexion, puis réessayez.')
    }
  }

  function stopWriting() {
    writingRef.current?.abort()
    setWriting(false)
  }

  function editPrice(index: number | null) {
    setEditing(index)
    setPriceError(null)
  }

  function commitPrice(target: AIQuoteItem, raw: string) {
    if (raw === priceText(target)) return editPrice(null)
    const price = readPrice(raw)
    if (price === null) {
      setPriceError(raw.trim()
        ? 'Prix illisible. Saisissez par exemple 1\u00a0200 ou 12,50.'
        : `Il faut un prix unitaire. C’était ${euros.format(target.unit_price)}.`)
      return
    }
    editPrice(null)
    setQuotes(current => current?.map(candidate => ({
      ...candidate,
      sections: candidate.sections.map(section => ({
        ...section,
        items: section.items.map(item => item === target ? { ...item, unit_price: price, is_estimated: false } : item),
      })),
    })) ?? null)
  }

  async function finishQuote() {
    const shownQuote = quotes?.find(candidate => visibleLines(candidate).length > 0)
    if (!shownQuote || priceError) return
    setOpening(true)
    setError(null)
    const failure = keep ? await keep([shownQuote]) : open ? await open([shownQuote]) : null
    if (!aliveRef.current) return
    if (failure) {
      setError(failure)
    }
    setOpening(false)
  }

  function acceptDroppedFile(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragging(false)
    const dropped = event.dataTransfer.files[0]
    if (!dropped) return
    setFile(dropped)
    setError(null)
  }

  function clearFile() {
    setFile(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }
  const inSheet = Boolean(open && !keep)
  const busy = Boolean(recording) || requesting || listening || opening || writing
  const entry = !expanded && (
    <div className={styles.entry}>
      <button type="button" className={styles.entryButton} aria-haspopup={inSheet ? 'dialog' : undefined} onClick={() => { setMounted(true); setExpanded(true) }}>
        <span className={styles.entryMic} aria-hidden="true">{transcribe ? <Mic size={20} /> : <PenLine size={20} />}</span>
        <span className={styles.entryText}>
          <b>{quote ? 'Reprendre mon devis' : QUOTE_REQUEST_TITLE}</b>
        </span>
      </button>
    </div>
  )

  if (!mounted) return entry

  const content = (
      <section className={styles.stage} data-sheet={inSheet || undefined} aria-label="Votre devis à la demande">
        {!inSheet && !hideHeading && <h2 className={styles.title}>{title}</h2>}

        {!writing && !quote && (
          <>
            <div className={styles.field} data-dragging={dragging || undefined}
              onDragOver={event => { event.preventDefault(); setDragging(true) }}
              onDragLeave={event => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false) }}
              onDrop={acceptDroppedFile}>
              <textarea ref={inputRef} className={styles.input}
                aria-label={file ? 'Précision sur le fichier' : 'Travaux à chiffrer'}
                placeholder={recording ? '' : file ? 'Une précision ? (facultatif)' : EXAMPLE}
                rows={file || recording ? 2 : 3} value={text} onChange={event => setText(event.target.value)} />
              <div className={styles.modes} data-no-voice={!transcribe || undefined} role="group" aria-label="Choisir comment commencer">
                {transcribe && (
                  <button type="button" className={styles.mode} aria-pressed={Boolean(recording)} disabled={listening} onClick={toggleDictation}>
                    {recording ? <Pause size={21} aria-hidden="true" /> : <Mic size={21} aria-hidden="true" />}
                    {recording ? 'Arrêter' : requesting ? 'Annuler' : 'Parler'}
                  </button>
                )}
                {transcribe && <MicrophonePicker disabled={Boolean(recording) || listening || requesting} />}
                <button type="button" className={styles.mode} onClick={() => fileInputRef.current?.click()}>
                  <FileUp size={19} aria-hidden="true" /> Joindre
                </button>
                <input hidden ref={fileInputRef} type="file" accept={ACCEPTED_FILES} aria-label="Choisir un devis, un plan, une demande ou une photo"
                  onChange={event => { setFile(event.target.files?.[0] ?? null); setError(null) }} />
              </div>
              {file && (
                <button type="button" className={styles.removeFile} onClick={clearFile}>
                  <FileUp size={19} aria-hidden="true" /><span>{file.name}</span>
                  <X size={18} aria-hidden="true" /><span className={styles.srOnly}>Retirer le fichier</span>
                </button>
              )}
              {recording && <DictationWave stream={recording} />}
              {voiceStatus && <p className={styles.status} role="status">{voiceStatus}</p>}
              <Button size="lg" onClick={() => write()} disabled={(!file && text.trim().length < 5) || Boolean(recording) || listening}>
                Écrire mon devis
              </Button>
            </div>
            {manualHref && !error && !busy && <Link className={styles.manual} href={manualHref}>Créer le devis à la main</Link>}
            {examples && !text.trim() && !file && !recording && !listening && (
              <div className={styles.examples} role="group" aria-label="Essayer avec un chantier d’exemple">
                {examples.map(example => (
                  <button key={example} type="button" className={styles.example} onClick={() => { setText(example); void write(example) }}>{example}</button>
                ))}
              </div>
            )}
          </>
        )}

        {(writing || quote) && (
          <motion.article
            className={styles.paper}
            data-ready={quote ? 'true' : undefined}
            onViewportEnter={entry => { if (entry) (entry.target as HTMLElement).dataset.visible = 'true' }}
            onViewportLeave={entry => { if (entry) (entry.target as HTMLElement).dataset.visible = 'false' }}
            initial={reduce ? false : { opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={reduce ? getMotionTransition('apparition', true) : motionSprings.doux}
            aria-busy={writing}
          >
            <header className={styles.head}>
              <span className={styles.company}>{companyName}</span>
              <span className={styles.kind}>{quote && seconds ? `Devis écrit en ${seconds} s` : 'Devis'}</span>
            </header>
            {quote ? (
              <>
                <h3 className={styles.subject}>{quote.title}</h3>
                <ul className={styles.lines}>
                  {shown.map((item, index) => {
                    const amount = (Number(item.quantity) || 0) * (Number(item.unit_price) || 0)
                    const name = item.designation || item.description
                    const priceLabel = `Prix unitaire HT${item.unit ? ` / ${item.unit}` : ''}`
                    return (
                      <motion.li
                        key={index}
                        className={styles.line}
                        initial={reduce ? false : { opacity: 0, x: -12 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ delay: reduce ? 0 : 0.06 + index * 0.14, duration: 0.22 }}
                      >
                        <span>
                          {name}
                          {editing === index
                            ? <small><label htmlFor={priceId}>{priceLabel}</label></small>
                            : <small>{item.quantity} {item.unit}{item.is_estimated ? ' · prix estimé' : ''}</small>}
                          {editing === index && priceError && <small id={`${priceId}-erreur`} className={styles.priceError} role="alert">{priceError}</small>}
                        </span>
                        {editing === index ? (
                          <input
                            id={priceId}
                            className={styles.priceInput}
                            type="text"
                            inputMode="decimal"
                            autoFocus
                            defaultValue={priceText(item)}
                            aria-label={`${priceLabel}, ${name}`}
                            aria-invalid={Boolean(priceError)}
                            aria-describedby={priceError ? `${priceId}-erreur` : undefined}
                            onChange={() => setPriceError(null)}
                            onBlur={event => commitPrice(item, event.target.value)}
                            onKeyDown={event => { if (event.key === 'Enter') commitPrice(item, event.currentTarget.value); if (event.key === 'Escape') editPrice(null) }}
                          />
                        ) : (
                          <button type="button" className={styles.price} onClick={() => editPrice(index)} aria-label={`Modifier le prix unitaire de ${name}`}>
                            {Number.isFinite(item.unit_price) ? euros.format(amount) : 'À chiffrer'}
                          </button>
                        )}
                      </motion.li>
                    )
                  })}
                </ul>
                {lines.length > shown.length && <p className={styles.more}>Lignes suivantes dans le devis : {lines.length - shown.length}</p>}
                <p className={styles.total}>
                  <span>Total HT</span>
                  <b><Total value={total} delay={reduce ? 0 : 0.06} /></b>
                </p>
                <p className={styles.hint}>Touchez un montant pour modifier le prix unitaire HT.</p>
              </>
            ) : (
              <>
                <p className={styles.asked}>« {asked} »</p>
                <div className={styles.pen} aria-hidden="true"><i /><i /><i /><i /></div>
              </>
            )}
          </motion.article>
        )}

        {error && (
          <>
            <p className={styles.error} role="alert">{error}</p>
            {manualHref && <Link className={styles.manual} href={manualHref}>Continuer avec un devis manuel</Link>}
            {onManual && <button type="button" className={styles.manual} onClick={onManual}>Continuer avec un devis manuel</button>}
          </>
        )}

        {writing && <button type="button" className={styles.quiet} onClick={stopWriting}>Arrêter et corriger</button>}

        {quote && (
          <>
              <Button size="lg" onClick={finishQuote} loading={opening} loadingText="Ouverture en cours">
                {keep ? keepLabel : 'Ouvrir mon devis'}
              </Button>
            <button type="button" className={styles.quiet} onClick={() => { setQuotes(null); setSeconds(null); setError(null); editPrice(null) }} disabled={opening}>
              Corriger ma demande
            </button>
          </>
        )}
      </section>
  )
  if (!inSheet) return expanded ? content : entry
  return <>
    {entry}
    <Sheet open={expanded} title={quote ? 'Vérifie ton devis' : writing ? 'Sarah prépare le devis' : 'Décrire les travaux'}
      cancelLabel="Fermer" dismissible={!busy} onOpenChange={setExpanded}>
      {content}
    </Sheet>
  </>
}
