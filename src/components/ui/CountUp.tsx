'use client'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { animate } from 'motion/react'

const euros = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 })
const useBeforePaint = typeof window === 'undefined' ? useEffect : useLayoutEffect

/** Un montant qui monte jusqu'à sa valeur, puis glisse d'un mois à l'autre. Le rendu serveur et la lecture vocale gardent la valeur juste. */
export function CountUp({ value, format = euros.format }: { value: number; format?: (amount: number) => string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const shown = useRef(0)
  const write = useRef(format)

  useBeforePaint(() => {
    write.current = format
    const node = ref.current
    if (!node) return
    const paint = (latest: number) => { shown.current = latest; node.textContent = write.current(latest) }
    if (shown.current === value || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      paint(value)
      return
    }
    paint(shown.current)
    const controls = animate(shown.current, value, { duration: 0.6, ease: [0.22, 1, 0.36, 1], onUpdate: paint })
    return () => controls.stop()
  }, [value, format])

  return (
    <>
      <span className="sr-only">{format(value)}</span>
      <span ref={ref} aria-hidden="true">{format(value)}</span>
    </>
  )
}
