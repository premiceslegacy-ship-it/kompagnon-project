'use server'

import { getCurrentMembershipContext } from '@/lib/data/queries/membership'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkRateLimit } from '@/lib/rate-limit'
import { saveSchema } from '@/lib/gestion/dossier'

export async function saveMonth(input: unknown) {
  const user = await getCurrentMembershipContext()
  if (!user || user.roleSlug !== 'owner') return { error: 'Cette opération est réservée au propriétaire.' }
  const parsed = saveSchema.safeParse(input)
  if (!parsed.success || parsed.data.organisationId !== user.organizationId) return { error: 'Vérifie la période et les champs du dossier.' }
  const { month, draft, revision } = parsed.data
  const limit = await checkRateLimit({ scope:'management_month', identifier:user.userId, limit:90, windowSeconds:60 })
  if (!limit.allowed) return { error: 'Trop de modifications. Réessaie dans une minute.' }
  const result = await createAdminClient().rpc('save_management_month', {
    p_user:user.userId, p_org:user.organizationId, p_period:month + '-01', p_revision:revision, p_draft:draft,
  })
  if (result.error) return { error: 'Le dossier n’a pas pu être enregistré. Réessaie.' }
  if (result.data === null) return { error: 'Le dossier a changé dans un autre onglet. Recharge la page avant de continuer.' }
  return { revision: Number(result.data) }
}
