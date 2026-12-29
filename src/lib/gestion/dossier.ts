import { z } from 'zod'

export const period = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/)
const cents = z.int().min(0).max(100_000_000)
const hours = z.int().min(0).max(74400) // hundredths of an hour
const label = z.string().trim().min(1).max(120)
export const paySchema = z.strictObject({
  id: z.uuid(), name: label, person: z.string().regex(/^(member|user):[a-f0-9-]{36}$/).nullable(),
  base: hours, rate: cents.positive(), overtime: hours, premium: z.int().min(0).max(300),
  extra: hours, extraPremium: z.int().min(0).max(300), bonus: cents, deduction: cents,
  absence: hours, leave: z.int().min(0).max(62), expenses: cents, advance: cents,
  notes: z.string().trim().max(350),
}).refine(row => row.base + row.overtime + row.extra <= 74400 && gross(row) >= 0,
  'Vérifie les heures et la retenue sur le brut.')
export const expenseSchema = z.strictObject({ id: z.uuid(), date: z.iso.date(), label, payer: label,
  cents: cents.positive(), receipt: z.boolean(), reimbursed: z.boolean() })
export const taskSchema = z.strictObject({ id: z.uuid(), label, due: z.iso.date(), done: z.boolean() })
export const paySettingsSchema = z.strictObject({
  ape:z.string().trim().toUpperCase().regex(/^\d{4}[A-Z]$/), agreement:label,
  fund:z.enum(['entreprise','cibtp']), regime:z.enum(['general','local']),
  day:z.int().min(1).max(31), nextMonth:z.boolean(),
  accidentRate:z.int().positive().max(100_000).nullable(),
})
export type PaySettings = z.infer<typeof paySettingsSchema>
export const monthSchema = z.strictObject({
  paySettings: paySettingsSchema.optional(),
  pay: z.array(paySchema).max(150), tasks: z.array(taskSchema).max(100), expenses: z.array(expenseSchema).max(300),
}).refine(doc => {
  const people = doc.pay.map(row => row.person).filter(Boolean)
  return new Set(people).size === people.length && [doc.pay, doc.tasks, doc.expenses].every(rows => new Set(rows.map(r => r.id)).size === rows.length)
})
export const saveSchema = z.strictObject({ organisationId: z.uuid(), month: period, revision: z.int().min(0), draft: monthSchema })
  .refine(({ month, draft }) => draft.expenses.every(e => e.date.startsWith(month + '-')))
export type Pay = z.infer<typeof paySchema>
export type Expense = z.infer<typeof expenseSchema>
export type Task = z.infer<typeof taskSchema>
export type Draft = z.infer<typeof monthSchema>
export type Person = { id: string; name: string; hours: number; days: number; weeks: { monday: string; hours: number }[] }
export type PayrollInputs = { people: Person[]; unassigned: number }
export type Tab = 'bilan' | 'paie' | 'frais' | 'echeances'
export const emptyDraft = (): Draft => ({ pay: [], tasks: [], expenses: [] })
export function gross(row: { base: number; rate: number; overtime: number; premium: number; extra: number; extraPremium: number; bonus: number; deduction: number }) {
  const pay = (h: number, pct = 0) => Math.round(h * row.rate * (100 + pct) / 10000)
  return pay(row.base) + pay(row.overtime, row.premium) + pay(row.extra, row.extraPremium) + row.bonus - row.deduction
}
export function money(value: number) { return euro.format(value / 100) }
const euro = new Intl.NumberFormat('fr-FR', { currency: 'EUR', style: 'currency' })
export const decimal = (n: number) => String(n / 100).replace('.', ',')
export function hundredths(raw: string) {
  const s = raw.trim().replace(',', '.')
  if (!s) return 0
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(s)) return NaN
  const [whole, fraction = ''] = s.split('.')
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
}
export function groupHours(people: { id: string; name: string }[], rows: { member_id: string | null; user_id: string | null; date: string; hours: number }[]): PayrollInputs {
  const byPerson = new Map(people.map(person => [person.id, { ...person, hours: 0, days: new Set<string>(), weeks: new Map<string, number>() }]))
  let unassigned = 0
  for (const row of rows) {
    const person = byPerson.get(row.member_id ? 'member:' + row.member_id : 'user:' + row.user_id)
    const amount = Math.round(row.hours * 100)
    if (!person) { unassigned += amount; continue }
    person.days.add(row.date)
    person.hours += amount
    const date = new Date(row.date + 'T12:00:00Z')
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7)
    const monday = date.toISOString().slice(0, 10)
    person.weeks.set(monday, (person.weeks.get(monday) ?? 0) + amount)
  }
  return { unassigned, people: Array.from(byPerson.values(), p => ({ id: p.id, name: p.name, hours: p.hours, days: p.days.size,
    weeks: Array.from(p.weeks, ([monday, hours]) => ({ monday, hours })) })).sort((a,b) => b.hours - a.hours || a.name.localeCompare(b.name, 'fr')) }
}

// Deliberately separate exports: the accounting pack must never contain individual pay.
function csv(rows: string[][]) {
  return '\ufeff' + rows.map(row => row.map(cell => {
    const safe = /^[\s\u200b-\u200f]*[=+@-]/.test(cell) ? "'" + cell : cell
    return '"' + safe.replaceAll('"', '""').replace(/[\r\n\t]/g, ' ') + '"'
  }).join(';')).join('\r\n')
}
export function payrollCsv(month: string, rows: Pay[]) {
  return csv([['Mois','Salarié','Heures de base','Taux brut','Heures majorées 1','Majoration 1 (%)','Heures majorées 2','Majoration 2 (%)','Primes brutes','Retenue brute','Brut préparatoire','Heures absentes','Congés (jours)','Frais hors brut','Acompte','Précisions'],
    ...rows.map(p => [month,p.name,decimal(p.base),decimal(p.rate),decimal(p.overtime),String(p.premium),decimal(p.extra),String(p.extraPremium),decimal(p.bonus),decimal(p.deduction),decimal(gross(p)),decimal(p.absence),String(p.leave / 2).replace('.', ','),decimal(p.expenses),decimal(p.advance),p.notes])])
}
export function expensesCsv(rows: Expense[]) {
  return csv([['Date','Avancé par','Motif','Montant TTC','Justificatif','Remboursé'], ...rows.map(r => [r.date,r.payer,r.label,decimal(r.cents),r.receipt ? 'Oui' : 'Non',r.reimbursed ? 'Oui' : 'Non'])])
}
export function reminders(rows: Task[]) {
  const lines = ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Atelier//Gestion//FR']
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, '')
  for (const r of rows.filter(t => !t.done)) {
    const title = r.label.replace(/([\\;,])/g, '\\$1').replace(/[\r\n]/g, ' ')
    const parts: string[] = []
    let line = 'SUMMARY:'
    const encoder = new TextEncoder()
    for (const char of title) {
      if (encoder.encode(line + char).length > 75) { parts.push(line); line = ' ' }
      line += char
    }
    lines.push('BEGIN:VEVENT','UID:' + r.id + '@atelier-btp.fr','DTSTAMP:' + stamp,'DTSTART;VALUE=DATE:' + r.due.replaceAll('-', ''),...parts,line,'END:VEVENT')
  }
  return [...lines,'END:VCALENDAR',''].join('\r\n')
}
