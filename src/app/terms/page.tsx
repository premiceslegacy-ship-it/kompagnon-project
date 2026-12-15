import type { Metadata } from 'next'
import { LegalPageShell, LegalSection } from '@/components/legal/LegalPageShell'
import { PLATFORM_MODEL } from '@/lib/legal'
import { ATELIER_PRICING } from '@/lib/pricing'

export const metadata: Metadata = {
  title: 'Conditions générales - ATELIER',
  description: "Conditions générales de vente et d'utilisation B2B d'ATELIER.",
}

export default function TermsPage() {
  return (
    <LegalPageShell
      eyebrow="Conditions générales"
      title="CGV et conditions d'utilisation"
      description="Ces conditions régissent la fourniture d'ATELIER comme logiciel métier B2B. Elles valent conditions générales de vente au sens de l'article L.441-1 du Code de commerce."
      updatedAt="15 décembre 2026"
    >
      <LegalSection title="Objet du service">
        <p className="text-sous-titre leading-[23px] text-encre-2">
          ATELIER est une application métier B2B destinée à la gestion commerciale, financière et
          opérationnelle d&apos;organisations clientes. Il peut être fourni soit dans un environnement
          dédié configuré pour le client, soit sur la plateforme partagée Atelier. Dans les deux cas,
          le logiciel est hébergé, maintenu et opéré par Orsayn.
        </p>
      </LegalSection>

      <LegalSection title="Deux modalités commerciales">
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Avec « Atelier clé en main », vous disposez d’un espace entreprise isolé sur la plateforme partagée Atelier.
          Le prix de {ATELIER_PRICING.setup.amountEur.toLocaleString('fr-FR')} € est payable en une seule fois, sans abonnement Atelier.
          Il comprend la configuration métier, la reprise de vos clients, devis et catalogue si vous le souhaitez,
          la prise en main guidée et 30 jours d’accompagnement dès l’activation, dont les 14 premiers avec support prioritaire.
        </p>
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Pour cette offre, le client utilise son propre compte OpenRouter et paie sa consommation IA
          directement à ce fournisseur. Sans clé ou crédit utilisable, l&apos;IA reste indisponible sans
          prélèvement sur le compte IA partagé d&apos;Orsayn. Le vocal live centralisé n&apos;est pas inclus.
          Une infrastructure dédiée par client ne fait pas partie de l&apos;offre standard.
        </p>
        <p className="text-sous-titre leading-[23px] text-encre-2">
          L&apos;offre « Je démarre maintenant » donne accès à la plateforme partagée sans frais de départ,
          au tarif de 69 € HT par mois pour Pro ou 169 € HT par mois pour Expert. Ces prix sont établis
          par organisation et n&apos;augmentent pas avec le nombre d&apos;utilisateurs invités.
        </p>
      </LegalSection>

      <LegalSection title="Essai Pro de 7 jours">
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Une organisation éligible peut bénéficier une seule fois de 7 jours d&apos;accès Pro gratuit,
          après vérification de l&apos;email et renseignement du SIRET. Aucune carte bancaire n&apos;est demandée.
          À l&apos;expiration, aucun abonnement ni prélèvement n&apos;est déclenché automatiquement : l&apos;accès
          opérationnel est verrouillé jusqu&apos;au choix volontaire d&apos;une formule. L&apos;email et le SIRET
          peuvent être conservés sous forme d&apos;empreintes techniques afin de prévenir les essais répétés.
        </p>
      </LegalSection>

      <LegalSection title="Comptes et accès">
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Le client désigne les personnes autorisées à accéder à l&apos;application. Chaque utilisateur doit
          protéger ses identifiants, maintenir des informations exactes et signaler sans délai tout accès
          non autorisé ou incident de sécurité.
        </p>
      </LegalSection>

      <LegalSection title="Licence et propriété intellectuelle">
        <div className="rounded-groupe-liste bg-carte p-espace-16">
          <p className="text-sous-titre font-atelier-medium text-encre">{PLATFORM_MODEL.ownershipTitle}</p>
          <p className="mt-espace-4 text-sous-titre text-encre-2">{PLATFORM_MODEL.ownershipBody}</p>
        </div>
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Le client dispose d&apos;un droit d&apos;usage non exclusif, non cessible et strictement limité à la
          durée de la relation contractuelle, sous réserve du respect des présentes conditions et du
          contrat-cadre applicable.
        </p>
      </LegalSection>

      <LegalSection title="Données du client">
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Les données, documents et contenus métier importés ou générés dans ATELIER appartiennent au
          client. Orsayn héberge et traite ces données pour fournir le service, en appliquant le cadre
          contractuel et RGPD convenu avec le client.
        </p>
      </LegalSection>

      <LegalSection title="Support, maintenance et évolution">
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Orsayn assure la maintenance corrective, la sécurisation et l&apos;évolution du socle logiciel.
          Cette organisation fait partie du modèle de service et garantit stabilité, sécurité et
          évolutivité du système mis à disposition du client.
        </p>
      </LegalSection>

      <LegalSection title="Suspension et usage acceptable">
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Orsayn peut suspendre tout ou partie du service en cas d&apos;usage contraire à la loi, d&apos;atteinte
          à la sécurité, de tentative de détournement technique ou de non-respect grave des obligations
          contractuelles, sous réserve des notifications appropriées lorsque cela est possible.
        </p>
      </LegalSection>

      <LegalSection title="Fin de contrat et réversibilité">
        <div className="rounded-groupe-liste bg-carte p-espace-16">
          <p className="text-sous-titre font-atelier-medium text-encre">{PLATFORM_MODEL.dataTitle}</p>
          <p className="mt-espace-4 text-sous-titre text-encre-2">{PLATFORM_MODEL.dataBody}</p>
        </div>
        <p className="text-sous-titre leading-[23px] text-encre-2">
          La fermeture ne prend pas la forme d&apos;une suppression immédiate en self-service. Le processus
          de sortie comprend une demande formelle, une confirmation, un export lorsque prévu, puis une
          suppression de l&apos;instance ou des données selon le calendrier contractuel et les obligations
          légales applicables.
        </p>
      </LegalSection>

      <LegalSection title="Données personnelles">
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Les traitements de données personnelles sont encadrés par la politique de confidentialité et, le
          cas échéant, par une annexe RGPD ou un accord de sous-traitance conforme à l&apos;article 28 du
          RGPD. Les obligations de conservation légales, notamment en matière comptable et fiscale,
          demeurent applicables.
        </p>
      </LegalSection>

      <LegalSection title="Conditions de paiement">
        <p className="text-sous-titre leading-[23px] text-encre-2">
          L’offre « Atelier clé en main » se règle intégralement à la commande via Stripe. L’accès s’ouvre après confirmation du paiement.
          Pour les formules Pro et Expert, l’abonnement mensuel est payé par carte via Stripe au début de
          chaque période. Un passage à une formule supérieure prend effet immédiatement avec prorata ;
          un passage à une formule inférieure prend effet à l&apos;échéance suivante.
        </p>
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Conformément à l&apos;article L.441-10 du Code de commerce, tout retard de paiement entraîne
          de plein droit, sans mise en demeure préalable, des pénalités au taux de 3 fois le taux
          d&apos;intérêt légal ainsi qu&apos;une indemnité forfaitaire de 40 euros pour frais de recouvrement
          (article D.441-5 du Code de commerce).
        </p>
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Orsayn est entrepreneur individuel en franchise de TVA (article 293 B du CGI). La TVA
          n&apos;est pas applicable aux factures émises à la date des présentes conditions.
        </p>
      </LegalSection>

      <LegalSection title="Résiliation">
        <p className="text-sous-titre leading-[23px] text-encre-2">
          L&apos;abonnement mensuel est sans engagement de durée minimale. Chaque partie peut y mettre
          fin avec un préavis exact de 30 jours calendaires. Sur la plateforme partagée, la demande est
          enregistrée depuis Atelier, l&apos;accès reste ouvert jusqu&apos;à la date de fin affichée et Stripe
          calcule la dernière période au prorata. Le prix de l’offre clé en main n’est pas remboursé en cas de résiliation.
        </p>
        <p className="text-sous-titre leading-[23px] text-encre-2">
          En cas d&apos;échec de paiement, l&apos;accès est maintenu pendant les tentatives de récupération
          signalées par Stripe. Il est verrouillé si l&apos;abonnement devient impayé ou prend effectivement fin.
          L&apos;export des données et les pages légales restent accessibles depuis le hall d&apos;activation.
        </p>
        <p className="text-sous-titre leading-[23px] text-encre-2">
          En cas de manquement grave, notamment non-paiement répété ou usage contraire à la loi,
          Orsayn peut résilier le service après mise en demeure restée sans effet pendant 15 jours.
        </p>
      </LegalSection>

      <LegalSection title="Responsabilité">
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Orsayn est soumis à une obligation de moyens dans la fourniture du service. Sa responsabilité
          est limitée aux préjudices directs et prévisibles. Les dommages indirects (perte de
          chiffre d&apos;affaires, manque à gagner, atteinte à l&apos;image) sont exclus.
        </p>
        <p className="text-sous-titre leading-[23px] text-encre-2">
          La responsabilité totale d&apos;Orsayn est plafonnée au montant des sommes versées par le
          client au cours des 12 mois précédant le fait générateur du dommage. Ces limitations
          ne s&apos;appliquent pas en cas de faute lourde ou dolosive.
        </p>
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Orsayn n&apos;est pas responsable des interruptions de service imputables à ses fournisseurs
          d&apos;infrastructure (Supabase, Cloudflare, OpenRouter) ni aux événements de force
          majeure au sens de l&apos;article 1218 du Code civil.
        </p>
      </LegalSection>

      <LegalSection title="Facturation électronique">
        <p className="text-sous-titre leading-[23px] text-encre-2">
          ATELIER génère des factures au format Factur-X (norme EN 16931), conformes aux exigences
          de la réforme française de facturation électronique.
        </p>
        <div className="rounded-groupe-liste bg-carte p-espace-16">
          <p className="text-sous-titre font-atelier-medium text-encre">Orsayn est opérateur de dématérialisation (OD), non PDP</p>
          <p className="mt-espace-4 text-sous-titre text-encre-2">
            Orsayn n&apos;est pas une Plateforme de Dématérialisation Partenaire (PDP) au sens du Décret
            2022-1299. En mode export, la transmission du fichier Factur-X vers une plateforme est
            de la responsabilité du client. En mode Super PDP, la transmission est assurée par
            SUPER PDP, PDP immatriculée par la DGFiP. La conformité légale de la transmission
            incombe à SUPER PDP et au client.
          </p>
        </div>
      </LegalSection>

      <LegalSection title="Loi applicable et juridiction">
        <p className="text-sous-titre leading-[23px] text-encre-2">
          Les présentes conditions sont soumises au droit français. Tout litige non résolu
          amiablement dans un délai de 30 jours sera porté devant les tribunaux compétents
          du ressort du siège d&apos;Orsayn.
        </p>
      </LegalSection>
    </LegalPageShell>
  )
}
