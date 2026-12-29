import { describe, expect, it } from 'vitest'
import { calculBulletin, validerBulletin, type Details, type Line } from '@/lib/gestion/bulletin'
import type { Pay } from '@/lib/gestion/dossier'
import { smicHoraire } from '@/lib/gestion/profil-paie'

const month = '2028-02'
const pay: Pay = {
  id: '00000000-0000-4000-8000-000000000001', name: 'Salariée exemple', person: null,
  base: 16000, rate: 1250, overtime: 350, premium: 25, extra: 100, extraPremium: 50,
  bonus: 5000, deduction: 1234, absence: 700, leave: 3, expenses: 1235, advance: 10000, notes: '',
}
const lines: Line[] = [
  { code: 'maladie', base: 210000, rate: 0, employee: 0, employer: 11000 },
  { code: 'atmp', base: 200000, rate: 0, employee: 0, employer: 2500 },
  { code: 'vieillessePlaf', base: 180000, rate: 6525, employee: 11745, employer: 16000 },
  { code: 'vieillesse', base: 200000, rate: 500, employee: 1000, employer: 3000 },
  { code: 'retraiteT1', base: 200000, rate: 2500, employee: 5000, employer: 6000 },
  { code: 'famille', base: 200000, rate: 0, employee: 0, employer: 7500 },
  { code: 'chomage', base: 200000, rate: 0, employee: 0, employer: 8000 },
  { code: 'csgDed', base: 200000, rate: 6000, employee: 12000, employer: 0 },
  { code: 'csgNon', base: 200000, rate: 2075, employee: 4150, employer: 0 },
]
const mutuelle: Line = { code: 'mutuelle', base: 101, rate: 50000, employee: 51, employer: 850 }
const prevoyance: Line = { code: 'prevoyance', base: 50000, rate: 1050, employee: 525, employer: 350 }
const supplementaire: Line = { code: 'supplementaire', base: 15000, rate: 2500, employee: 375, employer: 140 }
const autres: Line = { code: 'autres', base: 0, rate: 0, employee: 0, employer: 600 }
const d: Details = {
  profile: { contract:'CDI', time:'plein', role:'ouvrier', regime:'general', fund:'entreprise', health:'mutuelle', overtimeRule:'legal', retirement:'t1', minimum:1250, ordinaryMonth:true },
  employer: 'Atelier exemple', address: '1 rue du Test, 00000 Commune exemple',
  siret: '12345678901237', ape: '4399C', agreement: 'Convention de la fixture', job: 'Maçonne',
  classification: 'Niveau II', employeeCode: 'EX-001',
  start: '2028-02-01', end: '2028-02-29', paymentDate: '2028-03-05',
  bonusLabel: 'Prime de chantier', deductionLabel: 'Retenue pour absence',
  leaveDates: '19 février et matin du 20 février', leaveIncluded: 8321, expenseLabel: 'Trajet professionnel',
  lines: [supplementaire, autres, ...lines, mutuelle, prevoyance], reliefEmployee: 470, reliefEmployer: 540,
  netSocial: 178600, taxable: 181230, exempt: 123, pasBase: 180125, pasRate: 3770,
  priorTaxable: 2300010, priorExempt: 30, priorPas: 13246, gain: -120,
}

function expectRejected(input: unknown, error: RegExp, row = pay, key = month) {
  expect(validerBulletin(key, row, input)).toMatchObject({ ok: false, error: expect.stringMatching(error) })
}

describe('Bulletin horaire', () => {
  const stop = {start:'2028-02-05',end:'2028-02-06',payment:'direct',supplement:2500,benefits:0,checked:true}
  const exit = {notice:1000,unusedLeave:2000,severance:5000,outsideGross:3200,checked:true}
  const special = {...d,profile:{...d.profile,ordinaryMonth:false}}
  it('ne paie pas à nouveau les IJ versées directement et n’ajoute au brut que le complément employeur', () => {
    const direct = {...special,events:{interruption:stop}}
    expect(validerBulletin(month,pay,direct)).toMatchObject({ok:true,bulletin:{totals:{gross:213610,net:163678,cost:269010}}})
    const sub = {...stop,payment:'subrogation',benefits:4321}
    expect(validerBulletin(month,pay,{...special,events:{interruption:sub}})).toMatchObject({ok:true,bulletin:{totals:{gross:213610,net:167999,cost:269010}}})
    for (const patch of [{payment:'subrogation'},{benefits:100},{payment:'none',benefits:100}]) {
      expectRejected({...special,events:{interruption:{...stop,...patch}}},/subrogées/)
    }
    expectRejected({...special,events:{interruption:{...stop,diagnosis:'donnée interdite'}}},/arrêt/)
    expectRejected({...special,events:{interruption:{...stop,checked:false}}},/arrêt/)
    expectRejected({...special,events:{interruption:{...stop,start:'2028-01-31'}}},/période/)
    expectRejected(direct,/absence/,{...pay,deduction:0})
    expectRejected(direct,/absence/,{...pay,absence:4900})
    expectRejected({...d,events:{interruption:stop}},/contrat/)
  })

  it('sépare le préavis, les congés restants et la part de rupture hors brut, même avec arrêt', () => {
    const input = {...special,events:{ending:exit,interruption:stop}}
    expect(validerBulletin(month,pay,input)).toMatchObject({ok:true,bulletin:{totals:{gross:221610,net:174878,cost:277010}}})
    expectRejected({...input,end:'2028-02-05'},/dernier jour/)
    expectRejected({...input,profile:{...special.profile,fund:'cibtp'}},/CIBTP/)
    expectRejected({...input,events:{ending:{...exit,premium:{mode:'none'}}}},/CDD/)
    expectRejected({...input,events:{ending:{...exit,checked:false}}},/confirmations/)
    expectRejected({...input,earnings:[{label:'Indemnité compensatrice de préavis',cents:1000}]},/doublon/)
  })

  it('vérifie la prime de précarité sur toute la rémunération du CDD et son accord dérogatoire', () => {
    const cdd = {...special,profile:{...special.profile,contract:'CDD'}}
    const input = (premium:unknown)=>({...cdd,events:{ending:{...exit,premium}}})
    const base=640005
    for (const [premium,gross] of [
      [{mode:'standard',base},283111],[{mode:'agreement',base,counterpart:true},257510],
      [{mode:'higher',base,value:70000},289110],[{mode:'none'},219110],
    ] as const) expect(validerBulletin(month,pay,input(premium))).toMatchObject({ok:true,bulletin:{totals:{gross}}})
    expectRejected(input({mode:'agreement',base}),/confirmations/)
    expectRejected(input({mode:'higher',base,value:64000}),/10 %/)
    expectRejected(input(undefined),/CDD/)
  })
  it('distingue les accessoires bruts des remboursements et retenues nets', () => {
    const extras = {...d,earnings:[{label:'Prime de rendement',cents:10000}],adjustments:[
      {kind:'plus',label:'Transport',cents:3000},{kind:'minus',label:'Titres-restaurant',cents:2200},
    ]}
    expect(validerBulletin(month,pay,extras)).toMatchObject({ok:true,bulletin:{totals:{gross:221110,beforeTax:178769,net:171978,cost:276510}}})
    expectRejected({...extras,earnings:[{label:'PRIME DE CHANTIER',cents:100}]},/doublon/)
    expectRejected({...extras,adjustments:[{kind:'minus',label:'Grève',cents:500}]},/libellé neutre/)
    expectRejected({...extras,adjustments:[{kind:'plus',label:'Trajet',cents:-10}]},/hors brut/)
    expectRejected({...extras,adjustments:[{kind:'minus',label:'Retenue',cents:180000}]},/retenues/)
  })
  it('arrondit par ligne, sépare les charges, et ne retranche pas deux fois les absences et congés', () => {
    const result = validerBulletin(month, pay, d)
    expect(result).toMatchObject({
      ok: true,
      bulletin: {
        details: { netSocial: 178600, taxable: 181230, pasBase: 180125, gain: -120 },
        totals: {
          gross: 211110, employee: 33946, employer: 55450, optionalEmployee: 900, optionalEmployer: 490,
          beforeTax: 167969, withheld: 6791, net: 161178, cost: 266510,
          annualTaxable: 2481240, annualExempt: 153, annualPas: 20037,
        },
      },
    })
    if (!result.ok) throw new Error(result.error)
    expect(result.bulletin.details.lines.map(line => line.code)).toEqual([
      'maladie', 'mutuelle', 'atmp', 'vieillessePlaf', 'vieillesse', 'retraiteT1', 'famille', 'chomage',
      'autres', 'csgDed', 'csgNon', 'prevoyance', 'supplementaire',
    ])
    expect(d.lines[0]).toBe(supplementaire)
  })

  it('accepte les rubriques obligatoires seules et un taux de prélèvement explicitement nul', () => {
    expect(validerBulletin(month, pay, { ...d, profile:{...d.profile,health:'dispense'}, lines, pasRate: 0 })).toMatchObject({
      ok: true, bulletin: { totals: { employee: 33895, employer: 54000, beforeTax: 168920, net: 168920, withheld: 0, annualPas: 13246 } },
    })
  })

  it('refuse les champs imprévus, champs absents, montants non entiers et taux hors format', () => {
    expectRejected({ ...d, nir: 'hors contrat' }, /champs/)
    expectRejected({ ...d, lines: [{ ...mutuelle, notes: 'hors contrat' }, ...lines] }, /cotisations/)
    expectRejected({ ...d, netSocial: undefined }, /net social/)
    expectRejected({ ...d, taxable: '181230' }, /net imposable/)
    expectRejected({ ...d, exempt: 0.1 }, /net exonéré/)
    expectRejected({ ...d, reliefEmployee: -1 }, /allègements salariaux/)
    expectRejected({ ...d, pasRate: 100001 }, /taux du prélèvement/)
    expectRejected({ ...d, pasBase: Number.POSITIVE_INFINITY }, /base du prélèvement/)
    expectRejected({ ...d, siret: '1234567890123' }, /SIRET/)
    expectRejected({ ...d, siret: '12345678901234' }, /SIRET/)
    expectRejected({ ...d, ape: 'ABCDE' }, /APE/)
    expectRejected({ ...d, classification: '  ' }, /classification/)
  })

  it('ne publie pas un brouillon mensuel invalide', () => {
    expectRejected(d, /préparation/, { ...pay, base: 16000.5 })
    expectRejected(d, /préparation/, { ...pay, deduction: 300000 })
    expectRejected(d, /préparation/, { ...pay, advance: -100 })
  })

  it('contrôle le calendrier, y compris le jour bissextile et le passage décembre-janvier', () => {
    expectRejected(d, /mois de paie/, pay, '2028-2')
    expectRejected({ ...d, start: '2028-01-31' }, /période de paie/)
    expectRejected({ ...d, start: '2028-02-29', end: '2028-02-28' }, /période de paie/)
    expectRejected({ ...d, end: '2028-02-30' }, /date de fin/)
    expectRejected({ ...d, start: '2028-02-05', paymentDate: '2028-02-04' }, /paiement/)
    expectRejected({ ...d, paymentDate: '2028-04-01' }, /paiement/)
    expectRejected({ ...d, paymentDate: '2028-03-01T00:00:00Z' }, /date de paiement/)
    expect(validerBulletin(month, pay, { ...d, paymentDate: '2028-02-25' })).toMatchObject({ ok: true })
    expect(validerBulletin('2027-12', pay, {
      ...d, start: '2027-12-01', end: '2027-12-31', paymentDate: '2028-01-05',
    })).toMatchObject({ ok: true })
  })

  it('borne les heures et demi-journées à la période réelle, sans inventer une durée de travail légale', () => {
    const oneDay = { ...d, start: '2028-02-29', leaveDates: '29 février' }
    const row = { ...pay, base: 2300, rate: 100000, overtime: 100, extra: 0, absence: 700, leave: 2 }
    expect(validerBulletin(month, row, oneDay)).toMatchObject({ ok: true })
    expectRejected(oneDay, /durée/, { ...row, base: 2301 })
    expectRejected(oneDay, /durée/, { ...row, absence: 2401 })
    expectRejected(oneDay, /durée/, { ...row, leave: 3 })
  })

  it('demande les motifs des opérations et ne rajoute pas une indemnité extérieure au brut', () => {
    for (const field of ['bonusLabel', 'deductionLabel', 'expenseLabel'] as const) {
      expectRejected({ ...d, [field]: ' ' }, /motif/)
    }
    expectRejected({ ...d, leaveDates: ' ' }, /congés/)
    expectRejected(d, /congés/, { ...pay, leave: 0 })
    expectRejected({ ...d, leaveDates: '' }, /congés/, { ...pay, leave: 0 })
    expectRejected({ ...d, leaveIncluded: 211111 }, /dépasser le brut/)
    expectRejected({ ...d, leaveIncluded: 0 }, /indemnité de congés/)
    const btp = { ...d, profile: { ...d.profile, fund:'cibtp' }, lines:[...d.lines,{...lines[1],code:'convention'}] }
    expectRejected(btp, /directement par la caisse/)
    expect(validerBulletin(month, pay, { ...btp, leaveIncluded: 0 })).toMatchObject({ ok: true, bulletin: { totals: { gross: 211110 } } })
  })

  it('adapte les rubriques au statut, à la caisse et à la couverture du salarié', () => {
    for (const [pick, reason] of [[{role:'cadre'}, /Apec/], [{regime:'local'}, /Alsace/], [{fund:'cibtp'}, /convention/], [{health:'dispense'}, /dispense/]] as const) {
      expectRejected({ ...d,profile:{...d.profile,...pick} }, reason)
    }
    expectRejected({...d,profile:{...d.profile,ordinaryMonth:false}},/contrat/)
    expectRejected({...d,profile:{...d.profile,retirement:'t2'}}, /CET T2/)
    expectRejected({...d,profile:{...d.profile,time:'partiel',overtimeRule:'accord'}}, /temps partiel/)
    expectRejected({...d,profile:{...d.profile,time:'partiel',overtimeRule:'accord'}}, /tiers/,{...pay,base:9000,overtime:3001,extra:0})
    expectRejected({...d,deductionLabel:'Absence grève'}, /libellé neutre/)
    expectRejected({...d,bonusLabel:'Heures de délégation'}, /libellé neutre/)
    const cadre = { ...d,profile:{...d.profile,role:'cadre',regime:'local'}, lines:[...d.lines,
      {code:'apec',base:200000,rate:24,employee:48,employer:72},
      {code:'alsaceMoselle',base:200000,rate:1300,employee:2600,employer:0}] }
    expect(validerBulletin(month,pay,cadre)).toMatchObject({ok:true,bulletin:{totals:{net:158530}}})
  })

  it('ne reconduit pas les barèmes après leur période et contrôle les heures complémentaires', () => {
    expect(['2026-01','2026-05','2026-06','2026-11','2026-12','2027-01'].map(smicHoraire)).toEqual([1202,1202,1231,1231,1251,null])
    expectRejected({...d,start:'2026-12-01',end:'2026-12-31',paymentDate:'2027-01-03'},/taux de base/,pay,'2026-12')
    expectRejected({...d,profile:{...d.profile,minimum:1500}},/taux de base/)
    const partiel = {...d,profile:{...d.profile,time:'partiel'}}
    expectRejected(partiel,/complémentaires/,{...pay,base:11000})
    expectRejected(partiel,/dixième/,{...pay,base:11000,overtime:1101,extra:0,premium:10})
    expect(validerBulletin(month,{...pay,base:11000,overtime:1100,extra:0,premium:10},partiel)).toMatchObject({ok:true})
    expectRejected({...partiel,profile:{...partiel.profile,overtimeRule:'accord'}},/10 %/,{...pay,base:11000,premium:5})
  })

  it('refuse une rubrique manquante, dupliquée ou fictive', () => {
    expectRejected({ ...d, lines: lines.filter(line => line.code !== 'chomage') }, /obligatoire.*Assurance chômage/)
    expectRejected({ ...d, lines: [...lines, lines[0]] }, /en double/)
    expectRejected({ ...d, lines: [{ ...lines[0], employer: 0 }, ...lines.slice(1)] }, /applicables/)
    expectRejected({ ...d, lines: [...lines, { ...mutuelle, code: 'inconnue' }] }, /cotisations/)
  })

  it('refuse de décaler d’un centime l’arrondi ou de remplir une colonne non applicable', () => {
    expectRejected({ ...d, lines: [...lines, { ...mutuelle, employee: 50 }] }, /montant salarial/)
    expectRejected({ ...d, lines: [...lines, { ...autres, base: 1 }] }, /applicables/)
    expectRejected({ ...d, lines: lines.map(line => line.code === 'csgNon' ? { ...line, employer: 1 } : line) }, /part salariale ou patronale/)
    expectRejected({ ...d, lines: lines.map(line => line.code === 'atmp' ? { ...line, rate: 1, employee: 2 } : line) }, /part salariale ou patronale/)
  })

  it('limite les allègements aux cotisations obligatoires et refuse un net négatif', () => {
    expectRejected({ ...d, reliefEmployee: 33947 }, /allègements/)
    expectRejected({ ...d, reliefEmployer: 55451 }, /allègements/)
    expectRejected(d, /dépassent le brut/, { ...pay, deduction: 201234, expenses: 100000 })
    expectRejected(d, /acompte/, { ...pay, advance: 177970 })
    expectRejected(d, /prélèvement à la source/, { ...pay, advance: 171179 })
    expect(validerBulletin(month, { ...pay, advance: 171178 }, d)).toMatchObject({ ok: true, bulletin: { totals: { net: 0 } } })
  })

  it('préserve l’arrondi aux bornes et refuse un cumul qui n’est plus exact au centime', () => {
    expect(calculBulletin(pay, { ...d, pasBase: 149, pasRate: 1000 }).withheld).toBe(1)
    expect(calculBulletin(pay, { ...d, pasBase: 150, pasRate: 1000 }).withheld).toBe(2)
    expect(calculBulletin(pay, { ...d, pasBase: 9007199254740987, pasRate: 50000 }).withheld).toBe(4503599627370494)
    expectRejected({ ...d, priorTaxable: Number.MAX_SAFE_INTEGER - d.taxable + 1 }, /précision/)
    expectRejected({ ...d, lines: [...lines, mutuelle, { ...prevoyance, employer: Number.MAX_SAFE_INTEGER }] }, /précision/)
    expect(validerBulletin(month, pay, { ...d, priorTaxable: Number.MAX_SAFE_INTEGER - d.taxable })).toMatchObject({
      ok: true, bulletin: { totals: { annualTaxable: Number.MAX_SAFE_INTEGER } },
    })
  })
})
