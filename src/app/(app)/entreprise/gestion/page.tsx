import { redirect } from 'next/navigation'
import { getCurrentMembershipContext } from '@/lib/data/queries/membership'
import { createClient } from '@/lib/supabase/server'
import { chargerLivre } from '@/lib/gestion/livre'
import { payrollInputs, previousSettings, workingMonth } from '@/lib/gestion/dossier-server'
import { period } from '@/lib/gestion/dossier'
import { parisMonth } from '@/lib/gestion/periode'
import { Gestion } from './Gestion'

export default async function GestionPage({ searchParams }: { searchParams: Promise<{ mois?: string; vue?: string; sarah?: string }> }) {
  const user = await getCurrentMembershipContext()
  if (!user || user.roleSlug !== 'owner') redirect('/entreprise')
  const params = await searchParams
  const month = period.safeParse(params.mois).data ?? parisMonth()
  const tab = params.vue === 'paie' || params.vue === 'frais' || params.vue === 'echeances' ? params.vue : 'bilan'
  const org = user.organizationId
  const db = await createClient()
  const [company, ledger, work, payroll, priorSettings] = await Promise.all([
    db.from('organizations').select('name,siret,address_line1,address_line2,postal_code,city').eq('id', org).single(),
    chargerLivre(month,org), workingMonth(org,month), payrollInputs(org,month), previousSettings(org,month),
  ])
  const c = company.data
  const address = [c?.address_line1,c?.address_line2,c?.postal_code,c?.city].filter(Boolean).join(' ')
  return <Gestion key={org + month + tab + params.sarah} month={month} organisationId={org} company={c?.name ?? ''}
    address={address} siret={c?.siret ?? ''} priorSettings={priorSettings}
    ledger={ledger} work={work} payroll={payroll} initialTab={tab} prepared={params.sarah === '1'} />
}
