import { beforeEach, describe, expect, it, vi } from 'vitest'
import { issueBulletin, listBulletins, listPayBases, readBulletin } from '@/app/(app)/entreprise/gestion/bulletins'
import { calculBulletin, obligatoires, type Bulletin, type Details } from '@/lib/gestion/bulletin'
import type { Pay } from '@/lib/gestion/dossier'

const mocks = vi.hoisted(() => ({
  membership: vi.fn(), rate: vi.fn(), monthRow: vi.fn(), sessionRpc: vi.fn(), issueRpc: vi.fn(),
}))
vi.mock('@/lib/data/queries/membership', () => ({ getCurrentMembershipContext: mocks.membership }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.rate }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const filters: Record<string, unknown> = {}
      const query = {
        select: () => query,
        eq: (key: string, value: unknown) => { filters[key] = value; return query },
        maybeSingle: () => mocks.monthRow(filters),
      }
      return query
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      const query = { maybeSingle: () => query, overrideTypes: () => mocks.sessionRpc(name, args) }
      return query
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: (name: string, args: Record<string, unknown>) => ({ single: () => ({ overrideTypes: () => mocks.issueRpc(name, args) }) }),
  }),
}))

const organisationId = 'c27eb25b-0b63-420a-af41-8980e0fc7c80'
const userId = 'e089539f-e6f0-4779-aa27-8ea437868040'
const id = '97ad75ca-8138-4250-a4a1-a2ea9452e420'
const previous = 'b54d1543-0c86-4e20-962b-613759d532d2'
const month = '2026-02'
const scope = { organisationId, month }
const pay: Pay = {
  id: '43165eae-102f-45bc-91c3-0d892525afcc', name: 'Salariée exemple', person: null,
  base: 16000, rate: 1250, overtime: 0, premium: 0, extra: 0, extraPremium: 0,
  bonus: 0, deduction: 0, absence: 0, leave: 0, expenses: 0, advance: 0, notes: 'Note privée fictive',
}
const details: Details = {
  profile: { contract:'CDI', time:'plein', role:'ouvrier', regime:'general', fund:'entreprise', health:'dispense', overtimeRule:'legal', retirement:'t1', minimum:1202, ordinaryMonth:true },
  employer: 'Atelier exemple', address: 'Rue du Test', siret: '12345678901237', ape: '4399C',
  agreement: 'Convention de la fixture', job: 'Maçonne', classification: 'Niveau II', employeeCode: 'EX-001',
  start: '2026-02-01', end: '2026-02-28', paymentDate: '2026-03-05',
  bonusLabel: '', deductionLabel: '', leaveDates: '', leaveIncluded: 0, expenseLabel: '',
  lines: obligatoires.map(code => {
    const rate = ({ vieillessePlaf:6900, vieillesse:400, retraiteT1:4010, csgDed:6800, csgNon:2900 } as Record<string,number>)[code] ?? 0
    const employer = code === 'vieillessePlaf' ? 17100 : code === 'vieillesse' ? 4220 : code.startsWith('csg') ? 0 : 1000
    return { code, base:200000, rate, employee:rate * 2, employer }
  }),
  reliefEmployee: 0, reliefEmployer: 0, netSocial: 180000, taxable: 190000, exempt: 0, pasBase: 190000, pasRate: 0,
  priorTaxable: 0, priorExempt: 0, priorPas: 0, gain: 0,
}
const request = { ...scope, revision: 3, payId: pay.id, confirmed: true, control:{ net:157980, cost:226320 }, details, previousId: null }
const bulletin = { month, pay: { ...pay, notes: '' }, details, totals: calculBulletin(pay, details) }
const newest = { id, chain_id: previous, version: 2, issued_at: '2026-03-08T10:00:00Z', bulletin }
const older = { id: previous, chain_id: previous, version: 1, issued_at: '2026-03-07T10:00:00Z', bulletin }

beforeEach(() => {
  vi.resetAllMocks()
  mocks.membership.mockResolvedValue({ roleSlug: 'owner', organizationId: organisationId, userId })
  mocks.rate.mockResolvedValue({ allowed: true })
  mocks.monthRow.mockImplementation(async filters => ({
    data: filters.organization_id === organisationId && filters.period === month + '-01' && filters.revision === 3
      ? { draft: { pay: [pay] } } : null,
    error: null,
  }))
  mocks.issueRpc.mockImplementation(async (_name, args: { p_bulletin: Bulletin }) => ({
    data: { ...newest, bulletin: args.p_bulletin }, error: null,
  }))
})

describe('Archives de bulletins', () => {
  it('ne transmet à la préparation que les bases rattachées de la dernière version, sans données fiscales', async () => {
    const person = 'member:'+id
    const changed = {...newest,ordinal:'12',bulletin:{...bulletin,pay:{...pay,person,rate:1560}}}
    mocks.sessionRpc.mockResolvedValueOnce({data:[changed,{...older,ordinal:'11',bulletin:{...bulletin,pay:{...pay,person}}},{...older,chain_id:id,ordinal:'10'}]})
      .mockResolvedValueOnce({data:[]})
    expect(await listPayBases(scope)).toEqual({ok:true,items:[{person,base:16000,rate:1560}]})
    expect(await listPayBases({...scope,organisationId:previous})).toMatchObject({ok:false})
    mocks.membership.mockResolvedValueOnce({roleSlug:'admin',organizationId:organisationId})
    expect(await listPayBases(scope)).toMatchObject({ok:false})
  })
  it('archive le brut préparé à la bonne révision, sans recopier la note du salarié', async () => {
    const result = await issueBulletin({ ...request, previousId: previous })
    expect(result).toMatchObject({
      ok: true,
      issued: { chainId: previous, version: 2, bulletin: { pay: { notes: '' }, totals: { gross: 200000 } } },
    })
    expect(pay.notes).toBe('Note privée fictive')
    expect(await issueBulletin({ ...request, revision: 2 })).toMatchObject({ ok: false, error: expect.stringMatching(/a changé/) })
  })

  it('refuse une part patronale vieillesse erronée même si le total fourni a aussi été modifié', async () => {
    for (const code of ['vieillesse','vieillessePlaf']) {
      const lines = details.lines.map(l=>l.code===code ? {...l,employer:l.employer-1} : l)
      const result = await issueBulletin({...request,details:{...details,lines},control:{...request.control,cost:226319}})
      expect(result).toMatchObject({ok:false,error:expect.stringMatching(/part patronale.*Vieillesse/)})
    }
  })

  it('refuse la paie non confirmée, les champs client substitués et les cotisations incohérentes', async () => {
    for (const input of [
      { ...request, confirmed: false },
      { ...request, control:undefined },
      { ...request, control:{...request.control, net:157979} },
      { ...request, control:{...request.control, cost:226319} },
      { ...request, details:{...details,profile:{...details.profile,ordinaryMonth:false}} },
      { ...request, pay: { ...pay, rate: 1 } },
      { ...request, details: { ...details, lines: [] } },
    ]) {
      expect(await issueBulletin(input)).toMatchObject({ ok: false })
    }
  })

  it('lit toutes les pages descendantes sans arrondir le curseur ni masquer une page indisponible', async () => {
    const headOrdinal = '9007199254740993'
    const tailOrdinal = '9007199254740992'
    function pages(cursor: unknown, unavailable: boolean) {
      if (cursor === null) return { data: [{ ...newest, ordinal: headOrdinal }], error: null }
      if (!unavailable && cursor === headOrdinal) return { data: [{ ...older, ordinal: tailOrdinal }], error: null }
      if (!unavailable && cursor === tailOrdinal) return { data: [], error: null }
      return { data: null, error: { code: 'PGRST202' } }
    }
    mocks.sessionRpc.mockImplementation(async (_name, args) => pages(args.p_before, false))
    expect(await listBulletins(scope)).toMatchObject({ ok: true, items: [{ id }, { id: previous }] })
    mocks.sessionRpc.mockImplementation(async (_name, args) => pages(args.p_before, true))
    expect(await listBulletins(scope)).toEqual({ ok: false, error: expect.stringMatching(/pas accessibles/) })
  })

  it('refuse la récupération PDF hors période, hors entreprise ou après limitation', async () => {
    mocks.sessionRpc.mockImplementation(async (_name, args) => ({
      data: args.p_org === organisationId && args.p_period === month + '-01' && args.p_id === id ? newest : null,
      error: null,
    }))
    expect(await readBulletin({ ...scope, id })).toMatchObject({ ok: true, issued: { id, chainId: previous, version: 2 } })
    expect(await readBulletin({ ...scope, month: '2026-03', id })).toMatchObject({ ok: false, error: expect.stringMatching(/n’existe pas/) })
    expect(await readBulletin({ ...scope, organisationId: previous, id })).toMatchObject({ ok: false, error: expect.stringMatching(/propriétaire/) })
    mocks.rate.mockResolvedValue({ allowed: false })
    expect(await readBulletin({ ...scope, id })).toMatchObject({ ok: false, error: expect.stringMatching(/temporairement/) })
  })
})
