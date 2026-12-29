import { NextRequest, NextResponse } from 'next/server'
import { createOperatorAdminClient } from '@/lib/supabase/operator'
import { constantTimeEqual } from '@/lib/security'
import {
  initializeQuotasForTier,
  recordOperatorClientEvent,
  syncClientQuotaConfig,
  UNRESOLVED_ORGANIZATION_ID,
} from '@/lib/operator/trial-lifecycle'
import { DEFAULT_EINVOICING_CONFIG, normalizeEinvoicingConfigFromDb } from '@/lib/einvoicing-config'
import { isOverflowMode, isSubscriptionTier, type SubscriptionTier } from '@/lib/quota-catalog'
import { isSellableTier, type AccessStatus, type EntitlementSyncPayload } from '@/lib/subscription-access'
import { sendAuthEmail } from '@/lib/email'
import { buildAtelierNotificationEmail, buildAtelierSubscriptionEmail, type AtelierSubscriptionEmailKind } from '@/lib/email/commercial'
import { ATELIER_PRICING } from '@/lib/pricing'
import { ATELIER_TERMS_VERSION } from '@/lib/stripe-elements'
import { getSetupStripeCredentials, retrieveSetupStripeSession, sha256Hex, STRIPE_SETUP_OFFER_KEY, validateSetupStripePayment, type StripeSetupOrder } from '@/lib/stripe-setup'
import { syncActiveStripeSetupToApp } from '@/lib/operator/setup-stripe'
import { isStripeRefundEvent, reconcileStripeRefund } from '@/lib/operator/stripe-refunds'

export const dynamic = 'force-dynamic'

type StripeObject = Record<string, any>
type TenantContext = { sourceInstance: string; organizationId: string }

const SETUP_BILLING_WEBHOOK_ERROR = 'Stripe event targets a manually paid setup organization; operator review is required'

function tierFromPriceId(priceId: string | null | undefined): SubscriptionTier | null {
  if (!priceId) return null
  const entries: Array<[string | undefined, SubscriptionTier]> = [
    [process.env.STRIPE_PRICE_PRO, 'pro'],
    [process.env.STRIPE_PRICE_EXPERT, 'expert'],
    [process.env.STRIPE_PRICE_EXPERT_LEGACY, 'expert'],
  ]
  return entries.find(([id]) => id && id === priceId)?.[1] ?? null
}

async function verifyStripeSignature(body: string, header: string | null, secret: string): Promise<boolean> {
  if (!header) return false
  const parts = header.split(',').map(part => part.trim())
  const timestamps = parts.filter(part => part.startsWith('t='))
  if (timestamps.length !== 1) return false
  const timestamp = timestamps[0].slice(2)
  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const bytes = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`))
  const computed = Array.from(new Uint8Array(bytes)).map((value) => value.toString(16).padStart(2, '0')).join('')
  return parts.some(part => part.startsWith('v1=') && constantTimeEqual(computed, part.slice(3)))
}

function metadataOf(object: StripeObject): Record<string, string> {
  const metadata = object?.metadata
  return metadata && typeof metadata === 'object' ? metadata : {}
}

function subscriptionIdOf(object: StripeObject): string | null {
  if (typeof object.subscription === 'string') return object.subscription
  if (typeof object.parent?.subscription_details?.subscription === 'string') return object.parent.subscription_details.subscription
  return null
}

async function retrieveStripeSubscription(subscriptionId: string): Promise<StripeObject | null> {
  const key = process.env.STRIPE_SECRET_KEY?.trim()
  if (!key) return null
  const response = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
    headers: { Authorization: `Bearer ${key}` },
  })
  if (!response.ok) return null
  return response.json() as Promise<StripeObject>
}

const subscriptionQueues = new Map<string, Promise<unknown>>()

function serializeSubscription<T>(subscriptionId: string, task: () => Promise<T>): Promise<T> {
  const previous = subscriptionQueues.get(subscriptionId) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(task)
  subscriptionQueues.set(subscriptionId, next)
  return next.finally(() => {
    if (subscriptionQueues.get(subscriptionId) === next) subscriptionQueues.delete(subscriptionId)
  })
}

async function resolveTenant(object: StripeObject): Promise<TenantContext | null> {
  const metadata = metadataOf(object)
  const sourceInstance = metadata.source_instance
  const organizationId = metadata.organization_id
  if (sourceInstance && organizationId) return { sourceInstance, organizationId }

  const subscriptionId = subscriptionIdOf(object) || (object.object === 'subscription' ? String(object.id || '') : '')
  if (subscriptionId) {
    const operator = createOperatorAdminClient()
    const { data } = await operator.from('operator_client_subscriptions')
      .select('source_instance, organization_id')
      .eq('stripe_subscription_id', subscriptionId)
      .maybeSingle()
    if (data?.source_instance && data.organization_id) {
      return { sourceInstance: data.source_instance, organizationId: data.organization_id }
    }
    const remote = await retrieveStripeSubscription(subscriptionId)
    const remoteMetadata = remote ? metadataOf(remote) : {}
    if (remoteMetadata.source_instance && remoteMetadata.organization_id) {
      return { sourceInstance: remoteMetadata.source_instance, organizationId: remoteMetadata.organization_id }
    }
  }

  // Compatibilité des anciens Payment Links per-client.
  const legacySource = typeof object.client_reference_id === 'string' ? object.client_reference_id.trim().toLowerCase() : ''
  if (!legacySource) return null
  const operator = createOperatorAdminClient()
  const { data } = await operator.from('operator_client_settings')
    .select('organization_id')
    .eq('source_instance', legacySource)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return data?.organization_id ? { sourceInstance: legacySource, organizationId: data.organization_id } : null
}

function accessStatusFromStripe(status: string, cancelAt?: number | null): AccessStatus {
  if (cancelAt && cancelAt * 1000 > Date.now() && ['active', 'trialing'].includes(status)) return 'canceling'
  if (status === 'active') return 'active'
  if (status === 'past_due') return 'past_due'
  if (status === 'unpaid') return 'unpaid'
  if (status === 'canceled' || status === 'incomplete_expired') return 'expired'
  if (status === 'trialing') return 'trialing'
  return 'locked'
}

function isoFromUnix(value: unknown): string | null {
  return typeof value === 'number' && Number.isFinite(value) ? new Date(value * 1000).toISOString() : null
}

/**
 * Fin de la période en cours. Les versions récentes de l'API Stripe ne portent
 * plus `current_period_end` sur l'abonnement mais sur chacune de ses lignes.
 */
function periodEndOf(subscription: StripeObject): string | null {
  return isoFromUnix(subscription.current_period_end)
    ?? isoFromUnix(subscription.items?.data?.[0]?.current_period_end)
}

const LIFECYCLE_EMAIL_KIND: Record<string, AtelierSubscriptionEmailKind> = {
  payment_succeeded: 'activated',
  payment_failed: 'payment_failed',
  payment_recovered: 'payment_recovered',
  subscription_cancelled: 'ended',
}

const WATCHED_STRIPE_EVENTS: Record<string, true> = {
  'checkout.session.completed': true,
  'invoice.paid': true,
  'invoice.payment_failed': true,
  'customer.subscription.updated': true,
  'customer.subscription.deleted': true,
}

async function notifyLifecycle(to: string | null, eventType: string, tier: SubscriptionTier, appUrl: string, renewsAt: string | null) {
  const kind = LIFECYCLE_EMAIL_KIND[eventType]
  if (!kind) return
  const customerEmail = buildAtelierSubscriptionEmail({ kind, appUrl, tier, renewsAt })
  const operatorMessage = buildAtelierNotificationEmail({
    subject: `[Cockpit Atelier] ${customerEmail.subject}`,
    title: customerEmail.subject,
    body: `Formule : ${tier}. Événement : ${eventType}.`,
  })
  const deliveries = []
  if (to) deliveries.push(sendAuthEmail({
    to,
    subject: customerEmail.subject,
    html: customerEmail.html,
  }))
  const operatorRecipient = process.env.OPERATOR_ALERT_EMAIL?.trim()
  if (operatorRecipient && operatorRecipient !== to) deliveries.push(sendAuthEmail({
    to: operatorRecipient,
    subject: operatorMessage.subject,
    html: operatorMessage.html,
  }))
  await Promise.allSettled(deliveries)
}

async function applySubscriptionState(input: {
  tenant: TenantContext
  subscription: StripeObject
  forcedStatus?: AccessStatus
  eventType: string
  eventId: string
  eventCreatedAt: number
  /** Motif de la facture Stripe (`subscription_create`, `subscription_cycle`, ...). */
  billingReason?: string | null
}) {
  const operator = createOperatorAdminClient()
  const { sourceInstance, organizationId } = input.tenant
  const [{ data: settings }, { data: previous, error: subscriptionLookupError }] = await Promise.all([
    operator.from('operator_client_settings').select('app_url, contact_email').eq('source_instance', sourceInstance).eq('organization_id', organizationId).maybeSingle(),
    operator.from('operator_client_subscriptions').select('*').eq('source_instance', sourceInstance).eq('organization_id', organizationId).maybeSingle(),
  ])
  if (subscriptionLookupError) throw new Error('Unable to inspect subscription billing before applying Stripe event')
  if (previous?.billing_model === 'setup') throw new Error(SETUP_BILLING_WEBHOOK_ERROR)
  if (!settings) throw new Error(`Organisation cockpit introuvable: ${sourceInstance}/${organizationId}`)

  const eventCreatedMs = input.eventCreatedAt * 1000


  const metadata = metadataOf(input.subscription)
  const priceId = input.subscription.items?.data?.[0]?.price?.id as string | undefined
  const knownTier = tierFromPriceId(priceId)
  if (metadata.atelier_terms && (metadata.atelier_terms !== ATELIER_TERMS_VERSION || !knownTier
    || metadata.source_instance !== sourceInstance || metadata.organization_id !== organizationId
    || !UUID_PATTERN.test(metadata.account_id || ''))) throw new Error('Stripe subscription binding or price is invalid')
  const tier = knownTier || (isSubscriptionTier(metadata.tier) ? metadata.tier : null)
    || (isSubscriptionTier(previous?.tier) ? previous.tier : null)
  if (!tier) throw new Error(`Price ID non reconnu: ${priceId || 'absent'}`)

  const stripeStatus = String(input.subscription.status || previous?.stripe_status || 'active')
  const cancelAt = typeof input.subscription.cancel_at === 'number' ? input.subscription.cancel_at : null
  const accessStatus = input.forcedStatus ?? accessStatusFromStripe(stripeStatus, cancelAt)
  const selfServiceSource = process.env.OPERATOR_SELF_SERVICE_SOURCE_INSTANCE?.trim() || 'atelier-app'
  const isSelfServiceTenant = sourceInstance === selfServiceSource
  const preferredTier = isSellableTier(tier)
    ? tier
    : isSellableTier(previous?.preferred_tier) ? previous.preferred_tier : 'pro'
  const accessEndsAt = accessStatus === 'canceling'
    ? isoFromUnix(cancelAt) || previous?.cancel_at || previous?.access_ends_at || null
    : accessStatus === 'expired' || accessStatus === 'unpaid' ? new Date().toISOString() : null
  const trialStartedAt = previous?.trial_started_at ?? null
  const trialEndsAt = previous?.trial_ends_at ?? null
  const syncedTier: SubscriptionTier = !isSelfServiceTenant && accessStatus === 'expired'
    ? 'setup_only'
    : tier
  const entitlement: EntitlementSyncPayload = {
    billing_model: 'subscription',
    access_status: accessStatus,
    effective_tier: syncedTier,
    preferred_tier: preferredTier,
    trial_started_at: trialStartedAt,
    trial_ends_at: trialEndsAt,
    access_ends_at: accessEndsAt,
  }
  const now = new Date().toISOString()
  const mrr = accessStatus === 'expired'
    ? 0
    : tier === 'pro' ? ATELIER_PRICING.pro.amountEur : tier === 'expert' ? ATELIER_PRICING.expert.amountEur : previous?.mrr_ht ?? 0
  const renewsAt = periodEndOf(input.subscription)
  const stripeCustomerId = typeof input.subscription.customer === 'string' ? input.subscription.customer : previous?.stripe_customer_id
  const stripeSubscriptionId = String(input.subscription.id || previous?.stripe_subscription_id || '')
  const eventCreatedAt = new Date(eventCreatedMs).toISOString()
  const { data: applied, error } = await operator.rpc('apply_stripe_subscription_event', {
    p_source_instance: sourceInstance,
    p_organization_id: organizationId,
    p_event_created_at: eventCreatedAt,
    p_event_id: input.eventId,
    p_state: {
      source_instance: sourceInstance,
      organization_id: organizationId,
      tier: syncedTier,
      preferred_tier: preferredTier,
      access_status: accessStatus,
      access_ends_at: accessEndsAt,
      cancel_at: accessStatus === 'canceling' ? accessEndsAt : null,
      stripe_status: stripeStatus,
      stripe_customer_id: stripeCustomerId || null,
      stripe_subscription_id: stripeSubscriptionId || null,
      mrr_ht: mrr,
      is_active: ['active', 'past_due', 'canceling', 'trialing'].includes(accessStatus),
      renews_at: renewsAt,
      trial_converted: previous?.trial_converted === true || ['active', 'past_due', 'canceling'].includes(accessStatus),
      payment_failed_at: accessStatus === 'past_due' || accessStatus === 'unpaid' ? previous?.payment_failed_at || now : null,
      updated_at: now,
    },
  })
  if (error) throw new Error(error.message)
  if (applied === 'setup') throw new Error(SETUP_BILLING_WEBHOOK_ERROR)
  if (applied === 'stale') return
  if (applied !== 'applied') throw new Error('Unable to apply ordered Stripe subscription state')

  if (['active', 'past_due', 'canceling'].includes(accessStatus)) {
    await initializeQuotasForTier(sourceInstance, organizationId, syncedTier)
  }
  const einvoicingConfig = normalizeEinvoicingConfigFromDb({
    mode: previous?.einvoicing_mode ?? DEFAULT_EINVOICING_CONFIG.mode,
    provider: previous?.einvoicing_provider ?? null,
    environment: previous?.einvoicing_environment ?? DEFAULT_EINVOICING_CONFIG.environment,
    annuaire_status: previous?.einvoicing_annuaire_status ?? DEFAULT_EINVOICING_CONFIG.annuaire_status,
    oauth_status: previous?.oauth_status ?? DEFAULT_EINVOICING_CONFIG.oauth_status,
    oauth_connected_at: previous?.oauth_connected_at ?? null,
    super_pdp_connection_id: previous?.super_pdp_connection_id ?? null,
  })
  const sync = await syncClientQuotaConfig(
    sourceInstance,
    organizationId,
    settings.app_url,
    syncedTier,
    isOverflowMode(previous?.overflow_mode) ? previous.overflow_mode : 'block',
    previous?.ai_billing_mode === 'client_owned' ? 'client_owned' : 'orsayn_shared',
    einvoicingConfig,
    isSelfServiceTenant ? entitlement : undefined,
  )
  // `syncClientQuotaConfig` n'échoue jamais par exception : sans ce relais,
  // une instance indisponible laissait le cockpit en `expired` et l'instance
  // avec ses modules payants, sans qu'aucun retry ne soit déclenché.
  if (sync.status !== 'synced' && (isSelfServiceTenant || sync.status === 'failed')) {
    throw new Error(`config-sync (${sync.status}): ${sync.error ?? 'échec inconnu'}`)
  }
  const effectiveEventType = input.eventType === 'payment_succeeded'
    && ['past_due', 'unpaid'].includes(previous?.access_status)
    && ['active', 'canceling', 'trialing'].includes(accessStatus)
    ? 'payment_recovered'
    : input.eventType
  await recordOperatorClientEvent({
    sourceInstance,
    organizationId,
    eventCategory: 'subscription',
    eventType: effectiveEventType,
    actorEmail: 'stripe@webhook',
    metadata: { tier: syncedTier, access_status: accessStatus, stripe_status: stripeStatus, subscription_id: stripeSubscriptionId },
  })
  // Le premier paiement ouvre l'accès : un seul email « formule active ». Un
  // renouvellement mensuel (`subscription_cycle`) ne doit pas renvoyer ce message.
  const isRenewalPayment = effectiveEventType === 'payment_succeeded'
    && (input.billingReason
      ? input.billingReason !== 'subscription_create'
      : ['active', 'canceling'].includes(previous?.access_status))
  if (!isRenewalPayment) {
    await notifyLifecycle(settings.contact_email, effectiveEventType, syncedTier, settings.app_url, renewsAt)
  }
}

async function subscriptionForObject(object: StripeObject): Promise<StripeObject | null> {
  const id = subscriptionIdOf(object) || (object.object === 'subscription' ? String(object.id || '') : '')
  return id ? retrieveStripeSubscription(id) : null
}

function statusAfterPaidInvoice(subscription: StripeObject): AccessStatus | undefined {
  const status = String(subscription.status || '')
  if (status === 'canceled' || status === 'incomplete_expired') return 'expired'
  if (status === 'unpaid') return 'unpaid'
  if (status === 'past_due') return 'past_due'
  if (['active', 'trialing'].includes(status)) {
    const cancelAt = typeof subscription.cancel_at === 'number' ? subscription.cancel_at : null
    return cancelAt && cancelAt * 1000 > Date.now() && ['active', 'trialing'].includes(status)
      ? 'canceling'
      : status === 'trialing' ? 'trialing' : 'active'
  }
  return undefined
}

function statusAfterFailedInvoice(subscription: StripeObject): AccessStatus {
  const status = String(subscription.status || '')
  if (status === 'canceled' || status === 'incomplete_expired') return 'expired'
  if (status === 'unpaid') return 'unpaid'
  if (status === 'past_due') return 'past_due'
  if (status === 'active' || status === 'trialing') {
    return accessStatusFromStripe(status, typeof subscription.cancel_at === 'number' ? subscription.cancel_at : null)
  }
  return 'locked'
}

async function subscriptionForCheckout(session: StripeObject): Promise<StripeObject | null> {
  if (typeof session.subscription !== 'string') return null
  return retrieveStripeSubscription(session.subscription)
}

async function recordOrphan(object: StripeObject, reason: string) {
  const operator = createOperatorAdminClient()
  const sourceInstance = `orphan-${String(object.id || Date.now())}`
  const { error: settingsError } = await operator.from('operator_client_settings').upsert({
    source_instance: sourceInstance,
    organization_id: UNRESOLVED_ORGANIZATION_ID,
    label: '[PAIEMENT ORPHELIN]',
    is_active: false,
    config_sync_status: 'pending_manual',
    config_sync_error: reason,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'source_instance,organization_id' })
  if (settingsError) throw new Error('Unable to record orphan payment settings')
  const { error: eventError } = await operator.from('operator_client_events').insert({
    source_instance: sourceInstance,
    organization_id: null,
    event_category: 'subscription',
    event_type: 'orphan_payment',
    actor_email: 'stripe@webhook',
    metadata: { reason, stripe_object_id: String(object.id || '') },
  })
  if (eventError) throw new Error('Unable to record orphan payment event')
}

async function claimWebhookEvent(eventId: string, eventType: string): Promise<'claimed' | 'duplicate' | 'busy'> {
  const operator = createOperatorAdminClient()
  const { data: existing, error: lookupError } = await operator.from('webhook_events')
    .select('status, received_at').eq('provider', 'stripe').eq('source_id', eventId).maybeSingle()
  if (lookupError) throw new Error('Unable to inspect Stripe webhook idempotency state')
  if (existing?.status === 'success') return 'duplicate'
  const processingIsFresh = existing?.status === 'processing'
    && new Date(existing.received_at).getTime() > Date.now() - 10 * 60 * 1000
  if (processingIsFresh) return 'busy'
  if (existing) {
    let update = operator.from('webhook_events').update({
      status: 'processing',
      error_msg: null,
      processed_at: null,
      received_at: new Date().toISOString(),
    })
      .eq('provider', 'stripe')
      .eq('source_id', eventId)
      .eq('status', existing.status)
    // A stale processing claim keeps the same status, so compare its observed
    // timestamp too; otherwise simultaneous retries could both take it.
    if (existing.status === 'processing') update = update.eq('received_at', existing.received_at)
    const { data: claimed, error: claimError } = await update.select('source_id')
    if (claimError) throw new Error('Unable to claim Stripe webhook retry')
    return claimed && claimed.length > 0 ? 'claimed' : 'busy'
  }
  const { error: insertError } = await operator.from('webhook_events').insert({
    provider: 'stripe',
    source_id: eventId,
    event_type: eventType,
    status: 'processing',
  })
  if (insertError?.code === '23505') return 'busy'
  if (insertError) throw new Error('Unable to claim Stripe webhook event')
  return 'claimed'
}

async function finishWebhookEvent(eventId: string, status: 'success' | 'failed', error?: string) {
  const { error: finishError } = await createOperatorAdminClient().from('webhook_events').update({
    status,
    error_msg: error?.slice(0, 1000) ?? null,
    processed_at: status === 'success' ? new Date().toISOString() : null,
  }).eq('provider', 'stripe').eq('source_id', eventId)
  if (finishError) throw new Error('Unable to finish Stripe webhook event')
}
const STRIPE_SETUP_EVENTS = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
])

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

function setupEventState(eventType: string): 'unpaid' | 'expired' | 'payment_failed' | 'rejected' {
  if (eventType === 'checkout.session.expired') return 'expired'
  if (eventType === 'checkout.session.async_payment_failed') return 'payment_failed'
  return 'rejected'
}

async function recordSetupEventState(
  operator: ReturnType<typeof createOperatorAdminClient>,
  order: StripeSetupOrder,
  event: { id: string; type: string },
  digest: string,
  state: 'unpaid' | 'expired' | 'payment_failed' | 'rejected',
) {
  const { error } = await operator.rpc('record_stripe_setup_webhook_state', {
    p_order_id: order.id,
    p_checkout_session_id: order.checkout_session_id,
    p_event_id: event.id,
    p_event_type: event.type,
    p_payload_digest: digest,
    p_state: state,
  })
  return error === null
}

async function handleSetupStripeEvent(
  event: { id: string; type: string; data: { object: StripeObject } },
  rawBody: string,
): Promise<NextResponse | null> {
  if (!STRIPE_SETUP_EVENTS.has(event.type)) return null
  const object = event.data.object
  const eventMetadata = metadataOf(object)
  const explicitSetup = eventMetadata.offer_key === 'setup_2500' || Boolean(eventMetadata.setup_order_id)
  if (object.mode === 'subscription' && !explicitSetup) return null
  const orderId = eventMetadata.setup_order_id
    || (typeof object.client_reference_id === 'string' ? object.client_reference_id : '')
  if (!UUID_PATTERN.test(orderId)) return explicitSetup
    ? NextResponse.json({ error: 'Setup order unavailable' }, { status: 500 })
    : null

  const operator = createOperatorAdminClient()
  const { data: rawOrder, error: orderError } = await operator.from('operator_setup_orders')
    .select('id,source_instance,organization_id,account_id,offer_key,price_id,consent_version,status,checkout_session_id,idempotency_key,app_url')
    .eq('id', orderId)
    .maybeSingle()
  if (orderError) return NextResponse.json({ error: 'Setup order unavailable' }, { status: 500 })
  if (!rawOrder) return explicitSetup ? NextResponse.json({ error: 'Setup order unavailable' }, { status: 500 }) : null
  const order = rawOrder as StripeSetupOrder & { app_url: string }
  const credentials = getSetupStripeCredentials(order.app_url)
  const sessionId = typeof object.id === 'string' ? object.id : ''
  if (!credentials || !/^cs_(test|live)_[A-Za-z0-9_]+$/.test(sessionId)) {
    return NextResponse.json({ error: 'Setup payment verification unavailable' }, { status: 500 })
  }
  const session = await retrieveSetupStripeSession(credentials, sessionId)
  if (!session) return NextResponse.json({ error: 'Setup payment verification unavailable' }, { status: 500 })
  const digest = await sha256Hex(rawBody)
  if (order.checkout_session_id !== session.id) {
    return NextResponse.json({ error: 'Setup session does not match reservation' }, { status: 500 })
  }

  const metadata = session.metadata ?? {}
  const bindingMatches = order.source_instance === 'atelier-app'
    && order.offer_key === 'setup_2500'
    && order.consent_version === 'setup_2500_v1'
    && session.mode === 'payment'
    && session.client_reference_id === order.id
    && metadata.setup_order_id === order.id
    && metadata.source_instance === order.source_instance
    && metadata.organization_id === order.organization_id
    && metadata.account_id === order.account_id
    && metadata.offer_key === order.offer_key
    && metadata.consent_version === order.consent_version
    && eventMetadata.setup_order_id === order.id
    && eventMetadata.source_instance === order.source_instance
    && eventMetadata.organization_id === order.organization_id
    && eventMetadata.account_id === order.account_id
    && eventMetadata.offer_key === order.offer_key
    && eventMetadata.consent_version === order.consent_version
  if (!bindingMatches) {
    const recorded = await recordSetupEventState(operator, order, event, digest, setupEventState(event.type))
    return recorded
      ? NextResponse.json({ received: true, setup: 'rejected' })
      : NextResponse.json({ error: 'Setup event conflict' }, { status: 500 })
  }

  if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed'
    || (event.type === 'checkout.session.completed' && session.payment_status !== 'paid')) {
    const state = event.type === 'checkout.session.expired'
      ? 'expired'
      : event.type === 'checkout.session.async_payment_failed'
        ? 'payment_failed'
        : 'unpaid'
    const expectedStatus = state === 'expired' ? 'expired' : 'complete'
    if (session.status !== expectedStatus) return NextResponse.json({ error: 'Setup event state not confirmed' }, { status: 500 })
    const recorded = await recordSetupEventState(operator, order, event, digest, state)
    return recorded
      ? NextResponse.json({ received: true, setup: state })
      : NextResponse.json({ error: 'Setup event conflict' }, { status: 500 })
  }

  if (session.status !== 'complete' || session.payment_status !== 'paid') {
    return NextResponse.json({ error: 'Setup payment not confirmed' }, { status: 500 })
  }
  if (order.status !== 'checkout_pending' && order.status !== 'paid') {
    const recorded = await recordSetupEventState(operator, order, event, digest, 'rejected')
    return recorded
      ? NextResponse.json({ received: true, setup: 'rejected' })
      : NextResponse.json({ error: 'Setup event conflict' }, { status: 500 })
  }
  const proofOrder = order.status === 'paid' ? { ...order, status: 'checkout_pending' } : order
  const proof = validateSetupStripePayment(session, proofOrder, credentials.livemode)
  if (!proof.ok) {
    if (order.status === 'paid') return NextResponse.json({ error: 'Setup payment proof conflict' }, { status: 500 })
    const recorded = await recordSetupEventState(operator, order, event, digest, 'rejected')
    return recorded
      ? NextResponse.json({ received: true, setup: 'rejected' })
      : NextResponse.json({ error: 'Setup event conflict' }, { status: 500 })
  }

  const { data: applied, error: applyError } = await operator.rpc('apply_stripe_setup_payment', {
    p_order_id: order.id,
    p_checkout_session_id: session.id,
    ...proof.payment,
    p_evidence_source: 'stripe_webhook',
    p_evidence_id: event.id,
    p_event_id: event.id,
    p_event_type: event.type,
    p_evidence_digest: digest,
  })
  if (applyError || !['activated', 'duplicate'].includes(String(applied))) {
    return NextResponse.json({ error: 'Setup payment activation failed' }, { status: 500 })
  }
  if (await syncActiveStripeSetupToApp(order.organization_id) !== 'synced') {
    return NextResponse.json({ error: 'Setup entitlement projection pending' }, { status: 500 })
  }
  return NextResponse.json({ received: true, setup: 'active' })
}

async function readBoundedStripeBody(request: Request): Promise<string | null> {
  const maxBytes = 2 * 1024 * 1024
  const declared = request.headers.get('content-length')
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) return null
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

export async function POST(req: NextRequest) {
  if (process.env.OPERATOR_MODE !== 'true') return NextResponse.json({ error: 'Not available' }, { status: 404 })
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim()
  if (!secret) return NextResponse.json({ error: 'Configuration error' }, { status: 500 })
  const rawBody = await readBoundedStripeBody(req)
  if (rawBody === null) return NextResponse.json({ error: 'Request too large' }, { status: 413 })
  if (!await verifyStripeSignature(rawBody, req.headers.get('stripe-signature'), secret)) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  let event: {
    id: string; type: string; created?: number; livemode?: boolean; account?: unknown; data: { object: StripeObject }
  }
  try { event = JSON.parse(rawBody) } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }
  if (!event || typeof event.id !== 'string' || !event.id || typeof event.type !== 'string' || !event.type
    || !event.data?.object || typeof event.data.object !== 'object' || Array.isArray(event.data.object)) {
    return NextResponse.json({ error: 'Invalid event' }, { status: 400 })
  }
  if (isStripeRefundEvent(event.type)) {
    try {
      const refund = await reconcileStripeRefund(event, rawBody)
      return NextResponse.json({ received: true, refund })
    } catch (error) {
      console.error('[stripe/webhook]', event.type, error instanceof Error ? error.message : 'Refund reconciliation failed')
      return NextResponse.json({ error: 'Refund reconciliation pending' }, { status: 500 })
    }
  }
  // The refund lifecycle is keyed by Refund ID, not by a Charge event or deprecated update alias.
  if (event.type === 'charge.refunded' || event.type === 'charge.refund.updated') {
    return NextResponse.json({ received: true })
  }
  // Checkout also issues an invoice. Only the verified session grants setup access;
  // its invoice is neither a subscription renewal nor an orphan payment.
  if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
    const invoice = event.data.object
    const metadata = metadataOf(invoice)
    if (invoice.object === 'invoice' && !subscriptionIdOf(invoice)
      && metadata.offer_key === STRIPE_SETUP_OFFER_KEY && UUID_PATTERN.test(metadata.setup_order_id)) {
      return NextResponse.json({ received: true })
    }
  }
  try {
    const setupResponse = await handleSetupStripeEvent(event, rawBody)
    if (setupResponse) return setupResponse
  } catch {
    return NextResponse.json({ error: 'Setup payment verification unavailable' }, { status: 500 })
  }
  // Le compte est partagé. Seul un abonnement ou une commande clé en main
  // vérifiée ci-dessus doit entrer dans le journal opérateur.
  if (STRIPE_SETUP_EVENTS.has(event.type) && event.data.object.mode === 'payment') {
    return NextResponse.json({ received: true })
  }
  const webhookClaim = await claimWebhookEvent(event.id, event.type)
  if (webhookClaim === 'busy') return NextResponse.json({ error: 'Event processing' }, { status: 503 })
  if (webhookClaim === 'duplicate') {
    if (WATCHED_STRIPE_EVENTS[event.type] === true) {
      try {
        const tenant = await resolveTenant(event.data.object)
        if (tenant) {
          const { data: subscription, error } = await createOperatorAdminClient()
            .from('operator_client_subscriptions')
            .select('billing_model')
            .eq('source_instance', tenant.sourceInstance)
            .eq('organization_id', tenant.organizationId)
            .maybeSingle()
          if (error) throw new Error('Unable to inspect subscription billing before acknowledging duplicate Stripe event')
          if (subscription?.billing_model === 'setup') throw new Error(SETUP_BILLING_WEBHOOK_ERROR)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Internal error'
        console.error('[stripe/webhook]', event.type, message)
        await finishWebhookEvent(event.id, 'failed', message)
        return NextResponse.json(
          { error: message === SETUP_BILLING_WEBHOOK_ERROR ? 'Manual setup billing requires operator review' : 'Internal error' },
          { status: 500 },
        )
      }
    }
    return NextResponse.json({ received: true, duplicate: true })
  }

  try {
    const object = event.data.object
    if (WATCHED_STRIPE_EVENTS[event.type] === true) {
      const subscriptionId = subscriptionIdOf(object) || (object.object === 'subscription' ? String(object.id || '') : '')
      const applyEvent = async () => {
        const tenant = await resolveTenant(object)
        if (!tenant) {
          await recordOrphan(object, `Tenant introuvable pour ${event.type}`)
          return
        }
        const subscription = event.type === 'checkout.session.completed'
          ? await subscriptionForCheckout(object)
          : await subscriptionForObject(object)
        if (!subscription) throw new Error(`Abonnement Stripe introuvable pour ${event.type}`)
        if (event.type === 'checkout.session.completed' && metadataOf(subscription).atelier_terms === ATELIER_TERMS_VERSION) {
          const checkoutMetadata = metadataOf(object)
          const billingMetadata = metadataOf(subscription)
          const tier = checkoutMetadata.tier
          if (!isSellableTier(tier) || object.mode !== 'subscription' || object.client_reference_id !== tenant.organizationId
            || object.currency !== 'eur' || object.amount_total !== ATELIER_PRICING[tier].amountEur * 100
            || checkoutMetadata.atelier_terms !== ATELIER_TERMS_VERSION || checkoutMetadata.account_id !== billingMetadata.account_id
            || billingMetadata.source_instance !== tenant.sourceInstance || billingMetadata.organization_id !== tenant.organizationId) {
            throw new Error('Stripe Checkout session does not match the recorded subscription')
          }
          if (object.payment_status !== 'paid') return
        }

        const eventCreatedAt = event.created
        if (typeof eventCreatedAt !== 'number' || !Number.isSafeInteger(eventCreatedAt) || eventCreatedAt < 0) {
          throw new Error('Stripe event timestamp is missing or invalid')
        }
        const eventIdentity = { eventId: event.id, eventCreatedAt }
        if (event.type === 'invoice.payment_failed') {
          await applySubscriptionState({
            tenant,
            subscription,
            forcedStatus: statusAfterFailedInvoice(subscription),
            eventType: 'payment_failed',
            ...eventIdentity,
          })
        } else if (event.type === 'invoice.paid') {
          await applySubscriptionState({
            tenant,
            subscription,
            forcedStatus: statusAfterPaidInvoice(subscription),
            eventType: 'payment_succeeded',
            billingReason: typeof object.billing_reason === 'string' ? object.billing_reason : null,
            ...eventIdentity,
          })
        } else if (event.type === 'customer.subscription.deleted') {
          await applySubscriptionState({
            tenant,
            subscription,
            forcedStatus: 'expired',
            eventType: 'subscription_cancelled',
            ...eventIdentity,
          })
        } else if (event.type === 'checkout.session.completed') {
          await applySubscriptionState({ tenant, subscription, eventType: 'checkout_completed', ...eventIdentity })
        } else {
          await applySubscriptionState({ tenant, subscription, eventType: 'subscription_updated', ...eventIdentity })
        }
      }
      if (subscriptionId) await serializeSubscription(subscriptionId, applyEvent)
      else await applyEvent()
    }
    await finishWebhookEvent(event.id, 'success')
    return NextResponse.json({ received: true })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Internal error'
    console.error('[stripe/webhook]', event.type, message)
    await finishWebhookEvent(event.id, 'failed', message)
    const manualSetupReview = message === SETUP_BILLING_WEBHOOK_ERROR
    return NextResponse.json(
      { error: manualSetupReview ? 'Manual setup billing requires operator review' : 'Internal error' },
      { status: 500 },
    )
  }
}
