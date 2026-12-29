import { z } from 'zod'
import type { Pay } from './dossier'
import type { ProfilPaie } from './profil-paie'

const amount = z.int().min(0).max(100_000_000)
const precarite = z.discriminatedUnion('mode', [
  z.strictObject({mode:z.literal('none')}),
  z.strictObject({mode:z.literal('standard'),base:amount.positive()}),
  z.strictObject({mode:z.literal('agreement'),base:amount.positive(),counterpart:z.literal(true)}),
  z.strictObject({mode:z.literal('higher'),base:amount.positive(),value:amount.positive()}),
])

// Only the payroll slice of an absence, never the medical cause or certificate.
export const eventsSchema = z.strictObject({
  interruption:z.strictObject({
    start:z.iso.date(), end:z.iso.date(), supplement:amount,
    payment:z.enum(['direct','none','subrogation']), benefits:amount, checked:z.literal(true),
  }).optional(),
  ending:z.strictObject({
    premium:precarite.optional(), notice:amount, unusedLeave:amount,
    severance:amount, outsideGross:amount, checked:z.literal(true),
  }).optional(),
}).refine(data=>!!(data.ending || data.interruption))
export type PayEvents = z.infer<typeof eventsSchema>
export type Premium = z.infer<typeof precarite>

// Service Public F40: the base is the eligible gross for the whole CDD.
export function endPremium(p?:Premium) {
  if (!p || p.mode==='none') return 0
  if (p.mode==='higher') return p.value
  return Math.round(p.base * (p.mode==='agreement' ? 6 : 10) / 100)
}

export function verifyEvents(events:PayEvents|undefined, profile:ProfilPaie, pay:Pay, start:string, end:string) {
  if (!!events === profile.ordinaryMonth) return 'Vérifie la situation du contrat et les événements du mois.'
  const stop = events?.interruption
  if (stop) {
    if (stop.start < start || stop.end > end || stop.end < stop.start) return 'Limite l’arrêt à la période de paie, jusqu’au dernier jour du contrat.'
    const days = (Date.parse(stop.end)-Date.parse(stop.start))/86_400_000 + 1
    if (!pay.absence || !pay.deduction || pay.absence > days*2400) return 'Vérifie les heures d’absence et la retenue brute dans la préparation du mois.'
    if ((stop.payment==='subrogation') !== (stop.benefits>0)) return 'Seules les indemnités subrogées versées par l’employeur s’ajoutent au net. Vérifie le décompte.'
  }
  const exit = events?.ending
  if (exit) {
    const p = exit.premium
    if ((profile.contract==='CDD') !== !!p) return 'Vérifie le droit à la prime de fin de CDD et le type de contrat.'
    if (p?.mode==='higher' && p.value<Math.round(p.base/10)) return 'Le montant majoré doit atteindre au moins 10 % du brut de référence du CDD.'
    if (profile.fund==='cibtp' && exit.unusedLeave) return 'Ne verse pas deux fois les congés gérés par la caisse CIBTP.'
  }
  return null
}

type Item = {label:string;cents:number}
type Adjustment = Item & {kind:'plus'|'minus'}
type Extras = {events?:PayEvents;earnings?:Item[];adjustments?:Adjustment[]}

// Derived from the frozen event values, not from current rates. Keep user
// additions separate so a correction cannot feed derived amounts back twice.
export function payrollItems({events,earnings,adjustments}:Extras) {
  if (!events) return {earnings:earnings ?? [],adjustments:adjustments ?? []}
  const gross:Item[] = [], net:Adjustment[] = []
  const {interruption:stop,ending:exit} = events
  if (stop?.supplement) gross.push({label:'Complément employeur',cents:stop.supplement})
  if (stop?.payment==='subrogation') net.push({label:'IJSS subrogées nettes avant impôt',kind:'plus',cents:stop.benefits})
  if (exit) {
    const prime = endPremium(exit.premium)
    if (prime) gross.push({label:'Indemnité de fin de CDD',cents:prime})
    if (exit.notice) gross.push({label:'Indemnité compensatrice de préavis',cents:exit.notice})
    if (exit.unusedLeave) gross.push({label:'Indemnité compensatrice de congés payés',cents:exit.unusedLeave})
    if (exit.severance) gross.push({label:'Indemnité de rupture · part dans le brut',cents:exit.severance})
    if (exit.outsideGross) net.push({label:'Indemnité de rupture · part hors brut',kind:'plus',cents:exit.outsideGross})
  }
  if (earnings) gross.push(...earnings)
  if (adjustments) net.push(...adjustments)
  return {earnings:gross,adjustments:net}
}
