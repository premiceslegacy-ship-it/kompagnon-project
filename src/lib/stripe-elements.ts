import { z } from 'zod'

export const CHECKOUT_ELEMENTS_API_VERSION = '2026-12-16.endive'
export const ATELIER_TERMS_VERSION = 'atelier_checkout_v1'
export const stripeSessionId = z.string().regex(/^cs_(test|live)_[A-Za-z0-9_]{3,190}$/)
export const elementsSession = z.object({
  sessionId: stripeSessionId,
  clientSecret: z.string().max(512),
  publishableKey: z.string().regex(/^pk_(test|live)_[A-Za-z0-9]{6,160}$/),
}).strict().refine(({ sessionId, clientSecret, publishableKey }) =>
  clientSecret.startsWith(`${sessionId}_secret_`) && clientSecret.length > sessionId.length + 8
    && (sessionId.startsWith('cs_live_') ? publishableKey.startsWith('pk_live_') : publishableKey.startsWith('pk_test_')))
export type ElementsSession = z.infer<typeof elementsSession>
export type CheckoutStart = { checkout: ElementsSession } | { next: string } | { error: string }

export function checkoutReturnPath(offer: 'setup' | 'subscription', sessionId: string) {
  const path = offer === 'setup' ? '/cle-en-main/acces' : '/activation'
  return `${path}?${offer === 'subscription' ? 'checkout=retour&' : ''}session_id=${sessionId}`
}
