import { afterEach, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { POST } from '@/app/api/operator/config-sync/route'
import { DEFAULT_EINVOICING_CONFIG } from '@/lib/einvoicing-config'
import { syncClientQuotaConfig } from '@/lib/operator/trial-lifecycle'

const { rpc, readSubscription } = vi.hoisted(() => ({ rpc: vi.fn(), readSubscription: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc }) }))
vi.mock('@/lib/supabase/operator', () => ({
  createOperatorAdminClient: () => ({
    from: () => ({ select() { return this }, update() { return this }, eq() { return this }, maybeSingle: readSubscription }),
  }),
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('signs the current subscription with its own revision, never the active state prepared before nonpayment', async () => {
  const org = '11111111-1111-4111-8111-111111111111'
  vi.stubEnv('OPERATOR_MASTER_SECRET', 'isolated-local-operator-test-secret')
  readSubscription.mockResolvedValue({ data: {
    billing_model: 'subscription', entitlement_revision: 23, access_status: 'unpaid',
    tier: 'pro', preferred_tier: 'pro', trial_started_at: null, trial_ends_at: null,
    access_ends_at: '2026-01-03T00:00:00Z', ai_billing_mode: 'orsayn_shared', overflow_mode: 'block',
  }, error: null })
  rpc.mockResolvedValue({ data: 'applied', error: null })
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => POST(new NextRequest(new Request(url, init))))
  const result = await syncClientQuotaConfig('test-instance', org, 'https://app.example.invalid', 'expert',
    'block', 'orsayn_shared', DEFAULT_EINVOICING_CONFIG, {
      billing_model: 'subscription', access_status: 'active', effective_tier: 'expert', preferred_tier: 'expert',
      trial_started_at: null, trial_ends_at: null, access_ends_at: null,
    })
  expect(result).toEqual({ status: 'synced', error: null })
  expect(rpc).toHaveBeenCalledWith('apply_subscription_config', expect.objectContaining({
    p_organization_id: org,
    p_entitlement: expect.objectContaining({ revision: 23, access_status: 'unpaid', effective_tier: 'pro' }),
  }))
})
