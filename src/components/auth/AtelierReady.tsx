'use client'
// Moment « waouh » de fin d'inscription : la carte de l'atelier se pose, la coche se trace.
// Une seule animation dominante (ressort rebondi, environ 0,8 s), réduite à un fondu si demandé.

import { motion, useReducedMotion } from 'motion/react'
import { getMotionTransition, motionSprings } from '@/lib/motion'
import styles from './AtelierReady.module.css'

const READY_AREAS = ['Devis', 'Chantiers', 'Factures'] as const

export function AtelierReadyCard({ companyName, trade }: { companyName: string; trade?: string | null }) {
  const reduce = Boolean(useReducedMotion())
  const card = reduce ? getMotionTransition('apparition', true) : motionSprings.rebondi
  const stroke = reduce ? { duration: 0 } : { delay: 0.18, duration: 0.42, ease: [0.25, 0.1, 0.25, 1] as const }

  return (
    <motion.section
      className={styles.card}
      aria-label={`${companyName} : atelier prêt`}
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: 28, scale: 0.92, rotateX: 12 }}
      animate={{ opacity: 1, y: 0, scale: 1, rotateX: 0 }}
      transition={card}
    >
      <svg className={styles.mark} viewBox="0 0 48 48" aria-hidden="true">
        <circle cx="24" cy="24" r="24" className={styles.markDisc} />
        <motion.path
          d="M15 24.5l6 6 12-13"
          className={styles.markCheck}
          initial={{ pathLength: reduce ? 1 : 0 }}
          animate={{ pathLength: 1 }}
          transition={stroke}
        />
      </svg>
      <p className={styles.name}>{companyName}</p>
      {trade && <p className={styles.trade}>{trade}</p>}
      <ul className={styles.areas} aria-label="Prêt">
        {READY_AREAS.map((area) => (
          <li key={area}>{area}</li>
        ))}
      </ul>
    </motion.section>
  )
}

/** Entoure l'unique action portée par l'IA de l'écran avec la bordure magique. */
export function MagicRing({ children }: { children: React.ReactNode }) {
  return <div className={styles.ring}>{children}</div>
}
