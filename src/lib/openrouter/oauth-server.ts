import { NextResponse, type NextRequest } from 'next/server'
import { OPENROUTER_CALLBACK_COOKIE, OPENROUTER_CALLBACK_COOKIE_PATH } from './oauth'

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
}

export function getOpenRouterAppOrigin(request: NextRequest): string | null {
  const requestUrl = new URL(request.url)
  if (process.env.NODE_ENV !== 'production' && isLoopback(requestUrl.hostname)) {
    return requestUrl.origin
  }

  const configuredUrl = process.env.NEXT_PUBLIC_APP_URL?.trim()
  if (!configuredUrl) return null

  try {
    const url = new URL(configuredUrl)
    if (url.username || url.password || url.search || url.hash) return null
    if (url.protocol !== 'https:') return null
    return url.origin
  } catch {
    return null
  }
}

export function hasSameOpenRouterOrigin(request: NextRequest, appOrigin: string): boolean {
  return request.headers.get('origin') === appOrigin
}

export function noStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'private, no-store, max-age=0')
  response.headers.set('Pragma', 'no-cache')
  response.headers.set('Referrer-Policy', 'no-referrer')
  response.headers.set('X-Content-Type-Options', 'nosniff')
  return response
}

export function openRouterError(code: string, status: number): NextResponse {
  return noStore(NextResponse.json({ error: code }, { status }))
}

export function redirectToOpenRouterSettings(appOrigin: string, status?: string): NextResponse {
  const url = new URL('/settings', appOrigin)
  url.searchParams.set('tab', 'abonnement')
  if (status) url.searchParams.set('openrouter', status)
  return noStore(NextResponse.redirect(url, { status: 303 }))
}

export function setOpenRouterCallbackCookie(response: NextResponse, value: string, appOrigin: string): NextResponse {
  response.cookies.set(OPENROUTER_CALLBACK_COOKIE, value, {
    httpOnly: true,
    secure: new URL(appOrigin).protocol === 'https:',
    sameSite: 'lax',
    path: OPENROUTER_CALLBACK_COOKIE_PATH,
    maxAge: 120,
  })
  return response
}

export function clearOpenRouterCallbackCookie(response: NextResponse, appOrigin: string): NextResponse {
  response.cookies.set(OPENROUTER_CALLBACK_COOKIE, '', {
    httpOnly: true,
    secure: new URL(appOrigin).protocol === 'https:',
    sameSite: 'lax',
    path: OPENROUTER_CALLBACK_COOKIE_PATH,
    maxAge: 0,
  })
  return response
}
