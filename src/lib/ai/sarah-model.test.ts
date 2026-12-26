import { describe, expect, it } from 'vitest'
import { getSarahModelForEntitlement, SARAH_PAID_MODEL, SARAH_TRIAL_MODEL } from './sarah-model'

describe('Sarah model selection', () => {
  it('uses the cheaper model only while the effective trial is active', () => {
    const trial = { accessStatus: 'trialing', effectiveTier: 'pro', trialEndsAt: '2026-07-08T00:00:00.000Z' } as const
    expect(getSarahModelForEntitlement(trial, Date.parse('2026-07-07T23:59:59.000Z'))).toBe(SARAH_TRIAL_MODEL)
    expect(getSarahModelForEntitlement(trial, Date.parse('2026-07-08T00:00:00.000Z'))).toBe(SARAH_PAID_MODEL)
    expect(getSarahModelForEntitlement({ ...trial, accessStatus: 'active' }, Date.parse('2026-07-07T00:00:00.000Z'))).toBe(SARAH_PAID_MODEL)
  })
})
