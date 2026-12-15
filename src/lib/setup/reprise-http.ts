import 'server-only'

export type BoundedJsonResult =
  | { ok: true; value: unknown; bytes: Uint8Array }
  | { ok: false; status: 400 | 413 }

export async function readBoundedJson(request: Request, maximumBytes: number): Promise<BoundedJsonResult> {
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null) {
    const parsedLength = Number(contentLength)
    if (!Number.isSafeInteger(parsedLength) || parsedLength < 0) return { ok: false, status: 400 }
    if (parsedLength > maximumBytes) return { ok: false, status: 413 }
  }
  if (!request.body) return { ok: false, status: 400 }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    totalBytes += value.byteLength
    if (totalBytes > maximumBytes) {
      await reader.cancel().catch(() => undefined)
      return { ok: false, status: 413 }
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { ok: true, value: JSON.parse(text), bytes }
  } catch {
    return { ok: false, status: 400 }
  }
}
