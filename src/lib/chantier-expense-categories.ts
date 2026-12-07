export const EXPENSE_CATEGORIES = [
  { value: 'materiel', label: 'Matériel' },
  { value: 'sous_traitance', label: 'Sous-traitance' },
  { value: 'location', label: 'Location' },
  { value: 'transport', label: 'Transport' },
  { value: 'autre', label: 'Autre' },
] as const

export type ChantierExpenseCategory = (typeof EXPENSE_CATEGORIES)[number]['value']
