import { useEffect, useRef } from 'react'
import styles from './QuoteOnDemand.module.css'

const samples = 40

/** Historique des niveaux du micro, sans copier ni conserver le son. */
export function DictationWave({ stream }: { stream: MediaStream }) {
  const wave = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const node = wave.current
    if (!node || !window.AudioContext) return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let context: AudioContext | undefined
    let interval: number | undefined
    let visible = false
    const levels = new Float32Array(samples)
    const bars = node.querySelectorAll('i')

    function update() {
      const active = visible && !document.hidden && !motion.matches
      if (!active) {
        window.clearInterval(interval)
        interval = undefined
        if (context) void context.close()
        context = undefined
        return
      }
      if (context) return
      context = new AudioContext()
      const analyser = context.createAnalyser()
      analyser.fftSize = 512
      context.createMediaStreamSource(stream).connect(analyser)
      const data = new Float32Array(analyser.fftSize)
      interval = window.setInterval(() => {
        analyser.getFloatTimeDomainData(data)
        let power = 0
        for (const value of data) power += value * value
        levels.copyWithin(0, 1)
        levels[samples - 1] = Math.min(1, Math.sqrt(power / data.length) * 9)
        bars.forEach((bar, i) => { bar.style.transform = 'scaleY(' + (0.08 + levels[i] * 0.92) + ')' })
      }, 65)
    }

    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; update() })
    observer.observe(node)
    document.addEventListener('visibilitychange', update)
    motion.addEventListener('change', update)
    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', update)
      motion.removeEventListener('change', update)
      visible = false
      update()
    }
  }, [stream])

  return (
    <div ref={wave} className={styles.wave} aria-hidden="true">
      {Array.from({ length: samples }, (_, i) => <i key={i} />)}
    </div>
  )
}
