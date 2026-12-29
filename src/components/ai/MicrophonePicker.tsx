'use client'

import { useEffect, useRef, useState } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import { Sheet } from '@/components/ui/Sheet'
import { chooseInput, microphoneError, openMicrophone, selectedInput } from '@/lib/ai/microphone'
import styles from './MicrophonePicker.module.css'

export function MicrophonePicker({ disabled = false }: { disabled?: boolean }) {
  const [open, setOpen] = useState(false)
  const [id, setId] = useState('')
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [status, setStatus] = useState('')
  const meter = useRef<HTMLMeterElement>(null)

  useEffect(() => {
    if (!open) return
    let live = true
    let stream: MediaStream | undefined
    let frame = 0
    let audio: AudioContext | null = null
    const refresh = async () => {
      const all = await navigator.mediaDevices?.enumerateDevices?.()
      if (live) setDevices((all ?? []).filter(device => device.kind === 'audioinput' && device.deviceId && device.deviceId !== 'default'))
    }
    function stop() {
      live = false
      stream?.getTracks().forEach(track => track.stop())
      if (frame) cancelAnimationFrame(frame)
      if (audio && audio.state !== 'closed') void audio.close()
      if (meter.current) meter.current.value = 0
    }
    async function listen() {
      if (typeof AudioContext !== 'undefined') {
        try { audio = new AudioContext() } catch { setStatus('Test du niveau indisponible sur cet appareil.') }
      }
      try {
        const acquired = await openMicrophone(id)
        if (!live) { acquired.getTracks().forEach(track => track.stop()); return }
        stream = acquired
        const track = acquired.getAudioTracks()[0]
        track.onended = () => {
          if (!live) return
          setStatus('Micro débranché. Choisis une autre entrée.')
          stop()
        }
        setStatus(track.label || 'Micro actif')
        if (!audio) return
        const analyser = audio.createAnalyser()
        analyser.fftSize = 512
        audio.createMediaStreamSource(acquired).connect(analyser)
        await audio.resume()
        const data = new Uint8Array(analyser.fftSize)
        function update() {
          if (!live || !meter.current) return
          analyser.getByteTimeDomainData(data)
          let peak = 0
          for (const sample of data) peak = Math.max(peak, Math.abs(sample - 128))
          meter.current.value = Math.min(1, peak / 52)
          frame = requestAnimationFrame(update)
        }
        update()
      } catch (error) {
        if (live) setStatus(microphoneError(error))
      }
    }
    const scan = () => { void refresh().catch(() => { if (live) setStatus('Le navigateur ne permet pas de lister les micros.') }) }
    void listen().then(() => { if (live) scan() })
    navigator.mediaDevices?.addEventListener?.('devicechange', scan)
    return () => { stop(); navigator.mediaDevices?.removeEventListener?.('devicechange', scan) }
  }, [open, id])

  return <>
    <button type="button" className={styles.trigger} aria-haspopup="dialog" disabled={disabled}
      aria-label="Choisir et tester le micro" title="Choisir et tester le micro"
      onClick={() => { setStatus('Accès au micro…'); setId(selectedInput()); setOpen(true) }}>
      <SlidersHorizontal size={18} aria-hidden="true" />
    </button>
    <Sheet title="Microphone" open={open} onOpenChange={setOpen} cancelLabel="Fermer">
      <div className={styles.test}>
        <label>Entrée audio
          <select value={id} onChange={event => {
            const next = event.target.value
            chooseInput(next)
            setStatus('Accès au micro…')
            setId(next)
          }}>
            <option value="">Par défaut sur cet appareil</option>
            {id && !devices.some(device => device.deviceId === id) && <option value={id} disabled>Dernier micro choisi</option>}
            {devices.map((device, index) => <option value={device.deviceId} key={device.deviceId}>{device.label || 'Micro ' + (index + 1)}</option>)}
          </select>
        </label>
        <span role="status">{status}</span>
        <meter ref={meter} min="0" max="1" aria-label="Niveau du micro" />
        <p>Parle pour tester le son. Rien n’est enregistré ni envoyé.</p>
      </div>
    </Sheet>
  </>
}
