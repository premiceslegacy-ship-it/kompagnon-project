import Image from 'next/image'
import styles from './SarahGuide.module.css'

export default function OpenRouterEvidence() {
  return (
    <div className={styles.evidence}>
      <figure>
        <p className={styles.captureSource}>OpenRouter · site public</p>
        <div className={`${styles.captureFrame} ${styles.captureFrameSignIn}`}>
          <Image
            src="/guide/sarah/openrouter-signin.png"
            alt="Capture recadrée de la page de connexion publique OpenRouter, avec le champ e-mail vide et le bouton Continue."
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
          <p>Page de connexion OpenRouter. Vous saisissez vos identifiants sur OpenRouter, jamais dans Atelier.</p>
          <div className={styles.captionLinks}>
            <a href="/guide/sarah/openrouter-signin.png" target="_blank" rel="noreferrer">Agrandir la capture</a>
            <a href="https://openrouter.ai/keys" target="_blank" rel="noreferrer">Ouvrir vos clés OpenRouter</a>
          </div>
        </figcaption>
      </figure>

      <figure>
        <p className={styles.captureSource}>Documentation OpenRouter · exemple</p>
        <div className={`${styles.captureFrame} ${styles.captureFrameConsent}`}>
          <Image
            src="/guide/sarah/openrouter-authorize-example.png"
            alt="Capture officielle de la documentation OpenRouter montrant l’écran Authorization Request, un plafond de crédit et les boutons Authorize et Deny. L’adresse et le montant appartiennent à l’exemple documentaire."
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
          <p>Demande d’autorisation, tirée de la documentation OpenRouter. L’adresse et le montant « 10 » sont des exemples. Chez vous, vérifiez que l’adresse affichée correspond à votre Atelier et choisissez votre plafond avant d’autoriser.</p>
          <div className={styles.captionLinks}>
            <a href="/guide/sarah/openrouter-authorize-example.png" target="_blank" rel="noreferrer">Agrandir la capture</a>
            <a href="https://openrouter.ai/docs/guides/overview/auth/oauth" target="_blank" rel="noreferrer">Documentation OpenRouter — autorisation</a>
          </div>
        </figcaption>
      </figure>

      <figure>
        <p className={styles.captureSource}>Documentation OpenRouter · limites</p>
        <div className={`${styles.captureFrame} ${styles.captureFrameWarning}`}>
          <Image
            src="/guide/sarah/openrouter-key-limits-warning.png"
            alt="Capture authentique de l’avertissement OpenRouter qui recommande un plafond pour chaque clé et rappelle que les recharges automatiques peuvent aussi être dépensées."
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
          <p>Avertissement d’OpenRouter : sans plafond, tout votre solde peut être dépensé, recharges automatiques comprises.</p>
          <div className={styles.captionLinks}>
            <a href="/guide/sarah/openrouter-key-limits-warning.png" target="_blank" rel="noreferrer">Agrandir la capture</a>
            <a href="https://openrouter.ai/docs/api_reference/authentication" target="_blank" rel="noreferrer">Source OpenRouter — limites des clés</a>
          </div>
        </figcaption>
      </figure>

      <figure>
        <p className={styles.captureSource}>Atelier · compte de test</p>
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
        Les captures OpenRouter viennent de son site public ou de sa documentation officielle. La capture Atelier a été faite avec un compte de test, sans clé. La création et la copie d’une clé se font après connexion à OpenRouter : ces étapes sont décrites par écrit, sans capture.
      </p>
    </div>
  )
}
