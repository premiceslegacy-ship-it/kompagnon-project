import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { lookupSingleVerifiedSetupOwner } from '@/lib/setup-purchase'
import { getSetupAppOrigin } from '@/lib/stripe-setup'
import { hasSetupOperatorRelay, postSetupOperator } from '@/lib/operator-setup-relay'

export const dynamic = 'force-dynamic'

// Chrome applies form-action to cross-origin 303s too. Return the validated
// destination to the app instead of relaxing the site's form policy.
function destination(url: string) {
  return NextResponse.json({ url }, { headers: { 'Cache-Control': 'no-store' } })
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

export async function POST(request: NextRequest) {
  const appOrigin = getSetupAppOrigin()
  if (!appOrigin) return jsonError(503)
  if (request.headers.get('origin') !== appOrigin) return jsonError(403)
  if ((request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded'
    || !await hasEmptyBody(request)) return jsonError(400)

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return destination('/login?next=%2Fcle-en-main%2Fcommande&source=atelier-setup')
  if (!user.email || !user.email_confirmed_at) {
    return destination(`/verify-email?email=${encodeURIComponent(user.email ?? '')}&next=%2Fcle-en-main%2Fcommande`)
  }

  const owner = await lookupSingleVerifiedSetupOwner(user.id)
  if (owner.error) {
    const state = owner.error === 'unavailable' ? 'temporary-error' : owner.error === 'ambiguous' ? 'owner-ambiguous' : 'owner-required'
    return destination(`/cle-en-main/commande?state=${state}`)
  }
  if (await hasLocalSetupEntitlement(owner.organizationId)) return destination('/cle-en-main/demarrer')

  const [byAccount, byIp] = await Promise.all([
    checkRateLimit({ scope: 'auth:setup-checkout-account', identifier: user.id, limit: 3, windowSeconds: 15 * 60 }),
    checkRateLimit({ scope: 'auth:setup-checkout-ip', identifier: getClientIp(request.headers), limit: 12, windowSeconds: 60 * 60 }),
  ])
  if (!byAccount.allowed || !byIp.allowed) return destination('/cle-en-main/commande?state=rate-limited')
  if (!hasSetupOperatorRelay()) return destination('/cle-en-main/commande?state=unavailable')

  const relay = await postSetupOperator<{ outcome?: unknown; url?: unknown }>(
    '/api/operator/stripe/setup-checkout-session',
    {
      organization_id: owner.organizationId,
      account_id: user.id,
      account_email: user.email,
      app_url: appOrigin,
    },
  )
  if (!relay.ok) return destination('/cle-en-main/commande?state=temporary-error')
  switch (relay.value.outcome) {
    case 'checkout':
      return validCheckoutUrl(relay.value.url)
        ? destination(relay.value.url)
        : destination('/cle-en-main/commande?state=temporary-error')
    case 'active':
      return await hasLocalSetupEntitlement(owner.organizationId)
        ? destination('/cle-en-main/demarrer')
        : destination('/cle-en-main/acces?state=activating')
    case 'activating':
      return destination('/cle-en-main/acces?state=activating')
    case 'pending':
      return destination('/cle-en-main/acces?state=pending')
    case 'expired':
      return destination('/cle-en-main/acces?state=expired')
    case 'account-mismatch':
      return destination('/cle-en-main/commande?state=account-mismatch')
    case 'incompatible':
      return destination('/cle-en-main/commande?state=incompatible')
    case 'review':
      return destination('/cle-en-main/commande?state=review')
    case 'unavailable':
      return destination('/cle-en-main/commande?state=unavailable')
    default:
      return destination('/cle-en-main/commande?state=temporary-error')
  }
}
