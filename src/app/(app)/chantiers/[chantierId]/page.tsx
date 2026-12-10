import { notFound } from 'next/navigation'
import {
  getChantierById,
  getChantierTaches,
  getChantierPointages,
  getChantierPhotos,
  getChantierNotes,
  getEquipes,
  getChantierEquipes,
  getChantierPlannings,
  getOrgTaskTitles,
  getChantierReserves,
} from '@/lib/data/queries/chantiers'
import { getQuotesForLinking } from '@/lib/data/queries/quotes'
import { getInvoiceStubs, getSituationsSummary } from '@/lib/data/queries/invoices'
import { getTeamMembers } from '@/lib/data/queries/team'
import { getOrgRoles } from '@/lib/data/queries/roles'
import { getChantierProfitability } from '@/lib/data/queries/chantier-profitability'
import { getJalonsForChantier } from '@/lib/data/queries/chantier-jalons'
import { getChantierIndividualMembers, getOrgIndividualMembers } from '@/lib/data/queries/members'
import { getOrganization } from '@/lib/data/queries/organization'
import { getMaterials } from '@/lib/data/queries/catalog'
import { isModuleEnabled } from '@/lib/data/queries/organization-modules'
import { canManageLaborRates, hasPermission } from '@/lib/data/queries/membership'
import { getCachedUser } from '@/lib/data/queries/session-cache'
import ChantierDetailClient from './ChantierDetailClient'

export default async function ChantierDetailPage({
  params: paramsPromise,
}: {
  params: Promise<{ chantierId: string }>
}) {
  const params = await paramsPromise
  const [
    chantier,
    taches,
    pointages,
    photos,
    notes,
    allEquipes,
    chantierEquipes,
    plannings,
    linkableQuotes,
    taskLibraryTitles,
    orgMembers,
    orgRoles,
    profitability,
    jalons,
    individualMembers,
    orgPhantomMembers,
    organization,
    materials,
    invoiceStubs,
    canEditChantier,
    canManageTeam,
    canPointage,
    canManagePointages,
    canViewExpenses,
    canCreateExpenses,
    canEditExpenses,
    canDeleteExpenses,
    canEditRates,
    canCreateInvoice,
    canCreateSituation,
    canCreateSolde,
    canDeleteChantier,
    canUseAiTerrain,
    chantierAssistantModuleEnabled,
    suggestTasksModuleEnabled,
  ] = await Promise.all([
    getChantierById(params.chantierId),
    getChantierTaches(params.chantierId),
    getChantierPointages(params.chantierId),
    getChantierPhotos(params.chantierId),
    getChantierNotes(params.chantierId),
    getEquipes(),
    getChantierEquipes(params.chantierId),
    getChantierPlannings(params.chantierId),
    getQuotesForLinking(),
    getOrgTaskTitles(params.chantierId),
    getTeamMembers(),
    getOrgRoles(),
    getChantierProfitability(params.chantierId),
    getJalonsForChantier(params.chantierId),
    getChantierIndividualMembers(params.chantierId),
    getOrgIndividualMembers(),
    getOrganization(),
    getMaterials(),
    getInvoiceStubs(),
    hasPermission('chantiers.edit'),
    hasPermission('chantiers.manage_team'),
    hasPermission('chantiers.pointage'),
    hasPermission('chantiers.manage_pointages'),
    hasPermission('chantiers.expenses.view'),
    hasPermission('chantiers.expenses.create'),
    hasPermission('chantiers.expenses.edit'),
    hasPermission('chantiers.expenses.delete'),
    canManageLaborRates(),
    hasPermission('invoices.create'),
    hasPermission('invoices.create_situation'),
    hasPermission('invoices.create_solde'),
    hasPermission('chantiers.delete'),
    hasPermission('ai.terrain'),
    isModuleEnabled('chantier_assistant'),
    isModuleEnabled('suggest_tasks'),
  ])

  // Situations (si devis lié), réserves et utilisateur courant sont indépendants : en parallèle.
  const [situationsSummary, reserves, currentUser] = await Promise.all([
    chantier?.quote_id ? getSituationsSummary(chantier.quote_id) : Promise.resolve(null),
    getChantierReserves(params.chantierId),
    getCachedUser(),
  ])
  const currentUserId = currentUser?.id ?? null

  if (!chantier) notFound()

  const defaultProfitability = profitability ?? {
    budgetHt: chantier.budget_ht,
    budgetCostMaterial: 0,
    budgetCostLabor: 0,
    budgetCostTotal: 0,
    revenueHt: 0,
    collectedRevenueHt: 0,
    costMaterial: 0,
    costLabor: 0,
    costSubcontract: 0,
    costOther: 0,
    costTotal: 0,
    marginEur: 0,
    marginPct: 0,
    hoursLogged: 0,
    expenses: [],
    laborByMember: [],
    periods: [],
  }

  return (
    <ChantierDetailClient
      chantier={chantier}
      initialTaches={taches}
      initialPointages={pointages}
      initialPhotos={photos}
      initialNotes={notes}
      allEquipes={allEquipes}
      initialChantierEquipes={chantierEquipes}
      initialPlannings={plannings}
      linkableQuotes={linkableQuotes}
      taskLibraryTitles={taskLibraryTitles}
      orgMembers={orgMembers}
      orgRoles={orgRoles}
      initialProfitability={defaultProfitability}
      initialJalons={jalons}
      initialIndividualMembers={individualMembers}
      orgPhantomMembers={orgPhantomMembers}
      invoiceStubs={invoiceStubs}
      orgSector={organization?.sector ?? null}
      materials={materials}
      situationsSummary={situationsSummary}
      canCreateSituation={canCreateSituation}
      canCreateSolde={canCreateSolde}
      canCreateInvoice={canCreateInvoice}
      currentUserId={currentUserId}
      initialReserves={reserves}
      canDeleteChantier={canDeleteChantier}
      canUseChantierAssistant={canUseAiTerrain && chantierAssistantModuleEnabled}
      canSuggestAiMilestones={canUseAiTerrain && canEditChantier && suggestTasksModuleEnabled}
      permissions={{
        canEditChantier,
        canManageTeam,
        canPointage,
        canManagePointages,
        canViewExpenses,
        canCreateExpenses,
        canEditExpenses,
        canDeleteExpenses,
        canEditRates,
      }}
    />
  )
}
