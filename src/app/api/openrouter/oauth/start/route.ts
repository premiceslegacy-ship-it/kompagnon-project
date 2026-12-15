import { NextResponse, type NextRequest } from 'next/server'
import { encryptSecret } from '@/lib/crypto/secrets'
import { createAdminClient } from '@/lib/supabase/admin'
import { getSetupOwner } from '@/lib/setup/access'
import {
  buildOpenRouterAuthorizationUrl,
  createOpenRouterPKCE,
  OPENROUTER_OAUTH_STATE_TTL_SECONDS,
} from '@/lib/openrouter/oauth'
import {
  clearOpenRouterCallbackCookie,
  getOpenRouterAppOrigin,
  hasSameOpenRouterOrigin,
  noStore,
  openRouterError,
} from '@/lib/openrouter/oauth-server'

export async function POST(request: NextRequest) {
  const appOrigin = getOpenRouterAppOrigin(request)
  if (!appOrigin) return openRouterError('unavailable', 503)
  if (!hasSameOpenRouterOrigin(request, appOrigin)) return openRouterError('forbidden', 403)

  let owner
  try {
    owner = await getSetupOwner()
  } catch {
    return openRouterError('unavailable', 503)
  }
  if (!owner) return openRouterError('owner_required', 403)

  try {
    const admin = createAdminClient()
    const { data: moduleRow, error: moduleError } = await admin
      .from('organization_modules')
      .select('ai_billing_mode')
      .eq('organization_id', owner.organizationId)
      .maybeSingle()
    if (moduleError) return openRouterError('unavailable', 503)
    if (moduleRow?.ai_billing_mode !== 'client_owned') return openRouterError('owner_required', 403)

    const encryptionKey = process.env.ORGANIZATION_AI_CREDENTIALS_ENCRYPTION_KEY?.trim()
    if (!encryptionKey) return openRouterError('unavailable', 503)

    const pkce = await createOpenRouterPKCE()
    const encryptedVerifier = await encryptSecret(pkce.codeVerifier, encryptionKey)
    const createdAt = new Date()
    const expiresAt = new Date(createdAt.getTime() + OPENROUTER_OAUTH_STATE_TTL_SECONDS * 1000)
    const { error } = await admin
      .from('organization_openrouter_oauth_attempts')
      .upsert({
        organization_id: owner.organizationId,
        owner_user_id: owner.userId,
        state_hash: pkce.stateHash,
        code_verifier_encrypted: encryptedVerifier,
        created_at: createdAt.toISOString(),
        expires_at: expiresAt.toISOString(),
      }, { onConflict: 'organization_id,owner_user_id' })
    if (error) return openRouterError('unavailable', 503)

    const callbackUrl = new URL('/api/openrouter/oauth/callback', appOrigin).toString()
    const authorizationUrl = buildOpenRouterAuthorizationUrl({
      callbackUrl,
      state: pkce.state,
      codeChallenge: pkce.codeChallenge,
    })
    const response = noStore(NextResponse.json({ authorizationUrl }))
    return clearOpenRouterCallbackCookie(response, appOrigin)
  } catch {
    return openRouterError('unavailable', 503)
  }
}
