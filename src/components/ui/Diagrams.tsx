'use client'
// Petits diagrammes des cartes : toujours des chiffres réels, lus à voix haute, sans axe.
// Survol à la souris, toucher ou clavier : la part désignée se lit, les autres s'effacent.
import { useState, type PointerEvent, type ReactNode } from 'react'
import styles from './Diagrams.module.css'

export type DiagramTone = 'accent' | 'success' | 'info' | 'danger' | 'neutral'

const finite = (value: number) => (Number.isFinite(value) && value > 0 ? value : 0)

/** La souris désigne en passant ; le doigt et le clavier épinglent, un second appui relâche. */
function usePicked() {
  const [hovered, setHovered] = useState<string | null>(null)
  const [pinned, setPinned] = useState<string | null>(null)
  return {
    picked: hovered ?? pinned,
    pinned,
    bind: (key: string) => ({
      onPointerEnter: (event: PointerEvent) => { if (event.pointerType === 'mouse') setHovered(key) },
      onPointerLeave: () => setHovered(null),
      onClick: () => setPinned(current => (current === key ? null : key)),
    }),
  }
}

/** Une barre par période, la dernière en couleur (façon Temps d'écran). */
export function MiniBars({ bars, label, className }: { bars: readonly { key: string; tick: string; value: number; display: string }[]; label: string; className?: string }) {
  const { picked, pinned, bind } = usePicked()
  const max = Math.max(0, ...bars.map(bar => finite(bar.value)))
  if (bars.length < 2 || max === 0) return null
  const read = bars.find(bar => bar.key === picked)
  return (
    <div className={className ? `${styles.chart} ${className}` : styles.chart}>
      <p className={styles.readout} aria-hidden="true">{read && <span key={read.key}>{read.tick} <b>{read.display}</b></span>}</p>
      <div className={styles.bars} role="group" aria-label={label} data-picking={read ? true : undefined}>
        {bars.map((bar, index) => (
          // La clé suit la position : d'un mois à l'autre, chaque barre change de hauteur sur place.
          <button
            key={index} type="button" className={styles.column}
            data-current={index === bars.length - 1 || undefined} data-picked={bar.key === picked || undefined}
            aria-label={`${bar.tick} : ${bar.display}`} aria-pressed={bar.key === pinned}
            {...bind(bar.key)}
          >
            <span className={styles.track} aria-hidden="true">
              <i style={{ height: `${Math.round((finite(bar.value) / max) * 100)}%`, animationDelay: `${index * 40}ms` }} />
            </span>
            <small aria-hidden="true">{bar.tick.slice(0, 1).toUpperCase()}</small>
          </button>
        ))}
      </div>
    </div>
  )
}

/** Deux valeurs côte à côte : la période affichée et la précédente. */
export function CompareBars({ current, previous, label }: { current: number; previous: number; label: string }) {
  const max = Math.max(finite(current), finite(previous))
  if (max === 0 || finite(previous) === 0) return null
  return (
    <span className={styles.compare} role="img" aria-label={label}>
      <i data-current style={{ width: `${(finite(current) / max) * 100}%` }} />
      <i style={{ width: `${(finite(previous) / max) * 100}%` }} />
    </span>
  )
}

/** Un point par élément : le nombre se voit avant d'être lu. */
export function DotCount({ count, label, tone = 'accent', max = 12 }: { count: number; label: string; tone?: DiagramTone; max?: number }) {
  if (count <= 0) return null
  return (
    <span className={styles.dots} data-tone={tone} role="img" aria-label={label}>
      {Array.from({ length: Math.min(count, max) }, (_, index) => <i key={index} style={{ animationDelay: `${index * 30}ms` }} />)}
      {count > max && <b>+</b>}
    </span>
  )
}

/** Répartition en anneau, 2 à 4 parts, avec légende et valeurs écrites. */
export function Donut({ segments, label, children }: { segments: readonly { key: string; label: string; value: number; tone: DiagramTone; display: string }[]; label: string; children?: ReactNode }) {
  const { picked, pinned, bind } = usePicked()
  const shown = segments.filter(segment => finite(segment.value) > 0)
  const total = shown.reduce((sum, segment) => sum + segment.value, 0)
  if (total === 0) return null
  const gap = shown.length > 1 ? 1.2 : 0
  // Départ de chaque part : la somme des parts qui la précèdent.
  const arcs = shown.map((segment, index) => ({
    ...segment,
    share: (segment.value / total) * 100,
    start: (shown.slice(0, index).reduce((sum, previous) => sum + previous.value, 0) / total) * 100,
  }))
  const read = arcs.find(arc => arc.key === picked)
  return (
    <div className={styles.donutRow} data-picking={read ? true : undefined}>
      <div className={styles.donut} role="img" aria-label={`${label} : ${shown.map(segment => `${segment.label} ${segment.display}`).join(', ')}`}>
        <svg viewBox="0 0 42 42" aria-hidden="true">
          {arcs.map(arc => (
            <circle
              key={arc.key} cx="21" cy="21" r="15.915" data-tone={arc.tone} data-picked={arc.key === picked || undefined}
              strokeDasharray={`${Math.max(0.1, arc.share - gap)} ${100 - Math.max(0.1, arc.share - gap)}`}
              strokeDashoffset={25 - arc.start}
              {...bind(arc.key)}
            />
          ))}
        </svg>
        {(read || children) && <span key={read?.key ?? 'total'} className={styles.center}>{read ? `${Math.round(read.share)} %` : children}</span>}
      </div>
      <ul className={styles.legend}>
        {shown.map(segment => (
          <li key={segment.key} data-tone={segment.tone}>
            <button type="button" data-picked={segment.key === picked || undefined} aria-pressed={segment.key === pinned} {...bind(segment.key)}>
              <i aria-hidden="true" />
              <span>{segment.label}</span>
              <b>{segment.display}</b>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
