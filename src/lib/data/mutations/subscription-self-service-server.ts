import 'server-only'

import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { getCurrentMembershipContext } from '@/lib/data/queries/membership'
import { getOperatorSigningSecret, signOperatorRequest, OPERATOR_TIMESTAMP_HEADER } from '@/lib/operator'
import {
  entitlementFromDb,
  isSellableTier,
  type EntitlementSyncPayload,
  type SellableTier,
} from '@/lib/subscription-access'
import { isSelfServiceMode } from '@/lib/data/queries/subscription-access'
import { z } from 'zod'
import { ATELIER_TERMS_VERSION, checkoutReturnPath, elementsSession, stripeSessionId, type CheckoutStart } from '@/lib/stripe-elements'
import { checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { headers } from 'next/headers'

type OperatorError = { error: string; reason?: string }

function operatorConfig(): { baseUrl: string; secret: string; sourceInstance: string } | null {
  const ingestUrl = process.env.OPERATOR_INGEST_URL?.trim()
  const sourceInstance = process.env.OPERATOR_SOURCE_INSTANCE?.trim()
  const secret = sourceInstance ? getOperatorSigningSecret(sourceInstance) : null
  if (!ingestUrl || !secret || !sourceInstance) return null
  return { baseUrl: new URL(ingestUrl).origin, secret, sourceInstance }
}

async function postOperator<T>(path: string, payload: Record<string, unknown>): Promise<T | OperatorError> {
  const config = operatorConfig()
  if (!config) return { error: 'Configuration opérateur manquante' }
  const body = JSON.stringify({ source_instance: config.sourceInstance, ...payload })
  const { signature, timestamp } = signOperatorRequest(body, config.secret)
  try {
    const response = await fetch(`${config.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-operator-signature': signature, [OPERATOR_TIMESTAMP_HEADER]: timestamp },
      body,
      cache: 'no-store',
    })
    const data = await response.json().catch(() => ({})) as T & OperatorError
    if (!response.ok) return {
      error: data.error || `Erreur ${response.status}`,
      ...(typeof data.reason === 'string' ? { reason: data.reason } : {}),
    }
    return data
  } catch (error) {
    console.error(`[postOperator ${path}]`, error)
    return { error: 'Le service d’activation est momentanément indisponible' }
  }
}

async function requireOwnerContext() {
  const supabase = await createClient()
  const [{ data: { user } }, membership] = await Promise.all([
    supabase.auth.getUser(),
    getCurrentMembershipContext(),
  ])
  if (!user || !membership?.organizationId) return { ok: false as const, error: 'Session introuvable' }
  if (membership.roleSlug !== 'owner') return { ok: false as const, error: 'Action réservée au dirigeant du compte' }
  return { ok: true as const, supabase, user, organizationId: membership.organizationId }
}

export async function ensureLockedEntitlement(
  organizationId: string,
  preferredTier: SellableTier,
): Promise<{ error?: string }> {
  if (!isSelfServiceMode()) return {}
  const admin = createAdminClient()
  const { error } = await admin.from('organization_entitlements').upsert({
    organization_id: organizationId,
    billing_model: 'subscription',
    access_status: 'locked',
    effective_tier: 'setup_only',
    preferred_tier: preferredTier,
    trial_started_at: null,
    trial_ends_at: null,
    access_ends_at: null,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'organization_id', ignoreDuplicates: true })
  return error ? { error: error.message } : {}
}

export async function registerPendingSelfServiceSignup(input: {
  userId: string
  organizationId?: string | null
  email: string
  fullName?: string | null
  preferredTier?: SellableTier
  signupSource?: string | null
}): Promise<{ ok: true } | OperatorError> {
  if (!isSelfServiceMode()) return { ok: true }
  const admin = createAdminClient()
  let organizationId = input.organizationId ?? null
  if (!organizationId) {
    const { data: membership, error } = await admin.from('memberships')
      .select('organization_id')
      .eq('user_id', input.userId)
      .eq('is_active', true)
      .limit(1)
      .maybeSingle()
    if (error || !membership?.organization_id) return { error: error?.message ?? 'Organisation introuvable' }
    organizationId = membership.organization_id
  }

  return postOperator<{ ok: true }>('/api/operator/self-service/signup', {
    organization_id: organizationId,
    app_url: process.env.NEXT_PUBLIC_APP_URL,
    contact_email: input.email,
    full_name: input.fullName ?? null,
    preferred_tier: input.preferredTier ?? 'pro',
    signup_source: input.signupSource ?? 'direct',
  })
}

export async function registerSelfServiceOrganization(): Promise<{ ok: true } | OperatorError> {
  if (!isSelfServiceMode()) return { ok: true }
  const context = await requireOwnerContext()
  if (!context.ok) return { error: context.error }
  if (!context.user.email || !context.user.email_confirmed_at) return { error: 'Ton adresse email doit être vérifiée' }

  const admin = createAdminClient()
  const [{ data: organization }, { data: entitlement }] = await Promise.all([
    admin.from('organizations').select('name, siret').eq('id', context.organizationId).single(),
    admin.from('organization_entitlements').select('preferred_tier').eq('organization_id', context.organizationId).maybeSingle(),
  ])
  if (!organization?.siret) return { error: 'Le SIRET est obligatoire' }
  const preferredTier = isSellableTier(entitlement?.preferred_tier)
    ? entitlement.preferred_tier
    : isSellableTier(context.user.user_metadata?.pending_trial_tier)
      ? context.user.user_metadata.pending_trial_tier
      : 'pro'
  const result = await postOperator<{ ok: true }>('/api/operator/self-service/register', {
    organization_id: context.organizationId,
    app_url: process.env.NEXT_PUBLIC_APP_URL,
    company_name: organization.name,
    contact_email: context.user.email,
    siret: organization.siret,
    preferred_tier: preferredTier,
    signup_source: context.user.user_metadata?.signup_source ?? 'direct',
  })
  return 'error' in result ? result : { ok: true }
}

export async function activateTrialForCurrentOrganization(): Promise<{ ok: true } | OperatorError> {
  if (!isSelfServiceMode()) return { error: 'Essai indisponible sur cette instance' }
  const context = await requireOwnerContext()
  if (!context.ok) return { error: context.error }
  if (!context.user.email || !context.user.email_confirmed_at) {
    return { error: 'Ton adresse email doit être vérifiée' }
  }

  const admin = createAdminClient()
  const [{ data: organization }, { data: entitlementRow }] = await Promise.all([
    admin.from('organizations').select('name, email, siret').eq('id', context.organizationId).single(),
    admin.from('organization_entitlements').select('preferred_tier').eq('organization_id', context.organizationId).maybeSingle(),
  ])
  const preferredTier = isSellableTier(entitlementRow?.preferred_tier)
    ? entitlementRow.preferred_tier
    : isSellableTier(context.user.user_metadata?.pending_trial_tier)
      ? context.user.user_metadata.pending_trial_tier
      : 'pro'
  if (!organization?.siret) return { error: 'Le SIRET est obligatoire pour démarrer l’essai' }

  type TrialResponse = {
    entitlement: EntitlementSyncPayload
    modules: Record<string, boolean>
    quota_config: Record<string, number>
  }
  const result = await postOperator<TrialResponse>('/api/operator/self-service/trial', {
    organization_id: context.organizationId,
    app_url: process.env.NEXT_PUBLIC_APP_URL,
    company_name: organization.name,
    contact_email: context.user.email,
    siret: organization.siret,
    preferred_tier: preferredTier,
    signup_source: context.user.user_metadata?.signup_source ?? 'direct',
  })
  if ('error' in result) return result

  const { data, error } = await admin.rpc('apply_operator_config', {
    p_organization_id: context.organizationId,
    p_modules: result.modules,
    p_quota_config: result.quota_config,
    p_overflow_mode: 'block',
    p_ai_billing_mode: 'orsayn_shared',
    p_einvoicing_config: null,
    p_entitlement: result.entitlement,
  })
  if (error || data !== 'applied') {
    if (error?.code === 'PT409') {
      return { error: 'Une configuration d’accès plus récente empêche la synchronisation de l’essai' }
    }
    console.error('[activateTrial.local-sync]', { code: error?.code ?? 'unexpected-result' })
    return { error: 'L’essai est créé, mais la synchronisation locale doit être relancée' }
  }
  return { ok: true }
}

export async function createSelfServiceCheckout(tier: SellableTier, terms: string): Promise<CheckoutStart> {
  if (!isSelfServiceMode() || !isSellableTier(tier) || terms !== ATELIER_TERMS_VERSION) {
    return { error: 'Cette formule est indisponible ou les conditions n’ont pas été acceptées.' }
  }
  const context = await requireOwnerContext()
  if (!context.ok) return { error: context.error }
  if (!context.user.email_confirmed_at) return { error: 'Confirmez votre adresse email avant de régler.' }
  const clientIp = getClientIp(await headers())
  const [byAccount, byIp] = await Promise.all([
    checkRateLimit({ scope: 'auth:subscription-checkout-account', identifier: context.user.id, limit: 12, windowSeconds: 900 }),
    checkRateLimit({ scope: 'auth:subscription-checkout-ip', identifier: clientIp, limit: 36, windowSeconds: 3600 }),
  ])
  if (!byAccount.allowed || !byIp.allowed) return { error: 'Patientez quelques minutes avant de réessayer.' }
  const registration = await registerSelfServiceOrganization()
  if ('error' in registration) return registration
  const response = await postOperator<{ checkout?: unknown; next?: unknown }>('/api/stripe/checkout-session', {
    organization_id: context.organizationId, account_id: context.user.id, tier, terms,
  })
  if ('error' in response) return { error: 'Impossible d’ouvrir le paiement. Réessayez sans effectuer un second règlement.' }
  const checkout = elementsSession.safeParse(response.checkout)
  if (checkout.success) return { checkout: checkout.data }
  if (typeof response.next === 'string') {
    const id = stripeSessionId.safeParse(response.next.split('session_id=')[1])
    if (id.success && response.next === checkoutReturnPath('subscription', id.data)) return { next: response.next }
  }
  return { error: 'Le paiement sécurisé n’est pas disponible pour le moment.' }
}

const checkoutState = z.object({
  state: z.enum(['paid', 'pending', 'expired', 'incomplete', 'unknown']),
  tier: z.enum(['pro', 'expert']).optional(),
})

export async function readSelfServiceCheckout(sessionId: unknown) {
  const id = stripeSessionId.safeParse(sessionId)
  if (!isSelfServiceMode() || !id.success) return { state: 'unknown' } as const
  const context = await requireOwnerContext()
  if (!context.ok || !context.user.email_confirmed_at) return { state: 'unknown' } as const
  const rate = await checkRateLimit({ scope: 'auth:subscription-checkout-status', identifier: context.user.id, limit: 24, windowSeconds: 300 })
  if (!rate.allowed) return { state: 'unavailable' } as const
  const response = await postOperator<unknown>('/api/stripe/checkout-session', {
    organization_id: context.organizationId, account_id: context.user.id, session_id: id.data,
  })
  const parsed = checkoutState.safeParse(response)
  return parsed.success ? parsed.data : { state: 'unavailable' as const }
}

export async function requestSelfServiceCancellationForOwner(reason: string): Promise<{ ok: true; cancel_at: string } | OperatorError> {
  if (!isSelfServiceMode()) return { error: 'Résiliation indisponible sur cette instance' }
  const context = await requireOwnerContext()
  if (!context.ok) return { error: context.error }
  return postOperator<{ ok: true; cancel_at: string }>('/api/stripe/cancel-subscription', {
    organization_id: context.organizationId,
    reason: reason.trim().slice(0, 500),
  })
}

export async function readLocalEntitlementForCurrentOrganization() {
  const context = await requireOwnerContext()
  if (!context.ok) return null
  const { data } = await createAdminClient()
    .from('organization_entitlements')
    .select('*')
    .eq('organization_id', context.organizationId)
    .maybeSingle()
  return data ? entitlementFromDb(data as Record<string, unknown>) : null
}
