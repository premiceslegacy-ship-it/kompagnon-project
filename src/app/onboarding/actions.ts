'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { cookies } from 'next/headers'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCurrentOrganizationId } from '@/lib/data/queries/clients'
import { sendEmail } from '@/lib/email'
import { buildInviteEmail } from '@/lib/email/templates'
import { authUserExistsByEmail, buildInvitationCallbackUrl } from '@/lib/auth/invitation-link'
import { canAssignRoleToCurrentUser } from '@/lib/data/queries/roles'
import {
  normalizeSecondaryActivityIds,
  resolveBusinessSelection,
  type BusinessActivityId,
  type BusinessProfileConfig,
} from '@/lib/catalog-context'
import { seedStarterPresetsIfNeeded, seedStarterClausesIfNeeded } from '@/lib/data/mutations/catalog-seed'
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
import { trackServerEvent } from '@/lib/analytics-server'
import {
  activateTrialForCurrentOrganization,
  ensureLockedEntitlement,
  registerSelfServiceOrganization,
} from '@/lib/data/mutations/subscription-self-service-server'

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
  return ((formData.get(key) as string | null) ?? '').trim()
}

// N'active rien : sert juste à retenir si le client a exprimé le souhait d'activer
// la facturation électronique dès que possible, pour lui en afficher le rappel dans
// ses réglages. La vraie connexion Super PDP se fait uniquement depuis /settings — le
// callback OAuth externe n'a pas de retour possible vers l'onboarding.
async function saveEinvoicingOnboardingIntent(admin: ReturnType<typeof createAdminClient>, organizationId: string, formData: FormData) {
  const intent = formString(formData, 'einvoicing_intent')
  if (intent !== 'activate' && intent !== 'later') return
  const { error } = await admin
    .from('organization_einvoicing_config')
    .upsert({ organization_id: organizationId, onboarding_intent: intent }, { onConflict: 'organization_id' })
  if (error) console.error('[saveEinvoicingOnboardingIntent]', error)
}

function buildOrganizationUpdateFromForm(formData: FormData) {
  const companyName = formString(formData, 'company_name')
  const selection = resolveBusinessSelection({
    activityId: (formData.get('business_activity') as string | null) ?? null,
    businessProfile: (formData.get('business_profile') as string | null) ?? null,
    sector: (formData.get('sector') as string | null) ?? null,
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
    return { destination: '/activation' }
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


/**
 * Finalise l'onboarding :
 * 1. Met à jour l'organisation créée auto lors du signup (trigger SQL).
 * 2. Envoie les invitations email (optionnel).
 * 3. Marque profiles.onboarding_done = true.
 * Redirige vers /dashboard en cas de succès.
 */
export async function completeOnboarding(formData: FormData) {
  const supabase = await createClient()

  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) redirect('/login')

  const orgForm = buildOrganizationUpdateFromForm(formData)
  if ('error' in orgForm) redirect(`/onboarding?error=${orgForm.error}`)

  // L'organisation est créée automatiquement par le trigger on_auth_user_created_init_org
  const organizationId = await getCurrentOrganizationId()
  if (!organizationId) redirect('/onboarding?error=org_not_found')

  // Mettre à jour l'organisation avec les infos saisies
  const { error: orgError } = await supabase
    .from('organizations')
    .update(orgForm.update)
    .eq('id', organizationId)

  if (orgError) {
    console.error('[completeOnboarding] org update error:', orgError?.message)
    redirect('/onboarding?error=org_update_failed')
  }

  // Traiter les invitations (champs invite_email_0, invite_role_0, invite_email_1, …)
  const admin = createAdminClient()
  await saveEinvoicingOnboardingIntent(admin, organizationId, formData)
  const eligiblePack = getEligibleVerticalPack(orgForm.selection.activity.id)
  await seedStarterPresetsIfNeeded({
    admin,
    organizationId,
    createdBy: user.id,
    starterPresets: [...orgForm.selection.profileConfig.starterPresets, ...(eligiblePack?.starterPresets ?? [])],
  })
  await seedStarterClausesIfNeeded({
    admin,
    organizationId,
    starterClauses: [...(orgForm.selection.profileConfig.starterClauses ?? []), ...(eligiblePack?.starterClauses ?? [])],
  })
  const inviteErrors: string[] = []

  // Récupérer le profil de l'invitant et les infos org pour les emails
  const [{ data: profile }, { data: org }] = await Promise.all([
    supabase.from('profiles').select('full_name').eq('id', user.id).single(),
    admin.from('organizations').select('name, email_from_address, logo_url').eq('id', organizationId!).single(),
  ])

  let i = 0
  while (true) {
    const email = (formData.get(`invite_email_${i}`) as string | null)?.trim()
    const roleId = (formData.get(`invite_role_${i}`) as string | null)?.trim()
    if (!email) break

    const normalizedEmail = email.toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || !roleId) {
      inviteErrors.push(email)
      i++
      continue
    }
    if (!(await canAssignRoleToCurrentUser(organizationId, roleId))) {
      inviteErrors.push(email)
      i++
      continue
    }

    let userExists: boolean
    try {
      userExists = await authUserExistsByEmail(admin, normalizedEmail)
    } catch (error) {
      console.error('[completeOnboarding] user lookup failed:', error)
      inviteErrors.push(email)
      i++
      continue
    }

    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
    const { data: invitation, error: inviteInsertError } = await supabase
      .from('invitations')
      .insert({
        organization_id: organizationId,
        invited_by: user.id,
        email: normalizedEmail,
        role_id: roleId,
        password_setup_required: !userExists,
        expires_at: expiresAt,
      })
      .select('id')
      .single()

    if (inviteInsertError || !invitation) {
      console.error('[completeOnboarding] invite insert error:', inviteInsertError?.message)
      inviteErrors.push(email)
      i++
      continue
    }

    const verificationType = userExists ? 'magiclink' : 'invite'
    const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
      type: verificationType,
      email: normalizedEmail,
    })

    if (linkError || !linkData?.properties?.hashed_token) {
      console.error('[completeOnboarding] generateLink error:', linkError?.message)
      await admin.from('invitations').delete().eq('id', invitation.id).eq('organization_id', organizationId)
      inviteErrors.push(email)
      i++
      continue
    }

    let inviteUrl: string
    try {
      inviteUrl = buildInvitationCallbackUrl({
        tokenHash: linkData.properties.hashed_token,
        verificationType,
        invitationId: invitation.id,
      })
    } catch (error) {
      console.error('[completeOnboarding] callback URL error:', error)
      await admin.from('invitations').delete().eq('id', invitation.id).eq('organization_id', organizationId)
      inviteErrors.push(email)
      i++
      continue
    }

    const { subject, html } = buildInviteEmail({
      orgName: org?.name ?? 'Ton entreprise',
      logoUrl: org?.logo_url,
      inviterName: profile?.full_name || user.email || 'Ton responsable',
      inviteUrl,
    })

    const { error: sendError } = await sendEmail({
      organizationId,
      to: normalizedEmail,
      subject,
      html,
      allowAtelierReplyTo: true,
    })

    if (sendError) {
      console.error('[completeOnboarding] sendEmail error:', sendError)
      await admin.from('invitations').delete().eq('id', invitation.id).eq('organization_id', organizationId)
      inviteErrors.push(email)
    }

    i++
  }

  // Marquer onboarding_done = true
  await supabase
    .from('profiles')
    .update({ onboarding_done: true })
    .eq('id', user.id)

  await setOnboardedCookie(user.id)
  revalidatePath('/', 'layout')

  await trackServerEvent(user.id, 'onboarding_completed', {
    organization_id: organizationId,
    flow: 'create_company',
    invited_teammates: i,
  })

  const access = await finalizeSelfServiceAccess(user, organizationId)

  if (inviteErrors.length > 0) {
    const destination = withWelcome(access.destination)
    const separator = destination.includes('?') ? '&' : '?'
    redirect(`${destination}${separator}invite_errors=${encodeURIComponent(inviteErrors.join(','))}`)
  }

  redirect(withWelcome(access.destination))
}

/**
 * Finalise l'onboarding sans envoyer d'invitations.
 * Utilisé par le bouton "Passer cette étape".
 */
export async function skipInvites(formData: FormData) {
  const supabase = await createClient()

  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) redirect('/login')

  const orgForm = buildOrganizationUpdateFromForm(formData)
  if ('error' in orgForm) redirect(`/onboarding?error=${orgForm.error}`)

  const organizationId = await getCurrentOrganizationId()
  if (!organizationId) redirect('/onboarding?error=org_not_found')

  const { error: orgError } = await supabase
    .from('organizations')
    .update(orgForm.update)
    .eq('id', organizationId)

  if (orgError) {
    console.error('[skipInvites] org update error:', orgError?.message)
    redirect('/onboarding?error=org_update_failed')
  }

  const skipAdmin = createAdminClient()
  await saveEinvoicingOnboardingIntent(skipAdmin, organizationId, formData)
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
  const requestedDestination = formString(formData, 'onboarding_destination')
  if (requestedDestination === 'atelier-ia' && access.destination === '/dashboard') {
    redirect('/atelier-ia?source=onboarding')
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

  const rawCode = (formData.get('join_code') as string | null)?.trim().toUpperCase()
  const jobTitle = (formData.get('job_title') as string | null)?.trim() || null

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
