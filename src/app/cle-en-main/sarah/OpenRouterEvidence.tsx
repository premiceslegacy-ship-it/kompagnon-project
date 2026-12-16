import Image from 'next/image'
import styles from './SarahGuide.module.css'

export default function OpenRouterEvidence() {
  return (
    <div className={styles.evidence}>
      <figure>
        <p className={styles.captureSource}>Connexion</p>
        <div className={`${styles.captureFrame} ${styles.captureFrameSignIn}`}>
          <Image
            src="/guide/sarah/openrouter-signin.png"
            alt="Écran de connexion du partenaire, avec le champ e-mail et le bouton Continue."
            fill
            sizes="(max-width: 720px) 100vw, 720px"
          />
          <svg className={styles.annotations} viewBox="0 0 460 210" preserveAspectRatio="none" aria-hidden="true">
            <ellipse className={styles.annotationHalo} cx="233" cy="68" rx="211" ry="31" />
            <ellipse className={styles.annotationCircle} cx="233" cy="68" rx="211" ry="31" />
            <circle className={styles.annotationHalo} cx="423" cy="37" r="20" />
            <circle className={styles.annotationBadge} cx="423" cy="37" r="17" />
            <text className={styles.annotationNumber} x="423" y="44" textAnchor="middle">1</text>
            <ellipse className={styles.annotationHalo} cx="233" cy="157" rx="211" ry="31" />
            <ellipse className={styles.annotationCircle} cx="233" cy="157" rx="211" ry="31" />
            <circle className={styles.annotationHalo} cx="423" cy="125" r="20" />
            <circle className={styles.annotationBadge} cx="423" cy="125" r="17" />
            <text className={styles.annotationNumber} x="423" y="132" textAnchor="middle">2</text>
          </svg>
        </div>
        <figcaption className={styles.caption}>
          <p>Saisissez vos identifiants sur le site partenaire, jamais dans Atelier.</p>
          <div className={styles.captionLinks}>
            <a href="/guide/sarah/openrouter-signin.png" target="_blank" rel="noreferrer">Agrandir la capture</a>
            <a href="https://openrouter.ai/keys" target="_blank" rel="noreferrer">Ouvrir mes clés</a>
          </div>
        </figcaption>
      </figure>

      <figure>
        <p className={styles.captureSource}>Autorisation</p>
        <div className={`${styles.captureFrame} ${styles.captureFrameConsent}`}>
          <Image
            src="/guide/sarah/openrouter-authorize-example.png"
            alt="Exemple de demande d’autorisation avec un plafond et les boutons Authorize et Deny."
            fill
            sizes="(max-width: 720px) 100vw, 720px"
          />
          <svg className={styles.annotations} viewBox="0 0 1442 1240" preserveAspectRatio="none" aria-hidden="true">
            <ellipse className={styles.annotationHalo} cx="708" cy="534" rx="220" ry="49" />
            <ellipse className={styles.annotationCircle} cx="708" cy="534" rx="220" ry="49" />
            <circle className={styles.annotationHalo} cx="929" cy="480" r="22" />
            <circle className={styles.annotationBadge} cx="929" cy="480" r="19" />
            <text className={styles.annotationNumber} x="929" y="487" textAnchor="middle">1</text>
            <ellipse className={styles.annotationHalo} cx="702" cy="738" rx="319" ry="29" />
            <ellipse className={styles.annotationCircle} cx="702" cy="738" rx="319" ry="29" />
            <circle className={styles.annotationHalo} cx="1007" cy="701" r="22" />
            <circle className={styles.annotationBadge} cx="1007" cy="701" r="19" />
            <text className={styles.annotationNumber} x="1007" y="708" textAnchor="middle">2</text>
            <ellipse className={styles.annotationHalo} cx="571" cy="932" rx="165" ry="52" />
            <ellipse className={styles.annotationCircle} cx="571" cy="932" rx="165" ry="52" />
            <circle className={styles.annotationHalo} cx="738" cy="874" r="22" />
            <circle className={styles.annotationBadge} cx="738" cy="874" r="19" />
            <text className={styles.annotationNumber} x="738" y="881" textAnchor="middle">3</text>
          </svg>
        </div>
        <figcaption className={styles.caption}>
          <p>L’adresse et le montant affichés sont des exemples. Vérifiez votre adresse Atelier et choisissez votre plafond.</p>
          <div className={styles.captionLinks}>
            <a href="/guide/sarah/openrouter-authorize-example.png" target="_blank" rel="noreferrer">Agrandir la capture</a>
            <a href="https://openrouter.ai/docs/guides/overview/auth/oauth" target="_blank" rel="noreferrer">Comprendre l’autorisation</a>
          </div>
        </figcaption>
      </figure>

      <figure>
        <p className={styles.captureSource}>Plafond de dépenses</p>
        <div className={`${styles.captureFrame} ${styles.captureFrameWarning}`}>
          <Image
            src="/guide/sarah/openrouter-key-limits-warning.png"
            alt="Avertissement sur la dépense du solde disponible, recharges automatiques comprises."
            fill
            sizes="(max-width: 720px) 100vw, 720px"
          />
          <svg className={styles.annotations} viewBox="0 0 960 200" preserveAspectRatio="none" aria-hidden="true">
            <ellipse className={styles.annotationHalo} cx="480" cy="99" rx="430" ry="79" />
            <ellipse className={styles.annotationCircle} cx="480" cy="99" rx="430" ry="79" />
            <circle className={styles.annotationHalo} cx="907" cy="24" r="20" />
            <circle className={styles.annotationBadge} cx="907" cy="24" r="17" />
            <text className={styles.annotationNumber} x="907" y="31" textAnchor="middle">4</text>
          </svg>
        </div>
        <figcaption className={styles.caption}>
          <p>Sans plafond, vous pouvez dépenser tout votre solde, recharges automatiques comprises.</p>
          <div className={styles.captionLinks}>
            <a href="/guide/sarah/openrouter-key-limits-warning.png" target="_blank" rel="noreferrer">Agrandir la capture</a>
            <a href="https://openrouter.ai/docs/api_reference/authentication" target="_blank" rel="noreferrer">Comprendre les limites</a>
          </div>
        </figcaption>
      </figure>

      <figure>
        <p className={styles.captureSource}>Compte de test Atelier</p>
        <div className={`${styles.captureFrame} ${styles.captureFrameAtelier}`}>
          <Image
            src="/guide/sarah/atelier-openrouter-paste.png"
            alt="Capture de test d’Atelier montrant le champ vide Clé API et le bouton Enregistrer la clé, sans donnée de client ni clé."
            fill
            sizes="(max-width: 720px) 100vw, 1040px"
          />
          <svg className={styles.annotations} viewBox="0 0 1300 268" preserveAspectRatio="none" aria-hidden="true">
            <ellipse className={styles.annotationHalo} cx="650" cy="138" rx="625" ry="40" />
            <ellipse className={styles.annotationCircle} cx="650" cy="138" rx="625" ry="40" />
            <circle className={styles.annotationHalo} cx="1263" cy="90" r="28" />
            <circle className={styles.annotationBadge} cx="1263" cy="90" r="24" />
            <text className={styles.annotationNumber} x="1263" y="99" textAnchor="middle">5</text>
            <ellipse className={styles.annotationHalo} cx="650" cy="233" rx="625" ry="33" />
            <ellipse className={styles.annotationCircle} cx="650" cy="233" rx="625" ry="33" />
            <circle className={styles.annotationHalo} cx="1263" cy="185" r="28" />
            <circle className={styles.annotationBadge} cx="1263" cy="185" r="24" />
            <text className={styles.annotationNumber} x="1263" y="194" textAnchor="middle">6</text>
          </svg>
        </div>
        <figcaption className={styles.caption}>
          <p><b>Champ « Clé API » dans Atelier</b> (compte de test, champ vide). Collez-y votre clé complète, puis choisissez « Enregistrer la clé ».</p>
          <div className={styles.captionLinks}>
            <a href="/guide/sarah/atelier-openrouter-paste.png" target="_blank" rel="noreferrer">Agrandir la capture</a>
          </div>
        </figcaption>
      </figure>

      <p className={styles.sourceNote}>
        Ces exemples viennent du site partenaire et d’un compte de démonstration Atelier.
      </p>
    </div>
  )
}
