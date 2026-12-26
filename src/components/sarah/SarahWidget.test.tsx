// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SarahPanelPreview } from './SarahWidget'

vi.mock('./SarahCockpit', () => ({ SarahHero: () => null, SarahPresence: () => null }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it.each(['accepté', 'refusé'])('ferme le contexte dès le démontage, même si le micro est %s plus tard', async outcome => {
  const { promise, resolve, reject } = Promise.withResolvers<MediaStream>()
  const getUserMedia = vi.fn(() => promise)
  const close = vi.fn(async () => {})
  const stop = vi.fn()
  vi.stubGlobal('AudioContext', class { close = close })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  try {
    const { unmount } = render(<SarahPanelPreview scenario="accueil" />)
    const button = screen.getByRole('button', { name: 'Dicter un message' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(getUserMedia).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    unmount()
    expect(close).toHaveBeenCalledTimes(1)
    await act(async () => {
      if (outcome === 'accepté') resolve({ getTracks: () => [{ stop }] } as unknown as MediaStream)
      else reject(new DOMException('Refus', 'NotAllowedError'))
    })
    expect(stop).toHaveBeenCalledTimes(outcome === 'accepté' ? 1 : 0)
    expect(close).toHaveBeenCalledTimes(1)
  } finally {
    if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scroll)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  }
})
