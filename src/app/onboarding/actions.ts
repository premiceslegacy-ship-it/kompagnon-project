'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { cookies } from 'next/headers'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCurrentOrganizationId } from '@/lib/data/queries/clients'
import {
  getBusinessActivityById,
  normalizeSecondaryActivityIds,
  resolveBusinessSelection,
  type BusinessActivityId,
} from '@/lib/catalog-context'
import { seedStarterPresetsIfNeeded } from '@/lib/data/mutations/catalog-seed'
import { getEligibleVerticalPack } from '@/lib/vertical-packs'
import {
  normalizeBic,
  normalizeCommercialCourt,
  normalizeEmail,
  normalizeFrenchIban,
  normalizeFrenchVatNumber,
  normalizePostalCode,
  normalizeSiret,
} from '@/lib/validations/organization'
import { LEGAL_VAT_RATES } from '@/lib/utils'
import { getOrganizationEntitlementAdmin, isSelfServiceMode } from '@/lib/data/queries/subscription-access'
import { hasActiveAccess, isSellableTier } from '@/lib/subscription-access'
import { subscriptionCheckoutPath } from '@/lib/pricing'
import { trackServerEvent } from '@/lib/analytics-server'
import {
  activateTrialForCurrentOrganization,
  ensureLockedEntitlement,
  registerSelfServiceOrganization,
} from '@/lib/data/mutations/subscription-self-service-server'

import { createQuoteFromAIResult } from '@/lib/data/mutations/quotes'
import { AIQuoteDraftMaxBytes, AIQuoteDraftSchema, CreateQuoteSchema, type AIQuoteDraftInput } from '@/lib/validations/quotes'

const ONBOARDED_COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: 'strict' as const,
  maxAge: 60 * 60 * 24 * 365,
  path: '/',
}

async function setOnboardedCookie(userId: string) {
  const cookieStore = await cookies()
  cookieStore.set('atelier_onboarded', userId, ONBOARDED_COOKIE_OPTIONS)
}

/** Génère un slug URL-safe unique depuis un nom d'entreprise. */
function buildSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) +
    '-' +
    Date.now().toString(36)
  )
}

function buildOrganizationCatalogDefaults(activityId: BusinessActivityId) {
  const { activity, profileConfig: config } = resolveBusinessSelection({ activityId })
  const eligiblePack = getEligibleVerticalPack(activityId)
  return {
    business_activity_id: activity.id,
    business_profile: config.businessProfile,
    label_set: config.labelSet,
    unit_set: config.unitSet,
    default_categories: config.defaultCategories,
    starter_presets: config.starterPresets,
    business_vertical_pack: eligiblePack?.id ?? null,
  }
}

function formString(formData: FormData, key: string): string {
  const value = formData.get(key)
  return typeof value === 'string' ? value.trim() : ''
}


function buildOrganizationUpdateFromForm(formData: FormData) {
  const companyName = formString(formData, 'company_name')
  const activityId = formString(formData, 'business_activity')
  const activity = getBusinessActivityById(activityId)
  if (!activity) return { error: 'missing_fields' as const }
  const selection = resolveBusinessSelection({
    activityId: activity.id,
    businessProfile: formString(formData, 'business_profile') || null,
    sector: formString(formData, 'sector') || null,
  })
  const secondaryActivityIdsRaw = formString(formData, 'secondary_activity_ids')
  let secondaryActivityIds: BusinessActivityId[] = []
  try {
    const parsed = JSON.parse(secondaryActivityIdsRaw || '[]')
    secondaryActivityIds = normalizeSecondaryActivityIds(parsed, selection.activity.id)
  } catch { /* ignore */ }
  const siret = normalizeSiret(formString(formData, 'siret'))
  const vatNumber = normalizeFrenchVatNumber(formString(formData, 'vat_number'))
  const email = normalizeEmail(formString(formData, 'email'))
  const postalCode = normalizePostalCode(formString(formData, 'postal_code'))
  const iban = normalizeFrenchIban(formString(formData, 'iban'))
  const bic = normalizeBic(formString(formData, 'bic'))
  const paymentTermsDays = Number(formString(formData, 'payment_terms_days') || 30)
  const latePenaltyRate = Number(formString(formData, 'late_penalty_rate') || 3)
  const isVatSubject = formString(formData, 'is_vat_subject') !== 'false'
  const defaultVatRate = Number(formString(formData, 'default_vat_rate') || (isVatSubject ? 20 : 0))

  if (!companyName || !email.value) return { error: 'missing_fields' as const }
  if (isSelfServiceMode() && !siret.value) return { error: 'siret_required' as const }
  if (
    siret.error ||
    vatNumber.error ||
    email.error ||
    postalCode.error ||
    iban.error ||
    bic.error ||
    !Number.isFinite(paymentTermsDays) ||
    paymentTermsDays < 0 ||
    paymentTermsDays > 90 ||
    !Number.isFinite(latePenaltyRate) ||
    latePenaltyRate < 0 ||
    latePenaltyRate > 100 ||
    !LEGAL_VAT_RATES.includes(defaultVatRate as typeof LEGAL_VAT_RATES[number])
  ) {
    return { error: 'invalid_org_details' as const }
  }

  return {
    selection,
    update: {
      name: companyName,
      slug: buildSlug(companyName),
      sector: selection.sectorLabel,
      secondary_activity_ids: secondaryActivityIds,
      siret: siret.value,
      siren: siret.siren,
      vat_number: vatNumber.value,
      email: email.value,
      phone: formString(formData, 'phone') || null,
      address_line1: formString(formData, 'address_line1') || null,
      city: formString(formData, 'city') || null,
      postal_code: postalCode.value,
      logo_url: formString(formData, 'logo_url') || null,
      forme_juridique: formString(formData, 'forme_juridique') || null,
      capital_social: formString(formData, 'capital_social') || null,
      rcs: formString(formData, 'rcs') || null,
      rcs_ville: formString(formData, 'rcs_ville') || null,
      iban: iban.value,
      bic: bic.value,
      bank_name: formString(formData, 'bank_name') || null,
      payment_terms_days: paymentTermsDays,
      late_penalty_rate: latePenaltyRate,
      court_competent: normalizeCommercialCourt(formString(formData, 'court_competent')),
      is_vat_subject: isVatSubject,
      default_vat_rate: isVatSubject ? defaultVatRate : 0,
      ...buildOrganizationCatalogDefaults(selection.activity.id),
    },
  }
}

/** L'arrivée sur l'accueil après l'inscription montre la carte « atelier prêt ». */
function withWelcome(destination: string) {
  return destination === '/dashboard' ? '/dashboard?welcome=pret' : destination
}

async function finalizeSelfServiceAccess(user: { user_metadata?: Record<string, any> }, organizationId: string) {
  if (!isSelfServiceMode()) return { destination: '/dashboard' }
  const preferredTier = isSellableTier(user.user_metadata?.pending_trial_tier)
    ? user.user_metadata.pending_trial_tier
    : 'pro'
  const locked = await ensureLockedEntitlement(organizationId, preferredTier)
  if (locked.error) {
    console.error('[onboarding.locked-entitlement]', locked.error)
    return { destination: '/activation?error=trial_activation_failed' }
  }
  const registration = await registerSelfServiceOrganization()
  if ('error' in registration) {
    // L'entitlement local reste autoritaire et le hall permet de relancer
    // l'activation. Une indisponibilité ponctuelle du cockpit ne doit pas faire
    // perdre les données d'onboarding déjà validées.
    console.error('[onboarding.self-service-registration]', registration.error)
  }
  const entitlement = await getOrganizationEntitlementAdmin(organizationId)
  if (entitlement?.billingModel === 'setup') {
    return { destination: hasActiveAccess(entitlement) ? '/dashboard' : '/activation' }
  }
  if (user.user_metadata?.pending_trial_intent !== 'trial') {
    return { destination: preferredTier === 'expert' ? subscriptionCheckoutPath('expert') : '/activation' }
  }
  const trial = await activateTrialForCurrentOrganization()
  if ('error' in trial) {
    console.error('[onboarding.trial-activation]', trial.error)
    const errorCode = trial.error === 'trial_already_used'
      ? trial.reason === 'siret' ? 'trial_siret_already_used' : 'trial_email_already_used'
      : 'trial_activation_failed'
    return { destination: `/activation?error=${errorCode}` }
  }
  return { destination: '/dashboard' }
}



/** Termine l’inscription sans invitation puis crée le devis conservé si l’accès est actif. */
export async function skipInvites(formData: FormData) {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) redirect('/login')

  const requestedDestination = formString(formData, 'onboarding_destination')
  let keptQuote: AIQuoteDraftInput | null = null
  let idempotencyKey: string | null = null
  if (requestedDestination === 'first-quote') {
    const rawQuote = formString(formData, 'kept_quote_json')
    const rawIdempotencyKey = formString(formData, 'kept_quote_idempotency_key')
    if (
      !rawQuote
      || new TextEncoder().encode(rawQuote).byteLength > AIQuoteDraftMaxBytes
      || !CreateQuoteSchema.shape.id.safeParse(rawIdempotencyKey).success
    ) {
      redirect('/onboarding?error=kept_quote_invalid')
    }

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(rawQuote)
    } catch {
      redirect('/onboarding?error=kept_quote_invalid')
    }
    const parsedQuote = AIQuoteDraftSchema.safeParse(parsedJson)
    if (!parsedQuote.success) redirect('/onboarding?error=kept_quote_invalid')
    keptQuote = parsedQuote.data
    idempotencyKey = rawIdempotencyKey
  }

  const orgForm = buildOrganizationUpdateFromForm(formData)
  if ('error' in orgForm) redirect(`/onboarding?error=${orgForm.error}`)

  const organizationId = await getCurrentOrganizationId()
  if (!organizationId) redirect('/onboarding?error=org_not_found')

  const { error: orgError } = await supabase
    .from('organizations')
    .update(orgForm.update)
    .eq('id', organizationId)

  if (orgError) {
    console.error('[skipInvites] org update error:', orgError.message)
    redirect('/onboarding?error=org_update_failed')
  }

  const skipAdmin = createAdminClient()
  const eligiblePack = getEligibleVerticalPack(orgForm.selection.activity.id)
  await seedStarterPresetsIfNeeded({
    admin: skipAdmin,
    organizationId,
    createdBy: user.id,
    starterPresets: [...orgForm.selection.profileConfig.starterPresets, ...(eligiblePack?.starterPresets ?? [])],
  })

  await supabase
    .from('profiles')
    .update({ onboarding_done: true })
    .eq('id', user.id)

  await setOnboardedCookie(user.id)
  revalidatePath('/', 'layout')
  await trackServerEvent(user.id, 'onboarding_completed', {
    organization_id: organizationId,
    flow: 'quick_create_company',
    invited_teammates: 0,
  })
  const access = await finalizeSelfServiceAccess(user, organizationId)
  if (requestedDestination === 'manual-quote' && access.destination === '/dashboard') {
    redirect('/finances/quote-editor')
  }
  if (requestedDestination === 'first-quote' && access.destination === '/dashboard' && keptQuote && idempotencyKey) {
    const created = await createQuoteFromAIResult(keptQuote, { idempotencyKey })
    if (created.error || !created.quoteId) {
      console.error('[skipInvites] kept quote creation failed')
      redirect('/dashboard?quote_creation=failed')
    }
    redirect(`/finances/quote-editor?id=${encodeURIComponent(created.quoteId)}&source=onboarding`)
  }
  redirect(withWelcome(access.destination))
}

/**
 * Permet à un salarié de rejoindre une organisation via son code d'invitation.
 * 1. Trouve l'org cible par join_code (admin client, bypass RLS).
 * 2. Réaffecte le membership orphelin (auto-créé au signup) vers l'org cible.
 * 3. Supprime l'org orpheline.
 * 4. Enregistre le poste et marque onboarding_done = true.
 */
export async function joinViaCode(formData: FormData) {
  const supabase = await createClient()
  const admin = createAdminClient()

  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) redirect('/login')

  const rawCode = formString(formData, 'join_code').toUpperCase()
  const jobTitle = formString(formData, 'job_title') || null

  if (!rawCode) redirect('/onboarding?error=invalid_code')

  // Trouver l'org cible par join_code
  const { data: targetOrg, error: orgLookupError } = await admin
    .from('organizations')
    .select('id')
    .eq('join_code', rawCode)
    .single()

  if (orgLookupError || !targetOrg) redirect('/onboarding?error=invalid_code')

  // Trouver le rôle Collaborateur dans l'org cible
  const { data: collabRole } = await admin
    .from('roles')
    .select('id')
    .eq('organization_id', targetOrg.id)
    .eq('slug', 'collaborateur')
    .single()

  if (!collabRole) redirect('/onboarding?error=join_failed')

  // Récupérer l'org orpheline (auto-créée au signup)
  const orphanOrgId = await getCurrentOrganizationId()

  // Réaffecter le membership existant vers l'org cible
  const { error: membershipError } = await admin
    .from('memberships')
    .update({
      organization_id: targetOrg.id,
      role_id: collabRole.id,
      accepted_at: new Date().toISOString(),
    })
    .eq('user_id', user.id)
    .eq('is_active', true)

  if (membershipError) {
    console.error('[joinViaCode] membership update error:', membershipError.message)
    redirect('/onboarding?error=join_failed')
  }

  // Supprimer l'org orpheline si différente de l'org cible
  if (orphanOrgId && orphanOrgId !== targetOrg.id) {
    await admin.from('organizations').delete().eq('id', orphanOrgId)
  }

  // Sauvegarder le poste + marquer onboarding terminé
  await supabase
    .from('profiles')
    .update({ job_title: jobTitle, onboarding_done: true })
    .eq('id', user.id)

  await setOnboardedCookie(user.id)
  revalidatePath('/', 'layout')
  await trackServerEvent(user.id, 'onboarding_completed', {
    organization_id: targetOrg.id,
    flow: 'join_company',
  })
  redirect('/dashboard')
}
