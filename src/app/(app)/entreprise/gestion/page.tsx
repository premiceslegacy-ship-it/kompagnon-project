import { redirect } from 'next/navigation'
import { getCurrentMembershipContext } from '@/lib/data/queries/membership'
import { getOrganizationShell } from '@/lib/data/queries/organization'
import { chargerLivre } from '@/lib/gestion/livre'
import { payrollInputs, workingMonth } from '@/lib/gestion/dossier-server'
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
  const [company, ledger, work, payroll] = await Promise.all([
    getOrganizationShell(), chargerLivre(month,org), workingMonth(org,month), payrollInputs(org,month),
  ])
  return <Gestion key={org + month + tab + params.sarah} month={month} organisationId={org} company={company?.name ?? ''}
    ledger={ledger} work={work} payroll={payroll} initialTab={tab} prepared={params.sarah === '1'} />
}
