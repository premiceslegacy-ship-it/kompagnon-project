import type { OrganizationEntitlement } from '@/lib/subscription-access'

export const SARAH_PAID_MODEL = 'anthropic/claude-sonnet-4-6'
export const SARAH_TRIAL_MODEL = 'google/gemini-3.1-flash-lite'

type SarahEntitlement = Pick<OrganizationEntitlement, 'accessStatus' | 'effectiveTier' | 'trialEndsAt'>

export function getSarahModelForEntitlement(entitlement: SarahEntitlement | null, now = Date.now()): string {
  const trialEndsAt = entitlement?.trialEndsAt ? Date.parse(entitlement.trialEndsAt) : Number.NaN
  const hasEffectiveTrial = entitlement?.accessStatus === 'trialing'
    && (entitlement.effectiveTier === 'pro' || entitlement.effectiveTier === 'expert')
    && Number.isFinite(trialEndsAt)
    && trialEndsAt > now

  return hasEffectiveTrial ? SARAH_TRIAL_MODEL : SARAH_PAID_MODEL
}
