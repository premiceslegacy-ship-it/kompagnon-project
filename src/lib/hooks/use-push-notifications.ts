'use client'

import { useEffect } from 'react'
import type { NotificationsSummary } from '@/lib/data/queries/notifications'

const VAPID_PUBLIC_KEY = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY!
const FRESH_FOR_MS = 60_000

function urlBase64ToUint8Array(base64String: string) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const rawData = atob(base64)
  return Uint8Array.from([...rawData].map((c) => c.charCodeAt(0)))
}

async function subscribeToPush() {
  if (!('serviceWorker' in navigator)) { console.warn('[push] serviceWorker non supporté'); return }
  if (!('PushManager' in window)) { console.warn('[push] PushManager non supporté'); return }
  if (!VAPID_PUBLIC_KEY) { console.error('[push] NEXT_PUBLIC_VAPID_PUBLIC_KEY manquante'); return }

  console.log('[push] enregistrement SW...')
  const reg = await navigator.serviceWorker.register('/sw.js')
  await navigator.serviceWorker.ready
  console.log('[push] SW prêt')

  const existing = await reg.pushManager.getSubscription()
  if (existing) {
    console.log('[push] abonnement existant, sauvegarde...')
    await saveSub(existing)
    return
  }

  console.log('[push] demande permission...')
  const permission = await Notification.requestPermission()
  console.log('[push] permission:', permission)
  if (permission !== 'granted') return

  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
  })
  console.log('[push] abonné, sauvegarde...')
  await saveSub(sub)
  console.log('[push] OK')
}

async function saveSub(sub: PushSubscription) {
  await fetch('/api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sub.toJSON()),
  })
}

export function usePushNotifications(onSummary: (summary: NotificationsSummary) => void) {
  // Enregistre le SW et sauvegarde l'abonnement existant si déjà accordé,
  // sans jamais déclencher le prompt (le clic utilisateur s'en charge)
  useEffect(() => {
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      subscribeToPush().catch((err) => console.error('[push] erreur:', err))
    }
  }, [])

  useEffect(() => {
    const lifetime = new AbortController()
    let nextRefresh = 0
    let loading = false
    let pendingPush = false

    // Une page laissée ouverte ne doit pas recalculer tous les compteurs en boucle.
    function refresh() {
      if (loading || document.visibilityState !== 'visible' || !navigator.onLine) return
      if (!pendingPush && Date.now() < nextRefresh) return
      pendingPush = false
      loading = true
      nextRefresh = Date.now() + FRESH_FOR_MS
      void load()
    }

    async function load() {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)])
      try {
        const response = await fetch('/api/notifications', { signal, cache: 'no-store' })
        if (!response.ok) return
        const summary = await response.json()
        if (!signal.aborted) onSummary(summary)
      } catch (error) {
        if (!signal.aborted) console.warn('[notifications] Actualisation impossible', error)
      } finally {
        loading = false
        if (pendingPush && !lifetime.signal.aborted) refresh()
      }
    }

    function handleSwMessage(event: MessageEvent) {
      if (event.data?.type !== 'refresh-notifications') return
      pendingPush = true
      refresh()
    }

    refresh()
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('online', refresh)
    window.addEventListener('pointerdown', refresh)
    window.addEventListener('keydown', refresh)
    window.addEventListener('scroll', refresh, { passive: true })
    navigator.serviceWorker?.addEventListener('message', handleSwMessage)
    return () => {
      lifetime.abort()
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('online', refresh)
      window.removeEventListener('pointerdown', refresh)
      window.removeEventListener('keydown', refresh)
      window.removeEventListener('scroll', refresh)
      navigator.serviceWorker?.removeEventListener('message', handleSwMessage)
    }
  }, [onSummary])
}
