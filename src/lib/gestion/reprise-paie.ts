import type { Bulletin } from './bulletin'
import { period, type Pay } from './dossier'
import { shiftMonth } from './periode'

export function copiedPay(source: Pay, id: string): Pay {
  return {
    id, person: source.person, name: source.name, base: source.base, rate: source.rate,
    overtime: 0, premium: 0, extra: 0, extraPremium: 0, bonus: 0, deduction: 0,
    absence: 0, leave: 0, expenses: 0, advance: 0, notes: '',
  }
}

const variables = ['overtime', 'premium', 'extra', 'extraPremium', 'bonus', 'deduction',
  'absence', 'leave', 'expenses', 'advance'] as const

/** Eligibility for reviewing contribution lines only. The caller also checks new form events and extras. */
export function mayCarryAmounts(source: Bulletin, target: Pay, month: string, selectedSourceId?: string): boolean {
  const { pay, details } = source
  // A manual entry needs the exact source chosen in the picker, not just a matching name.
  const samePerson = pay.person !== null
    ? pay.person === target.person
    : target.person === null && pay.id === selectedSourceId && pay.name === target.name
  return samePerson && pay.rate === target.rate && pay.base === target.base &&
    !variables.some(key => pay[key] || target[key]) &&
    !details.events && !details.earnings?.length && !details.adjustments?.length &&
    source.month.slice(0, 4) === month.slice(0, 4) && period.safeParse(month).success && shiftMonth(month, -1) === source.month
}
