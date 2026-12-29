import { createClient } from '@supabase/supabase-js'
import { beforeEach, expect, it, vi } from 'vitest'
import { GET } from '@/app/api/notifications/route'
import { createClient as sessionClient } from '@/lib/supabase/server'
import { getCurrentOrganizationId } from '@/lib/data/queries/clients'
import { getUserPermissions } from '@/lib/data/queries/membership'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/data/queries/clients', () => ({ getCurrentOrganizationId: vi.fn() }))
vi.mock('@/lib/data/queries/membership', () => ({ getUserPermissions: vi.fn() }))

const reads: string[] = []

beforeEach(() => {
  vi.clearAllMocks()
  reads.length = 0
  vi.mocked(getCurrentOrganizationId).mockResolvedValue('org-a')
  const client = createClient('https://atelier.invalid', 'test', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (url, init) => {
        const table = new URL(String(url)).pathname.split('/').pop()!
        reads.push(table)
        if (init?.method === 'HEAD') {
          const count = table === 'quote_requests' ? 3 : table === 'signature_link_requests' ? 2 : 0
          return new Response(null, { headers: { 'content-range': `*/${count}` } })
        }
        return Response.json(table === 'organizations' ? { decennale_enabled: false } : [])
      },
    },
  })
  vi.mocked(sessionClient).mockResolvedValue(client)
})

it('ne lit aucun dossier sans entreprise active', async () => {
  vi.mocked(getCurrentOrganizationId).mockResolvedValue(null)
  expect(await (await GET()).json()).toMatchObject({ total: 0, sarahAlertLines: [] })
  expect(reads).toEqual([])
})

it('limite les lectures au périmètre accordé et recalcule les droits à la requête suivante', async () => {
  vi.mocked(getUserPermissions).mockResolvedValueOnce(new Set(['leads.view'])).mockResolvedValueOnce(new Set(['quotes.view']))
  expect(await (await GET()).json()).toMatchObject({ total: 3, newRequests: 3, signatureLinkRequests: 0 })
  expect(reads.sort()).toEqual(['organizations', 'quote_requests'])
  reads.length = 0
  expect(await (await GET()).json()).toMatchObject({ total: 2, newRequests: 0, signatureLinkRequests: 2 })
  expect(reads.sort()).toEqual(['organizations', 'quotes', 'signature_link_requests'])
  expect(getUserPermissions).toHaveBeenCalledTimes(2)
})

it('conserve les demandes et signatures du dirigeant sans multiplier les vérifications', async () => {
  vi.mocked(getUserPermissions).mockResolvedValue(new Set(['*']))
  expect(await (await GET()).json()).toMatchObject({ total: 5, newRequests: 3, signatureLinkRequests: 2 })
  expect(getUserPermissions).toHaveBeenCalledTimes(1)
})
