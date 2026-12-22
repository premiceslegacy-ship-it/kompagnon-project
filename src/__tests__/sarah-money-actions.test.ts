import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  permissions: new Set<string>(),
}))

vi.mock('@/lib/data/queries/membership', () => ({
  hasPermission: async (key: string) => state.permissions.has(key),
  getCurrentMembershipContext: async () => null,
}))

// Client Supabase minimal : les filtres eq / in / neq s'appliquent vraiment,
// pour que le cloisonnement par organisation soit testé et pas seulement supposé.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from(table: string) {
      let rows = [...(state.tables[table] ?? [])]
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => { rows = rows.filter(row => row[column] === value); return query },
        neq: (column: string, value: unknown) => { rows = rows.filter(row => row[column] !== value); return query },
        in: (column: string, values: unknown[]) => { rows = rows.filter(row => values.includes(row[column])); return query },
        limit: (count: number) => { rows = rows.slice(0, count); return query },
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        then: (resolve: (value: { data: unknown; error: null }) => unknown) => resolve({ data: rows, error: null }),
      }
      return query
    },
  }),
}))

import { prepareSarahAction, SARAH_PREPARED_ACTION_TYPES, type SarahPreparation } from '@/lib/sarah/proposal-prep'
import { deepLinkForSarahAction, normalizeSarahActionType, resolveSarahActionRisk } from '@/lib/sarah/actions'
import { todayParis } from '@/lib/utils'

const ORG = 'org-1'
const quote = {
  id: 'q1', organization_id: ORG, number: 'DEV-2026-0012', title: 'Salle de bain', status: 'accepted',
  total_ht: 10000, total_ttc: 12000, client: { company_name: 'Dupont' },
}
const chantier = { id: 'c1', organization_id: ORG, title: 'Rénovation Dupont', quote_id: 'q1' }
const julie = { id: 'm1', organization_id: ORG, prenom: 'Julie', name: 'Martin' }
const marc = { id: 'm2', organization_id: ORG, prenom: 'Marc', name: 'Petit' }

const ready = (result: SarahPreparation) => {
  if (!result.ok) throw new Error(result.reply)
  return result
}
const reply = (result: SarahPreparation) => (result.ok ? '' : result.reply)

beforeEach(() => {
  state.tables = {
    quotes: [quote],
    chantiers: [chantier],
    invoices: [],
    chantier_equipe_membres: [julie, marc],
    chantier_pointages: [],
  }
  state.permissions = new Set([
    'invoices.create', 'invoices.create_solde', 'invoices.create_situation',
    'chantiers.create', 'chantiers.manage_pointages',
  ])
})

describe('routage des nouvelles actions', () => {
  it('exige toujours un clic, même déclarées low', () => {
    for (const type of SARAH_PREPARED_ACTION_TYPES) {
      expect(resolveSarahActionRisk(type, 'low')).toBe('medium')
    }
  })

  it('reconnaît les alias du modèle', () => {
    expect(normalizeSarahActionType('facture_acompte')).toBe('deposit_invoice')
    expect(normalizeSarahActionType('facture_solde')).toBe('balance_invoice')
    expect(normalizeSarahActionType('create_situation')).toBe('situation_invoice')
    expect(normalizeSarahActionType('quote_to_chantier')).toBe('chantier_from_quote')
    expect(normalizeSarahActionType('pointage_team')).toBe('pointage_batch')
  })

  it('pointe vers le bon écran', () => {
    expect(deepLinkForSarahAction('deposit_invoice', { quote_id: 'q1' })).toBe('/finances')
    expect(deepLinkForSarahAction('pointage_batch', { chantier_id: 'c1' })).toBe('/chantiers/c1')
  })

  it('refuse sans la permission', async () => {
    state.permissions = new Set()
    for (const type of SARAH_PREPARED_ACTION_TYPES) {
      const result = await prepareSarahAction(ORG, type, { quote_id: 'q1', chantier_id: 'c1' })
      expect(reply(result)).toMatch(/^Ton rôle/)
    }
  })

  it('ne voit pas le devis d’une autre organisation', async () => {
    const result = await prepareSarahAction('org-2', 'deposit_invoice', { quote_id: 'q1', rate: 30 })
    expect(reply(result)).toContain('Je ne retrouve pas ce devis')
  })
})

describe('acompte et solde', () => {
  it('écrit le montant depuis la base et ignore le texte du modèle', async () => {
    const result = ready(await prepareSarahAction(ORG, 'deposit_invoice', { quote_id: 'q1', rate: '30 %', amount: 1 }))
    expect(result.description).toContain('DEV-2026-0012 (Dupont)')
    expect(result.description).toContain('3 600,00 € TTC')
    expect(result.payload).toEqual({ quote_id: 'q1', rate: 30 })
  })

  it('demande le taux quand il manque', async () => {
    expect(reply(await prepareSarahAction(ORG, 'deposit_invoice', { quote_id: 'q1' }))).toContain('Quel pourcentage')
  })

  it('refuse un devis non accepté', async () => {
    state.tables.quotes = [{ ...quote, status: 'sent' }]
    expect(reply(await prepareSarahAction(ORG, 'deposit_invoice', { quote_id: 'q1', rate: 30 }))).toContain('pas encore accepté')
    expect(reply(await prepareSarahAction(ORG, 'balance_invoice', { quote_id: 'q1' }))).toContain('pas encore accepté')
  })

  it('ne crée pas un second brouillon d’acompte', async () => {
    state.tables.invoices = [{ organization_id: ORG, quote_id: 'q1', invoice_type: 'acompte', status: 'draft' }]
    expect(reply(await prepareSarahAction(ORG, 'deposit_invoice', { quote_id: 'q1', rate: 30 }))).toContain('existe déjà')
    expect(reply(await prepareSarahAction(ORG, 'balance_invoice', { quote_id: 'q1' }))).toContain('en brouillon')
  })

  it('prépare le solde, sauf s’il existe déjà', async () => {
    expect(ready(await prepareSarahAction(ORG, 'balance_invoice', { quote_id: 'q1' })).payload).toEqual({ quote_id: 'q1' })
    state.tables.invoices = [{ organization_id: ORG, quote_id: 'q1', invoice_type: 'solde', status: 'sent' }]
    expect(reply(await prepareSarahAction(ORG, 'balance_invoice', { quote_id: 'q1' }))).toContain('existe déjà')
  })
})

describe('situation de travaux', () => {
  it('déduit ce qui est déjà facturé', async () => {
    state.tables.invoices = [{ organization_id: ORG, quote_id: 'q1', invoice_type: 'situation', status: 'sent', total_ht: 3000, cumulative_pct: 30 }]
    const result = ready(await prepareSarahAction(ORG, 'situation_invoice', { chantier_id: 'c1', progress_rate: 60 }))
    expect(result.description).toContain('3 000,00 € HT')
    expect(result.payload).toEqual({ chantier_id: 'c1', progress_rate: 60, retention_pct: 0 })
  })

  it('refuse un avancement déjà facturé, ou 100 %', async () => {
    state.tables.invoices = [{ organization_id: ORG, quote_id: 'q1', invoice_type: 'situation', status: 'sent', total_ht: 6000, cumulative_pct: 60 }]
    expect(reply(await prepareSarahAction(ORG, 'situation_invoice', { chantier_id: 'c1', progress_rate: 50 }))).toContain('déjà facturé 60 %')
    expect(reply(await prepareSarahAction(ORG, 'situation_invoice', { chantier_id: 'c1', progress_rate: 100 }))).toContain('solde')
  })
})

describe('chantier depuis un devis', () => {
  it('reprend client et budget du devis', async () => {
    state.tables.chantiers = []
    const result = ready(await prepareSarahAction(ORG, 'chantier_from_quote', { quote_id: 'q1' }))
    expect(result.description).toContain('10 000,00 € HT')
  })

  it('n’ouvre pas deux fois le même chantier', async () => {
    expect(reply(await prepareSarahAction(ORG, 'chantier_from_quote', { quote_id: 'q1' }))).toContain('existe déjà')
  })
})

describe('pointage d’équipe', () => {
  it('résume qui, combien et quel jour', async () => {
    const result = ready(await prepareSarahAction(ORG, 'pointage_batch', {
      chantier_id: 'c1', entries: [{ member_id: 'm1', hours: 8 }, { member_id: 'm2', hours: '7,5' }],
    }))
    expect(result.label).toBe('Pointer 2 personnes')
    expect(result.description).toContain('Julie Martin 8 h, Marc Petit 7.5 h')
    expect(result.description).toContain('15.5 h au total')
    expect(result.payload.date).toBe(todayParis())
  })

  it('signale les heures déjà saisies', async () => {
    state.tables.chantier_pointages = [{ chantier_id: 'c1', member_id: 'm1', date: todayParis(), hours: 4 }]
    const result = ready(await prepareSarahAction(ORG, 'pointage_batch', { chantier_id: 'c1', entries: [{ member_id: 'm1', hours: 4 }] }))
    expect(result.description).toContain('Julie Martin a déjà 4 h')
  })

  it('ne devine ni les heures, ni les personnes, ni le futur', async () => {
    expect(reply(await prepareSarahAction(ORG, 'pointage_batch', { chantier_id: 'c1', entries: [{ member_id: 'm1' }] }))).toContain('Combien d’heures')
    expect(reply(await prepareSarahAction(ORG, 'pointage_batch', { chantier_id: 'c1', entries: [{ member_id: 'inconnu', hours: 8 }] }))).toContain('pas retrouvé')
    expect(reply(await prepareSarahAction(ORG, 'pointage_batch', { chantier_id: 'c1', date: '2999-01-01', entries: [{ member_id: 'm1', hours: 8 }] }))).toContain('future')
  })
})
