import { describe, expect, it } from 'vitest'
import { buildNavigationModel } from '@/components/layout/navigation'
import { DEFAULT_ORGANIZATION_MODULES } from '@/lib/organization-modules'

describe('Accès aux contrats depuis la navigation', () => {
  it('garde les contrats accessibles même sans droit sur les devis ou factures', () => {
    const model = buildNavigationModel({
      permissionKeys: ['contracts.view'],
      currentRoleSlug: 'member',
      modules: DEFAULT_ORGANIZATION_MODULES,
    })
    expect(model.allLinks.some(entry => entry.href === '/contracts')).toBe(true)
    expect(model.primary.find(entry => entry.place === 'documents')?.href).toBe('/contracts')
  })

  it('ne propose pas les contrats à un membre limité aux devis', () => {
    const model = buildNavigationModel({
      permissionKeys: ['quotes.view'],
      currentRoleSlug: 'member',
      modules: DEFAULT_ORGANIZATION_MODULES,
    })
    expect(model.allLinks.some(entry => entry.href === '/contracts')).toBe(false)
    expect(model.primary.find(entry => entry.place === 'documents')?.href).toBe('/finances')
  })
})
