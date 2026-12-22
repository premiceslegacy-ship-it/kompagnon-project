'use client'
// Relecture visuelle du parcours d'arrivée sur des données fictives.
// `?s=atelier|accueil|jour|matieres|activation|chargement`. Les actions serveur ne sont pas à déclencher ici ;
// le devis d'`accueil` est un exemple fixe.

import ActivationView from '@/app/activation/ActivationView'
import { QuoteOnDemand } from '@/components/quotes/QuoteOnDemand'
import { PageSkeleton } from '@/components/ui/PageSkeleton'
import { Euro, FileText, HardHat } from 'lucide-react'
import { CountUp } from '@/components/ui/CountUp'
import { DotCount, Donut, MiniBars } from '@/components/ui/Diagrams'
import { IconTile } from '@/components/ui/IconTile'
import { ListGroup, ListRow } from '@/components/ui/ListGroup'
import screen from '@/components/layout/Screen.module.css'
import { LaunchStep } from '@/app/onboarding/OnboardingSteps'
import { useOnboarding } from '@/app/onboarding/useOnboarding'

const noop = async () => {}

// Exemple écrit à la main pour la relecture : aucun appel IA.
const exampleLine = (designation: string, quantity: number, unit: string, price: number) => ({
  designation, description: designation, quantity, unit, unit_price: price, vat_rate: 10, is_estimated: true,
})
const exampleQuote = async () => {
  await new Promise(resolve => setTimeout(resolve, 2500))
  return {
    quotes: [{
      title: 'Peinture du salon (exemple)',
      sections: [{
        title: 'Peinture',
        items: [
          exampleLine('Protection des sols et du mobilier', 1, 'forfait', 90),
          exampleLine('Préparation des murs et du plafond', 70, 'm²', 6),
          exampleLine('Peinture deux couches', 70, 'm²', 18),
        ],
      }],
    }],
  }
}

export function ArriveePreviewClient({ scenario }: { scenario: string }) {
  const q = useOnboarding({ firstName: 'Karim', initialEmail: 'demo@example.test', roles: [], joinCode: null, selfService: true })

  if (scenario === 'chargement') return <PageSkeleton figures rows={4} />
  if (scenario === 'matieres') {
    return (
      <main style={{ maxWidth: 440, margin: '0 auto', padding: 16 }}>
        <section className={`at-feutre ${screen.card} ${screen.hero}`}>
          <div className={screen.label}><span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><IconTile icon={Euro} tone="orange" size={24} />Facturé TTC (exemple)</span></div>
          <div className={screen.big}><CountUp value={12480} /></div>
          <MiniBars label="Facturé (exemple)" bars={[4200, 6100, 5300, 8900, 7400, 12480].map((value, i) => ({ key: String(i), tick: ['juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'][i], value, display: `${value} €` }))} />
        </section>
        <div className={screen.duo} style={{ marginTop: 20 }}>
          <a href="#FileText" className={`${screen.card} ${screen.tappable}`}><div className={screen.label}><span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><IconTile icon={FileText} tone="orange" size={24} />Devis en attente</span></div><div className={screen.big}>4</div><DotCount count={4} label="4 devis en attente" /></a>
          <a href="#HardHat" className={`${screen.card} ${screen.tappable}`}><div className={screen.label}><span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><IconTile icon={HardHat} tone="blue" size={24} />Chantiers en cours</span></div><div className={screen.big}>2</div><DotCount count={2} tone="info" label="2 chantiers en cours" /></a>
        </div>
        <section className={screen.card} style={{ marginTop: 20 }}>
          <div className={screen.label}><span>Où va le facturé (exemple)</span></div>
          <Donut label="Répartition" segments={[
            { key: 'b', label: 'Bénéfice', value: 5200, tone: 'success', display: '5 200 €' },
            { key: 'm', label: 'Main-d’œuvre', value: 4100, tone: 'info', display: '4 100 €' },
            { key: 'd', label: 'Dépenses', value: 3180, tone: 'accent', display: '3 180 €' },
          ]}>42 %</Donut>
        </section>
        <ListGroup title="À suivre">
          <ListRow leading={<IconTile icon={FileText} tone="orange" />} title="Relancer Mme Martin" description="Arête : les listes restent calmes" />
          <ListRow leading={<IconTile icon={HardHat} tone="blue" />} title="Facture de solde" description="Chantier Durand" />
        </ListGroup>
      </main>
    )
  }
  if (scenario === 'activation') {
    return (
      <ActivationView
        mood="trial" companyName="Dupont Rénovation" isOwner canStartTrial showPortal={false} showPlans={false}
        checkoutPending={false} checkoutCancelled={false} errorMessage={null} exportMessage={null} cancelledMessage=""
        preferredTier="pro" setupAmount={3000} setupWhatsappUrl={null}
        startTrialAction={noop} checkoutAction={noop} portalAction={noop} exportDataAction={noop}
      />
    )
  }
  if (scenario === 'accueil' || scenario === 'jour') {
    return (
      <main style={{ padding: 16 }}>
        <QuoteOnDemand companyName="Dupont Rénovation" generate={exampleQuote} open={async () => null} transcribe={async () => ({ text: 'Repeindre un salon de 25 m².' })} startOpen={scenario === 'accueil'} />
      </main>
    )
  }
  return <LaunchStep q={{ ...q, companyName: 'Dupont Rénovation' }} />
}
