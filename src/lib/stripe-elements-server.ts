import 'server-only'
import { CHECKOUT_ELEMENTS_API_VERSION, elementsSession, stripeSessionId } from './stripe-elements'

export type StripeCheckoutSession = {
  id?: unknown
  client_secret?: unknown
  ui_mode?: unknown
  livemode?: unknown
  status?: unknown
  payment_status?: unknown
  mode?: unknown
  currency?: unknown
  amount_subtotal?: unknown
  amount_total?: unknown
  client_reference_id?: unknown
  metadata?: Record<string, unknown> | null
  line_items?: {
    has_more?: unknown
    data?: Array<{ quantity?: unknown; price?: string | { id?: unknown } | null }>
  } | null
  automatic_tax?: { enabled?: unknown; status?: unknown } | null
  total_details?: { amount_tax?: unknown; amount_discount?: unknown; amount_shipping?: unknown } | null
}

export function elementsPublishableKey(secretKey: string) {
  const key = process.env.STRIPE_PUBLISHABLE_KEY?.trim()
  if (!key || !/^sk_(live|test)_/.test(secretKey)) return null
  const mode = secretKey.startsWith('sk_live_') ? 'live' : 'test'
  return new RegExp(`^pk_${mode}_[A-Za-z0-9]{6,160}$`).test(key) ? key : null
}

export function elementsPayload(session: StripeCheckoutSession, publishableKey: string) {
  if (session.ui_mode !== 'elements' || session.status !== 'open') return null
  const parsed = elementsSession.safeParse({
    sessionId: session.id,
    clientSecret: session.client_secret,
    publishableKey,
  })
  return parsed.success ? parsed.data : null
}

export function checkoutHasLineItem(session: StripeCheckoutSession, priceId: string) {
  const items = session.line_items?.data
  if (session.line_items?.has_more !== false || items?.length !== 1 || items[0].quantity !== 1) return false
  const price = items[0].price
  return (typeof price === 'string' ? price : price?.id) === priceId
}

export function checkoutHasTotal(session: StripeCheckoutSession, amount: number) {
  return session.currency === 'eur' && session.amount_subtotal === amount && session.amount_total === amount
    && session.total_details?.amount_tax === 0 && session.total_details.amount_discount === 0
    && session.total_details.amount_shipping === 0 && session.automatic_tax?.enabled === false
    && session.automatic_tax.status === null
}

export async function stripeElementsRequest<T>(secretKey: string, path: string, params?: URLSearchParams, idempotencyKey?: string): Promise<T | null> {
  const headers = new Headers({ Authorization: `Bearer ${secretKey}`, 'Stripe-Version': CHECKOUT_ELEMENTS_API_VERSION })
  if (params) headers.set('Content-Type', 'application/x-www-form-urlencoded')
  if (idempotencyKey) headers.set('Idempotency-Key', idempotencyKey)
  try {
    const response = await fetch(`https://api.stripe.com/v1/${path}`, {
      ...(params ? { method: 'POST', body: params } : {}), headers, cache: 'no-store', signal: AbortSignal.timeout(10_000),
    })
    return response.ok ? await response.json() as T : null
  } catch {
    return null
  }
}

export async function retrieveCheckoutSession<T extends StripeCheckoutSession>(secretKey: string, sessionId: string): Promise<T | null> {
  if (!stripeSessionId.safeParse(sessionId).success) return null
  const session = await stripeElementsRequest<T>(secretKey, `checkout/sessions/${sessionId}?expand%5B%5D=line_items`)
  return session?.id === sessionId && session.livemode === secretKey.startsWith('sk_live_') ? session : null
}

export async function expireCheckoutSession(secretKey: string, sessionId: string) {
  if (!stripeSessionId.safeParse(sessionId).success) return false
  const session = await stripeElementsRequest<StripeCheckoutSession>(secretKey, `checkout/sessions/${sessionId}/expire`, new URLSearchParams())
  return session?.id === sessionId && session.status === 'expired'
}

export function baseElementsParams(returnUrl: string) {
  return new URLSearchParams({
    ui_mode: 'elements',
    return_url: returnUrl,
    'automatic_tax[enabled]': 'false',
    'adaptive_pricing[enabled]': 'false',
    'allowed_payment_method_types[0]': 'card',
    'allowed_payment_method_types[1]': 'revolut_pay',
    'expand[]': 'line_items',
  })
}
