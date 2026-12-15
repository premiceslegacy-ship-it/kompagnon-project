'use client'

import { useLinkStatus } from 'next/link'
import styles from './Pending.module.css'

/** Attente réelle d'une action : un anneau gris et discret, visible tant que l'action dure. */
export function PendingSpinner({ className }: { className?: string }) {
  return <span className={className ? `${styles.spinner} ${className}` : styles.spinner} aria-hidden="true" />
}

/**
 * À placer DANS un <Link>. Pendant la navigation, pose `data-link-pending` : le parent s'en sert
 * avec :has pour marquer tout de suite l'endroit touché. Sauf en mode `quiet`, un anneau apparaît
 * aussi quand la page tarde au-delà de 100 ms (recommandation Next, évite le clignement).
 */
export function LinkPending({ quiet = false, className }: { quiet?: boolean; className?: string }) {
  const { pending } = useLinkStatus()
  if (!pending) return null
  if (quiet) return <span data-link-pending="true" hidden />
  return (
    <span
      data-link-pending="true"
      className={`${styles.spinner} ${styles.deferred}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    />
  )
}
