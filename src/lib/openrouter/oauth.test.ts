import { describe, expect, it } from 'vitest'
import {
  buildOpenRouterAuthorizationUrl,
  createOpenRouterPKCE,
  decodeOpenRouterCallbackCookie,
  encodeOpenRouterCallbackCookie,
  hashOpenRouterState,
  isOpenRouterApiKey,
  isOpenRouterOAuthState,
} from './oauth'

describe('OpenRouter OAuth PKCE helpers', () => {
  it('creates fresh S256 verifier, challenge, state, and a one-way state hash', async () => {
    const first = await createOpenRouterPKCE()
    const second = await createOpenRouterPKCE()

    expect(first.state).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(first.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(first.codeChallenge).toBe(await hashOpenRouterState(first.codeVerifier))
    expect(first.stateHash).toBe(await hashOpenRouterState(first.state))
    expect(first.stateHash).not.toBe(first.state)
    expect(second.state).not.toBe(first.state)
    expect(second.codeVerifier).not.toBe(first.codeVerifier)
  })

  it('builds the official consent URL with S256 and no assumed spending limit or expiry', () => {
    const authorization = new URL(buildOpenRouterAuthorizationUrl({
      callbackUrl: 'https://atelier.example/api/openrouter/oauth/callback',
      state: 'A'.repeat(43),
      codeChallenge: 'B'.repeat(43),
    }))

    expect(authorization.origin).toBe('https://openrouter.ai')
    expect(authorization.pathname).toBe('/auth')
    expect(authorization.searchParams.get('callback_url')).toBe('https://atelier.example/api/openrouter/oauth/callback')
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authorization.searchParams.get('key_label')).toBe('Atelier')
    expect(authorization.searchParams.has('state')).toBe(true)
    expect(authorization.searchParams.has('limit')).toBe(false)
    expect(authorization.searchParams.has('expiration')).toBe(false)
  })

  it('accepts only documented full OpenRouter API keys', () => {
    expect(isOpenRouterApiKey(`sk-or-v1-${'a'.repeat(64)}`)).toBe(true)
    expect(isOpenRouterApiKey(`sk-or-v1-${'g'.repeat(64)}`)).toBe(false)
    expect(isOpenRouterApiKey('sk-or-v1-0123…cdef')).toBe(false)
    expect(isOpenRouterApiKey('sk-proj-example')).toBe(false)
  })

  it('round-trips only bounded callback codes with a valid state', () => {
    const state = 'A'.repeat(43)
    const encoded = encodeOpenRouterCallbackCookie({ code: 'single-use-code', state })

    expect(decodeOpenRouterCallbackCookie(encoded)).toEqual({ code: 'single-use-code', state })
    expect(isOpenRouterOAuthState(state)).toBe(true)
    expect(decodeOpenRouterCallbackCookie(`${encoded}.`)).toBeNull()
    expect(decodeOpenRouterCallbackCookie(encodeOpenRouterCallbackCookie({ code: '', state }))).toBeNull()
    expect(decodeOpenRouterCallbackCookie(encodeOpenRouterCallbackCookie({ code: 'x'.repeat(2049), state }))).toBeNull()
    expect(decodeOpenRouterCallbackCookie(encodeOpenRouterCallbackCookie({ code: 'code', state: 'short' }))).toBeNull()
  })
})
