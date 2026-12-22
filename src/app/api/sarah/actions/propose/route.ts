import { NextRequest, NextResponse } from 'next/server'
import { getCurrentMembershipContext, hasPermission } from '@/lib/data/queries/membership'
import { normalizeSarahActionType, proposeSarahAction, resolveSarahActionRisk } from '@/lib/sarah/actions'
import { prepareSarahAction, SARAH_PREPARED_ACTION_TYPES } from '@/lib/sarah/proposal-prep'

export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {
  try {
    if (!await hasPermission('ai.sarah')) {
      return NextResponse.json({ error: 'permission_denied', code: 'permission_denied' }, { status: 403 })
    }

    const membership = await getCurrentMembershipContext()
    if (!membership) {
      return NextResponse.json({ error: 'unauthenticated', code: 'unauthenticated' }, { status: 401 })
    }

    const body = await req.json()
    const type = normalizeSarahActionType(String(body.type ?? ''))
    let title = String(body.title ?? body.label ?? 'Action Sarah')
    let description = String(body.description ?? '')
    let payload = (body.payload ?? {}) as Record<string, unknown>
    // Même règle qu'au chat : les montants et les heures de la carte viennent de la base.
    if (SARAH_PREPARED_ACTION_TYPES.has(type)) {
      const prepared = await prepareSarahAction(membership.organizationId, type, payload)
      if (!prepared.ok) return NextResponse.json({ error: 'refused', message: prepared.reply }, { status: 422 })
      title = prepared.label
      description = prepared.description
      payload = prepared.payload
    }

    const action = await proposeSarahAction({
      organizationId: membership.organizationId,
      userId: body.userId === null ? null : membership.userId,
      type,
      risk: resolveSarahActionRisk(type, body.risk),
      title,
      description,
      payload,
      deepLink: body.deepLink ?? body.deep_link ?? null,
      dedupeKey: body.dedupeKey ?? body.dedupe_key ?? null,
      expiresAt: body.expiresAt ?? body.expires_at ?? null,
    })

    if (!action) return NextResponse.json({ error: 'create_failed' }, { status: 500 })
    return NextResponse.json({ action })
  } catch (err) {
    console.error('[sarah/actions/propose]', err)
    return NextResponse.json({ error: 'server_error', code: 'server_error' }, { status: 500 })
  }
}
