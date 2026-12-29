import { type Pay, type PaySettings, type Person } from './dossier'
import { shiftMonth } from './periode'

export function paymentDay(month:string, options?:Pick<PaySettings,'day'|'nextMonth'>, prior?:{month:string;details:{paymentDate:string}}) {
  if (!options && prior) {
    const date = prior.details.paymentDate
    const last = new Date(Date.parse(shiftMonth(date.slice(0,7),1)+'-01') - 86400000).getUTCDate()
    const day = Number(date.slice(-2))
    options = {day:day===last ? 31 : day,nextMonth:prior.month!==date.slice(0,7)}
  }
  if (!options) return ''
  const target = options.nextMonth ? shiftMonth(month,1) : month
  const end = new Date(Date.parse(shiftMonth(target,1)+'-01') - 86400000).getUTCDate()
  return target + '-' + String(Math.min(end,options.day)).padStart(2,'0')
}

export function activeBulletins<T extends {chainId:string; version:number}>(items:T[]) {
  const current = new Map<string,T>()
  for (const item of items) {
    if ((current.get(item.chainId)?.version ?? 0)<item.version) current.set(item.chainId,item)
  }
  return [...current.values()]
}

// A timesheet is not a contract. Carry only the base and rate of a uniquely
// identified worker; never a name match, prior overtime, bonus, advance or tax.
export type PriorBase = Pick<Pay,'person'|'base'|'rate'>
export function prepareHours(person:Person, previous:PriorBase[]) {
  let last:PriorBase | undefined
  for (const item of previous) {
    if (item.person !== person.id) continue
    if (last) return { ambiguous:true } as const
    last = item
  }
  return { ambiguous:false, base:last?.base, rate:last?.rate } as const
}

// Only for confirmed Monday–Sunday, 35-hour contracts under the ordinary rule.
// A partial week crossing month-end needs the missing days, so never guess it.
export function weeklyOvertime(person:Person, month:string) {
  let first = 0, second = 0, boundary = false
  for (const {monday,hours} of person.weeks) {
    const sunday = new Date(Date.parse(monday) + 6*86400000).toISOString().slice(0,7)
    if (monday.slice(0,7) !== month || sunday !== month) {
      boundary = true
      continue
    }
    first += Math.min(800,Math.max(0,hours-3500))
    second += Math.max(0,hours-4300)
  }
  return { first, second, boundary }
}
