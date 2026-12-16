import Image from 'next/image'
import Link from 'next/link'
import { setupWhatsappUrl } from '@/app/activation/activationModel'
import screen from '@/components/layout/Screen.module.css'
import settings from '@/app/(app)/settings/Settings.module.css'
import OpenRouterKeyGroup from '@/app/(app)/settings/OpenRouterKeyGroup'
import { getAICredentialsState } from '@/lib/data/mutations/ai-credentials'
import OpenRouterEvidence from './OpenRouterEvidence'
import styles from './SarahGuide.module.css'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Activer l’assistance d’Atelier',
  description: 'Choisissez votre budget et activez Sarah dans votre espace.',
}

export default async function SarahGuidePage() {
  const credentials = await getAICredentialsState()
  const owner = credentials.canConnectWithOAuth
  const personalBudget = credentials.aiBillingMode === 'client_owned'
  const whatsappUrl = setupWhatsappUrl(process.env.NEXT_PUBLIC_SETUP_WHATSAPP, 'mon entreprise')

  return (
    <main className={screen.root}>
      <article className={screen.page}>
        <header className={styles.guideHeader}>
          <Image
            src="/brand/atelier/logo-atelier-noir.svg"
            alt="Atelier"
            width={152}
            height={18}
            className={`${styles.logo} ${styles.logoLight}`}
            priority
          />
          <Image
            src="/brand/atelier/logo-atelier-blanc.svg"
            alt=""
            aria-hidden="true"
            width={152}
            height={18}
            className={`${styles.logo} ${styles.logoDark}`}
            priority
          />
          <h1 className={screen.title}>{personalBudget ? 'Activer Sarah' : 'Votre assistance Atelier'}</h1>
          <p className={styles.lead}>
            {personalBudget
              ? 'Choisissez votre budget pour utiliser Sarah. Votre consommation est facturée à part.'
              : 'Votre formule ne nécessite pas de compte personnel.'}
          </p>
        </header>

        {personalBudget && <div className={settings.sections}>
          <section aria-label="Votre budget">
            <OpenRouterKeyGroup initialState={credentials} showGuideLink={false} />
            {owner && !credentials.hasOwnKey && <>
            <p className={settings.notice}>
              Votre mot de passe reste sur le site partenaire.
            </p>
            <ol className={styles.steps}>
              <li>
                <span className={settings.tile} aria-hidden="true">1</span>
                <p className={styles.stepCopy}>Choisissez « Connecter mon compte », puis identifiez-vous.</p>
              </li>
              <li>
                <span className={settings.tile} aria-hidden="true">2</span>
                <p className={styles.stepCopy}>Vérifiez l’adresse de votre espace Atelier et fixez votre plafond de dépenses.</p>
              </li>
              <li>
                <span className={settings.tile} aria-hidden="true">3</span>
                <p className={styles.stepCopy}>Autorisez la connexion. De retour dans Atelier, vérifiez que « Assistance activée » s’affiche.</p>
              </li>
            </ol>
            </>}
          </section>
          <section aria-labelledby="sarah-limits-heading">
            <h2 id="sarah-limits-heading" className={settings.sectionHeading}>Garder la main sur vos dépenses</h2>
            <p className={settings.notice} data-tone="warn">
              Fixez un plafond pour éviter de dépenser tout votre solde, recharges automatiques comprises.
            </p>
            <p className={settings.note}>
              Si vous retirez la clé dans Atelier, pensez aussi à la supprimer sur le site partenaire.
            </p>
            <a className={screen.link} href="https://openrouter.ai/keys" target="_blank" rel="noreferrer">Gérer mes clés</a>
          </section>

          <section aria-labelledby="sarah-manual-heading">
            <h2 id="sarah-manual-heading" className={settings.sectionHeading}>Saisir une clé à la main</h2>
            <p className={styles.stepCopy}>
              Connectez-vous sur le site partenaire. Choisissez « Create API Key », fixez un plafond, puis copiez la clé.
            </p>
            <div className={screen.setupActions}>
              <a className={screen.link} href="https://openrouter.ai/keys" target="_blank" rel="noreferrer">Ouvrir mes clés</a>
            </div>
            <p className={styles.stepCopy}>
              Dans « Mon budget IA », choisissez « Saisir une clé manuellement ». Collez la clé dans « Clé de connexion », puis choisissez « Enregistrer la clé ».
            </p>
            <OpenRouterEvidence />
          </section>

          <section aria-labelledby="sarah-help-heading">
            <h2 id="sarah-help-heading" className={settings.sectionHeading}>Besoin d’aide ?</h2>
            <p className={styles.stepCopy}>Écrivez-nous, nous vous aidons à terminer la connexion.</p>
            <div className={screen.setupActions}>
              {whatsappUrl ? (
                <a className={screen.link} href={whatsappUrl} target="_blank" rel="noreferrer">Demander de l’aide sur WhatsApp</a>
              ) : (
                <a className={screen.link} href="mailto:contact@orsayn.fr">Écrire à contact@orsayn.fr</a>
              )}
              {whatsappUrl && <a className={screen.link} href="mailto:contact@orsayn.fr">Écrire à contact@orsayn.fr</a>}
            </div>
          </section>
        </div>}

        {(owner || !personalBudget) && (
          <footer className={screen.setupFoot}>
            <nav className={screen.setupActions} aria-label="Continuer dans Atelier">
              <Link className={screen.link} href="/dashboard">{personalBudget && !credentials.hasOwnKey ? 'Continuer sans Sarah' : 'Ouvrir Atelier'}</Link>
            </nav>
          </footer>
        )}
      </article>
    </main>
  )
}
