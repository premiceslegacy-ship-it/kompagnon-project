import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { POST } from './route'

const { rpc, usage } = vi.hoisted(() => ({ rpc: vi.fn(), usage: vi.fn() }))
vi.mock('@/lib/supabase/operator', () => ({
  isOperatorModeEnabled: () => true,
  createOperatorAdminClient: () => ({
    rpc,
    from: (table: string) => ({
      upsert: table === 'operator_usage_events' ? usage : async () => ({ error: null }),
    }),
  }),
}))
vi.mock('@/lib/operator', () => ({
  getOperatorUsdToEurRate: () => 1,
  hasOperatorMasterSecret: () => true,
  readOperatorRequest: (raw: string) => ({ ok: true, body: JSON.parse(raw) }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  usage.mockReturnValue({ select: async () => ({ error: null }) })
  rpc.mockResolvedValue({ error: null })
})

function ingest(feature: string, preview: boolean) {
  return POST(new NextRequest('http://localhost/api/operator/ingest', {
    method: 'POST',
    body: JSON.stringify({
      source_instance: 'atelier', organization_id: 'org', local_usage_log_id: 'event',
      occurred_at: '2026-12-19T15:00:00Z', provider: 'openrouter', model: 'model',
      status: 'success', currency: 'EUR', provider_cost: 0.02, feature, quota_quantity: 1,
      quota_feature: preview ? null : 'voice_input', quota_unit: preview ? null : 'call',
      metadata: { onboarding_preview: preview },
    }),
  }))
}

it.each(['quote_analysis', 'voice_transcription'])('journalise le coût de découverte sans débiter le quota mensuel (%s)', async feature => {
  expect((await ingest(feature, true)).status).toBe(200)
  expect(usage).toHaveBeenCalledWith(expect.objectContaining({ feature, provider_cost: 0.02, quota_feature: null }), expect.anything())
  expect(rpc).not.toHaveBeenCalled()
})

it('décompte une dictée abonnée', async () => {
  expect((await ingest('voice_transcription', false)).status).toBe(200)
  expect(rpc).toHaveBeenCalledWith('increment_quota_counter', expect.objectContaining({
    p_quota_feature: 'voice_input', p_quota_unit: 'call', p_quantity: 1,
  }))
})
