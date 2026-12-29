// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { chooseInput, microphoneError, openMicrophone, selectedInput } from '@/lib/ai/microphone'
import { MicrophonePicker } from '@/components/ai/MicrophonePicker'

const input = {kind:'audioinput',label:'Micro du Mac',deviceId:'mac'}
const stop = vi.fn()
const stream = {getTracks:() => [{stop}],getAudioTracks:() => [{...input,stop}]} as unknown as MediaStream
const acquire = vi.fn(async (_constraints: MediaStreamConstraints) => stream)
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({matches:true, addEventListener(){}, removeEventListener(){}, addListener(){},removeListener(){}}))
  vi.stubGlobal('ResizeObserver', class { observe(){} unobserve(){} disconnect(){} })
  vi.stubGlobal('IntersectionObserver', class { observe(){} unobserve(){} disconnect(){} })
  Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{getUserMedia:acquire, enumerateDevices:async () => [input,{...input,deviceId:'other',label:'BlackHole'}]}})
})
afterEach(() => { cleanup();chooseInput('');vi.clearAllMocks();vi.unstubAllGlobals() })
it('mémorise le micro testé, libère chaque piste et réutilise le choix exact pour la dictée', async () => {
  const u = userEvent.setup()
  render(<MicrophonePicker />)
  await u.click(screen.getByRole('button',{name:'Choisir et tester le micro'}))
  const select = await screen.findByRole('combobox')
  await screen.findByRole('option',{name:'Micro du Mac'})
  await u.selectOptions(select,'mac')
  await waitFor(() => expect(acquire).toHaveBeenLastCalledWith({audio:{deviceId:{exact:'mac'}}}))
  await u.click(screen.getByRole('button',{name:'Fermer'}))
  expect(stop).toHaveBeenCalledTimes(2)
  expect(selectedInput()).toBe('mac')
  await openMicrophone()
  expect(acquire).toHaveBeenLastCalledWith({audio:{deviceId:{exact:'mac'}}})
})
it('ne revient jamais sur BlackHole si le micro choisi est absent', async () => {
  chooseInput('retiré')
  const missing = new DOMException('device','OverconstrainedError')
  acquire.mockRejectedValueOnce(missing)
  await expect(openMicrophone()).rejects.toBe(missing)
  expect(acquire).toHaveBeenCalledTimes(1)
  expect(microphoneError(missing)).toContain('introuvable')
  expect(microphoneError(new DOMException('permission','NotAllowedError'))).toContain('Autorise')
  chooseInput('')
  await openMicrophone()
  expect(acquire).toHaveBeenLastCalledWith({audio:true})
})
it('arrête le flux si la permission est accordée après fermeture', async () => {
  const u = userEvent.setup()
  const request = Promise.withResolvers<MediaStream>()
  acquire.mockReturnValueOnce(request.promise)
  const {unmount} = render(<MicrophonePicker />)
  await u.click(screen.getByRole('button',{name:'Choisir et tester le micro'}))
  unmount()
  await act(async () => request.resolve(stream))
  expect(stop).toHaveBeenCalledOnce()
})
