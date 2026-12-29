import { z } from 'zod'
import { gross, paySchema, period, type Pay } from './dossier'
import { lignesDuProfil, profilSchema, tauxPatronal, verifierSituation } from './profil-paie'
import { eventsSchema, payrollItems, verifyEvents } from './evenements-paie'

export const rubriques = {
  maladie: 'Sécurité Sociale Maladie Maternité Invalidité Décès',
  alsaceMoselle: 'Complémentaire maladie Alsace-Moselle',
  mutuelle: 'Complémentaire garanties frais de santé obligatoire',
  atmp: 'Accidents du travail & maladies professionnelles',
  vieillessePlaf: 'Sécurité Sociale Vieillesse plafonnée',
  vieillesse: 'Sécurité Sociale Vieillesse déplafonnée',
  retraiteT1: 'Retraite complémentaire, CEG et CET T1',
  retraiteT2: 'Retraite complémentaire, CEG et CET T2',
  famille: 'Famille',
  chomage: 'Assurance chômage',
  apec: 'Apec',
  autres: 'Autres charges dues par l’employeur',
  convention: 'Cotisations statutaires ou prévues par la convention collective',
  csgDed: 'CSG déductible de l’impôt sur le revenu',
  csgNon: 'CSG/CRDS non déductible de l’impôt sur le revenu',
  csgExo: 'CSG/CRDS sur les revenus non imposables',
  prevoyance: 'Prévoyance, Incapacité, Invalidité, Décès, Autres',
  supplementaire: 'Retraite supplémentaire',
} as const

type Code = keyof typeof rubriques
const codes = Object.keys(rubriques) as Code[]
export const obligatoires: readonly Code[] = [
  'maladie', 'atmp', 'vieillessePlaf', 'vieillesse', 'retraiteT1', 'famille', 'chomage', 'csgDed', 'csgNon',
]

const rateUnit = 100_000 // 100 % en millièmes de point de pourcentage
const cents = z.int().nonnegative()
const rate = z.int().min(0).max(rateUnit)
const label = z.string().trim().max(120)
const requiredLabel = label.min(1)
const longLabel = z.string().trim().max(350)
const isoDate = z.iso.date()
const lineSchema = z.strictObject({ code: z.enum(codes), base: cents, rate, employee: cents, employer: cents })
const item = z.strictObject({ label: requiredLabel, cents: cents.positive().max(100_000_000) })
const detailsSchema = z.strictObject({
  events: eventsSchema.optional(),
  profile: profilSchema,
  employer: requiredLabel, address: longLabel.min(1),
  siret: z.string().trim().regex(/^\d{14}$/), ape: z.string().trim().toUpperCase().regex(/^\d{4}[A-Z]$/),
  agreement: requiredLabel, job: requiredLabel, classification: requiredLabel, employeeCode: requiredLabel,
  start: isoDate, end: isoDate, paymentDate: isoDate,
  bonusLabel: label, deductionLabel: label, leaveDates: longLabel, leaveIncluded: cents, expenseLabel: label,
  earnings: z.array(item).max(12).optional(),
  adjustments: z.array(item.extend({ kind:z.enum(['plus','minus']) })).max(12).optional(),
  lines: z.array(lineSchema).max(codes.length), reliefEmployee: cents, reliefEmployer: cents,
  netSocial: cents, taxable: cents, exempt: cents, pasBase: cents, pasRate: rate,
  priorTaxable: cents, priorExempt: cents, priorPas: cents, gain: z.int(),
})

export type Line = z.infer<typeof lineSchema>
export type Details = z.infer<typeof detailsSchema>
export type Totals = {
  gross: number
  employee: number
  employer: number
  optionalEmployee: number
  optionalEmployer: number
  beforeTax: number
  withheld: number
  net: number
  cost: number
  annualTaxable: number
  annualExempt: number
  annualPas: number
}
export type Bulletin = { pay: Pay; month: string; details: Details; totals: Totals }

const fieldLabels = {
  profile: 'le contrat, le régime et le minimum horaire applicable',
  events: 'les dates, montants et confirmations de l’arrêt ou de la fin de contrat',
  employer: 'le nom de l’employeur', address: 'l’adresse de l’employeur', siret: 'le SIRET (14 chiffres)',
  ape: 'le code APE (4 chiffres et 1 lettre)', agreement: 'la convention collective ou la référence au Code du travail',
  job: 'l’emploi', classification: 'la classification', employeeCode: 'le matricule',
  start: 'la date de début', end: 'la date de fin', paymentDate: 'la date de paiement',
  bonusLabel: 'le libellé de la prime', deductionLabel: 'le libellé de la retenue brute',
  earnings: 'les primes complémentaires et leurs montants bruts', adjustments: 'les versements et retenues hors brut',
  leaveDates: 'les dates de congés', leaveIncluded: 'l’indemnité de congés comprise dans le brut',
  expenseLabel: 'le libellé du remboursement', lines: 'les bases, taux et montants des cotisations',
  reliefEmployee: 'les allègements salariaux', reliefEmployer: 'les allègements patronaux',
  netSocial: 'le montant net social', taxable: 'le montant net imposable', exempt: 'le montant net exonéré',
  pasBase: 'la base du prélèvement à la source', pasRate: 'le taux du prélèvement à la source',
  priorTaxable: 'le cumul antérieur du net imposable', priorExempt: 'le cumul antérieur du net exonéré',
  priorPas: 'le cumul antérieur du prélèvement à la source', gain: 'l’évolution de la rémunération',
} satisfies Record<keyof Details, string>

export function cotisation(base: number, rate: number): number {
  // Séparer le reste évite un produit hors des entiers sûrs et conserve l’arrondi au demi-centime.
  const remainder = base % rateUnit
  return (base - remainder) / rateUnit * rate + Math.round(remainder * rate / rateUnit)
}

export function calculBulletin(pay: Pay, d: Details): Totals {
  let employee = 0, employer = 0, optionalEmployee = 0, optionalEmployer = 0
  for (const line of d.lines) {
    if (line.code === 'prevoyance' || line.code === 'supplementaire') {
      optionalEmployee += line.employee
      optionalEmployer += line.employer
    } else {
      employee += line.employee
      employer += line.employer
    }
  }
  let brut = gross(pay)
  const items = payrollItems(d)
  for (const earning of items.earnings) brut += earning.cents
  let beforeTax = brut - (employee + optionalEmployee - d.reliefEmployee) + pay.expenses - pay.advance
  for (const line of items.adjustments) beforeTax += line.kind === 'plus' ? line.cents : -line.cents
  const withheld = cotisation(d.pasBase, d.pasRate)
  return {
    gross: brut, employee, employer, optionalEmployee, optionalEmployer, beforeTax, withheld,
    net: beforeTax - withheld, cost: brut + (employer + optionalEmployer - d.reliefEmployer),
    annualTaxable: d.priorTaxable + d.taxable, annualExempt: d.priorExempt + d.exempt, annualPas: d.priorPas + withheld,
  }
}

const invalid = (error: string) => ({ ok: false as const, error })
const timestamp = (date: string) => Date.parse(date + 'T00:00:00Z')

export function validerBulletin(month: string, pay: Pay, input: unknown): { ok: true; bulletin: Bulletin } | { ok: false; error: string } {
  if (!period.safeParse(month).success) return invalid('Vérifie le mois de paie.')
  const preparation = paySchema.safeParse(pay)
  if (!preparation.success) return invalid('Vérifie les données dans la préparation du mois.')
  pay = preparation.data
  const parsed = detailsSchema.safeParse(input)
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0]
    return invalid(typeof field === 'string' && Object.hasOwn(fieldLabels, field)
      ? `Vérifie ${fieldLabels[field as keyof Details]}.` : 'Vérifie les champs du bulletin.')
  }
  const d = parsed.data
  const eventIssue = verifyEvents(d.events,d.profile,pay,d.start,d.end)
  if (eventIssue) return invalid(eventIssue)

  if (d.start.slice(0, 7) !== month || d.end.slice(0, 7) !== month || d.end < d.start) {
    return invalid('La période de paie doit être dans le mois choisi, du début à la fin.')
  }
  const next = new Date(timestamp(month + '-01'))
  next.setUTCMonth(next.getUTCMonth() + 1)
  const paymentMonth = d.paymentDate.slice(0, 7)
  if (d.paymentDate < d.start || (paymentMonth !== month && paymentMonth !== next.toISOString().slice(0, 7))) {
    return invalid('Indique un paiement à partir du début de la période, ce mois-ci ou le suivant.')
  }
  const days = (timestamp(d.end) - timestamp(d.start)) / 86_400_000 + 1
  if (pay.base + pay.overtime + pay.extra > days * 2400 || pay.absence > days * 2400 || pay.leave > days * 2) {
    return invalid('Les heures, les absences ou les jours de congés dépassent la durée de la période.')
  }
  if ((pay.bonus && !d.bonusLabel) || (pay.deduction && !d.deductionLabel) || (pay.expenses && !d.expenseLabel)) {
    return invalid('Précise le motif de chaque prime, retenue brute ou remboursement renseigné.')
  }
  const grossLabels = new Set([d.bonusLabel, d.deductionLabel].filter(Boolean).map(s=>s.toLowerCase()))
  const netLabels = new Set([d.expenseLabel, ...(pay.advance ? ['acompte','acompte versé'] : [])].filter(Boolean).map(s=>s.toLowerCase()))
  const items = payrollItems(d)
  for (const [entries, labels] of [[items.earnings,grossLabels],[items.adjustments,netLabels]] as const) {
    for (const row of entries) {
      const key = row.label.toLowerCase()
      if (labels.has(key)) return invalid('Ce libellé est déjà utilisé. Regroupe les montants pour éviter un doublon.')
      labels.add(key)
    }
  }
  if (pay.leave ? !d.leaveDates : d.leaveDates || d.leaveIncluded) {
    return invalid('Fais correspondre les dates et l’indemnité de congés aux jours de la préparation.')
  }

  const byCode = new Map<Code, Line>()
  for (const line of d.lines) {
    const { code, base, rate, employee, employer } = line
    const name = rubriques[code]
    if (byCode.has(code)) return invalid(`La rubrique « ${name} » est en double.`)
    if (employee !== cotisation(base, rate)) return invalid(`Vérifie le montant salarial d’après la base et le taux de « ${name} ».`)
    if (code === 'autres' ? base || rate || !employer : !base || (!rate && !employer)) {
      return invalid(`Renseigne uniquement les cotisations applicables et leurs montants ou taux : « ${name} ».`)
    }
    if (((code === 'atmp' || code === 'famille') && rate) ||
        ((code === 'csgDed' || code === 'csgNon' || code === 'csgExo') && employer)) {
      return invalid(`Vérifie la part salariale ou patronale de « ${name} ».`)
    }
    byCode.set(code, line)
  }
  for (const code of [...obligatoires, ...lignesDuProfil(d.profile)]) {
    if (!byCode.has(code)) return invalid(`Renseigne la rubrique obligatoire « ${rubriques[code]} ».`)
  }

  const totals = calculBulletin(pay, d)
  if (![totals.employee + totals.optionalEmployee, totals.employer + totals.optionalEmployer,
    totals.cost, totals.annualTaxable, totals.annualExempt, totals.annualPas].every(Number.isSafeInteger)) {
    return invalid('Les montants cumulés dépassent la précision disponible au centime.')
  }
  if (d.leaveIncluded > totals.gross) return invalid('L’indemnité de congés comprise dans le brut ne peut pas dépasser le brut.')
  if (d.reliefEmployee > totals.employee || d.reliefEmployer > totals.employer) {
    return invalid('Les allègements ne peuvent pas dépasser les cotisations obligatoires correspondantes.')
  }
  if (totals.employee + totals.optionalEmployee - d.reliefEmployee > totals.gross) {
    return invalid('Les cotisations salariales après allègements dépassent le brut.')
  }
  if (totals.beforeTax < 0) return invalid('L’acompte et les retenues dépassent le net disponible avant impôt.')
  if (totals.net < 0) return invalid('Le prélèvement à la source dépasse le net à payer avant impôt.')
  const issue = verifierSituation(month, pay, d, byCode)
  if (issue) return invalid(issue)
  for (const {code,base,employer} of d.lines) {
    const expected = tauxPatronal(month,code)
    if (expected !== undefined && employer !== cotisation(base,expected)) {
      return invalid(`Vérifie la part patronale de « ${rubriques[code]} » : ${String(expected/1000).replace('.',',')} % de l’assiette. En cas de taux dérogatoire, traite la paie à part.`)
    }
  }

  // Le schéma a créé un nouveau tableau ; ordonner les lignes sans modifier la saisie.
  let index = 0
  for (const code of codes) {
    const line = byCode.get(code)
    if (line) d.lines[index++] = line
  }
  return { ok: true, bulletin: { pay, month, details: d, totals } }
}
