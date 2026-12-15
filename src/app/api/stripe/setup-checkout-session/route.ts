import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { lookupSingleVerifiedSetupOwner } from '@/lib/setup-purchase'
import { getSetupAppOrigin } from '@/lib/stripe-setup'
import { hasSetupOperatorRelay, postSetupOperator } from '@/lib/operator-setup-relay'

export const dynamic = 'force-dynamic'

function redirectTo(path: string, appOrigin: string) {
  const response = NextResponse.redirect(new URL(path, appOrigin), 303)
  response.headers.set('Cache-Control', 'no-store')
  return response
}

function jsonError(status: number) {
  return NextResponse.json({ error: 'Requête indisponible.' }, { status, headers: { 'Cache-Control': 'no-store' } })
}

async function hasEmptyBody(request: Request): Promise<boolean> {
  const declared = request.headers.get('content-length')
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) !== 0)) return false
  if (!request.body) return true
  const reader = request.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return true
      if (value.byteLength > 0) {
        await reader.cancel().catch(() => {})
        return false
      }
    }
  } finally {
    reader.releaseLock()
  }
}

async function hasLocalSetupEntitlement(organizationId: string): Promise<boolean> {
  const { data, error } = await createAdminClient().from('organization_entitlements')
    .select('billing_model, access_status, effective_tier')
    .eq('organization_id', organizationId)
    .maybeSingle()
  return !error && data?.billing_model === 'setup'
    && data.access_status === 'active' && data.effective_tier === 'setup_only'
}

function validCheckoutUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'checkout.stripe.com'
      && !url.port && !url.username && !url.password
  } catch {
    return false
  }
}

function externalRedirect(url: string) {
  const response = NextResponse.redirect(url, 303)
  response.headers.set('Cache-Control', 'no-store')
  return response
}

export async function POST(request: NextRequest) {
  const appOrigin = getSetupAppOrigin()
  if (!appOrigin) return jsonError(503)
  if (request.headers.get('origin') !== appOrigin) return jsonError(403)
  if ((request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded'
    || !await hasEmptyBody(request)) return jsonError(400)

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return redirectTo('/login?next=%2Fcle-en-main%2Fcommande&source=atelier-setup', appOrigin)
  if (!user.email || !user.email_confirmed_at) {
    return redirectTo(`/verify-email?email=${encodeURIComponent(user.email ?? '')}&next=%2Fcle-en-main%2Fcommande`, appOrigin)
  }

  const owner = await lookupSingleVerifiedSetupOwner(user.id)
  if (owner.error) {
    const state = owner.error === 'unavailable' ? 'temporary-error' : owner.error === 'ambiguous' ? 'owner-ambiguous' : 'owner-required'
    return redirectTo(`/cle-en-main/commande?state=${state}`, appOrigin)
  }
  if (await hasLocalSetupEntitlement(owner.organizationId)) return redirectTo('/cle-en-main/demarrer', appOrigin)

  const [byAccount, byIp] = await Promise.all([
    checkRateLimit({ scope: 'auth:setup-checkout-account', identifier: user.id, limit: 3, windowSeconds: 15 * 60 }),
    checkRateLimit({ scope: 'auth:setup-checkout-ip', identifier: getClientIp(request.headers), limit: 12, windowSeconds: 60 * 60 }),
  ])
  if (!byAccount.allowed || !byIp.allowed) return redirectTo('/cle-en-main/commande?state=rate-limited', appOrigin)
  if (!hasSetupOperatorRelay()) return redirectTo('/cle-en-main/commande?state=unavailable', appOrigin)

  const relay = await postSetupOperator<{ outcome?: unknown; url?: unknown }>(
    '/api/operator/stripe/setup-checkout-session',
    {
      organization_id: owner.organizationId,
      account_id: user.id,
      account_email: user.email,
      app_url: appOrigin,
    },
  )
  if (!relay.ok) return redirectTo('/cle-en-main/commande?state=temporary-error', appOrigin)
  switch (relay.value.outcome) {
    case 'checkout':
      return validCheckoutUrl(relay.value.url)
        ? externalRedirect(relay.value.url)
        : redirectTo('/cle-en-main/commande?state=temporary-error', appOrigin)
    case 'active':
      return await hasLocalSetupEntitlement(owner.organizationId)
        ? redirectTo('/cle-en-main/demarrer', appOrigin)
        : redirectTo('/cle-en-main/acces?state=activating', appOrigin)
    case 'activating':
      return redirectTo('/cle-en-main/acces?state=activating', appOrigin)
    case 'pending':
      return redirectTo('/cle-en-main/acces?state=pending', appOrigin)
    case 'expired':
      return redirectTo('/cle-en-main/acces?state=expired', appOrigin)
    case 'account-mismatch':
      return redirectTo('/cle-en-main/commande?state=account-mismatch', appOrigin)
    case 'incompatible':
      return redirectTo('/cle-en-main/commande?state=incompatible', appOrigin)
    case 'review':
      return redirectTo('/cle-en-main/commande?state=review', appOrigin)
    case 'unavailable':
      return redirectTo('/cle-en-main/commande?state=unavailable', appOrigin)
    default:
      return redirectTo('/cle-en-main/commande?state=temporary-error', appOrigin)
  }
}
