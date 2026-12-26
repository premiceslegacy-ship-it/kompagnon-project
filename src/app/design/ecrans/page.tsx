import { notFound } from 'next/navigation'
import { Suspense } from 'react'
import { NavigationAccessProvider } from '@/components/layout/NavigationAccess'
import { NavigationCommands, NavigationCommandsProvider } from '@/components/layout/NavigationCommands'
import { Sidebar } from '@/components/layout/Sidebar'
import { TabBar } from '@/components/layout/TabBar'
import { EMPTY_NOTIFICATIONS } from '@/lib/data/queries/notifications'
import { DEFAULT_ORGANIZATION_MODULES as modules } from '@/lib/organization-modules'
import { resolveCatalogContext } from '@/lib/catalog-context'
import { todayParis } from '@/lib/utils'
import { DEFAULT_EINVOICING_CONFIG } from '@/lib/einvoicing-config'
import EntreprisePage from '@/app/(app)/entreprise/page'
import SettingsClient from '@/app/(app)/settings/SettingsClient'
import RequestsClient from '@/app/(app)/requests/RequestsClient'
import CatalogClient from '@/app/(app)/catalog/CatalogClient'
import InvoiceEditorClient from '@/app/(app)/finances/invoice-editor/InvoiceEditorClient'
import TodayHeader from '@/app/(app)/dashboard/TodayHeader'
import DashboardQuote from '@/app/(app)/dashboard/DashboardQuote'
import Figures from '@/app/(app)/dashboard/Figures'
import UrgentTasksClient from '@/app/(app)/dashboard/UrgentTasksClient'
import PlanningDigestWidget from '@/app/(app)/dashboard/PlanningDigestWidget'
import QuoteEditorClient from '@/app/(app)/finances/quote-editor/QuoteEditorClient'
import FinancesClient from '@/app/(app)/finances/FinancesClient'
import ClientsClient from '@/app/(app)/clients/ClientsClient'
import ChantiersClient from '@/app/(app)/chantiers/ChantiersClient'
import ChantierDetailClient from '@/app/(app)/chantiers/[chantierId]/ChantierDetailClient'
import PlanningGlobalClient from '@/app/(app)/chantiers/planning/PlanningGlobalClient'
import HeuresGlobalesClient from '@/app/(app)/chantiers/heures/HeuresGlobalesClient'
import screen from '@/components/layout/Screen.module.css'
import shell from '@/components/layout/AppShell.module.css'
import { examples } from './examples'

function Screen({ name }: { name: string }) {
  const today = todayParis()
  const { clients, sites, tasks, draft, quotes, invoices, slots, planning } = examples(today)
  switch (name) {
    case 'accueil': {
      const month = today.slice(0, 7)
      const trend = [4200, 6100, 5300, 8900, 7400, 12480].map((caMois, i) => {
        const d = new Date(month + '-01T12:00Z')
        d.setUTCMonth(d.getUTCMonth() - 5 + i)
        return { month: d.toISOString().slice(0, 7), caMois, encaisseMois: caMois - 1200 }
      })
      return (
        <main className={screen.root}>
          <div className={screen.page}>
            <TodayHeader kicker={new Date(today).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })} title="2 points à suivre" />
            <DashboardQuote arriving={false} canDraft canDictate userId={null} onboardingComplete />
            <div className={screen.cols}>
              <div>
                <UrgentTasksClient initialItems={quotes.slice(2).map(q => ({
                  id: q.id, type: 'pending_quote', label: 'Devis ' + q.number, date: today,
                  clientName: q.client?.company_name, clientEmail: null, amount: q.total_ttc,
                }))} facturesEnRetard={0} quoteAiEnabled={false} />
                <PlanningDigestWidget slots={slots} />
              </div>
              <div className={screen.side}>
                <Figures stats={{...trend[5], devisEnAttente: 2}} prevStats={trend[4]} chantiersEnCours={2} month={month} trend={trend} />
              </div>
            </div>
          </div>
        </main>
      )
    }
    case 'editeur':
      return <QuoteEditorClient clients={clients} initialQuote={draft} materials={[]} laborRates={[]} prestationTypes={[]}
        catalogContext={resolveCatalogContext()} modules={modules} vatConfig={{ isVatSubject: true, defaultVatRate: 10 }} />
    case 'facture':
      return <InvoiceEditorClient clients={clients} acceptedQuotes={[]} existingInvoice={null} materials={[]} laborRates={[]} prestationTypes={[]}
        catalogContext={resolveCatalogContext()} linkableChantiers={[]} defaultChantierId={null} returnTo={null}
        vatConfig={{ isVatSubject: true, defaultVatRate: 10 }} derivedTotals={null} />
    case 'entreprise': return <EntreprisePage />
    case 'catalogue':
      return <CatalogClient initialMaterials={[]} initialLaborRates={[]} initialPrestationTypes={[]} initialSuppliers={[]}
        catalogContext={resolveCatalogContext()} catalogAIEnabled={false} hasMetalPricing={false} metalPriceGrids={[]} />
    case 'demandes':
      return <RequestsClient initialRequests={[{
        id: 'demande-peinture', name: 'Lou Martin', email: 'lou@example.test', phone: null, company_name: null,
        subject: 'Peinture du salon', description: 'Les murs du salon sont à repeindre, plafond compris.',
        prestation_type: null, dimensions: null, has_attachment: false, attachments: [], type: 'freeform',
        catalog_items: null, freeform_notes: null, chantier_address_line1: null, chantier_postal_code: null, chantier_city: 'Nantes',
        status: 'new', client_id: null, quote_id: null, created_at: today + 'T09:00:00Z',
      }]} />
    case 'reglages':
      return <SettingsClient initialFullName="Alex Dupont" initialEmail="alex@example.test" members={[]} roles={[]} joinCode={null}
        organization={null} appUrl="https://atelier.example.test" supabaseUrl="https://db.example.test" catalogMaterials={[]} catalogLaborRates={[]}
        catalogPrestationTypes={[]} suppliers={[]} catalogContext={resolveCatalogContext()} currentRoleSlug="owner" organizationExports={[]}
        emailTemplates={[]} rolesWithPermissions={{ roles: [], allPermissions: [] }} canInvite canRemoveMembers canEditRoles canEditOrg
        initialTab={null} initialMetalPriceGrids={[]} hasMetalPricing={false} initialClauseTemplates={[]} organizationModules={modules}
        stripeLinkPro={null} stripeLinkExpert={null} selfService={false} subscriptionBillingModel="subscription" subscriptionTier={null}
        subscriptionAccessStatus={null} subscriptionAccessEndsAt={null} einvoicingConfig={DEFAULT_EINVOICING_CONFIG} canConfigureEinvoicing={false}
        companyMemories={[]} oauthResult={null} oauthDetail={null} />
    case 'documents':
    case 'documents-vides':
      return <FinancesClient initialQuotes={name === 'documents' ? quotes : []} initialInvoices={invoices} initialReceivedInvoices={[]}
        canCreateQuote canEditQuote canSendQuote canDeleteQuote canCreateInvoice canSendInvoice canRecordPayment canDeleteInvoice />
    case 'clients':
    case 'clients-vides':
      return <ClientsClient initialClients={name === 'clients' ? clients : []} canCreate canEdit canDelete canImport canEmail
        orgEmail={null} orgName="Dupont Rénovation" orgSignature={null} hasAI={false} />
    case 'chantiers':
      return <ChantiersClient initialChantiers={sites} stats={{ total: 4, enCours: 2, terminesCeMois: 0, heuresCeMois: 12 }} clients={clients} linkableQuotes={[]} canCreate />
    case 'chantier':
      return <ChantierDetailClient chantier={sites[0]} initialTaches={tasks} initialPointages={[]} initialPhotos={[]} initialNotes={[]}
        allEquipes={[]} initialChantierEquipes={[]} initialPlannings={planning.slice(0, 1)} linkableQuotes={[]} taskLibraryTitles={[]}
        orgMembers={[]} initialJalons={[]} permissions={{ canEditChantier: true, canManageTeam: true, canPointage: true,
          canManagePointages: true, canViewExpenses: true, canCreateExpenses: true, canEditExpenses: true, canDeleteExpenses: false, canEditRates: true }}
        initialProfitability={{ budgetHt: 1770, budgetCostMaterial: 0, budgetCostLabor: 0, budgetCostTotal: 0, revenueHt: 0,
          collectedRevenueHt: 0, costMaterial: 0, costLabor: 0, costSubcontract: 0, costOther: 0, costTotal: 0,
          marginEur: 0, marginPct: 0, hoursLogged: 0, expenses: [], laborByMember: [], periods: [] }} />
    case 'planning':
      return <PlanningGlobalClient initialPlannings={planning} chantiers={sites} equipes={[]} individualMembers={[]} planningAiEnabled={false} orgId={null} icalToken={null} canManage />
    case 'heures':
      return <HeuresGlobalesClient initialPointages={slots.map((slot, i) => ({
        ...slot, user_id: 'ex-user-' + i, member_id: null, member_profile_id: null, user_name: ['Lou Martin', 'Alex Petit'][i],
        date: today, hours: 3, description: slot.label, tache_title: null,
      }))} chantiers={sites} canManage />
    default: notFound()
  }
}

export default async function ExamplesPage({ searchParams }: { searchParams: Promise<{ s?: string }> }) {
  if (process.env.NODE_ENV !== 'development' || process.env.OPERATOR_MODE === 'true') notFound()
  const { s = 'accueil' } = await searchParams
  const pathname = s.startsWith('clients') ? '/clients'
    : s.startsWith('documents') || s === 'editeur' || s === 'facture' ? '/finances'
      : s === 'entreprise' ? '/entreprise' : s === 'catalogue' ? '/catalog' : s === 'reglages' ? '/settings'
        : s === 'demandes' ? '/requests' : s === 'accueil' ? '/dashboard' : '/chantiers'
  return (
    <Suspense>
      <NavigationAccessProvider permissionKeys={['*']} currentRoleSlug="owner" modules={modules} profile={null}
        orgName="Dupont Rénovation" notifications={EMPTY_NOTIFICATIONS}>
        <NavigationCommandsProvider>
          <div className={shell.application} inert aria-label="Aperçu sur données fictives">
            <div className={shell.layout}>
              <Sidebar pathname={pathname} />
              <div className={shell.main}>
                {s !== 'entreprise' && <NavigationCommands variant="mobile" className={shell.mobileCommands} />}
                <Screen name={s} />
              </div>
              <TabBar pathname={pathname} />
            </div>
          </div>
        </NavigationCommandsProvider>
      </NavigationAccessProvider>
    </Suspense>
  )
}
