import { getBusinessActivityById, resolveBusinessSelection } from '@/lib/catalog-context'
import { normalizeEmail, normalizeFrenchVatNumber, normalizeIban, normalizePostalCode, normalizeSiret } from '@/lib/validations/organization'
import { decodeSetupLogo } from './logo'

export const MAX_LOGO_BYTES = 750 * 1024
const limits = { siret: 24, address_line1: 200, postal_code: 5, city: 100, forme_juridique: 80, email: 254, vat_number: 24, iban: 48, is_vat_subject: 5 }

function readDocumentDetails(form: FormData) {
  const fields: Record<string, string> = {}
  for (const [key, limit] of Object.entries(limits)) {
    const value = form.get(key)
    if (value === null) continue
    if (typeof value !== 'string' || value.trim().length > limit || value.includes('\0')) {
      return { error: 'Vérifiez la longueur des informations de votre entreprise.' } as const
    }
    fields[key] = value.trim()
  }
  const vat = fields.is_vat_subject
  if (vat !== undefined && vat !== 'true' && vat !== 'false') return { error: 'Précisez si vous facturez la TVA.' } as const
  if (fields.siret && !/^[\d\s]+$/.test(fields.siret)) return { error: 'Le SIRET doit contenir 14 chiffres.' } as const
  if (fields.iban && !/^[a-zA-Z0-9\s]+$/.test(fields.iban)) return { error: 'Vérifiez l’IBAN sur votre RIB.' } as const
  const siret = normalizeSiret(fields.siret)
  const postal = normalizePostalCode(fields.postal_code)
  const email = normalizeEmail(fields.email)
  const tva = normalizeFrenchVatNumber(vat === 'false' ? null : fields.vat_number)
  const iban = normalizeIban(fields.iban)
  const error = siret.error || postal.error || email.error || tva.error || iban.error
  if (error) return { error } as const
  return { details: {
    ...fields,
    ...('siret' in fields && { siret: siret.value, siren: siret.siren }),
    ...('postal_code' in fields && { postal_code: postal.value }),
    ...('email' in fields && { email: email.value }),
    ...('iban' in fields && { iban: iban.value }),
    ...(('vat_number' in fields || vat === 'false') && { vat_number: tva.value }),
  } } as const
}

export async function readSetupCompany(form: FormData) {
  const name = form.get('name'), activity = form.get('activity'), logo = form.get('logo')
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) return { error: 'Saisissez le nom de votre entreprise (120 caractères maximum).' } as const
  if (typeof activity !== 'string' || (activity && !getBusinessActivityById(activity))) return { error: 'Choisissez une activité dans la liste.' } as const
  const documents = readDocumentDetails(form)
  if (documents.error !== undefined) return { error: documents.error } as const
  let upload: { file: File; ext: 'png' | 'jpg' } | null = null
  if (logo !== null && (typeof logo === 'string' || logo.size || logo.name)) {
    if (typeof logo === 'string' || !logo.size || logo.size > MAX_LOGO_BYTES) return { error: 'Choisissez une image PNG ou JPEG de 750 Ko maximum.' } as const
    upload = await decodeSetupLogo(logo, MAX_LOGO_BYTES)
    if (!upload) return { error: 'Choisissez un logo PNG ou JPEG lisible et de moins de 2 millions de pixels.' } as const
  }
  const selected = activity ? resolveBusinessSelection({activityId:activity}) : null
  const activityConfig = selected ? {
    id: selected.activity.id, profile: selected.businessProfile, label: selected.sectorLabel,
    labels: selected.profileConfig.labelSet, units: selected.profileConfig.unitSet,
    categories: selected.profileConfig.defaultCategories, presets: selected.profileConfig.starterPresets,
  } : null
  return { name: name.trim(), upload, activity: activityConfig, details: documents.details } as const
}
