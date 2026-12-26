import { describe, expect, it } from 'vitest'
import { hasErrors, initialStepForError, validateCompany, validateContact, PRIORITY_FAMILIES, ONBOARDING_ERRORS } from '@/app/onboarding/onboardingModel'

describe('onboardingModel', () => {
  it('repart de la bonne étape après un refus du serveur', () => {
    expect(initialStepForError(null)).toBe(0)
    expect(initialStepForError('inconnue')).toBe(0)
    expect(initialStepForError('invalid_code')).toBe('join')
    expect(initialStepForError('join_failed')).toBe('join')
    expect(initialStepForError('kept_quote_invalid')).toBe(1)
    expect(initialStepForError('siret_required')).toBe(1)
    expect(initialStepForError('org_update_failed')).toBe(1)
  })

  it('exige un nom et une activité', () => {
    expect(validateCompany({ companyName: '', activity: '' }).name).toBe("Le nom de l'entreprise est obligatoire.")
    expect(validateCompany({ companyName: 'Dupont', activity: '' }).name).toBe('Choisis ton activité principale.')
    expect(hasErrors(validateCompany({ companyName: 'Dupont', activity: 'renovation' }))).toBe(false)
  })

  it('exige un email valide et, en essai, un SIRET de 14 chiffres', () => {
    expect(validateContact({ email: '', siret: '', selfService: false }).email).toBeTruthy()
    expect(validateContact({ email: 'pas-un-email', siret: '', selfService: false }).email).toBeTruthy()
    expect(validateContact({ email: 'a@b.fr', siret: '', selfService: true }).siret).toBe('Ajoute ton SIRET pour activer ton essai.')
    expect(validateContact({ email: 'a@b.fr', siret: '123', selfService: true }).siret).toBeTruthy()
    expect(hasErrors(validateContact({ email: 'a@b.fr', siret: '', selfService: false }))).toBe(false)
    expect(hasErrors(validateContact({ email: 'a@b.fr', siret: '123 456 789 00012', selfService: true }))).toBe(false)
  })

  it('ne garde que le devis, l’entreprise et le code équipe dans l’accueil', () => {
    expect(PRIORITY_FAMILIES).toHaveLength(5)
    expect(Object.keys(ONBOARDING_ERRORS)).toContain('invalid_code')
  })
})
