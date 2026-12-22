# Stratégie commerciale et pricing Atelier - vérité 2026-12-20

Ce document remplace les paliers de mai 2026. La source live reste `app/data/site.ts`, `app/components/Pricing.tsx` et `skills/atelier-content-engine/references/product-truth.md`.

## 1. Positionnement

Atelier est une application de gestion pour les artisans du BTP : clients, devis, factures, relances, chantiers, planning, équipe, dépenses et marge. Sarah, l'assistante IA métier, prépare, résume, alerte et propose à partir du contexte de l'entreprise. L'utilisateur valide les actions sensibles.

Promesse : **Sarah travaille. Vous décidez.**

Atelier n'est pas un ERP universel, un métré certifié, un comptable, un juriste, ni un agent autonome.

## 2. Les deux chemins publics

| Chemin | Prix | Ce que le client obtient |
|---|---|---|
| **On s'occupe de tout** | **2 500 € HT une seule fois** | Reprise des clients, tarifs et anciens documents ; préparation d'Atelier pour l'entreprise ; ouverture des accès au nom de l'entreprise ; prise en main guidée ; 14 jours de support prioritaire. Ensuite, pas d'abonnement mensuel obligatoire : paiement selon l'usage. Sarah texte incluse, sans vocal live. |
| **Je démarre maintenant** | **Pro 69 € HT/mois** ou **Expert 169 € HT/mois** | Aucun frais de setup. Pro : Sarah texte et voix, 120 échanges IA/mois, 60 analyses de devis/mois, 60 min de vocal live/mois. Expert : échanges et analyses illimités, 300 min de vocal live/mois, extraction catalogue et imports illimités. |

### Essai et facturation

- **Pro** : offert 7 jours sans carte bancaire, sans prélèvement automatique à la fin.
- **Expert** : pas d'essai gratuit automatique ; checkout Stripe après onboarding.
- **Facturation électronique** : PDF + XML Factur-X générés. Orsayn est OD, pas PDP ; la transmission passe par Super PDP, plateforme agréée. La connexion est incluse dans le setup et dans Pro/Expert.
- **Calendrier** : réception obligatoire pour artisans/TPE/PME depuis le 1er septembre 2026 ; émission à partir du 1er septembre 2027. Vérifier avant chaque publication.

## 3. Anciens paliers et documents historiques

Les éléments suivants ne sont plus la vérité live :

- Starter 39 €, Pro 69 €, Expert 119 € de mai 2026.
- Anciens setups 1 500 € ou 3 000 € et paliers 39 € / 119 €.
- Essai Pro 14 jours.
- WhatsApp comme fonction publique confirmée : le code contient des modules et quotas, mais le marketing public ne doit pas le vendre tant que le flag et la production ne sont pas vérifiés.

Le fichier `STRATEGIE-COMMERCIALE.md` reste l'archive détaillée de mai 2026 pour les coûts et les quotas techniques. En cas de contradiction, `app/data/site.ts`, `Pricing.tsx` et `product-truth.md` gagnent.

## 4. Ancrage de valeur

Comparer au coût de l'alternative, pas au coût d'infrastructure :

| Alternative | Coût indicatif | Ce qu'elle ne fait pas |
|---|---|---|
| Assistante à temps partiel | 700 à 900 €/mois | Pas de mémoire chantier, pas de devis IA, pas de marge intégrée |
| Batigest | 150 à 300 €/mois | Lourd, pas mobile, pas d'IA intégrée |
| Sellsy | 99 à 199 €/mois | Généraliste, pas de chantiers, pas de WhatsApp/agent IA |
| Obat | 59 à 149 €/mois | Pas de rentabilité réelle, pas d'agent IA intégré |
| Excel + Word | 0 € | Tout est manuel, aucune relance, aucune visibilité |

Les prix concurrents sont des repères à vérifier ; ne pas les présenter comme une mesure de l'économie garantie du client.

## 5. Langage artisan

Dire ce qui se passe, pas le jargon SaaS :

- « On reprend vos clients, vos tarifs et vos anciens documents. »
- « On prépare Atelier pour votre entreprise. »
- « On ouvre les accès nécessaires à votre nom. »
- « Vous prenez la main, avec 14 jours de support prioritaire. »
- « Ensuite, pas d'abonnement mensuel obligatoire : vous payez selon l'usage. »

Éviter DFY, setup, onboarding, migration, activation, SaaS, workflow, ROI et consumption-based pricing dans le premier niveau de langage. Le prix se dit dans une phrase.

## 6. Conséquence pour les contenus et les ads

- Toujours parler de **2 500 € HT**, **Pro 69 €**, **Expert 169 €**.
- Toujours dire **7 jours** pour l'essai Pro et **14 jours** pour le support prioritaire. Ne pas mélanger les deux.
- Ne pas dire que l'essai gratuit ouvre Expert.
- Ne pas promettre que l'usage est gratuit.
- Ne pas vendre WhatsApp comme actif.
- Ne pas présenter Sarah comme une salariée.
- Ne pas inventer d'économie : montrer le calcul avec les variables du client et dire « estimation, pas une promesse ».
- Pour les ads : les concepts doivent refléter la nouvelle grille. Un concept avec 3 000 € de setup ou 39 €/mois est à corriger avant publication.

## 7. Prochaines actions commerciales

1. Mettre à jour toutes les pages, scripts, carrousels et ads qui citent encore 39 €, 119 €, 1 500 € ou 3 000 €.
2. Faire un audit des mentions d'essai : Pro 7 jours, support 14 jours.
3. Vérifier le statut WhatsApp avant de le remettre dans les offres.
4. Vérifier les 7 témoignages et leurs résultats approuvés avant toute extrapolation.
5. Relire `product-truth.md` à chaque changement de prix ou de périmètre.
