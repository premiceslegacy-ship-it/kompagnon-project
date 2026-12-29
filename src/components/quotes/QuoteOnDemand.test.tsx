// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AIQuoteResult } from '@/app/api/ai/analyze-quote/route'
import { QuoteOnDemand } from './QuoteOnDemand'

vi.mock('./DictationWave', () => ({ DictationWave: () => null }))

const quote: AIQuoteResult = {
  title: 'Peinture du salon',
  sections: [{
    title: 'Peinture',
    items: [{ designation: 'Peinture deux couches', description: '', quantity: 25, unit: 'm²', unit_price: 30, vat_rate: 10, is_estimated: true }],
  }],
}

class FakeRecorder {
  static current: FakeRecorder
  static isTypeSupported = () => true
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => Promise<void>) | null = null
  constructor(readonly stream: MediaStream) { FakeRecorder.current = this }
  start() {}
  stop() { void this.onstop?.() }
}

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }))
  vi.stubGlobal('MediaRecorder', FakeRecorder)
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [] }) } })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

async function openPrice() {
  const user = userEvent.setup()
  const keep = vi.fn((_quotes: AIQuoteResult[]) => null)
  render(<QuoteOnDemand companyName="Ton atelier" startOpen generate={async () => ({ quotes: [quote] })} keep={keep} />)
  await user.type(screen.getByRole('textbox'), 'Repeindre un salon')
  await user.click(screen.getByRole('button', { name: 'Écrire mon devis' }))
  await user.click(await screen.findByRole('button', { name: /Modifier le prix unitaire/ }))
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: /Prix unitaire HT \/ m²/ })
  await user.clear(input)
  const keptPrice = async () => {
    await user.click(screen.getByRole('button', { name: 'Garder ce devis' }))
    return keep.mock.calls.at(-1)?.[0][0].sections[0].items[0].unit_price
  }
  return { user, keptPrice }
}

it('dit que le prix saisi est unitaire et accepte « 1 200,50 »', async () => {
  const { user, keptPrice } = await openPrice()
  expect(screen.getByText('Prix unitaire HT / m²')).toBeTruthy()
  await user.keyboard('1 200,50{Enter}')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(await keptPrice()).toBe(1200.5)
})

it('affiche, rouvre et garde un prix saisi à zéro', async () => {
  const { user, keptPrice } = await openPrice()
  await user.keyboard('0{Enter}')
  const button = screen.getByRole('button', { name: /Modifier le prix unitaire/ })
  expect(button.textContent).toMatch(/^0,00\s€$/)
  await user.click(button)
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: /Prix unitaire HT/ }).value).toBe('0')
  expect(await keptPrice()).toBe(0)
})

it.each([
  ['', /Il faut un prix unitaire/],
  ['douze', /Prix illisible/],
  ['1.200', /Prix illisible/],
])('refuse « %s », le dit, et ne garde pas le devis avant correction', async (typed, message) => {
  const { user, keptPrice } = await openPrice()
  if (typed) await user.keyboard(typed)
  expect(await keptPrice()).toBeUndefined()
  expect(screen.getByRole('alert').textContent).toMatch(message)

  const input = screen.getByRole('textbox', { name: /Prix unitaire HT/ })
  await user.clear(input)
  await user.type(input, '32')
  expect(await keptPrice()).toBe(32)
})

it('écrit le devis avec ce qui est tapé et déposé pendant la dictée', async () => {
  const user = userEvent.setup()
  const generate = vi.fn(async (_input: { text: string; file?: File }) => ({ quotes: [quote] }))
  const { promise, resolve } = Promise.withResolvers<{ text: string }>()
  render(<QuoteOnDemand companyName="Ton atelier" startOpen writeAfterDictation generate={generate} keep={() => null} transcribe={() => promise} />)

  await user.click(screen.getByRole('button', { name: 'Parler' }))
  await user.type(await screen.findByRole('textbox'), 'Chez Mme Martin.')
  await user.click(screen.getByRole('button', { name: 'Arrêter' }))
  const plan = new File(['%PDF'], 'plan.pdf', { type: 'application/pdf' })
  await user.upload(screen.getByLabelText(/Choisir un devis/), plan)
  await user.type(screen.getByRole('textbox'), ' Deuxième étage.')
  await act(async () => resolve({ text: 'Repeindre le salon.' }))

  expect(generate.mock.calls[0][0]).toEqual({ text: 'Chez Mme Martin. Deuxième étage. Repeindre le salon.', file: plan })
})

it('ouvre une feuille utile depuis l’accueil, conserve le texte et transmet le prix modifié à l’éditeur', async () => {
  const user = userEvent.setup()
  const open = vi.fn(async (_quotes: AIQuoteResult[]) => null)
  render(<QuoteOnDemand companyName="Atelier" generate={async () => ({ quotes: [quote] })} open={open} manualHref="/quotes/new" />)
  const entry = () => screen.getByRole('button', { name: /Quels travaux voulez-vous chiffrer/ })
  await user.click(entry())
  expect(await screen.findByRole('dialog',{name:'Décrire les travaux'})).toBeTruthy()
  expect(screen.getByRole('link',{name:'Créer le devis à la main'}).getAttribute('href')).toBe('/quotes/new')
  await user.type(screen.getByRole('textbox'), 'Repeindre le salon')
  await user.click(screen.getByRole('button',{name:'Fermer'}))
  await user.click(entry())
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('Repeindre le salon')
  await user.click(screen.getByRole('button',{name:'Écrire mon devis'}))
  await user.click(await screen.findByRole('button',{name:/Modifier le prix unitaire/}))
  const input = screen.getByRole('textbox',{name:/Prix unitaire HT/})
  await user.clear(input)
  await user.type(input,'34,50{Enter}')
  await user.click(screen.getByRole('button',{name:'Ouvrir mon devis'}))
  expect(open.mock.calls[0][0][0].sections[0].items[0].unit_price).toBe(34.5)
})
