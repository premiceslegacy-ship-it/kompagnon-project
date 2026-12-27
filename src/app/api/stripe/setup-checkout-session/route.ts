import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { lookupSingleVerifiedSetupOwner } from '@/lib/setup-purchase'
import { getSetupAppOrigin } from '@/lib/stripe-setup'
import { hasSetupOperatorRelay, postSetupOperator } from '@/lib/operator-setup-relay'
import { ATELIER_TERMS_VERSION, elementsSession, type CheckoutStart } from '@/lib/stripe-elements'

export const dynamic = 'force-dynamic'

function result(data: CheckoutStart) {
  return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } })
}

function destination(next: string) {
  return result({ next })
}

function jsonError(status: number) {
  return NextResponse.json({ error: 'Requête indisponible.' }, { status, headers: { 'Cache-Control': 'no-store' } })
}

async function acceptsTerms(request: Request) {
  const expected = `terms=${ATELIER_TERMS_VERSION}`
  if (!request.body) return false
  const reader = request.body.getReader()
  const bytes = new Uint8Array(expected.length)
  let received = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return received === bytes.length && new TextDecoder().decode(bytes) === expected
      if (received + value.byteLength > bytes.length) {
        await reader.cancel().catch(() => {})
        return false
      }
      bytes.set(value, received)
      received += value.byteLength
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

export async function POST(request: NextRequest) {
  const appOrigin = getSetupAppOrigin()
  if (!appOrigin) return jsonError(503)
  if (request.headers.get('origin') !== appOrigin) return jsonError(403)
  if ((request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded'
    || !await acceptsTerms(request)) return jsonError(400)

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

  const relay = await postSetupOperator<{ outcome?: unknown; checkout?: unknown }>(
    '/api/operator/stripe/setup-checkout-session',
    {
      organization_id: owner.organizationId,
      account_id: user.id,
      account_email: user.email,
      app_url: appOrigin,
      terms: ATELIER_TERMS_VERSION,
    },
  )
  if (!relay.ok) return destination('/cle-en-main/commande?state=temporary-error')
  switch (relay.value.outcome) {
    case 'checkout': {
      const parsed = elementsSession.safeParse(relay.value.checkout)
      return parsed.success ? result({ checkout: parsed.data }) : destination('/cle-en-main/commande?state=temporary-error')
    }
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
