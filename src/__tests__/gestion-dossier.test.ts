import { describe, expect, it } from 'vitest'
import { emptyDraft, expensesCsv, gross, groupHours, hundredths, payrollCsv, paySchema, reminders, saveSchema } from '@/lib/gestion/dossier'
import { gestionRequest, parisMonth } from '@/lib/gestion/periode'
import { activeBulletins, paymentDay, prepareHours, weeklyOvertime } from '@/lib/gestion/preparation'
import { buildNavigationModel } from '@/components/layout/navigation'
import { DEFAULT_ORGANIZATION_MODULES } from '@/lib/organization-modules'

const id = '94bee11a-c9f6-47ef-a585-f69d714e1cb2'
const row = { id, person:'member:' + id, name:'Camille', base:15167, rate:1342, overtime:350, premium:25, extra:100,
  extraPremium:50, bonus:2500, deduction:500, advance:50000, expenses:6100, absence:700, leave:1, notes:'' }
describe('Dossier mensuel', () => {
  it('réutilise les réglages métier sans décaler un 31 en février ou un changement d’année', () => {
    const settings = {ape:'4399C',agreement:'Bâtiment',regime:'general',fund:'cibtp',day:31,nextMonth:true,accidentRate:1750} as const
    const input = {organisationId:id, revision:0,month:'2026-02',draft:{...emptyDraft(),paySettings:settings}}
    expect(saveSchema.parse(input).draft.paySettings).toEqual(settings)
    expect(paymentDay('2028-01',settings)).toEqual('2028-02-29')
    expect(paymentDay('2026-12',settings)).toEqual('2027-01-31')
    expect(paymentDay('2028-03',undefined,{month:'2028-02',details:{paymentDate:'2028-02-29'}})).toEqual('2028-03-31')
    expect(paymentDay('2026-12',undefined,{month:'2026-11',details:{paymentDate:'2026-12-05'}})).toEqual('2027-01-05')
    for (const patch of [{accidentRate:0},{day:32},{nir:'privé'},{ape:'xx'}]) {
      expect(saveSchema.safeParse({...input,draft:{...input.draft,paySettings:{...settings,...patch}}}).success).toBe(false)
    }
  })
  it('Sarah sépare les contrats et ne réimporte jamais les primes ni le taux d’un homonyme', () => {
    const person = {id:row.person,name:row.name,days:10,hours:10200,weeks:[
      {monday:'2026-11-30',hours:4100},{monday:'2026-12-07',hours:4500},{monday:'2026-12-14',hours:1600},
    ]}
    const previous = {chainId:id,version:1,bulletin:{pay:row}}
    const last = {...previous,version:2,bulletin:{pay:{...row,rate:1650}}}
    const current = activeBulletins([last,previous]).map(i=>i.bulletin.pay)
    expect(prepareHours(person,current)).toEqual({ambiguous:false,base:15167,rate:1650})
    expect(prepareHours({...person,id:'user:'+id},current).rate).toBeUndefined()
    expect(prepareHours(person,[row,...current])).toEqual({ambiguous:true})
    expect(weeklyOvertime(person,'2026-12')).toEqual({first:800,second:200,boundary:true})
  })
  it('calcule au centime par ligne, sans déduire deux fois les absences ni les frais', () => {
    expect(hundredths('151,67')).toBe(15167)
    expect(hundredths('00.5')).toBe(50)
    expect(hundredths('1.234')).toBeNaN()
    expect(gross(row)).toBe(203541 + 5871 + 2013 + 2000)
    expect(paySchema.safeParse({...row, deduction:990000}).success).toBe(false)
    expect(paySchema.safeParse({...row, leave:1.2}).success).toBe(false)
  })
  it('sépare les homonymes, les semaines et les heures sans identité', () => {
    const hours = groupHours([{id:'member:a',name:'Alex'},{id:'user:a',name:'Alex'}], [
      {member_id:'a',user_id:null,date:'2026-03-01',hours:6.25}, {member_id:'a',user_id:null,date:'2026-03-01',hours:1.5},
      {member_id:'a',user_id:null,date:'2026-03-02',hours:7}, {member_id:null,user_id:'a',date:'2026-03-01',hours:5},
      {member_id:'b',user_id:null,date:'2026-03-02',hours:3},
    ])
    expect(hours.unassigned).toBe(300)
    expect(hours.people[0]).toMatchObject({days:2,hours:1475,weeks:[{monday:'2026-02-23',hours:775},{monday:'2026-03-02',hours:700}]})
    expect(hours.people[1].hours).toBe(500)
  })
  it('refuse les doublons, les champs sensibles imprévus et les frais hors période', () => {
    const input = {organisationId:id, revision:0,month:'2026-02',draft:{...emptyDraft(),pay:[row]}}
    expect(saveSchema.safeParse(input).success).toBe(true)
    for (const pay of [[row,{...row,id:crypto.randomUUID()}],[{...row,nir:'interdit'}]]) {
      expect(saveSchema.safeParse({...input,draft:{...input.draft,pay}}).success).toBe(false)
    }
    const expense = { id, payer:'Marie', label:'Trajet', date:'2026-03-01', cents:420, receipt:false,reimbursed:false }
    expect(saveSchema.safeParse({...input,draft:{...input.draft,expenses:[expense]}}).success).toBe(false)
    expect(expensesCsv([expense])).not.toContain('Camille')
    expect(payrollCsv(input.month,[{...row,name:'=DDE()',notes:'A;"B"'}])).toContain('"\'=DDE()"')
  })
  it('n’exporte que les dates à faire, sans injection de propriété iCalendar', () => {
    const ics = reminders([{id,label:'TVA;\r\nBEGIN:VEVENT',done:false,due:'2026-06-02'},{id:'b',label:'Paie',done:true,due:'2026-06-03'}])
    expect(ics.match(/\r\nBEGIN:VEVENT/g)).toHaveLength(1)
    expect(ics).toContain('DTSTART;VALUE=DATE:20260602')
    expect(ics).not.toContain('Paie')
  })
  it('ouvre le mois français demandé, jamais les variables dans l’adresse', () => {
    expect(parisMonth(new Date('2026-12-31T23:30:00Z'))).toBe('2027-01')
    expect(gestionRequest('Prépare la paie de Camille à 18 € le mois dernier','2027-01')).toBe('/entreprise/gestion?mois=2026-12&vue=paie&sarah=1')
    expect(gestionRequest('Sarah, prépare les bulletins de salaire de mars 2027')).toBe('/entreprise/gestion?mois=2027-03&vue=paie&sarah=1')
    expect(gestionRequest('Prépare mes bulletins')).toContain('vue=paie')
    expect(gestionRequest('Sarah, fais-moi les fiches du mois')).toContain('vue=paie')
    expect(gestionRequest('Reprends la fiche de paie de décembre 2026 pour janvier 2027','2026-12')).toContain('mois=2027-01&vue=paie')
    expect(gestionRequest('Prépare les bulletins du mois prochain à partir du mois dernier','2026-12')).toContain('mois=2027-01&vue=paie')
    expect(gestionRequest('Reprends les fiches du mois dernier pour ce mois','2027-01')).toContain('mois=2027-01&vue=paie')
    expect(gestionRequest('Prépare les fiches de chantier')).toBeNull()
    for (const request of ['Prépare l’arrêt de travail de Lou', 'Refais le bulletin de Lou', 'Fin de CDD de Lou', 'Solde de tout compte pour Lou']) {
      expect(gestionRequest(request,'2026-08')).toBe('/entreprise/gestion?mois=2026-08&vue=paie&sarah=1')
    }
    expect(gestionRequest('Fais la clôture du mois')).toContain('vue=bilan')
    expect(gestionRequest('Mes notes de frais de février 2026')).toContain('mois=2026-02&vue=frais')
    expect(gestionRequest('Prépare ma TVA collectée')).toContain('vue=bilan')
    expect(gestionRequest('Est-ce que ce client paye la facture ?')).toBeNull()
    expect(gestionRequest('Relance le devis 456')).toBeNull()
  })
  it('ne propose le dossier de paie qu’au propriétaire', () => {
    for (const role of ['owner','admin','member']) {
      const model = buildNavigationModel({ currentRoleSlug:role, modules:DEFAULT_ORGANIZATION_MODULES, permissionKeys:['settings.manage'] })
      expect(model.companyGroups.flat().some(e => e.id === 'gestion')).toBe(role === 'owner')
    }
  })
})
