import { z } from 'zod'
import { money, type Pay } from './dossier'
import type { Details, Line } from './bulletin'

// Métropole, salarié majeur du privé payé à l'heure. Une fin de contrat ou un
// régime dérogatoire ne doit jamais être converti implicitement en mois courant.
export const profilSchema = z.strictObject({
  contract: z.enum(['CDI','CDD']), time: z.enum(['plein','partiel']), role: z.enum(['ouvrier','etam','cadre']),
  fund: z.enum(['entreprise','cibtp']), health: z.enum(['mutuelle','dispense']),
  regime: z.enum(['general','local']), overtimeRule: z.enum(['legal','accord']),
  retirement: z.enum(['t1','t2']),
  minimum: z.int().positive().max(100_000_000), ordinaryMonth: z.literal(true),
})
export type ProfilPaie = z.infer<typeof profilSchema>

// Urssaf, « Montant du Smic » : ne pas prolonger un barème au-delà de sa période.
export function smicHoraire(month: string) {
  if (!month.startsWith('2026-')) return null
  return month < '2026-06' ? 1202 : month < '2026-12' ? 1231 : 1251
}

// Régime général, hors taux dérogatoires. Le plafond proratisé et la
// régularisation des tranches ne peuvent pas se déduire du brut du mois.
const salarie2026: Partial<Record<Line['code'],number>> = {
  vieillessePlaf:6900, vieillesse:400, alsaceMoselle:1300, csgDed:6800, csgNon:2900,
}
export function tauxSalarial(month:string, code:Line['code']) {
  if (code === 'apec' && /^(2026|2027)-/.test(month)) return 24
  return month.startsWith('2026-') ? salarie2026[code] : undefined
}

// Urssaf, secteur privé hors dérogations ; Apec, part patronale Agirc-Arrco.
export function tauxPatronal(month:string, code:Line['code']) {
  if (code === 'apec' && /^(2026|2027)-/.test(month)) return 36
  if (!month.startsWith('2026-')) return undefined
  if (code === 'vieillessePlaf') return 8550
  if (code === 'vieillesse') return 2110
}

function siretValide(siret:string) {
  if (/^0+$/.test(siret)) return false
  let sum = 0
  for (let i = 0; i < siret.length; ++i) {
    const n = Number(siret[i]) * (i % 2 ? 1 : 2)
    sum += n > 9 ? n - 9 : n
  }
  return sum % 10 === 0
}

export function lignesDuProfil(p: ProfilPaie): Line['code'][] {
  const required: Line['code'][] = []
  if (p.health === 'mutuelle') required.push('mutuelle')
  if (p.role === 'cadre') required.push('apec')
  if (p.fund === 'cibtp') required.push('convention')
  if (p.retirement === 't2') required.push('retraiteT2')
  if (p.regime === 'local') required.push('alsaceMoselle')
  return required
}

export function verifierContrat(month: string, pay: Pay, p: ProfilPaie): string | null {
  const minimum = Math.max(smicHoraire(month) ?? 0, p.minimum)
  if (pay.rate < minimum) return `Le taux de base est inférieur à ${money(minimum)} par heure. Vérifie le salaire et le minimum applicable.`
  if (p.time === 'partiel') {
    const hours = pay.overtime + pay.extra
    if (hours * 3 > pay.base) return 'Les heures complémentaires dépassent le tiers de la durée contractuelle.'
    if (pay.base + hours >= 15167) return 'Vérifie la durée : les heures complémentaires ne doivent pas porter le temps partiel au niveau du temps plein.'
  }
  if (pay.overtime + pay.extra === 0) return null
  const tiers = [[pay.overtime,pay.premium],[pay.extra,pay.extraPremium]]
  if (tiers.some(([hours,rate]) => hours && rate < 10)) return 'La majoration des heures supplémentaires ou complémentaires doit atteindre au moins 10 %.'
  if (p.overtimeRule === 'accord') return null
  if (p.time === 'plein') {
    if (tiers.some(([hours,rate]) => hours && rate !== 25 && rate !== 50)) return 'Sans accord, répartis les heures par semaine à 25 % puis 50 %.'
  } else {
    if ((pay.overtime + pay.extra) * 10 > pay.base) return 'Les heures complémentaires dépassent le dixième des heures de base. Vérifie le contrat et l’accord de branche.'
    if (tiers.some(([hours,rate]) => hours && rate !== 10)) return 'Sans accord, les heures complémentaires dans la limite du dixième sont majorées de 10 %.'
  }
  return null
}

// R. 3243-4 : même les libellés de retenue ne doivent pas révéler une grève
// ou l’exercice d'un mandat. Les notes de travail ne sont jamais imprimées.
export function verifierSituation(month: string, pay: Pay, d: Details, byCode: Map<Line['code'],Line>) {
  const p = d.profile
  const issue = verifierContrat(month,pay,p)
  if (issue) return issue
  if (!siretValide(d.siret)) return 'La clé de contrôle du SIRET est incorrecte.'
  if (p.retirement === 't1' && byCode.has('retraiteT2')) return 'La tranche 2 ne correspond pas au plafond renseigné.'
  if (p.retirement === 't1' && (byCode.get('vieillesse')?.base ?? 0) > (month.startsWith('2026-') ? 400500 : month.startsWith('2027-') ? 407500 : Infinity)) {
    return 'L’assiette dépasse le plafond mensuel. Vérifie la tranche 2 et les éventuelles régularisations.'
  }
  for (const line of byCode.values()) {
    const expected = tauxSalarial(month,line.code)
    if (expected !== undefined && line.rate !== expected) return `Le taux salarial de ${String(expected/1000).replace('.',',')} % est requis pour ${line.code}. Si un autre barème s’applique, fais traiter cette paie à part.`
    if (['vieillessePlaf','vieillesse','retraiteT1','retraiteT2'].includes(line.code) && (!line.employee || !line.employer)) return 'Renseigne les deux parts des cotisations de retraite et de vieillesse.'
  }
  const text = [pay.name,d.employer,d.address,d.agreement,d.job,d.classification,d.employeeCode,d.bonusLabel,d.expenseLabel,d.deductionLabel,d.leaveDates,
    ...(d.earnings?.map(item=>item.label) ?? []), ...(d.adjustments?.map(item=>item.label) ?? [])].join(' ')
    .toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'')
  if (/\b(greve\w*|greviste\w*|mandat (syndical|representatif)|delegue\w* (syndic\w*|du personnel)|representant\w* du personnel|heures? de delegation|elu\w* (du )?cse)\b/.test(text)) return 'Utilise un libellé neutre, sans mention d’une grève ni d’un mandat de représentation.'
  if (p.fund === 'cibtp' && d.leaveIncluded !== 0) return 'Ne compte pas dans le brut une indemnité payée directement par la caisse de congés.'
  if (p.fund === 'entreprise' && pay.leave && !d.leaveIncluded) return 'Précise l’indemnité de congés versée par l’employeur, déjà incluse dans le brut.'
  if (p.regime === 'general' && byCode.has('alsaceMoselle')) return 'La cotisation locale ne s’applique pas au régime général seul.'
  if (p.role !== 'cadre' && byCode.has('apec')) return 'Vérifie le statut cadre avant d’ajouter la cotisation Apec.'
  if (p.health === 'dispense' && byCode.has('mutuelle')) return 'Une dispense de mutuelle est renseignée. Vérifie la couverture du salarié.'
  if (byCode.get('maladie')?.rate) return 'Saisis la part salariale du régime local sur sa ligne dédiée, pas sur la maladie du régime général.'
  if (byCode.get('chomage')?.rate) return 'La part salariale d’assurance chômage ne relève pas de ce parcours.'
  if (byCode.get('alsaceMoselle')?.employer) return 'La cotisation complémentaire Alsace-Moselle est à la charge du salarié.'
  if (p.role === 'cadre' && (!byCode.get('apec')?.employee || !byCode.get('apec')?.employer)) return 'Pour un cadre, renseigne les parts salariale et patronale Apec.'
  if (p.health === 'mutuelle' && !byCode.get('mutuelle')?.employer) return 'Vérifie la participation de l’employeur à la complémentaire santé.'
  if (p.fund === 'cibtp' && !byCode.get('convention')?.employer) return 'Renseigne la cotisation de l’employeur à la caisse de congés BTP.'
  return null
}
