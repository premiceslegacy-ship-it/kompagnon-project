import { z } from 'zod'
import { hasOperatorMasterSecret, readOperatorRequest } from '@/lib/operator'
import { ATELIER_TERMS_VERSION, stripeSessionId } from '@/lib/stripe-elements'

const MAX_SETUP_OPERATOR_BODY_BYTES = 16_384

function isCanonicalAppOrigin(value: string): boolean {
  try {
    const url = new URL(value)
    return !url.username && !url.password && !url.search && !url.hash
      && ['https:', 'http:'].includes(url.protocol)
      && (url.protocol === 'https:' || ['localhost', '127.0.0.1', '::1'].includes(url.hostname))
      && url.origin === value
  } catch {
    return false
  }
}

const setupIdentity = {
  source_instance: z.literal('atelier-app'),
  organization_id: z.string().uuid(),
  account_id: z.string().uuid(),
  app_url: z.string().refine(isCanonicalAppOrigin),
}

export const setupCheckoutRelaySchema = z.object({
  ...setupIdentity,
  account_email: z.string().email().max(320),
  terms: z.literal(ATELIER_TERMS_VERSION),
}).strict()

export const setupClaimRelaySchema = z.object({ ...setupIdentity, session_id: stripeSessionId.optional() }).strict()

export type SetupCheckoutRelayPayload = z.infer<typeof setupCheckoutRelaySchema>
export type SetupClaimRelayPayload = z.infer<typeof setupClaimRelaySchema>

export type SignedSetupPayloadResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 401 | 413; error: string }

async function readBoundedBody(request: Request): Promise<string | null> {
  const declared = request.headers.get('content-length')
  if (declared !== null) {
    if (!/^\d+$/.test(declared) || Number(declared) > MAX_SETUP_OPERATOR_BODY_BYTES) return null
  }
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_SETUP_OPERATOR_BODY_BYTES) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body)
  } catch {
    return null
  }
}

export async function readSignedSetupPayload<T>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<SignedSetupPayloadResult<T>> {
  if (!hasOperatorMasterSecret()) return { ok: false, status: 401, error: 'Unauthorized' }
  if ((request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return { ok: false, status: 400, error: 'Invalid payload' }
  }
  const rawBody = await readBoundedBody(request)
  if (rawBody === null) return { ok: false, status: 413, error: 'Payload too large' }
  const checked = readOperatorRequest<Record<string, unknown>>(rawBody, request.headers, { requireMaster: true })
  if (!checked.ok) return checked
  const parsed = schema.safeParse(checked.body)
  if (!parsed.success) return { ok: false, status: 400, error: 'Invalid payload' }
  return { ok: true, value: parsed.data }
}
