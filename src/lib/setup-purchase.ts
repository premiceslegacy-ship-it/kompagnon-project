import { createAdminClient } from '@/lib/supabase/admin'

export type SetupOwnerLookup =
  | { organizationId: string; error: null }
  | { organizationId: null; error: 'missing' | 'ambiguous' | 'unavailable' }

type SetupOwnerRow = {
  organization_id: string
  accepted_at: string | null
  roles: { slug: string } | Array<{ slug: string }> | null
}

export async function lookupSingleVerifiedSetupOwner(userId: string): Promise<SetupOwnerLookup> {
  const { data, error } = await createAdminClient()
    .from('memberships')
    .select('organization_id, accepted_at, roles!inner(slug)')
    .eq('user_id', userId)
    .eq('is_active', true)
    .eq('roles.slug', 'owner')
    .not('accepted_at', 'is', null)
  if (error) return { organizationId: null, error: 'unavailable' }

  const rows = (data ?? []) as unknown as SetupOwnerRow[]
  const owners = rows.filter((row) => {
    const role = Array.isArray(row.roles) ? row.roles[0] : row.roles
    return typeof row.organization_id === 'string' && Boolean(row.accepted_at) && role?.slug === 'owner'
  })
  if (owners.length === 0) return { organizationId: null, error: 'missing' }
  if (owners.length !== 1) return { organizationId: null, error: 'ambiguous' }
  return { organizationId: owners[0].organization_id, error: null }
}
