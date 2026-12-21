'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendAuthEmail } from '@/lib/email'
import { buildSignupOtpEmail } from '@/lib/email/templates'
import { ATELIER_SENDER_NAME } from '@/lib/brand'
import { headers } from 'next/headers'
import { checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { isSellableTier } from '@/lib/subscription-access'
import { registerPendingSelfServiceSignup } from '@/lib/data/mutations/subscription-self-service-server'
import { safeAuthReturnPath, setupAuthCallbackUrl } from '@/lib/auth-return'

export type AuthState = {
  error: string | null
  message?: string
}

/** Traduit les messages d'erreur Supabase (en anglais) en français. */
function translateAuthError(message: string): string {
  const map: Record<string, string> = {
    'Invalid login credentials': 'Email ou mot de passe incorrect.',
    // Volontairement aligné sur le message générique : « non confirmé »
    // distinguait un compte existant d'une adresse inconnue.
    'Email not confirmed': 'Email ou mot de passe incorrect.',
    'User already registered': 'Un compte existe déjà avec cet email.',
    'Email already in use': 'Un compte existe déjà avec cet email.',
    'Password should be at least 6 characters': 'Le mot de passe doit comporter au moins 6 caractères.',
    'Password should be at least 8 characters': 'Le mot de passe doit comporter au moins 8 caractères.',
    'Signup requires a valid password': 'Veuillez saisir un mot de passe valide.',
    'Unable to validate email address: invalid format': "L'adresse email est invalide.",
    'For security purposes, you can only request this once every 60 seconds':
      'Pour des raisons de sécurité, veuillez attendre 60 secondes avant de réessayer.',
    'Too many requests': 'Trop de tentatives. Veuillez patienter avant de réessayer.',
    'Database error saving new user': 'Erreur lors de la création du compte. Veuillez réessayer.',
    'email rate limit exceeded': 'Trop de tentatives. Veuillez patienter avant de réessayer.',
  }

  // Vérification partielle pour les messages contenant des sous-chaînes connues
  for (const [key, val] of Object.entries(map)) {
    if (message.includes(key)) return val
  }

  console.error('[translateAuthError] unknown error:', message)
  return 'Une erreur est survenue. Veuillez réessayer.'
}

export async function login(_prevState: AuthState, formData: FormData): Promise<AuthState> {
  const email = ((formData.get('email') as string) ?? '').trim().toLowerCase()
  const requestHeaders = await headers()
  const ip = getClientIp(requestHeaders)

  // Aucune limite applicative n'existait sur le login : la seule barrière
  // était celle de GoTrue, contournable par rotation d'IP.
  const [byEmail, byIp] = await Promise.all([
    checkRateLimit({ scope: 'auth:login', identifier: email, limit: 10, windowSeconds: 15 * 60 }),
    checkRateLimit({ scope: 'auth:login-ip', identifier: ip, limit: 50, windowSeconds: 15 * 60 }),
  ])
  if (!byEmail.allowed || !byIp.allowed) {
    return { error: 'Trop de tentatives. Réessayez dans quelques minutes.' }
  }

  const supabase = await createClient()

  const { error } = await supabase.auth.signInWithPassword({
    email: formData.get('email') as string,
    password: formData.get('password') as string,
  })

  if (error) {
    return { error: translateAuthError(error.message) }
  }

  revalidatePath('/', 'layout')
  // Sur le cockpit opérateur, rediriger vers /orsayn plutôt que /dashboard
  const destination = safeAuthReturnPath(formData.get('next'))
    ?? (process.env.OPERATOR_MODE === 'true' ? '/orsayn' : '/dashboard')
  redirect(destination)
}

export async function signup(_prevState: AuthState, formData: FormData): Promise<AuthState> {
  const email = (formData.get('email') as string)?.trim().toLowerCase()
  const password = formData.get('password') as string
  const fullName = (formData.get('full_name') as string)?.trim()
  const preferredRaw = formData.get('preferred_tier')
  const preferredTier = isSellableTier(preferredRaw) ? preferredRaw : 'pro'
  const intent = formData.get('intent') === 'trial' ? 'trial' : 'none'
  const setupReturn = safeAuthReturnPath(formData.get('next'))


  // Une session déjà active (ex: onglet resté ouvert depuis une précédente
  // connexion) doit être fermée avant toute inscription : sinon signUp() peut
  // ne pas créer de nouvelle session et laisser l'ancienne active, faisant
  // s'exécuter tout le reste du parcours (onboarding, essai) sur le mauvais compte.
  const supabaseForSignOut = await createClient()
  await supabaseForSignOut.auth.signOut()

  const requestHeaders = await headers()
  const ip = getClientIp(requestHeaders)
  const signupLimit = await checkRateLimit({
    scope: 'auth:signup',
    identifier: `${ip}:${email}`,
    limit: Number.parseInt(process.env.SIGNUP_RATE_LIMIT_PER_HOUR ?? '5', 10),
    windowSeconds: 60 * 60,
  })
  // Clé IP seule : sans elle, changer d'email à chaque essai contournait la
  // limite et permettait de créer des comptes (et des organisations) en série.
  const signupIpLimit = await checkRateLimit({
    scope: 'auth:signup-ip',
    identifier: ip,
    limit: Number.parseInt(process.env.SIGNUP_IP_RATE_LIMIT_PER_HOUR ?? '20', 10),
    windowSeconds: 60 * 60,
  })
  if (!signupLimit.allowed || !signupIpLimit.allowed) {
    return { error: "Trop de créations de compte ont été tentées. Réessayez dans une heure." }
  }

  const signupMetadata = {
    full_name: fullName,
    pending_trial_intent: intent,
    pending_trial_tier: preferredTier,
    signup_source: String(formData.get('signup_source') ?? '').slice(0, 120),
    utm_source: String(formData.get('utm_source') ?? '').slice(0, 120),
    utm_medium: String(formData.get('utm_medium') ?? '').slice(0, 120),
    utm_campaign: String(formData.get('utm_campaign') ?? '').slice(0, 120),
  }

  // Tentative d'envoi OTP via Resend (si RESEND_FROM_ADDRESS configuré)
  if (process.env.RESEND_FROM_ADDRESS) {
    const admin = createAdminClient()

    const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
      type: 'signup',
      email,
      password,
      options: { data: signupMetadata },
    })

    if (linkError) {
      return { error: translateAuthError(linkError.message) }
    }

    const otp = linkData?.properties?.email_otp
    if (otp) {
      if (!setupReturn && linkData.user?.id) {
        const registration = await registerPendingSelfServiceSignup({
          userId: linkData.user.id,
          email,
          fullName,
          preferredTier,
          signupSource: signupMetadata.signup_source,
        })
        if ('error' in registration) console.error('[signup.operator-registration]', registration.error)
      }
      const orgName = process.env.RESEND_FROM_NAME || ATELIER_SENDER_NAME
      const { subject, html } = buildSignupOtpEmail({ otp, orgName })
      await sendAuthEmail({ to: email, subject, html })
      // Rediriger vers la page de saisie du code OTP
      redirect(`/verify-email?email=${encodeURIComponent(email)}${setupReturn ? `&next=${encodeURIComponent(setupReturn)}` : ''}`)
    }
  }

  // Fallback : signUp classique (Supabase envoie son propre email avec lien)
  const callbackUrl = setupReturn ? setupAuthCallbackUrl(setupReturn) : null
  if (setupReturn && !callbackUrl) return { error: 'Inscription momentanément indisponible. Réessayez plus tard.' }
  const supabase = await createClient()
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: { data: signupMetadata, ...(callbackUrl ? { emailRedirectTo: callbackUrl } : {}) },
  })

  if (error) {
    return { error: translateAuthError(error.message) }
  }

  if (!setupReturn && data.user?.id) {
    const registration = await registerPendingSelfServiceSignup({
      userId: data.user.id,
      email,
      fullName,
      preferredTier,
      signupSource: signupMetadata.signup_source,
    })
    if ('error' in registration) console.error('[signup.operator-registration]', registration.error)
  }

  if (!data.session) {
    return {
      error: null,
      message: 'Un email de confirmation vous a été envoyé. Vérifiez votre boîte mail.',
    }
  }

  revalidatePath('/', 'layout')
  redirect(setupReturn ?? '/onboarding')
}
