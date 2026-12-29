import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { groupHours, emptyDraft, paySettingsSchema, saveSchema } from './dossier'
import { periodeLivre } from './livre-model'

export async function workingMonth(organisationId: string, month: string) {
  const db = await createClient()
  const { data, error } = await db.from('management_months').select('draft,revision')
    .eq('organization_id', organisationId).eq('period', month + '-01').maybeSingle()
  if (error) return null
  if (!data) return { draft: emptyDraft(), revision: 0 }
  const parsed = saveSchema.safeParse({ organisationId, month, revision: data.revision, draft: data.draft })
  return parsed.success ? parsed.data : null
}

// Only non-personal defaults, never another month's pay, notes or banking details.
export async function previousSettings(organisationId:string, month:string) {
  const db = await createClient()
  const { data, error } = await db.from('management_months').select('period,settings:draft->paySettings')
    .eq('organization_id',organisationId).lt('period',month+'-01').not('draft->paySettings','is',null)
    .order('period',{ascending:false}).limit(1).maybeSingle()
  if (error || !data) return null
  const checked = paySettingsSchema.safeParse(data.settings)
  return checked.success ? { month:data.period.slice(0,7), settings:checked.data } : null
}

export async function payrollInputs(org: string, month: string) {
  const db = await createClient()
  const { debut, fin } = periodeLivre(month)
  const [accounts, individuals] = await Promise.all([
    db.from('memberships').select('user_id', {count:'exact'}).eq('organization_id',org).eq('is_active',true),
    db.from('chantier_equipe_membres').select('id, prenom, name, profile_id', {count:'exact'}).eq('organization_id',org),
  ])
  if (accounts.error || individuals.error || individuals.data.length !== individuals.count || accounts.data.length !== accounts.count) return null
  const users = accounts.data.map(row => row.user_id)
  const profiles = await db.from('profiles').select('id,full_name').in('id', users)
  if (profiles.error) return null
  const linked = new Map(individuals.data.filter(p => p.profile_id && users.includes(p.profile_id)).map(p => [p.id, p.profile_id]))
  const people = [
    ...profiles.data.map(p => ({id:'user:' + p.id, name: p.full_name || 'Compte sans nom'})),
    ...individuals.data.filter(p => !linked.has(p.id)).map(p => ({id:'member:' + p.id, name: [p.prenom, p.name].filter(Boolean).join(' ')})),
  ]
  const rows = []
  for (;;) {
    const result = await db.from('chantier_pointages').select('id,date,member_id,user_id,hours,chantiers!inner(organization_id)', {count:'exact'})
      .eq('chantiers.organization_id',org).gte('date',debut).lte('date',fin).order('date').order('id').range(rows.length, rows.length + 499)
    if (result.error || result.count === null) return null
    for (const row of result.data) {
      const account = row.member_id && linked.get(row.member_id)
      rows.push(account ? { ...row, member_id:null, user_id:account } : row)
    }
    if (rows.length === result.count) break
    if (!result.data.length || rows.length > result.count) return null
  }
  if (new Set(rows.map(r => r.id)).size !== rows.length) return null
  return groupHours(people, rows)
}
