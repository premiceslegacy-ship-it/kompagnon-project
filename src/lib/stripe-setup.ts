import { ATELIER_PRICING } from './pricing'
import { ATELIER_TERMS_VERSION, checkoutReturnPath } from './stripe-elements'
import {
  baseElementsParams, checkoutHasLineItem, checkoutHasTotal, retrieveCheckoutSession,
  stripeElementsRequest, type StripeCheckoutSession,
} from './stripe-elements-server'

export const STRIPE_SETUP_OFFER_KEY = 'setup_2500'
export const STRIPE_SETUP_CONSENT_VERSION = 'setup_2500_v1'
export const STRIPE_SETUP_AMOUNT_HT = ATELIER_PRICING.setup.amountEur * 100

export type StripeSetupCredentials = {
  secretKey: string
  appOrigin: string
  livemode: boolean
}

export type StripeSetupCheckoutConfig = StripeSetupCredentials & {
  priceId: string
  webhookSecret: string
}


export type StripeSetupOrder = {
  id: string
  source_instance: string
  organization_id: string
  account_id: string
  offer_key: string
  price_id: string
  consent_version: string
  status: string
  checkout_session_id: string | null
  idempotency_key: string
}


export type StripeSetupSession = StripeCheckoutSession & {
  customer?: unknown
  payment_intent?: unknown
  consent?: { terms_of_service?: unknown } | null
}

type StripePrice = {
  id?: unknown
  active?: unknown
  currency?: unknown
  unit_amount?: unknown
  recurring?: unknown
  type?: unknown
  tax_behavior?: unknown
  livemode?: unknown
}

export function getSetupStripeCredentials(appUrl?: string): StripeSetupCredentials | null {
  if (process.env.OPERATOR_MODE !== 'true'
    || !process.env.OPERATOR_SUPABASE_URL
    || !process.env.OPERATOR_SUPABASE_SERVICE_ROLE_KEY) return null
  const secretKey = configuredSecretKey()
  const appOrigin = appUrl ? canonicalAppOrigin(appUrl) : configuredAppOrigin()
  if (!secretKey || !appOrigin) return null
  return { secretKey, appOrigin, livemode: secretKey.startsWith('sk_live_') }
}

export function getSetupCheckoutConfig(appUrl?: string): StripeSetupCheckoutConfig | null {
  if (process.env.STRIPE_SETUP_CHECKOUT_ENABLED !== 'true') return null
  const credentials = getSetupStripeCredentials(appUrl)
  const priceId = process.env.STRIPE_PRICE_SETUP?.trim()
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim()
  if (!credentials || !priceId || !/^price_[A-Za-z0-9_]{3,100}$/.test(priceId)
    || !webhookSecret || !/^whsec_[A-Za-z0-9_]+$/.test(webhookSecret)
    || (credentials.livemode && (process.env.STRIPE_SETUP_LIVE_CHECKOUT_ENABLED !== 'true'
      || !credentials.appOrigin.startsWith('https://')))) return null
  return { ...credentials, priceId, webhookSecret }
}

export function getSetupAppOrigin(): string | null {
  return configuredAppOrigin()
}

async function stripeFetch(path: string, config: StripeSetupCredentials, init: RequestInit = {}): Promise<Response | null> {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${config.secretKey}`)
  const timeout = AbortSignal.timeout(10_000)
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
  try {
    return await fetch(`https://api.stripe.com/v1/${path}`, { ...init, headers, signal })
  } catch {
    return null
  }
}

async function stripeJson<T>(response: Response | null): Promise<T | null> {
  if (!response?.ok) return null
  try {
    return await response.json() as T
  } catch {
    return null
  }
}

export async function retrieveSetupStripePriceById(config: StripeSetupCredentials, priceId: string): Promise<boolean> {
  const response = await stripeFetch(`prices/${encodeURIComponent(priceId)}`, config)
  const price = await stripeJson<StripePrice>(response)
  return Boolean(price
    && price.id === priceId
    && price.active === true
    && price.currency === 'eur'
    && price.unit_amount === STRIPE_SETUP_AMOUNT_HT
    && price.type === 'one_time'
    && price.recurring === null
    && price.tax_behavior === 'exclusive'
    && price.livemode === config.livemode)
}

export async function retrieveSetupStripePrice(config: StripeSetupCheckoutConfig, priceId = config.priceId): Promise<boolean> {
  return retrieveSetupStripePriceById(config, priceId)
}

export async function createSetupStripeCheckoutSession(
  config: StripeSetupCheckoutConfig,
  order: StripeSetupOrder,
  email: string,
) {
  const params = baseElementsParams(`${config.appOrigin}${checkoutReturnPath('setup', '{CHECKOUT_SESSION_ID}')}`)
  const metadata = {
    setup_order_id: order.id,
    source_instance: order.source_instance,
    organization_id: order.organization_id,
    account_id: order.account_id,
    offer_key: order.offer_key,
    consent_version: order.consent_version,
    atelier_terms: ATELIER_TERMS_VERSION,
  }
  for (const [field, value] of Object.entries({
    mode: 'payment',
    'line_items[0][price]': order.price_id,
    'line_items[0][quantity]': '1',
    billing_address_collection: 'required',
    'tax_id_collection[enabled]': 'true',
    customer_creation: 'always',
    customer_email: email,
    'invoice_creation[enabled]': 'true',
    'invoice_creation[invoice_data][footer]': 'TVA non applicable, article 293 B du CGI.',
    'invoice_creation[invoice_data][metadata][setup_order_id]': order.id,
    'invoice_creation[invoice_data][metadata][offer_key]': order.offer_key,
    client_reference_id: order.id,
  })) params.set(field, value)
  for (const [field, value] of Object.entries(metadata)) {
    params.set(`metadata[${field}]`, value)
    params.set(`payment_intent_data[metadata][${field}]`, value)
  }
  const session = await stripeElementsRequest<StripeSetupSession>(config.secretKey, 'checkout/sessions', params, order.idempotency_key)
  return session && session.livemode === config.livemode && matchesSetupCheckout(session, order) ? session : null
}

export async function retrieveSetupStripeSession(
  config: StripeSetupCredentials,
  sessionId: string,
): Promise<StripeSetupSession | null> {
  return retrieveCheckoutSession<StripeSetupSession>(config.secretKey, sessionId)
}

function objectId(value: unknown, prefix: string): string | null {
  const id = typeof value === 'string'
    ? value
    : value && typeof value === 'object' && 'id' in value && typeof value.id === 'string'
      ? value.id
      : null
  return id && id.startsWith(`${prefix}_`) ? id : null
}

export function setupPaymentIntentId(session: StripeSetupSession): string | null {
  return objectId(session.payment_intent, 'pi')
}

function matchesSetupCheckout(session: StripeSetupSession, order: StripeSetupOrder) {
  const metadata = session.metadata
  return session.mode === 'payment' && session.client_reference_id === order.id
    && checkoutHasTotal(session, STRIPE_SETUP_AMOUNT_HT) && checkoutHasLineItem(session, order.price_id)
    && metadata?.setup_order_id === order.id && metadata.source_instance === order.source_instance
    && metadata.organization_id === order.organization_id && metadata.account_id === order.account_id
    && metadata.offer_key === order.offer_key && metadata.consent_version === order.consent_version
}

export function matchesOpenSetupElements(session: StripeSetupSession, order: StripeSetupOrder) {
  return session.ui_mode === 'elements' && session.status === 'open'
    && session.metadata?.atelier_terms === ATELIER_TERMS_VERSION && matchesSetupCheckout(session, order)
}

export function validateSetupStripePayment(
  session: StripeSetupSession,
  order: StripeSetupOrder,
  livemode: boolean,
) {
  const termsAccepted = session.ui_mode === 'elements'
    ? session.metadata?.atelier_terms === ATELIER_TERMS_VERSION
    : session.consent?.terms_of_service === 'accepted'
  const paymentIntentId = setupPaymentIntentId(session)

  if (order.source_instance !== 'atelier-app' || order.offer_key !== STRIPE_SETUP_OFFER_KEY
    || order.consent_version !== STRIPE_SETUP_CONSENT_VERSION || order.status !== 'checkout_pending'
    || !order.checkout_session_id || session.id !== order.checkout_session_id
    || session.livemode !== livemode || session.status !== 'complete' || session.payment_status !== 'paid'
    || !matchesSetupCheckout(session, order) || !termsAccepted || !paymentIntentId) {
    return { ok: false, reason: 'setup_payment_evidence_mismatch' } as const
  }
  return {
    ok: true,
    payment: {
      p_payment_intent_id: paymentIntentId,
      p_currency: 'eur',
      p_amount_subtotal: STRIPE_SETUP_AMOUNT_HT,
      p_amount_tax: 0,
      p_amount_total: STRIPE_SETUP_AMOUNT_HT,
      p_automatic_tax_enabled: false,
      p_automatic_tax_status: null,
      p_terms_accepted: true,
    },
  } as const
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function canonicalAppOrigin(raw: string): string | null {
  try {
    const url = new URL(raw)
    if (url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) return null
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(url.hostname)) return null
    return url.origin
  } catch {
    return null
  }
}

function configuredAppOrigin(): string | null {
  const raw = process.env.NEXT_PUBLIC_APP_URL?.trim()
  return raw ? canonicalAppOrigin(raw) : null
}

function configuredSecretKey(): string | null {
  const key = process.env.STRIPE_SECRET_KEY?.trim()
  return key && /^sk_(?:test|live)_[A-Za-z0-9_]+$/.test(key) ? key : null
}

