// @atelier-migrated
import { getCurrentUserProfile } from '@/lib/data/queries/user';
import { getBillingTrendCached, getDashboardStatsCached, getPrevMonthKPIsCached, getDashboardSetupReadinessCached } from '@/lib/data/queries/dashboard-cached';
import { getCurrentOrganizationId } from '@/lib/data/queries/clients';
import { getChantierStats } from '@/lib/data/queries/chantiers';
import { getOrganizationModules } from '@/lib/data/queries/organization-modules';
import { getCurrentMembershipContext, getUserPermissions } from '@/lib/data/queries/membership';
import { getCollaborateurDashboard, getTodayPlanningDigest } from '@/lib/data/queries/dashboard-collaborateur';
import { getMemberGoalsWithProgress } from '@/lib/data/queries/member-goals';
import Figures from './Figures';
import UrgentTasksClient from './UrgentTasksClient';
import MaSemaineWidget from './MaSemaineWidget';
import CollaborateurDashboard from './CollaborateurDashboard';
import PlanningDigestWidget from './PlanningDigestWidget';
import SetupChecklist from './SetupChecklist';
import TodayHeader from './TodayHeader';
import DashboardQuote from './DashboardQuote';
import type { MonthBilling } from '@/lib/data/queries/dashboard';
import styles from '@/components/layout/Screen.module.css';

function todayKicker(): string {
  const label = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Europe/Paris' }).format(new Date())
  return label.charAt(0).toUpperCase() + label.slice(1)
}

const SENT_TYPES = new Set(['recently_sent', 'task_completed'])

function getCurrentMonthYM(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

function prevMonthYM(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  const d = new Date(y, m - 2, 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

/** Rôles qui voient un dashboard personnalisé (pas le dashboard CA). */
const COLLAB_ROLES = new Set(['employee', 'collaborateur', 'viewer'])

export default async function DashboardPage({
  searchParams: searchParamsPromise,
}: {
  searchParams: Promise<{ mois?: string; welcome?: string }>
}) {
  const searchParams = await searchParamsPromise
  const selectedMonth = (searchParams?.mois && /^\d{4}-\d{2}$/.test(searchParams.mois))
    ? searchParams.mois
    : getCurrentMonthYM()
  const previousMonth = prevMonthYM(selectedMonth)

  const [profile, membership, perms] = await Promise.all([
    getCurrentUserProfile(),
    getCurrentMembershipContext(),
    getUserPermissions(),
  ])

  const firstName = profile?.full_name?.split(' ')[0] ?? null
  const roleSlug = membership?.roleSlug ?? null
  const isCollabView = roleSlug !== null && COLLAB_ROLES.has(roleSlug)
  const canViewCA = perms.has('*') || perms.has('dashboard.view_ca')

  const arriving = Boolean(searchParams?.welcome)

  // ─── Dashboard collaborateur ────────────────────────────────────────────────
  if (isCollabView && profile?.id) {
    const now = new Date()
    const collabData = await getCollaborateurDashboard(profile.id)
    // Cherche les objectifs par fiche intervenant si liée, sinon par membership
    const realGoals = (collabData.memberId || membership?.membershipId)
        ? await getMemberGoalsWithProgress({
            memberId: collabData.memberId ?? undefined,
            membershipId: membership?.membershipId ?? undefined,
            userId: membership?.userId ?? undefined,
            year: now.getFullYear(),
            month: now.getMonth() + 1,
          })
      : []

    return (
      <main className={styles.root}>
        <div className={styles.page}>
          <TodayHeader kicker={todayKicker()} title={firstName ? `Bonjour ${firstName}` : 'Bonjour'} />
          <CollaborateurDashboard data={collabData} goals={realGoals} firstName={firstName} />
        </div>
      </main>
    )
  }

  // ─── Dashboard owner / admin / manager / commercial ────────────────────────
  // orgId résolu ici (hors cache) puis injecté dans les variantes cache-compatibles
  // (client admin + TTL 60s sur le KV OpenNext déjà provisionné) : endpoint le
  // plus lourd du dashboard (confirmé par test de charge, p95 ~10s sans cache).
  const orgId = await getCurrentOrganizationId();
  const [stats, prevStats, chantierStats, modules, todaySlots, setupReadiness, billingTrend] = await Promise.all([
    orgId ? getDashboardStatsCached(orgId, selectedMonth) : Promise.resolve({ caMois: 0, encaisseMois: 0, devisEnAttente: 0, facturesEnRetard: 0, urgentItems: [] }),
    orgId ? getPrevMonthKPIsCached(orgId, previousMonth) : Promise.resolve({ caMois: 0, encaisseMois: 0 }),
    getChantierStats(),
    getOrganizationModules(),
    getTodayPlanningDigest(),
    roleSlug === 'owner' && orgId ? getDashboardSetupReadinessCached(orgId) : Promise.resolve(null),
    canViewCA && orgId ? getBillingTrendCached(orgId, selectedMonth) : Promise.resolve([] as MonthBilling[]),
  ])

  const canSeeCosts = perms.has('*') || perms.has('chantiers.expenses.view')
  const urgentItems = stats.urgentItems.filter(item => canSeeCosts || item.type !== 'chantier_profitability')
  const toFollow = urgentItems.filter(item => !SENT_TYPES.has(item.type)).length
  const title = toFollow === 0
    ? 'Tout est à jour'
    : `${toFollow} point${toFollow > 1 ? 's' : ''} à suivre`

  return (
    <main className={styles.root}>
      <div className={styles.page}>
        <TodayHeader kicker={todayKicker()} title={title} />
        <DashboardQuote
          arriving={arriving}
          onboardingComplete={profile?.onboarding_done === true}
          canDraft={modules.quote_ai && (roleSlug === 'owner' || roleSlug === 'admin') && (perms.has('*') || (perms.has('ai.manage') && perms.has('quotes.create')))}
          canDictate={modules.voice_input && (perms.has('*') || perms.has('ai.terrain') || perms.has('ai.sarah'))}
          userId={profile?.id ?? null}
        />
        <div className={styles.cols}>
          <div>
            <UrgentTasksClient initialItems={urgentItems} facturesEnRetard={stats.facturesEnRetard} quoteAiEnabled={modules.quote_ai} />
            <PlanningDigestWidget slots={todaySlots} />
          </div>
          <div className={styles.side}>
            <SetupChecklist readiness={setupReadiness} />
            {canViewCA ? (
              <Figures stats={stats} prevStats={prevStats} chantiersEnCours={chantierStats.enCours} month={selectedMonth} trend={billingTrend} />
            ) : null}
            {modules.planning_ai ? <MaSemaineWidget /> : null}
          </div>
        </div>
      </div>
    </main>
  )
}
