'use client'

import { useEffect, useRef, useState } from 'react'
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
      <SarahOrb size={84} state="idle" />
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
