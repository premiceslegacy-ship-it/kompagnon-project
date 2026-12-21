import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  getCurrentMembershipContext: vi.fn(),
  sendAuthEmail: vi.fn(),
  buildOrganizationExportBundle: vi.fn(),
  cleanupOrganizationExports: vi.fn(),
  revalidatePath: vi.fn(),
  OrganizationExportTooLargeError: class extends Error {},
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }))
vi.mock('@/lib/data/queries/membership', () => ({
  getCurrentMembershipContext: mocks.getCurrentMembershipContext,
}))
vi.mock('@/lib/email', () => ({ sendAuthEmail: mocks.sendAuthEmail }))
vi.mock('@/lib/email/templates', () => ({
  buildOrganizationExportReadyEmail: vi.fn(() => ({ subject: 'Export prêt', html: '<p>Export</p>' })),
}))
vi.mock('@/lib/organization-exports/build', () => ({
  buildOrganizationExportBundle: mocks.buildOrganizationExportBundle,
  cleanupOrganizationExports: mocks.cleanupOrganizationExports,
  OrganizationExportTooLargeError: mocks.OrganizationExportTooLargeError,
}))

import { createOrganizationExport } from '@/lib/data/mutations/organization-exports'

const organizationId = '11111111-1111-4111-8111-111111111111'
const visibleSizeError = 'Export trop volumineux : la limite de 48 Mo est dépassée.'
const genericExportError = "L'export n'a pas pu etre genere."
const recoveryError = "Impossible de vérifier l'état des exports. Réessayez plus tard."

function configureAdminClient(staleRecoveryError: { message: string } | null = null, mode: 'busy' | 'stale' | 'normal' = 'normal') {
  const remove = vi.fn(async () => ({ error: null }))
  const updates: Array<Record<string, unknown>> = []
  const activityInserts: Array<Record<string, unknown>> = []
  let updateCount = 0

  const client = {
    from(table: string) {
      let operation = ''
      const query = {
        select() { return query },
        eq() { return query },
        lt() { return query },
        update(value: Record<string, unknown>) {
          operation = 'update'
          updates.push(value)
          updateCount += 1
          return query
        },
        insert(value: Record<string, unknown>) {
          operation = 'insert'
          if (table === 'activity_log') activityInserts.push(value)
          return query
        },
        async single() {
          if (table === 'organizations') {
            return { data: { id: organizationId, name: 'Test Org', logo_url: null }, error: null }
          }
          if (table === 'organization_exports' && operation === 'insert') {
            if (mode === 'busy') return { data: null, error: { code: '23505' } }
            return { data: { id: 'export-1' }, error: null }
          }
          return { data: null, error: { message: 'Unexpected single query' } }
        },
        async maybeSingle() {
          if (table === 'organization_exports' && mode === 'stale' && operation !== 'update') {
            return { data: { status: 'failed' }, error: null }
          }
          if (table === 'organization_exports' && mode === 'normal') {
            return { data: { id: 'export-1' }, error: null }
          }
          return { data: null, error: null }
        },
        then(resolve: (result: { data: null; error: { message: string } | null }) => unknown) {
          const error = table === 'organization_exports' && operation === 'update' && updateCount === 1
            ? staleRecoveryError
            : null
          return Promise.resolve({ data: null, error }).then(resolve)
        },
      }
      return query
    },
    storage: {
      from() {
        return {
          upload: async () => ({ error: null }),
          createSignedUrl: async () => ({ data: { signedUrl: 'https://download.test/export' }, error: null }),
          remove,
        }
      },
    },
  }

  mocks.createAdminClient.mockReturnValue(client)
  return { updates, activityInserts, remove }
}

describe('organization export mutation failures', () => {
  beforeEach(() => {
    mocks.createAdminClient.mockReset()
    mocks.getCurrentMembershipContext.mockResolvedValue({
      organizationId,
      userId: 'owner-1',
      roleSlug: 'owner',
      email: 'owner@example.test',
    })
    mocks.buildOrganizationExportBundle.mockReset()
    mocks.cleanupOrganizationExports.mockReset()
    mocks.revalidatePath.mockReset()
    mocks.sendAuthEmail.mockReset()
  })

  it('does not start another build if a parallel request won the reservation', async () => {
    configureAdminClient(null, 'busy')
    expect((await createOrganizationExport()).error).toContain('déjà en cours')
    expect(mocks.buildOrganizationExportBundle).not.toHaveBeenCalled()
  })

  it('never sends a link after another request reclaimed the stale job', async () => {
    const { remove } = configureAdminClient(null, 'stale')
    mocks.buildOrganizationExportBundle.mockResolvedValue({
      bundlePath: 'stale.zip', sizeBytes: 2, buffer: new Uint8Array(2), summary: { warnings: [] },
    })
    expect((await createOrganizationExport()).error).toBe(genericExportError)
    expect(mocks.sendAuthEmail).not.toHaveBeenCalled()
    expect(remove).toHaveBeenCalledWith(['stale.zip'])
  })

  it('keeps the downloadable archive if cleanup fails after publication', async () => {
    const { remove, updates } = configureAdminClient()
    mocks.buildOrganizationExportBundle.mockResolvedValue({
      bundlePath: 'ready.zip', sizeBytes: 2, buffer: new Uint8Array(2), summary: { warnings: [] },
    })
    mocks.sendAuthEmail.mockResolvedValue({ error: null })
    mocks.cleanupOrganizationExports.mockRejectedValue(new Error('cleanup failed'))
    expect((await createOrganizationExport()).error).toBeNull()
    expect(mocks.sendAuthEmail).toHaveBeenCalledOnce()
    expect(updates.some(update => update.status === 'ready')).toBe(true)
    expect(remove).not.toHaveBeenCalled()
  })

  it('shows the bounded-size reason while persisting only a safe client message', async () => {
    const { updates, activityInserts } = configureAdminClient()
    mocks.buildOrganizationExportBundle.mockRejectedValue(
      new mocks.OrganizationExportTooLargeError(visibleSizeError),
    )

    const result = await createOrganizationExport()

    expect(result).toEqual({ error: visibleSizeError, warning: null })
    expect(updates.at(-1)?.error_message).toBe(visibleSizeError)
    expect(activityInserts[0]?.metadata).toEqual({ error_message: visibleSizeError })
  })

  it('does not expose raw provider errors in the action result or export history', async () => {
    const { updates, activityInserts } = configureAdminClient()
    mocks.buildOrganizationExportBundle.mockRejectedValue(new Error('internal database endpoint'))

    const result = await createOrganizationExport()

    expect(result).toEqual({ error: genericExportError, warning: null })
    expect(updates.at(-1)?.error_message).toBe(genericExportError)
    expect(activityInserts[0]?.metadata).toEqual({ error_message: genericExportError })
  })

  it('fails closed when stale-processing recovery cannot be persisted', async () => {
    const { updates } = configureAdminClient({ message: 'database unavailable' })

    const result = await createOrganizationExport()

    expect(result).toEqual({ error: recoveryError, warning: null })
    expect(updates).toHaveLength(1)
    expect(mocks.buildOrganizationExportBundle).not.toHaveBeenCalled()
  })
})
