import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getSupabaseRuntimeConfig } from '@/lib/supabase/config'
import { verifyCronSecret } from '@/lib/cron-auth'
import { purgeExpiredRepriseSources } from '@/lib/setup/reprise-retention'

export const dynamic = 'force-dynamic'

// ─── Recyclage des données ────────────────────────────────────────────────────
// Chaque client tourne sur un projet Supabase Free (500 Mo de base, pause après
// 7 jours sans requête). Ce cron quotidien fait deux choses :
//   1. Keep-alive : la requête quotidienne empêche la mise en pause du projet.
//   2. Purge des données techniques périmées (logs, propositions expirées,
//      briefs consommés) pour rester loin du plafond des 500 Mo.
// Aucune donnée métier (devis, factures, chantiers, clients, pointages) n'est
// touchée : uniquement des données jetables ou reconstructibles.

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86400000).toISOString()
}

export async function POST(req: NextRequest) {
  if (!verifyCronSecret(req.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { supabaseUrl } = getSupabaseRuntimeConfig()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin: any = createClient(supabaseUrl, process.env.SUPABASE_SERVICE_ROLE_KEY!)

  const results: Record<string, number | string> = {}

  async function purge(label: string, run: () => PromiseLike<{ count?: number | null; error: { message: string } | null }>) {
    try {
      const { count, error } = await run()
      results[label] = error ? `error: ${error.message}` : count ?? 0
    } catch (err) {
      results[label] = `error: ${err instanceof Error ? err.message : 'unknown'}`
    }
  }

  // Propositions Sarah : marquer expirées, puis purger l'historique traité.
  await purge('sarah_proposals_expired', () =>
    admin.from('sarah_action_proposals')
      .update({ status: 'expired' }, { count: 'exact' })
      .eq('status', 'pending')
      .lt('expires_at', new Date().toISOString()))
  await purge('sarah_proposals_deleted', () =>
    admin.from('sarah_action_proposals')
      .delete({ count: 'exact' })
      .neq('status', 'pending')
      .lt('created_at', daysAgo(60)))

  // Briefs inter-assistants : consommés après 30 jours, tous après 90 jours.
  await purge('ai_briefs_consumed', () =>
    admin.from('ai_briefs')
      .delete({ count: 'exact' })
      .neq('status', 'pending')
      .lt('created_at', daysAgo(30)))
  await purge('ai_briefs_stale', () =>
    admin.from('ai_briefs')
      .delete({ count: 'exact' })
      .lt('created_at', daysAgo(90)))

  // Journal d'activité : 6 mois d'historique suffisent pour l'UI (feed dashboard/
  // notifications). Les actions sensibles (audit.*) sont exemptées de cette purge :
  // elles servent de piste d'audit (qui a supprimé/payé/changé un rôle), à conserver
  // durablement, pas seulement pour l'affichage court terme.
  // Le trigger `audit_append_only` ne bloque que les lignes audit.*, et ce
  // filtre les exclut : aucune levée de drapeau n'est nécessaire ici.
  await purge('activity_log', () =>
    admin.from('activity_log')
      .delete({ count: 'exact' })
      .not('action', 'like', 'audit.%')
      .lt('created_at', daysAgo(180)))

  // Logs d'envoi d'emails groupés : 6 mois.
  await purge('broadcast_logs', () =>
    admin.from('broadcast_logs')
      .delete({ count: 'exact' })
      .lt('created_at', daysAgo(180)))

  // Compteurs de rate limiting : fenêtres de plus de 2 jours.
  await purge('rate_limits', () =>
    admin.from('rate_limits')
      .delete({ count: 'exact' })
      .lt('window_start', daysAgo(2)))

  // Logs d'usage IA : on garde 13 mois pour la facturation annuelle.
  await purge('usage_logs', () =>
    admin.from('usage_logs')
      .delete({ count: 'exact' })
      .lt('created_at', daysAgo(400)))

  // Briefs du jour de Sarah : jetables après 3 semaines.
  await purge('daily_briefs', () =>
    admin.from('company_memory')
      .delete({ count: 'exact' })
      .eq('type', 'daily_brief')
      .lt('created_at', daysAgo(21)))

  // Souvenirs extraits par l'IA, jamais revus ni confirmés depuis 6 mois : désactivés
  // (pas supprimés directement) pour laisser une chance de rattrapage avant la purge
  // définitive ci-dessous. Les souvenirs saisis manuellement ne sont jamais concernés.
  await purge('ai_memories_deactivated', () =>
    admin.from('company_memory')
      .update({ is_active: false }, { count: 'exact' })
      .eq('source', 'ai_extracted')
      .eq('is_active', true)
      .lt('updated_at', daysAgo(180)))

  // Souvenirs désactivés : purge définitive après 90 jours.
  await purge('inactive_memories', () =>
    admin.from('company_memory')
      .delete({ count: 'exact' })
      .eq('is_active', false)
      .lt('created_at', daysAgo(90)))

  // Jobs d'import terminés : 60 jours.
  await purge('import_jobs', () =>
    admin.from('import_jobs')
      .delete({ count: 'exact' })
      .lt('created_at', daysAgo(60)))

  if (process.env.SELF_SERVICE_MODE === 'true') {
    const now = new Date().toISOString()
    await purge('setup_drafts_expired', () => admin.from('setup_reprise_jobs')
      .update({status:'expired',failure_code:'expired',proposal:[],updated_at:now},{count:'exact'})
      .lt('expires_at',now).in('status',['uploading','processing','ready','dispatch_failed','failed']))
    await purge('setup_terminal_drafts_cleared', () => admin.from('setup_reprise_jobs')
      .update({proposal:[]},{count:'exact'}).lt('expires_at',now)
      .in('status',['expired','confirmed','deferred']).neq('proposal','[]'))
    await purge('setup_sources_removed', () => purgeExpiredRepriseSources(admin,now))
    await purge('setup_capabilities_expired', () => admin.from('setup_reprise_job_capabilities')
      .delete({count:'exact'}).lt('expires_at',now))
    await purge('setup_oauth_attempts_expired', () => admin.from('organization_openrouter_oauth_attempts')
      .delete({count:'exact'}).lt('expires_at',now))
  }

  // Conversations Sarah : contenu client, jamais purgé jusqu'ici.
  await purge('sarah_messages', () =>
    admin.from('sarah_conversation_messages')
      .delete({ count: 'exact' })
      .lt('created_at', daysAgo(90)))

  // Invitations et capacités d'accès expirées.
  await purge('invitations', () =>
    admin.from('invitations')
      .delete({ count: 'exact' })
      .lt('expires_at', daysAgo(30)))

  await purge('member_space_tokens', () =>
    admin.from('member_space_tokens')
      .delete({ count: 'exact' })
      .lt('expires_at', daysAgo(30)))

  // Demandes de devis publiques archivées : un an.
  await purge('quote_requests_archived', () =>
    admin.from('quote_requests')
      .delete({ count: 'exact' })
      .eq('status', 'archived')
      .lt('created_at', daysAgo(365)))

  // Exports d'organisation : le ZIP contient toute la base client, et
  // `expires_at` n'était appliqué par personne. On supprime l'objet Storage
  // avant la ligne, sinon le fichier devient orphelin.
  await purge('organization_exports', async () => {
    const { data: expired } = await admin
      .from('organization_exports')
      .select('id, bundle_path')
      .lt('expires_at', new Date().toISOString())
      .limit(100)
    if (!expired?.length) return { count: 0, error: null }

    const rows = expired as Array<{ id: string; bundle_path: string | null }>
    const paths = rows.map((row) => row.bundle_path).filter((path): path is string => Boolean(path))
    if (paths.length > 0) {
      await admin.storage.from('organization-exports').remove(paths)
    }
    return admin.from('organization_exports').delete({ count: 'exact' }).in('id', rows.map((row) => row.id))
  })

  // Réservations de quota orphelines (settlement interrompu) : au-delà de
  // 30 minutes, un appel n'est plus « en vol ».
  await purge('quota_reservations_expired', async () => {
    const { data, error } = await admin.rpc('expire_stale_quota_reservations')
    return { count: typeof data === 'number' ? data : 0, error: error ? { message: error.message } : null }
  })

  // Note : pa_status_events est un audit trail légal immuable, jamais purgé.

  console.log('[cron/data-retention]', JSON.stringify(results))
  return NextResponse.json({ ok: true, results })
}
