const months = ['janvier','fevrier','mars','avril','mai','juin','juillet','aout','septembre','octobre','novembre','decembre']
export const gestionPath = '/entreprise/gestion'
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
  const tab = /\b((?:la |ma |de |une |les |des |mes )pa(?:ie|ye)s?|(?:bulletins?|fiches?) (?:de |de la )?(?:salaire|paie|paye)|(?:prepare|preparer|etablis|fais) (?:les |des |mes )?bulletins?|bulletins? salar(?:iaux|ial)|variables? de salaires?|tese)\b/.test(s) || /^(?:paie|paye)$/.test(s) ? 'paie'
    : /\bnotes? de frais\b/.test(s) ? 'frais'
    : /\b(echeances? fiscales?|echeances? sociales?|calendrier fiscal)\b/.test(s) ? 'echeances'
    : /\b(tva collectee|dossier comptable|cloture (?:du mois|mensuelle)|bilan du mois|registre des achats|livre des recettes|justificatifs? manquants?|prepar[er]+ (?:la |ma )?tva)\b/.test(s) ? 'bilan' : null
  if (!tab) return null
  const idx = months.findIndex(name => s.split(/[^a-z]+/).includes(name))
  const exact = s.match(/\b20\d{2}-(?:0[1-9]|1[0-2])\b/)
  const year = s.match(/\b20\d{2}\b/)
  const named = idx < 0 ? null : (year?.[0] ?? current.slice(0,4)) + '-' + String(idx + 1).padStart(2,'0')
  const month = exact?.[0] ?? named ?? shiftMonth(current, /mois (dernier|precedent|passe)/.test(s) ? -1 : /mois prochain/.test(s) ? 1 : 0)
  return gestionPath + '?mois=' + month + '&vue=' + tab + '&sarah=1'
}
