import { afterEach, describe, expect, it } from 'vitest'
import { adminClient } from './helpers/tenant'
import { isLocalSupabaseUrl } from './seed-safety'

if (!isLocalSupabaseUrl(process.env.SUPABASE_URL ?? 'http://127.0.0.1:54321')) {
  throw new Error('Tests de réservation réservés à Supabase local')
}
const db = adminClient()
const hashes: string[] = []
function key() {
  const id = crypto.randomUUID()
  hashes.push(id)
  return id
}
type PreviewLimits = {
  p_scope: string
  p_account_hash: string
  p_ip_hash: string
  p_global_hash: string
  p_account_limit: number
  p_ip_limit: number
  p_global_limit: number
}
function limits(): PreviewLimits {
  return {
    p_scope: 'ai:quote_preview', p_account_hash: key(), p_ip_hash: key(), p_global_hash: key(),
    p_account_limit: 1, p_ip_limit: 5, p_global_limit: 10,
  }
}
async function reserve(params: PreviewLimits) {
  const { data } = await db.rpc('reserve_onboarding_preview', params).single().throwOnError()
  return data as { reason: string | null; reservation_id: string; global_used: number }
}
async function settle(params: PreviewLimits, id: string, success: boolean) {
  const { data } = await db.rpc('settle_onboarding_preview', {
    p_scope: params.p_scope, p_account_hash: params.p_account_hash, p_reservation_id: id, p_success: success,
  }).throwOnError()
  return data
}

afterEach(async () => {
  await db.from('onboarding_preview_reservations').delete().in('account_hash', hashes).throwOnError()
  await db.from('rate_limits').delete().in('identifier_hash', hashes).throwOnError()
  hashes.length = 0
})

describe('réservations de découverte sur la base locale', () => {
  it('protège la dernière place, libère un échec et ne clôture chaque place qu’une fois', async () => {
    const p = limits()
    const race = await Promise.all([reserve(p), reserve(p), reserve(p)])
    expect(race.filter(row => row.reason === 'account')).toHaveLength(2)
    const first = race.find(row => row.reason === null)!
    expect(first.global_used).toBe(1)
    expect(await settle({ ...p, p_account_hash: key() }, first.reservation_id, true)).toBe(false)
    expect(await settle(p, first.reservation_id, false)).toBe(true)
    const second = await reserve(p)
    expect(second).toMatchObject({ reason: null, global_used: 2 })
    expect(await settle(p, first.reservation_id, true)).toBe(false)
    const results = await Promise.all([settle(p, second.reservation_id, true), settle(p, second.reservation_id, true)])
    expect(results.sort()).toEqual([false, true])
    expect((await reserve(p)).reason).toBe('account')
    const dictation = await reserve({ ...p, p_scope: 'ai:dictation_preview' })
    expect(dictation).toMatchObject({ reason: null, global_used: 1 })
  })

  it.each(['ip', 'global'])('ne débite personne et ne consomme aucun autre compteur en cas de refus %s', async reason => {
    const p = { ...limits(), p_ip_limit: 1, p_global_limit: 1 }
    const other = { ...p, p_account_hash: key() }
    if (reason === 'global') other.p_ip_hash = key()
    else other.p_global_hash = key()
    const race = await Promise.all([reserve(p), reserve(other)])
    expect(race.filter(row => row.reason === null)).toHaveLength(1)
    const refused = race.findIndex(row => row.reason === reason)
    expect(refused).toBeGreaterThanOrEqual(0)
    const retry = refused === 0 ? p : other
    if (reason === 'global') retry.p_global_hash = key()
    else retry.p_ip_hash = key()
    expect(await reserve(retry)).toMatchObject({ reason: null, global_used: 1 })
  })

  it('une place abandonnée expire sans décompte ni clôture tardive', async () => {
    const p = limits()
    const first = await reserve(p)
    await db.from('onboarding_preview_reservations').update({ expires_at: '2000-01-01T00:00:00Z' })
      .eq('id', first.reservation_id).throwOnError()
    const second = await reserve(p)
    expect(second.reason).toBeNull()
    expect(await settle(p, first.reservation_id, true)).toBe(false)
    expect(await settle(p, second.reservation_id, true)).toBe(true)
    expect((await reserve(p)).reason).toBe('account')
  })
})
