// Identifiants des tenants de test, séparés de seed.mts pour que les fichiers
// de test puissent les importer sans redéclencher le seed (qui s'exécute au
// top-level de seed.mts) à chaque import.

export const DOCUMENT_ISSUER = {
  siret: '73282932000074',
  vat_number: 'FR44732829320',
  forme_juridique: 'EI',
  address_line1: '1 rue du Test',
  postal_code: '75001',
  city: 'Paris',
  is_vat_subject: true,
  default_vat_rate: 20,
} as const

export const TENANTS = {
  a: {
    email: 'isolation-test-a@atelier-btp.test',
    password: 'IsolationTestA-44!',
    fullName: 'Tenant A Test',
    companyName: 'Tenant A — Isolation Test',
  },
  b: {
    email: 'isolation-test-b@atelier-btp.test',
    password: 'IsolationTestB-44!',
    fullName: 'Tenant B Test',
    companyName: 'Tenant B — Isolation Test',
  },
  // Rôle lecture seule dans l'organisation A : sert à prouver que les gardes
  // valent aussi contre un membre non privilégié du bon tenant, pas seulement
  // contre un autre tenant.
  viewer: {
    email: 'isolation-test-viewer@atelier-btp.test',
    password: 'IsolationTestViewer-44!',
    fullName: 'Tenant A Viewer',
  },
} as const
