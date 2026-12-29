const months = ['janvier','fevrier','mars','avril','mai','juin','juillet','aout','septembre','octobre','novembre','decembre']
export const gestionPath = '/entreprise/gestion'
const french = new Intl.DateTimeFormat('fr-FR', {month:'long',year:'numeric',timeZone:'UTC'})
export const monthLabel = (month:string) => french.format(new Date(month+'-01T12:00:00Z'))
export function parisMonth(date = new Date()) {
  const values = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit' }).formatToParts(date)
  return values.find(v => v.type === 'year')!.value + '-' + values.find(v => v.type === 'month')!.value
}
export function shiftMonth(month: string, delta: number) {
  const date = new Date(month + '-01T12:00:00Z')
  date.setUTCMonth(date.getUTCMonth() + delta)
  return date.toISOString().slice(0,7)
}
export function gestionRequest(text: string, current = parisMonth()) {
  const s = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  // Keep the content and type of a payroll event out of the URL and the AI conversation.
  const event = /\b(arrets? (?:de travail|maladie)|ijss|subrogation|fin (?:du |de |de mon )(?:cdd|cdi|contrat)|solde de tout compte|prime de precarite|fiches? salariales?)\b/.test(s)
    || /\b(?:prepare|fais|refais|reprends)(?:[- ]moi)? (?:les|des|mes) fiches(?:\s+(?:pour|du mois|de \w+ \d{4})\b|\s*[.!?]*$)/.test(s)
  const tab = event || /\b((?:la |ma |de |une |les |des |mes )pa(?:ie|ye)s?|(?:bulletins?|fiches?) (?:de |de la )?(?:salaire|paie|paye)|(?:prepare|preparer|etablis|fais|reprends|duplique|refais) (?:les |des |mes |le |mon )?bulletins?|bulletins? salar(?:iaux|ial)|variables? de salaires?|tese)\b/.test(s) || /^(?:paie|paye)$/.test(s) ? 'paie'
    : /\bnotes? de frais\b/.test(s) ? 'frais'
    : /\b(echeances? fiscales?|echeances? sociales?|calendrier fiscal)\b/.test(s) ? 'echeances'
    : /\b(tva collectee|dossier comptable|cloture (?:du mois|mensuelle)|bilan du mois|registre des achats|livre des recettes|justificatifs? manquants?|prepar[er]+ (?:la |ma )?tva)\b/.test(s) ? 'bilan' : null
  if (!tab) return null
  // « Reprends la fiche de décembre 2026 pour janvier 2027 » : ouvrir le mois cible.
  const after = tab==='paie' ? s.split(/\bpour\s+/).at(-1)! : s
  const target = /^(?:(?:le|ce) )?mois\b|^20\d{2}-/.test(after) || months.includes(after.split(/[^a-z]/,1)[0]) ? after : s
  const words = target.split(/[^a-z]+/)
  const idx = months.findIndex(name => words.includes(name))
  const exact = target.match(/\b20\d{2}-(?:0[1-9]|1[0-2])\b/)
  const year = target.match(/\b20\d{2}\b/)
  const named = idx < 0 ? null : (year?.[0] ?? current.slice(0,4)) + '-' + String(idx + 1).padStart(2,'0')
  const month = exact?.[0] ?? named ?? shiftMonth(current, /mois prochain/.test(target) ? 1 : /mois (dernier|precedent|passe)/.test(target) ? -1 : 0)
  return gestionPath + '?mois=' + month + '&vue=' + tab + '&sarah=1'
}
