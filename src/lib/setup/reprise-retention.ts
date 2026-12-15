import type { SupabaseClient } from '@supabase/supabase-js'

/** Daily cleanup of disposable staging only. Keep the confirmed effects and their provenance. */
export async function purgeExpiredRepriseSources(db: SupabaseClient, now: string) {
  const {data,error} = await db.from('setup_reprise_job_sources')
    .select('id,job_id,organization_id,storage_path,setup_reprise_jobs!inner(expires_at,status)')
    .lt('setup_reprise_jobs.expires_at',now).in('setup_reprise_jobs.status',['expired','confirmed','deferred'])
    .order('id').limit(200)
  if (error || !data?.length) return {count:0,error}
  for (const row of data) {
    const [org,job,filename,...extra] = row.storage_path.split('/')
    if (org!==row.organization_id || job!==row.job_id || extra.length || !['csv','xlsx','pdf'].some(ext=>filename===row.id+'.'+ext)) return {count:0,error:{message:'Unexpected staging object path'}}
  }
  const removed = await db.storage.from('setup-reprise-source').remove(data.map(r=>r.storage_path))
  if (removed.error) return {count:0,error:{message:'Could not retire staging objects'}}
  return db.from('setup_reprise_job_sources').delete({count:'exact'}).in('id',data.map(r=>r.id))
}
