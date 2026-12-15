export const OPENROUTER_OAUTH_STATE_TTL_SECONDS = 10 * 60
export const OPENROUTER_CALLBACK_COOKIE = 'openrouter_oauth_callback'
export const OPENROUTER_CALLBACK_COOKIE_PATH = '/api/openrouter/oauth/complete'

const OPENROUTER_KEY_PATTERN = /^sk-or-v1-[0-9a-f]{64}$/u
const OAUTH_STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/u

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return encodeBase64Url(new Uint8Array(digest))
}

export async function createOpenRouterPKCE(): Promise<{
  state: string
  codeVerifier: string
  codeChallenge: string
  stateHash: string
}> {
  const state = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  const codeVerifier = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  const [codeChallenge, stateHash] = await Promise.all([
    sha256Base64Url(codeVerifier),
    sha256Base64Url(state),
  ])

  return { state, codeVerifier, codeChallenge, stateHash }
}

export function buildOpenRouterAuthorizationUrl(input: {
  callbackUrl: string
  state: string
  codeChallenge: string
}): string {
  const url = new URL('https://openrouter.ai/auth')
  url.searchParams.set('callback_url', input.callbackUrl)
  url.searchParams.set('code_challenge', input.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('key_label', 'Atelier')
  url.searchParams.set('state', input.state)
  return url.toString()
}

export function isOpenRouterApiKey(value: unknown): value is string {
  return typeof value === 'string' && OPENROUTER_KEY_PATTERN.test(value)
}

export function encodeOpenRouterCallbackCookie(input: { code: string; state: string }): string {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(input)))
}

export function decodeOpenRouterCallbackCookie(value: string | undefined): { code: string; state: string } | null {
  if (!value || !/^[A-Za-z0-9_-]+$/u.test(value) || value.length > 3000) return null

  try {
    const base64 = value.replace(/-/gu, '+').replace(/_/gu, '/')
    const decoded = atob(base64 + '='.repeat((4 - base64.length % 4) % 4))
    const bytes = Uint8Array.from(decoded, char => char.charCodeAt(0))
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (!parsed || typeof parsed !== 'object') return null

    const candidate = parsed as Record<string, unknown>
    if (
      typeof candidate.code !== 'string'
      || candidate.code.length === 0
      || candidate.code.length > 2048
      || typeof candidate.state !== 'string'
      || !OAUTH_STATE_PATTERN.test(candidate.state)
    ) return null

    return { code: candidate.code, state: candidate.state }
  } catch {
    return null
  }
}

export async function hashOpenRouterState(state: string): Promise<string> {
  return sha256Base64Url(state)
}

export function isOpenRouterOAuthState(state: string): boolean {
  return OAUTH_STATE_PATTERN.test(state)
}
