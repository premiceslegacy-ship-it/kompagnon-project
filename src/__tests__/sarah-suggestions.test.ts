import { describe, expect, it } from 'vitest'
import { getSarahSuggestions } from '@/components/sarah/SarahWidget'

const labels = (type: string | null, permissions: string[], extra: Record<string, unknown> = {}) =>
  getSarahSuggestions({ label: 'Page', context: type ? { type, ...extra } : null }, permissions).map(s => s.label)

describe('getSarahSuggestions', () => {
  it('propose de facturer et d’ouvrir le chantier sur un devis accepté', () => {
    expect(labels('quote', ['*'], { status: 'accepté' })).toEqual(
      ['Facturer l’acompte', 'Facturer le solde', 'Ouvrir le chantier', 'Vérifier les lignes'],
    )
    expect(labels('quote', ['*'], { status: 'envoyé' })).toEqual(['Vérifier les lignes'])
  })

  it('met en avant le devis dicté, sans promettre un chiffrage depuis une photo', () => {
    expect(labels(null, ['quotes.create'])).toEqual(['Dicter un devis'])
    expect(JSON.stringify(getSarahSuggestions({ label: 'Page', context: null }, ['*']))).not.toMatch(/photo/i)
  })

  it('suit les permissions', () => {
    expect(labels('chantier', ['chantiers.manage_pointages'])).toContain('Pointer l’équipe')
    expect(labels('chantier', ['chantiers.view_tasks'])).not.toContain('Pointer l’équipe')
    expect(labels('chantier', ['invoices.create_situation'])).toContain('Facturer l’avancement')
    expect(labels('client', ['quotes.view', 'invoices.create'])).toContain('Facturer un devis signé')
    expect(labels('client', ['quotes.view'])).not.toContain('Facturer un devis signé')
    expect(labels(null, [])).toEqual([])
  })
})
