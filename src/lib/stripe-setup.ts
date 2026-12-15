export const STRIPE_SETUP_OFFER_KEY = 'setup_2500'
export const STRIPE_SETUP_CONSENT_VERSION = 'setup_2500_v1'
export const STRIPE_SETUP_AMOUNT_HT = 250_000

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


export type StripeSetupSession = {
  id?: unknown
  url?: unknown
  livemode?: unknown
  status?: unknown
  payment_status?: unknown
  mode?: unknown
  currency?: unknown
  amount_subtotal?: unknown
  amount_total?: unknown
  client_reference_id?: unknown
  customer?: unknown
  payment_intent?: unknown
  metadata?: Record<string, unknown> | null
  line_items?: {
    has_more?: unknown
    data?: Array<{ quantity?: unknown; price?: string | { id?: unknown } | null }>
  } | null
  automatic_tax?: { enabled?: unknown; status?: unknown } | null
  total_details?: { amount_tax?: unknown; amount_discount?: unknown; amount_shipping?: unknown } | null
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
    || (credentials.livemode && process.env.STRIPE_SETUP_LIVE_CHECKOUT_ENABLED !== 'true')) return null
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
): Promise<{ id: string; url: string } | null> {
  const params = new URLSearchParams({
    mode: 'payment',
    'adaptive_pricing[enabled]': 'false',
    'line_items[0][price]': order.price_id,
    'line_items[0][quantity]': '1',
    billing_address_collection: 'required',
    'automatic_tax[enabled]': 'false',
    'tax_id_collection[enabled]': 'true',
    'consent_collection[terms_of_service]': 'required',
    'custom_text[terms_of_service_acceptance][message]': 'J’accepte les [conditions de vente d’Atelier](https://www.atelier-btp.fr/cgv).',
    customer_creation: 'always',
    'invoice_creation[enabled]': 'true',
    'invoice_creation[invoice_data][footer]': 'TVA non applicable, article 293 B du CGI.',
    'invoice_creation[invoice_data][metadata][setup_order_id]': order.id,
    'invoice_creation[invoice_data][metadata][offer_key]': order.offer_key,
    client_reference_id: order.id,
    success_url: `${config.appOrigin}/cle-en-main/acces?checkout=success`,
    cancel_url: `${config.appOrigin}/cle-en-main/commande?checkout=cancelled`,
    'metadata[setup_order_id]': order.id,
    'metadata[source_instance]': order.source_instance,
    'metadata[organization_id]': order.organization_id,
    'metadata[account_id]': order.account_id,
    'metadata[offer_key]': order.offer_key,
    'metadata[consent_version]': order.consent_version,
    'payment_intent_data[metadata][setup_order_id]': order.id,
    'payment_intent_data[metadata][source_instance]': order.source_instance,
    'payment_intent_data[metadata][organization_id]': order.organization_id,
    'payment_intent_data[metadata][account_id]': order.account_id,
    'payment_intent_data[metadata][offer_key]': order.offer_key,
    'payment_intent_data[metadata][consent_version]': order.consent_version,
  })
  const response = await stripeFetch('checkout/sessions', config, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': order.idempotency_key,
    },
    body: params,
  })
  const session = await stripeJson<StripeSetupSession>(response)
  if (!session || !hasSetupCheckoutTotal(session) || typeof session.id !== 'string' || typeof session.url !== 'string'
    || !session.url.startsWith('https://checkout.stripe.com/') || session.livemode !== config.livemode) return null
  return { id: session.id, url: session.url }
}

export async function retrieveSetupStripeSession(
  config: StripeSetupCredentials,
  sessionId: string,
): Promise<StripeSetupSession | null> {
  if (!/^cs_(?:test|live)_[A-Za-z0-9_]+$/.test(sessionId)) return null
  const params = new URLSearchParams({ 'expand[]': 'line_items' })
  const response = await stripeFetch(`checkout/sessions/${encodeURIComponent(sessionId)}?${params}`, config)
  const session = await stripeJson<StripeSetupSession>(response)
  if (!session || session.id !== sessionId || session.livemode !== config.livemode) return null
  return session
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

// Orsayn est en franchise de TVA. Vérifier le total avant de présenter la caisse
// et lors de la confirmation, y compris si une ancienne session est réutilisée.
export function hasSetupCheckoutTotal(session: StripeSetupSession) {
  return session.currency === 'eur' && session.amount_subtotal === STRIPE_SETUP_AMOUNT_HT
    && session.amount_total === STRIPE_SETUP_AMOUNT_HT && session.total_details?.amount_tax === 0
    && session.total_details.amount_discount === 0 && session.total_details.amount_shipping === 0
    && session.automatic_tax?.enabled === false && session.automatic_tax.status === null
}

export function validateSetupStripePayment(
  session: StripeSetupSession,
  order: StripeSetupOrder,
  livemode: boolean,
) {
  const metadata = session.metadata ?? {}
  const lineItems = session.line_items?.data
  const lineItem = lineItems?.length === 1 ? lineItems[0] : null
  const priceId = typeof lineItem?.price === 'string'
    ? lineItem.price
    : lineItem?.price && typeof lineItem.price === 'object' && typeof lineItem.price.id === 'string'
      ? lineItem.price.id
      : null
  const paymentIntentId = setupPaymentIntentId(session)

  if (order.source_instance !== 'atelier-app' || order.offer_key !== STRIPE_SETUP_OFFER_KEY
    || order.consent_version !== STRIPE_SETUP_CONSENT_VERSION || order.status !== 'checkout_pending'
    || !order.checkout_session_id || session.id !== order.checkout_session_id
    || session.livemode !== livemode || session.mode !== 'payment'
    || session.status !== 'complete' || session.payment_status !== 'paid'
    || !hasSetupCheckoutTotal(session)
    || session.consent?.terms_of_service !== 'accepted'
    || session.line_items?.has_more !== false || !lineItem || lineItem.quantity !== 1
    || priceId !== order.price_id || metadata.setup_order_id !== order.id
    || metadata.source_instance !== order.source_instance || metadata.organization_id !== order.organization_id
    || metadata.account_id !== order.account_id || metadata.offer_key !== order.offer_key
    || metadata.consent_version !== order.consent_version || session.client_reference_id !== order.id
    || !paymentIntentId) {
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

