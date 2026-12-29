'use server'

import { readBulletin } from './bulletins'
import { renderBulletin } from '@/lib/pdf/documents/bulletin'

export async function downloadBulletin(input: unknown) {
  const result = await readBulletin(input)
  if (!result.ok) return result
  const pdf = await renderBulletin(result.issued)
  return { ok: true as const, bytes: new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.byteLength) }
}
