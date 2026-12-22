import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// Colonnes de public.quotes utilisées ou utilisables par les crons (voir supabase/migrations).
// La table n'a pas de colonne `reference` : la demander fait échouer toute la requête.
const QUOTE_COLUMNS = ['id', 'organization_id', 'client_id', 'number', 'title', 'status', 'total_ttc', 'sent_at', 'valid_until', 'is_archived']

const QUOTE = {
  id: 'quote-1',
  client_id: 'client-1',
  number: 'D-2026-014',
  total_ttc: 4200,
  sent_at: '2026-01-05T08:00:00Z',
  valid_until: '2026-01-12',
  client: { company_name: 'Martin SARL', first_name: null, last_name: null },
}

const proposeSarahAction = vi.fn()
const callAI = vi.fn()
const sendPush = vi.fn()
const recentKeys = new Set<string>()

function queryResult(table: string, columns: string, filters: Record<string, unknown>) {
  if (table === 'sarah_action_proposals') {
    return { data: recentKeys.has(String(filters.dedupe_key)) ? [{ id: 'proposal-1' }] : [], error: null }
  }
  if (table === 'organization_modules') {
    return { data: [{ organization_id: 'org-1', modules: { sarah_assistant: true } }], error: null }
  }
  if (table === 'quotes') {
    const unknown = columns
      .replace(/\w+:\w+\([^)]*\)/g, '')
      .split(',')
      .map(column => column.trim())
      .filter(column => column && !QUOTE_COLUMNS.includes(column))
    return unknown.length
      ? { data: null, error: { code: '42703', message: `column quotes.${unknown[0]} does not exist` } }
      : { data: [{ ...QUOTE }], error: null }
  }
  return { data: [], error: null }
}

function fakeAdmin() {
  return {
    from(table: string) {
      let columns = ''
      const filters: Record<string, unknown> = {}
      const builder: any = new Proxy({}, {
        get(_target, method: string) {
          if (method === 'then') {
            return (resolve: (value: unknown) => unknown) => resolve(queryResult(table, columns, filters))
          }
          return (...args: unknown[]) => {
            if (method === 'select') columns = String(args[0] ?? '')
            if (method === 'eq') filters[String(args[0])] = args[1]
            return builder
          }
        },
      })
      return builder
    },
  }
}

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeAdmin() }))
vi.mock('@/lib/cron-auth', () => ({ verifyCronSecret: () => true }))
vi.mock('@/lib/push', () => ({ sendPushToOrgPermission: (...args: unknown[]) => sendPush(...args) }))
vi.mock('@/lib/sarah/actions', () => ({ proposeSarahAction: (input: unknown) => proposeSarahAction(input) }))
vi.mock('@/lib/ai/callAI', () => ({ callAI: (input: unknown) => callAI(input) }))
vi.mock('@/lib/ai/business-context', () => ({
  getBusinessContext: vi.fn().mockResolvedValue({}),
  formatBusinessContextForPrompt: () => '',
}))

describe('devis dans les crons de Sarah', () => {
  beforeEach(() => {
    recentKeys.clear()
    sendPush.mockReset().mockResolvedValue(undefined)
    proposeSarahAction.mockReset().mockResolvedValue(null)
    callAI.mockReset().mockResolvedValue({ data: { choices: [{ message: { content: 'Brief' } }] } })
  })

  it('propose la relance et l’alerte d’expiration d’un devis envoyé', async () => {
    const { GET } = await import('@/app/api/cron/sarah-proactive/route')
    await GET(new NextRequest('http://localhost/api/cron/sarah-proactive'))

    const titles = proposeSarahAction.mock.calls.map(([input]) => input.title)
    expect(titles).toContain('Relancer D-2026-014')
    expect(titles).toContain('Vérifier D-2026-014')
  })

  it('ne notifie pas deux fois le même devis dans la semaine', async () => {
    proposeSarahAction.mockResolvedValue({ id: 'proposal-2', deep_link: '/finances' })
    recentKeys.add('quote-followup:quote-1')

    const { GET } = await import('@/app/api/cron/sarah-proactive/route')
    await GET(new NextRequest('http://localhost/api/cron/sarah-proactive'))

    const titles = proposeSarahAction.mock.calls.map(([input]) => input.title)
    expect(titles).toEqual(['Vérifier D-2026-014'])
    expect(sendPush).toHaveBeenCalledTimes(1)
  })

  it('mentionne le devis qui expire dans le brief du jour', async () => {
    const { GET } = await import('@/app/api/cron/sarah-daily-brief/route')
    await GET(new NextRequest('http://localhost/api/cron/sarah-daily-brief'))

    const prompt = callAI.mock.calls[0][0].request.body.messages[1].content
    expect(prompt).toContain('Devis expirant bientôt : D-2026-014 (Martin SARL')
  })
})
