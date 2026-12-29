// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { usePushNotifications } from './use-push-notifications'

const summary = (total: number) => Response.json({ total })
const fetchSummary = vi.fn<typeof fetch>()
const receive = vi.fn()
const worker = new EventTarget()
const push = () => worker.dispatchEvent(new MessageEvent('message', { data: { type: 'refresh-notifications' } }))

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', fetchSummary.mockImplementation(async () => summary(1)))
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: worker })
})

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(navigator, 'serviceWorker')
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

it('ne sollicite pas le serveur huit heures sans activité puis actualise une seule fois à la reprise', async () => {
  renderHook(() => usePushNotifications(receive))
  await vi.advanceTimersByTimeAsync(8 * 60 * 60_000)
  expect(fetchSummary).toHaveBeenCalledTimes(1)
  expect(receive).toHaveBeenCalledWith({ total: 1 })
  fetchSummary.mockResolvedValueOnce(summary(4))
  window.dispatchEvent(new Event('pointerdown'))
  window.dispatchEvent(new Event('keydown'))
  await vi.advanceTimersByTimeAsync(500)
  window.dispatchEvent(new Event('scroll'))
  expect(fetchSummary).toHaveBeenCalledTimes(2)
  expect(receive).toHaveBeenLastCalledWith({ total: 4 })
})

it('diffère les push hors ligne et masqués, puis reprend même si le dernier bilan est récent', async () => {
  const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  renderHook(() => usePushNotifications(receive))
  await vi.advanceTimersByTimeAsync(1)
  visible.mockReturnValue('hidden')
  push()
  online.mockReturnValue(false)
  visible.mockReturnValue('visible')
  document.dispatchEvent(new Event('visibilitychange'))
  expect(fetchSummary).toHaveBeenCalledTimes(1)
  online.mockReturnValue(true)
  fetchSummary.mockResolvedValueOnce(summary(7))
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(1)
  expect(receive).toHaveBeenLastCalledWith({ total: 7 })
})

it('sérialise les demandes, regroupe les push reçus en vol et abandonne la réponse après démontage', async () => {
  const first = Promise.withResolvers<Response>()
  const second = Promise.withResolvers<Response>()
  fetchSummary.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const { unmount } = renderHook(() => usePushNotifications(receive))
  push()
  push()
  expect(fetchSummary).toHaveBeenCalledTimes(1)
  first.resolve(summary(3))
  await vi.advanceTimersByTimeAsync(1)
  expect(fetchSummary).toHaveBeenCalledTimes(2)
  unmount()
  second.resolve(summary(9))
  push()
  await vi.advanceTimersByTimeAsync(1)
  expect(fetchSummary.mock.calls[1][1]?.signal?.aborted).toBe(true)
  expect(receive.mock.calls).toEqual([[{ total: 3 }]])
})
