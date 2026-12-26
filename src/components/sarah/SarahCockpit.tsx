'use client'

import { useEffect, useRef, useState, type RefObject } from 'react'
import { ChevronRight } from 'lucide-react'
import { AI_ASSISTANTS } from '@/lib/brand'
import styles from './SarahWidget.module.css'

/**
 * Éléments visuels du cockpit de Sarah : avatar vivant (halo coloré qui tourne quand elle
 * travaille), réponse qui se révèle mot à mot, état de réflexion et en-tête d'accueil.
 * Tout est décoratif ou redondant avec le texte : le contenu reste lu en entier par les
 * lecteurs d'écran, et le mouvement est coupé avec « réduire les animations ».
 */

export type SarahOrbState = 'idle' | 'thinking' | 'listening'

export function SarahOrb({ size = 36, state = 'idle' }: { size?: number; state?: SarahOrbState }) {
  return (
    <span className={styles.orb} data-state={state} style={{ width: size, height: size }} aria-hidden="true">
      <img src={AI_ASSISTANTS.sarah.avatar} alt="" width={size} height={size} draggable={false} />
    </span>
  )
}

export type SarahPresenceState = 'idle' | 'listening' | 'thinking'

/**
 * La présence de Sarah : une sphère de points qui respire au repos, tourne vite quand elle travaille
 * et enfle avec la voix pendant la dictée. `level` (0 à 1) est lu à chaque image, sans re-rendu.
 */
export function SarahPresence({ state, level }: { state: SarahPresenceState; level: RefObject<number> }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stateRef = useRef(state)
  useEffect(() => { stateRef.current = state }, [state])

  useEffect(() => {
    const canvas = canvasRef.current
    const context = canvas?.getContext('2d')
    if (!canvas || !context) return
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    // Les couleurs viennent des rôles Atelier posés sur le conteneur.
    const tint = getComputedStyle(canvas)
    const amber = tint.color
    const light = tint.getPropertyValue('--at-point-clair').trim() || amber
    // Répartition de Fibonacci : des points réguliers sur la sphère, sans pôles tassés.
    const points = Array.from({ length: 520 }, (_, i) => {
      const y = 1 - (i / 519) * 2
      const ring = Math.sqrt(1 - y * y)
      const angle = i * 2.399963
      return [Math.cos(angle) * ring, y, Math.sin(angle) * ring] as const
    })
    let frame = 0
    let turn = 0
    let swell = 0
    let previous = 0
    const draw = (time: number) => {
      const elapsed = Math.min(64, time - previous) / 1000
      previous = time
      const current = stateRef.current
      turn += elapsed * (current === 'thinking' ? 1.9 : 0.22)
      swell += ((current === 'listening' ? level.current ?? 0 : 0) - swell) * Math.min(1, elapsed * 14)
      const size = canvas.clientWidth
      const ratio = window.devicePixelRatio || 1
      if (canvas.width !== Math.round(size * ratio)) { canvas.width = Math.round(size * ratio); canvas.height = canvas.width }
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      context.clearRect(0, 0, size, size)
      const radius = size * 0.33 * (1 + (current === 'idle' ? Math.sin(time / 1100) * 0.025 : 0))
      const cos = Math.cos(turn)
      const sin = Math.sin(turn)
      for (const [x, y, z] of points) {
        const wave = Math.sin(y * 7 + time / 140) * Math.cos(x * 5 - time / 210)
        const stretch = 1 + swell * 0.42 * wave + (current === 'thinking' ? 0.05 * Math.sin(y * 12 - time / 90) : 0)
        const rx = x * cos - z * sin
        const spun = x * sin + z * cos
        // Axe incliné vers l'œil : la sphère se lit en volume, pas en disque.
        const ry = y * 0.92 - spun * 0.39
        const near = (y * 0.39 + spun * 0.92 + 1) / 2
        context.globalAlpha = 0.06 + near * near * 0.94
        context.fillStyle = near > 0.8 ? light : amber
        context.beginPath()
        context.arc(size / 2 + rx * radius * stretch, size / 2 + ry * radius * stretch, 0.4 + near * near * 1.7, 0, Math.PI * 2)
        context.fill()
      }
      context.globalAlpha = 1
      if (!still) frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(frame)
  }, [level])

  return (
    <div className={styles.presence} data-state={state} aria-hidden="true">
      <canvas ref={canvasRef} />
    </div>
  )
}

/** Identifiants déjà révélés : un message ne s'anime qu'une fois, même si le panneau est rouvert. */
const revealed = new Set<string>()
const FRESH_WINDOW_MS = 4000
const MAX_ANIMATED_WORDS = 180

export function RevealText({ id, text, createdAt, className }: { id: string; text: string; createdAt: Date; className?: string }) {
  const [animate] = useState(() =>
    !revealed.has(id) && Date.now() - createdAt.getTime() < FRESH_WINDOW_MS && text.split(/\s+/).length <= MAX_ANIMATED_WORDS,
  )
  const seen = useRef(false)
  useEffect(() => {
    if (!seen.current) {
      seen.current = true
      revealed.add(id)
    }
  }, [id])

  if (!animate) return <p className={className}>{text}</p>
  const tokens = text.split(/(\s+)/)
  let word = 0
  return (
    <p className={className}>
      {tokens.map((token, index) => {
        if (!token || /^\s+$/.test(token)) return token
        const delay = Math.min(word++ * 32, 1400)
        return <span key={index} className={styles.word} style={{ animationDelay: `${delay}ms` }}>{token}</span>
      })}
    </p>
  )
}

/** Sarah travaille : l'avatar tourne, le libellé brille, trois lignes se remplissent. */
export function ThinkingBlock({ label = 'Sarah prépare une réponse' }: { label?: string }) {
  return (
    <div className={styles.messageRow} role="status" aria-label={label}>
      <SarahOrb size={28} state="thinking" />
      <div className={styles.thinking}>
        <span className={styles.thinkingLabel}>{label}</span>
        <span className={styles.skel} style={{ width: '92%' }} />
        <span className={styles.skel} style={{ width: '74%' }} />
        <span className={styles.skel} style={{ width: '48%' }} />
      </div>
    </div>
  )
}

/**
 * Accueil : tant que la conversation n'a pas commencé, l'écran est une scène.
 * Sarah au centre, la salutation en titre, ce qu'elle a repéré en liste.
 * Le texte est lu tel quel par les lecteurs d'écran (c'est le message d'accueil).
 */
export function SarahHero({ firstName, context, lead, brief, onPick, disabled }: {
  firstName: string | null
  context: string
  lead: string
  brief: string[]
  onPick?: (line: string) => void
  disabled?: boolean
}) {
  return (
    <div className={styles.hero}>
      <p className={styles.heroTitle}>
        {firstName ? `Bonjour ${firstName},` : 'Bonjour,'}
        <br />
        on prépare quoi aujourd’hui&nbsp;?
      </p>
      {lead && <p className={styles.heroLead}>{lead}</p>}
      {brief.length > 0 && (
        <ul className={styles.heroBrief}>
          {brief.map(line => (
            <li key={line}>
              {onPick ? (
                <button type="button" className={styles.heroBriefRow} onClick={() => onPick(line)} disabled={disabled} aria-label={`Demander à Sarah de s’en occuper : ${line}`}>
                  <span>{line}</span>
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              ) : line}
            </li>
          ))}
        </ul>
      )}
      <span className={styles.heroContext}>{context}</span>
    </div>
  )
}
