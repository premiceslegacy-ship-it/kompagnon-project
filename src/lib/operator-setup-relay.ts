import { getOperatorSigningSecret, hasOperatorSigningSecret, OPERATOR_TIMESTAMP_HEADER, signOperatorRequest } from '@/lib/operator'

export type SetupOperatorRoute =
  | '/api/operator/stripe/setup-checkout-session'
  | '/api/operator/stripe/setup-claim'

export type SetupOperatorRelayResult<T> =
  | { ok: true; value: T }
  | { ok: false }

type SetupOperatorRelayConfig = {
  baseUrl: string
  sourceInstance: 'atelier-app'
  secret: string
}

function setupOperatorRelayConfig(): SetupOperatorRelayConfig | null {
  const ingestUrl = process.env.OPERATOR_INGEST_URL?.trim()
  const sourceInstance = process.env.OPERATOR_SOURCE_INSTANCE?.trim()
  if (!ingestUrl || sourceInstance !== 'atelier-app' || !hasOperatorSigningSecret()) return null
  const secret = getOperatorSigningSecret(sourceInstance)
  if (!secret) return null
  try {
    const url = new URL(ingestUrl)
    if (url.username || url.password || url.search || url.hash) return null
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(url.hostname)) return null
    return { baseUrl: url.origin, sourceInstance, secret }
  } catch {
    return null
  }
}

export function hasSetupOperatorRelay(): boolean {
  return setupOperatorRelayConfig() !== null
}

export async function postSetupOperator<T extends Record<string, unknown>>(
  path: SetupOperatorRoute,
  payload: Record<string, unknown>,
): Promise<SetupOperatorRelayResult<T>> {
  const config = setupOperatorRelayConfig()
  if (!config) return { ok: false }
  const body = JSON.stringify({ ...payload, source_instance: config.sourceInstance })
  const { signature, timestamp } = signOperatorRequest(body, config.secret)
  try {
    const response = await fetch(`${config.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-operator-signature': signature,
        [OPERATOR_TIMESTAMP_HEADER]: timestamp,
      },
      body,
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok || Number(response.headers.get('content-length') ?? '0') > 16_384) return { ok: false }
    const value = await response.json() as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false }
    return { ok: true, value: value as T }
  } catch {
    return { ok: false }
  }
}
