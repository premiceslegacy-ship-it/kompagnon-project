import { NextResponse, type NextRequest } from 'next/server'
import { decryptSecret } from '@/lib/crypto/secrets'
import { setOrganizationOpenRouterKey } from '@/lib/ai/openrouter-credentials'
import { createAdminClient } from '@/lib/supabase/admin'
import { getSetupOwner } from '@/lib/setup/access'
import {
  decodeOpenRouterCallbackCookie,
  hashOpenRouterState,
  isOpenRouterApiKey,
} from '@/lib/openrouter/oauth'
import {
  clearOpenRouterCallbackCookie,
  getOpenRouterAppOrigin,
  hasSameOpenRouterOrigin,
  noStore,
  openRouterError,
} from '@/lib/openrouter/oauth-server'

const MAX_PROVIDER_RESPONSE_BYTES = 16_384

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
  if (!owner) {
    return clearOpenRouterCallbackCookie(openRouterError('owner_required', 403), appOrigin)
  }

  const callback = decodeOpenRouterCallbackCookie(request.cookies.get('openrouter_oauth_callback')?.value)
  if (!callback) return clearOpenRouterCallbackCookie(openRouterError('expired', 400), appOrigin)

  const encryptionKey = process.env.ORGANIZATION_AI_CREDENTIALS_ENCRYPTION_KEY?.trim()
  if (!encryptionKey) return clearOpenRouterCallbackCookie(openRouterError('unavailable', 503), appOrigin)

  try {
    const admin = createAdminClient()
    const { data: moduleRow, error: moduleError } = await admin
      .from('organization_modules')
      .select('ai_billing_mode')
      .eq('organization_id', owner.organizationId)
      .maybeSingle()
    if (moduleError) return clearOpenRouterCallbackCookie(openRouterError('unavailable', 503), appOrigin)
    if (moduleRow?.ai_billing_mode !== 'client_owned') {
      return clearOpenRouterCallbackCookie(openRouterError('owner_required', 403), appOrigin)
    }

    const stateHash = await hashOpenRouterState(callback.state)
    const { data: attempt, error: consumeError } = await admin
      .from('organization_openrouter_oauth_attempts')
      .delete()
      .eq('organization_id', owner.organizationId)
      .eq('owner_user_id', owner.userId)
      .eq('state_hash', stateHash)
      .gt('expires_at', new Date().toISOString())
      .select('code_verifier_encrypted')
      .maybeSingle()
    if (consumeError) return clearOpenRouterCallbackCookie(openRouterError('unavailable', 503), appOrigin)
    if (!attempt) return clearOpenRouterCallbackCookie(openRouterError('expired', 400), appOrigin)

    const codeVerifier = await decryptSecret(attempt.code_verifier_encrypted, encryptionKey)
    if (!/^[A-Za-z0-9_-]{43}$/u.test(codeVerifier)) {
      return clearOpenRouterCallbackCookie(openRouterError('exchange_failed', 502), appOrigin)
    }

    const providerResponse = await fetch('https://openrouter.ai/api/v1/auth/keys', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: callback.code,
        code_verifier: codeVerifier,
        code_challenge_method: 'S256',
      }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    if (!providerResponse.ok) {
      return clearOpenRouterCallbackCookie(openRouterError('exchange_failed', 502), appOrigin)
    }
    const contentLength = Number(providerResponse.headers.get('content-length'))
    if (Number.isFinite(contentLength) && contentLength > MAX_PROVIDER_RESPONSE_BYTES) {
      return clearOpenRouterCallbackCookie(openRouterError('exchange_failed', 502), appOrigin)
    }

    const reader = providerResponse.body?.getReader()
    if (!reader) return clearOpenRouterCallbackCookie(openRouterError('exchange_failed', 502), appOrigin)
    const chunks: Uint8Array[] = []
    let byteLength = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      byteLength += value.byteLength
      if (byteLength > MAX_PROVIDER_RESPONSE_BYTES) {
        await reader.cancel()
        return clearOpenRouterCallbackCookie(openRouterError('exchange_failed', 502), appOrigin)
      }
      chunks.push(value)
    }
    const body = new Uint8Array(byteLength)
    let offset = 0
    for (const chunk of chunks) {
      body.set(chunk, offset)
      offset += chunk.byteLength
    }

    let providerPayload: unknown
    try {
      providerPayload = JSON.parse(new TextDecoder().decode(body))
    } catch {
      return clearOpenRouterCallbackCookie(openRouterError('exchange_failed', 502), appOrigin)
    }
    const key = providerPayload && typeof providerPayload === 'object'
      ? (providerPayload as Record<string, unknown>).key
      : null
    if (!isOpenRouterApiKey(key)) {
      return clearOpenRouterCallbackCookie(openRouterError('exchange_failed', 502), appOrigin)
    }

    await setOrganizationOpenRouterKey(owner.organizationId, key)
    return clearOpenRouterCallbackCookie(noStore(NextResponse.json({ connected: true })), appOrigin)
  } catch {
    return clearOpenRouterCallbackCookie(openRouterError('exchange_failed', 502), appOrigin)
  }
}
