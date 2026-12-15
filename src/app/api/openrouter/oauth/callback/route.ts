import { NextResponse, type NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getSetupOwner } from '@/lib/setup/access'
import {
  encodeOpenRouterCallbackCookie,
  hashOpenRouterState,
  isOpenRouterOAuthState,
} from '@/lib/openrouter/oauth'
import {
  clearOpenRouterCallbackCookie,
  getOpenRouterAppOrigin,
  noStore,
  redirectToOpenRouterSettings,
  setOpenRouterCallbackCookie,
} from '@/lib/openrouter/oauth-server'

export async function GET(request: NextRequest) {
  const appOrigin = getOpenRouterAppOrigin(request)
  if (!appOrigin) return noStore(NextResponse.json({ error: 'unavailable' }, { status: 503 }))

  const query = request.nextUrl.searchParams
  if (query.has('error')) {
    return clearOpenRouterCallbackCookie(redirectToOpenRouterSettings(appOrigin, 'denied'), appOrigin)
  }

  const code = query.get('code')
  const state = query.get('state')
  if (!code || code.length > 2048 || !state || !isOpenRouterOAuthState(state)) {
    return clearOpenRouterCallbackCookie(redirectToOpenRouterSettings(appOrigin, 'error'), appOrigin)
  }

  let owner
  try {
    owner = await getSetupOwner()
  } catch {
    return clearOpenRouterCallbackCookie(redirectToOpenRouterSettings(appOrigin, 'session'), appOrigin)
  }
  if (!owner) return clearOpenRouterCallbackCookie(redirectToOpenRouterSettings(appOrigin, 'session'), appOrigin)

  try {
    const stateHash = await hashOpenRouterState(state)
    const { data: attempt, error } = await createAdminClient()
      .from('organization_openrouter_oauth_attempts')
      .select('state_hash')
      .eq('organization_id', owner.organizationId)
      .eq('owner_user_id', owner.userId)
      .eq('state_hash', stateHash)
      .gt('expires_at', new Date().toISOString())
      .maybeSingle()
    if (error || !attempt) {
      return clearOpenRouterCallbackCookie(redirectToOpenRouterSettings(appOrigin, 'error'), appOrigin)
    }

    const cookieValue = encodeOpenRouterCallbackCookie({ code, state })
    const redirect = redirectToOpenRouterSettings(appOrigin, 'complete')
    return setOpenRouterCallbackCookie(redirect, cookieValue, appOrigin)
  } catch {
    return clearOpenRouterCallbackCookie(redirectToOpenRouterSettings(appOrigin, 'error'), appOrigin)
  }
}
