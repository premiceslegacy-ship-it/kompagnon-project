import { redirect } from 'next/navigation'
import { getRepriseSnapshot } from '@/lib/setup/reprise-queries'
import RepriseClient from './RepriseClient'

export const dynamic = 'force-dynamic'

export default async function ReprisePage() {
  const snapshot = await getRepriseSnapshot()
  if (!snapshot) redirect('/activation')
  return <RepriseClient initialSnapshot={snapshot} />
}
