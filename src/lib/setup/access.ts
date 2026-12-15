import { getCurrentMembershipContext } from '@/lib/data/queries/membership'
import { getOrganizationEntitlement } from '@/lib/data/queries/subscription-access'

/** Le choix de l’offre ou un identifiant dans l’URL ne donnent aucun droit. */
export async function getSetupOwner() {
  const member = await getCurrentMembershipContext()
  if (member?.roleSlug !== 'owner') return null
  const access = await getOrganizationEntitlement(member.organizationId)
  return access?.billingModel === 'setup' && access.accessStatus === 'active' ? member : null
}
