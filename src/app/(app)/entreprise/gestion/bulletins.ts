'use server'

import { z } from 'zod'
import { getCurrentMembershipContext } from '@/lib/data/queries/membership'
import { validerBulletin, type Bulletin } from '@/lib/gestion/bulletin'
import { period, type Pay } from '@/lib/gestion/dossier'
import { activeBulletins, type PriorBase } from '@/lib/gestion/preparation'
import { checkRateLimit } from '@/lib/rate-limit'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'

export type Issued = { id: string; chainId: string; version: number; issuedAt: string; bulletin: Bulletin }
type Failure = { ok: false; error: string }
type IssuedResult = { ok: true; issued: Issued } | Failure
type ArchiveRow = { id: string; chain_id: string; version: number; issued_at: string; bulletin: Bulletin }
type PageRow = ArchiveRow & { ordinal: string }

const scope = z.strictObject({ organisationId: z.uuid(), month: period })
const issueInput = scope.extend({
  revision: z.int().min(1).max(2_147_483_647),
  payId: z.uuid(),
  details: z.unknown(),
  confirmed: z.literal(true),
  control: z.strictObject({ net: z.int().nonnegative(), cost: z.int().positive() }),
  previousId: z.uuid().nullable(),
})
const readInput = scope.extend({ id: z.uuid() })

const forbidden = 'Les bulletins sont réservés au propriétaire de cette entreprise.'
const changedDraft = 'La préparation de paie a changé. Recharge le mois avant d’émettre le bulletin.'
const archiveUnavailable = 'Les bulletins ne sont pas accessibles pour le moment. Réessaie.'

async function owner(organisationId: string) {
  const user = await getCurrentMembershipContext()
  return user?.roleSlug === 'owner' && user.organizationId === organisationId ? user : null
}

function issuedFromRow(row: ArchiveRow): Issued {
  return { id: row.id, chainId: row.chain_id, version: row.version, issuedAt: row.issued_at, bulletin: row.bulletin }
}

export async function issueBulletin(input: unknown): Promise<IssuedResult> {
  const parsed = issueInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'Vérifie le mois, enregistre la préparation et confirme l’émission.' }
  const { organisationId, month, revision, payId, details, previousId } = parsed.data
  const user = await owner(organisationId)
  if (!user) return { ok: false, error: forbidden }

  const db = await createClient()
  const date = month + '-01'
  const { data: source, error: sourceError } = await db.from('management_months').select('draft')
    .eq('organization_id', organisationId).eq('period', date).eq('revision', revision).maybeSingle()
  if (sourceError) return { ok: false, error: 'La préparation de paie n’est pas accessible pour le moment. Réessaie.' }
  const rows: unknown = source?.draft?.pay
  if (!Array.isArray(rows)) return { ok: false, error: changedDraft }
  const pay = rows.find((row: unknown) => (
    row !== null && typeof row === 'object' && 'id' in row && row.id === payId
  )) as Pay | undefined
  if (!pay) return { ok: false, error: changedDraft }

  const checked = validerBulletin(month, pay, details)
  if (!checked.ok) return checked
  const { net, cost } = parsed.data.control
  if (net !== checked.bulletin.totals.net || cost !== checked.bulletin.totals.cost) {
    return { ok:false, error:'Le net ou le total employeur diffère de ton calcul de paie. Vérifie les montants avant émission.' }
  }
  checked.bulletin.pay.notes = ''
  const limit = await checkRateLimit({ scope: 'auth:management_bulletin_issue', identifier: user.userId, limit: 90, windowSeconds: 60 })
  if (!limit.allowed) return { ok: false, error: 'L’émission est temporairement indisponible. Réessaie dans une minute.' }

  const { data, error } = await createAdminClient().rpc('issue_management_bulletin', {
    p_user: user.userId, p_org: organisationId, p_period: date, p_revision: revision,
    p_previous: previousId, p_bulletin: checked.bulletin,
  }).single().overrideTypes<ArchiveRow, { merge: false }>()
  if (error?.code === '42501') return { ok: false, error: forbidden }
  if (error?.code === 'P0002') return { ok: false, error: changedDraft }
  if (error?.code === 'PT409') return { ok: false, error: 'Un bulletin existe déjà ou a été révisé. Recharge l’historique avant de continuer.' }
  if (error?.code === '23505') return { ok: false, error: 'Plusieurs bulletins correspondent à ce salarié. Vérifie le matricule et le rattachement.' }
  if (error || !data) return { ok: false, error: 'Le bulletin n’a pas pu être émis. Réessaie.' }
  return { ok: true, issued: issuedFromRow(data) }
}

export async function listBulletins(input: unknown): Promise<{ ok: true; items: Issued[] } | Failure> {
  const parsed = scope.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'Vérifie le mois demandé.' }
  const { organisationId, month } = parsed.data
  if (!await owner(organisationId)) return { ok: false, error: forbidden }

  const db = await createClient()
  const items: Issued[] = []
  const date = month + '-01'
  let before: string | null = null
  for (;;) {
    const { data, error }: { data: unknown; error: { code: string } | null } = await db.rpc('list_management_bulletins', {
      p_org: organisationId, p_period: date, p_before: before,
    }).overrideTypes<PageRow[], { merge: false }>()
    if (error?.code === '42501') return { ok: false, error: forbidden }
    if (error || !Array.isArray(data)) return { ok: false, error: archiveUnavailable }
    if (data.length === 0) return { ok: true, items }
    const rows: PageRow[] = data
    for (const row of rows) items.push(issuedFromRow(row))
    before = rows[rows.length - 1].ordinal
  }
}

// Keep the previous month's tax, health and identity details off the client
// when the owner only wants to prepare hours from the time sheets.
export async function listPayBases(input: unknown): Promise<{ok:true;items:PriorBase[]}|Failure> {
  const result = await listBulletins(input)
  if (!result.ok) return result
  const items: PriorBase[] = []
  for (const {bulletin} of activeBulletins(result.items)) {
    const {person,base,rate} = bulletin.pay
    if (person && !bulletin.details.events?.ending) items.push({person,base,rate})
  }
  return {ok:true,items}
}

export async function readBulletin(input: unknown): Promise<IssuedResult> {
  const parsed = readInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'Vérifie le bulletin demandé.' }
  const { organisationId, month, id } = parsed.data
  const user = await owner(organisationId)
  if (!user) return { ok: false, error: forbidden }
  const limit = await checkRateLimit({ scope: 'auth:management_bulletin_read', identifier: user.userId, limit: 90, windowSeconds: 60 })
  if (!limit.allowed) return { ok: false, error: 'La lecture est temporairement indisponible. Réessaie dans une minute.' }

  const db = await createClient()
  const { data, error } = await db.rpc('read_management_bulletin', {
    p_org: organisationId, p_period: month + '-01', p_id: id,
  }).maybeSingle().overrideTypes<ArchiveRow, { merge: false }>()
  if (error?.code === '42501') return { ok: false, error: forbidden }
  if (error) return { ok: false, error: archiveUnavailable }
  if (!data) return { ok: false, error: 'Ce bulletin n’existe pas pour le mois demandé.' }
  return { ok: true, issued: issuedFromRow(data) }
}
