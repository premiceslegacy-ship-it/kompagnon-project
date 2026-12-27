import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { lookupSingleVerifiedSetupOwner } from '@/lib/setup-purchase'
import { getSetupAppOrigin } from '@/lib/stripe-setup'
import { hasSetupOperatorRelay, postSetupOperator } from '@/lib/operator-setup-relay'
import { stripeSessionId } from '@/lib/stripe-elements'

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

function retryAttempt(request: NextRequest): number {
  const raw = request.nextUrl.searchParams.get('attempt')
  if (raw === null) return 0
  return /^[0-2]$/.test(raw) ? Number(raw) : 2
}

function activatingRedirect(attempt: number, appOrigin: string, sessionSuffix: string) {
  const nextAttempt = Math.min(attempt + 1, 2)
  return redirectTo(`/cle-en-main/acces?state=activating&attempt=${nextAttempt}${sessionSuffix}`, appOrigin)
}

export async function POST(request: NextRequest) {
  const appOrigin = getSetupAppOrigin()
  if (!appOrigin) return jsonError(503)
  if (request.headers.get('origin') !== appOrigin) return jsonError(403)
  if ((request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded'
    || !await hasEmptyBody(request)) return jsonError(400)
  const ids = request.nextUrl.searchParams.getAll('session_id')
  const sessionId = stripeSessionId.safeParse(ids[0])
  if (ids.length > 1 || (ids.length === 1 && !sessionId.success)) return jsonError(400)
  const sessionSuffix = sessionId.success ? `&session_id=${sessionId.data}` : ''

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return redirectTo('/login?next=%2Fcle-en-main%2Facces&source=atelier-setup', appOrigin)
  if (!user.email || !user.email_confirmed_at) {
    return redirectTo(`/verify-email?email=${encodeURIComponent(user.email ?? '')}&next=%2Fcle-en-main%2Facces`, appOrigin)
  }

  const owner = await lookupSingleVerifiedSetupOwner(user.id)
  if (owner.error) {
    const state = owner.error === 'unavailable' ? 'temporary-error' : owner.error === 'ambiguous' ? 'owner-ambiguous' : 'owner-required'
    return redirectTo(`/cle-en-main/acces?state=${state}`, appOrigin)
  }
  if (await hasLocalSetupEntitlement(owner.organizationId)) return redirectTo('/cle-en-main/demarrer', appOrigin)


  const [byAccount, byIp] = await Promise.all([
    checkRateLimit({ scope: 'auth:setup-claim-account', identifier: user.id, limit: 12, windowSeconds: 15 * 60 }),
    checkRateLimit({ scope: 'auth:setup-claim-ip', identifier: getClientIp(request.headers), limit: 30, windowSeconds: 60 * 60 }),
  ])
  if (!byAccount.allowed || !byIp.allowed) return redirectTo('/cle-en-main/acces?state=rate-limited', appOrigin)
  if (!hasSetupOperatorRelay()) return redirectTo('/cle-en-main/acces?state=temporary-error', appOrigin)

  const attempt = retryAttempt(request)
  const relay = await postSetupOperator<{ outcome?: unknown }>(
    '/api/operator/stripe/setup-claim',
    {
      organization_id: owner.organizationId,
      account_id: user.id,
      app_url: appOrigin,
      ...(sessionId.success ? { session_id: sessionId.data } : {}),
    },
  )
  if (!relay.ok) return redirectTo(`/cle-en-main/acces?state=temporary-error${sessionSuffix}`, appOrigin)
  switch (relay.value.outcome) {
    case 'active':
      return await hasLocalSetupEntitlement(owner.organizationId)
        ? redirectTo('/cle-en-main/demarrer', appOrigin)
        : activatingRedirect(attempt, appOrigin, sessionSuffix)
    case 'activating':
      return activatingRedirect(attempt, appOrigin, sessionSuffix)
    case 'pending':
      return redirectTo(`/cle-en-main/acces?state=pending${sessionSuffix}`, appOrigin)
    case 'incomplete':
      return redirectTo('/cle-en-main/acces?state=incomplete', appOrigin)
    case 'not-found':
      return redirectTo('/cle-en-main/acces?state=not-found', appOrigin)
    case 'expired':
      return redirectTo('/cle-en-main/acces?state=expired', appOrigin)
    case 'payment-failed':
      return redirectTo('/cle-en-main/acces?state=payment-failed', appOrigin)
    case 'review':
      return redirectTo('/cle-en-main/acces?state=review', appOrigin)
    default:
      return redirectTo(`/cle-en-main/acces?state=temporary-error${sessionSuffix}`, appOrigin)
  }
}
