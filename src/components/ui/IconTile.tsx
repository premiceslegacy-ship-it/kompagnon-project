import type { LucideIcon } from 'lucide-react'
import styles from './IconTile.module.css'

export type IconTileTone = 'orange' | 'green' | 'blue' | 'purple' | 'red' | 'teal' | 'gray'

/** Pastille d'icône : carré aux coins doux, couleur pleine, glyphe blanc. Décorative : le libellé est à côté. */
export function IconTile({ icon: Icon, tone = 'gray', size = 30, className }: { icon: LucideIcon; tone?: IconTileTone; size?: number; className?: string }) {
  return (
    <span className={className ? `${styles.tile} ${className}` : styles.tile} data-tone={tone} style={{ width: size, height: size }} aria-hidden="true">
      <Icon size={Math.round(size * 0.6)} strokeWidth={2.2} />
    </span>
  )
}
