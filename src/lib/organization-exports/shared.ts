export const ORGANIZATION_EXPORT_BUCKET = 'organization-exports'
export const ORGANIZATION_EXPORT_RETENTION_DAYS = 30
export const ORGANIZATION_EXPORT_KEEP_COUNT = 3
export const ORGANIZATION_EXPORT_LINK_TTL_SECONDS = 60 * 60 * 24 * 7
export const ORGANIZATION_EXPORT_MAX_CONTENT_BYTES = 48 * 1024 * 1024

export type OrganizationExportStatus = 'processing' | 'ready' | 'failed' | 'expired'

export type OrganizationExportSummary = {
  counts: Record<string, number>
  files: Record<string, number>
  warnings: string[]
  data_complete: boolean
  invoice_documents_complete: boolean
  received_invoice_documents_complete: boolean
}
