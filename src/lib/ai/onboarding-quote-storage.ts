import type { AIQuoteResult } from '@/app/api/ai/analyze-quote/route'

export type StoredKeptQuote = { quote: AIQuoteResult; idempotencyKey: string }

export function onboardingQuoteStorageKey(userId: string): string {
  return `atelier:onboarding-kept-quote:${userId}`
}

export function isStoredKeptQuote(value: unknown): value is StoredKeptQuote {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  if (typeof candidate.idempotencyKey !== 'string' || !/^[0-9a-f-]{36}$/i.test(candidate.idempotencyKey)) return false
  if (!candidate.quote || typeof candidate.quote !== 'object' || Array.isArray(candidate.quote)) return false
  const quote = candidate.quote as Record<string, unknown>
  return typeof quote.title === 'string' && Array.isArray(quote.sections)
}
