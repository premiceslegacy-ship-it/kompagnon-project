import { redirect } from 'next/navigation'
import { getSetupOwner } from '@/lib/setup/access'
import { createClient } from '@/lib/supabase/server'
import { CompanyForm, SetupStartView } from './SetupViews'
import { saveSetupCompany } from './actions'

export default async function SetupStart({ searchParams }: { searchParams: Promise<{ etape?: string }> }) {
  const owner = await getSetupOwner()
  if (!owner) redirect('/activation')
  if ((await searchParams).etape !== 'entreprise') return <SetupStartView />
  const db = await createClient()
  const { data, error } = await db.from('organizations')
    .select('name,business_activity_id,siret,address_line1,postal_code,city,vat_number,is_vat_subject,iban,email,forme_juridique,updated_at')
    .eq('id', owner.organizationId).single()
  if (error || !data) throw new Error('Impossible de charger votre entreprise.')
  const { name, business_activity_id, updated_at, ...company } = data
  return <CompanyForm name={name} activityId={business_activity_id} organizationId={owner.organizationId}
    company={company} save={saveSetupCompany.bind(null, updated_at)} />
}
