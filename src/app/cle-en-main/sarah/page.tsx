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
  title: 'Connecter OpenRouter à Atelier',
  description: 'Connexion directe à OpenRouter, aide à la clé manuelle et captures officielles.',
}

export default async function SarahGuidePage() {
  const credentials = await getAICredentialsState()
  const owner = credentials.canConnectWithOAuth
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
          <p className={screen.kicker}>Guide pas à pas · OpenRouter</p>
          <h1 className={screen.title}>Activer Sarah</h1>
          <p className={styles.lead}>
            Sarah utilise votre compte OpenRouter. Ses dépenses passent par votre solde OpenRouter, pas par les crédits partagés d’Atelier.
          </p>
        </header>

        <div className={settings.sections}>
          <section aria-labelledby="sarah-oauth-heading">
            <h2 id="sarah-oauth-heading" className={settings.sectionHeading}>Connexion OpenRouter</h2>
            {credentials.aiBillingMode === 'client_owned' ? (
              <OpenRouterKeyGroup initialState={credentials} showGuideLink={false} />
            ) : (
              <p className={settings.note}>
                La connexion OpenRouter est réservée à l’espace qui utilise son propre compte OpenRouter.
              </p>
            )}
            <p className={settings.notice}>
              Vous serez redirigé vers le site OpenRouter. Votre mot de passe reste sur OpenRouter, pas dans Atelier.
            </p>
            <ol className={styles.steps}>
              <li>
                <span className={settings.tile} aria-hidden="true">1</span>
                <p className={styles.stepCopy}>Choisissez « Connecter OpenRouter », puis connectez-vous sur OpenRouter si la page le demande.</p>
              </li>
              <li>
                <span className={settings.tile} aria-hidden="true">2</span>
                <p className={styles.stepCopy}>Vérifiez que l’adresse affichée correspond bien à celle de votre Atelier, puis choisissez un plafond de dépense qui vous convient.</p>
              </li>
              <li>
                <span className={settings.tile} aria-hidden="true">3</span>
                <p className={styles.stepCopy}>Autorisez seulement si tout correspond. De retour dans Atelier, le statut « Clé OpenRouter active » confirme la connexion.</p>
              </li>
            </ol>
          </section>
          <section aria-labelledby="sarah-limits-heading">
            <h2 id="sarah-limits-heading" className={settings.sectionHeading}>Garder la main sur vos dépenses</h2>
            <p className={settings.notice} data-tone="warn">
              Fixez un plafond de dépense sur OpenRouter. Sans plafond, cette clé peut utiliser tout votre solde, y compris les recharges automatiques.
            </p>
            <p className={settings.note}>
              Retirer la clé dans Atelier ne l’arrête pas chez OpenRouter. Pour la désactiver, supprimez-la aussi sur OpenRouter.
            </p>
            <a className={screen.link} href="https://openrouter.ai/keys" target="_blank" rel="noreferrer">Gérer ou supprimer une clé OpenRouter</a>
          </section>

          <section aria-labelledby="sarah-manual-heading">
            <h2 id="sarah-manual-heading" className={settings.sectionHeading}>Autre option : saisir une clé manuellement</h2>
            <p className={styles.stepCopy}>
              Ouvrez la page de vos clés OpenRouter et connectez-vous. Choisissez « Create API Key », fixez un plafond pour cette clé, puis copiez aussitôt la clé complète.
            </p>
            <div className={screen.setupActions}>
              <a className={screen.link} href="https://openrouter.ai/keys" target="_blank" rel="noreferrer">Ouvrir mes clés OpenRouter</a>
              <a className={screen.link} href="https://openrouter.ai/docs/cookbook/coding-agents/opencode-integration" target="_blank" rel="noreferrer">Documentation OpenRouter — créer une clé</a>
            </div>
            <p className={styles.stepCopy}>
              Dans le panneau « Clé OpenRouter » au-dessus, ouvrez « Saisir une clé manuellement ». Collez la clé entière dans le champ « Clé API », puis choisissez « Enregistrer la clé ».
            </p>
            <OpenRouterEvidence />
          </section>


          <section aria-labelledby="sarah-chatgpt-heading">
            <h2 id="sarah-chatgpt-heading" className={settings.sectionHeading}>Et ChatGPT ?</h2>
            <p className={settings.note}>
              Cette clé relie OpenRouter à Atelier. Elle n’est liée ni à l’application ChatGPT ni à votre forfait ChatGPT. OpenAI décrit un parcours distinct pour connecter un forfait ChatGPT à une application, qui n’est pas proposé sur cette page.{' '}
              <a href="https://developers.openai.com/siwc/token-sharing-open-source" target="_blank" rel="noreferrer">Documentation OpenAI : connexion avec ChatGPT</a>
            </p>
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
        </div>

        {owner && (
          <footer className={screen.setupFoot}>
            <nav className={screen.setupActions} aria-label="Continuer dans Atelier">
              <Link className={screen.link} href="/dashboard">Continuer sans Sarah</Link>
            </nav>
          </footer>
        )}
      </article>
    </main>
  )
}
