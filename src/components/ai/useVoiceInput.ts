'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { openMicrophone, microphoneError } from '@/lib/ai/microphone'
import { selectSarahRecordingMimeType } from '@/lib/ai/sarah-audio'

export function useVoiceInput(active: boolean, setText: (text: string) => void, setError: (message: string | null) => void) {
  const [isRecording, setRecording] = useState(false)
  const [isTranscribing, setTranscribing] = useState(false)
  const current = useRef<MediaRecorder | null>(null)
  const request = useRef<AbortController | null>(null)
  useEffect(() => {
    if (!active) {
      setRecording(false)
      setTranscribing(false)
      return
    }
    return () => {
      request.current?.abort()
      request.current = null
      const recorder = current.current
      if (!recorder) return
      recorder.onstop = null
      if (recorder.state !== 'inactive') recorder.stop()
      recorder.stream.getTracks().forEach(track => track.stop())
      current.current = null
    }
  }, [active])

  const startRecording = useCallback(async () => {
    if (!active || request.current) return
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    let stream: MediaStream | undefined
    setError(null)
    try {
      stream = await openMicrophone()
      if (signal.aborted) { stream.getTracks().forEach(track => track.stop()); return }
      const mimeType = selectSarahRecordingMimeType(type => MediaRecorder.isTypeSupported(type))
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
      const chunks: Blob[] = []
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data) }
      recorder.onstop = async () => {
        recorder.stream.getTracks().forEach(track => track.stop())
        current.current = null
        if (signal.aborted) return
        setRecording(false)
        setTranscribing(true)
        try {
          const blob = new Blob(chunks, { type: recorder.mimeType || chunks[0]?.type || mimeType || 'audio/webm' })
          const fd = new FormData()
          fd.append('audio', blob, blob.type.startsWith('audio/mp4') ? 'recording.m4a' : 'recording.webm')
          const response = await fetch('/api/ai/transcribe-audio', { method: 'POST', body: fd, signal })
          const data = await response.json()
          if (signal.aborted) return
          if (!response.ok) setError(data?.code === 'permission_denied' ? 'Tu n’as pas accès à la transcription vocale.' : 'La dictée n’a pas été transcrite. Réessaie ou tape ton texte.')
          else if (data.text?.trim()) setText(data.text)
          else setError('Aucune voix détectée. Vérifie le micro sélectionné.')
        } catch {
          if (!signal.aborted) setError('La dictée n’a pas été transcrite. Réessaie ou tape ton texte.')
        } finally {
          if (!signal.aborted) { setTranscribing(false); request.current = null }
        }
      }
      recorder.start()
      current.current = recorder
      setRecording(true)
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop())
      if (!signal.aborted) { request.current = null; setError(microphoneError(error)) }
    }
  }, [active, setError, setText])
  const stopRecording = useCallback(() => {
    if (current.current?.state === 'recording') current.current.stop()
  }, [])
  return { isRecording, isTranscribing, startRecording, stopRecording }
}
