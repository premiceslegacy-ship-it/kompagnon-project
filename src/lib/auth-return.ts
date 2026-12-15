const SETUP_AUTH_RETURN_PATHS: Record<string, true> = {
  '/cle-en-main/commande': true,
  '/cle-en-main/acces': true,
}

export function safeAuthReturnPath(value: unknown): string | null {
  return typeof value === 'string' && SETUP_AUTH_RETURN_PATHS[value] === true ? value : null
}

export function setupAuthCallbackUrl(next: string): string | null {
  if (!safeAuthReturnPath(next)) return null
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim()
  if (!configured) return null

  try {
    const url = new URL(configured)
    if (url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) return null
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(url.hostname)) return null
    url.pathname = '/auth/callback'
    url.search = new URLSearchParams({ next }).toString()
    return url.toString()
  } catch {
    return null
  }
}
