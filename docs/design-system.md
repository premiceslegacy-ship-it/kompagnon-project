# Design system : Atelier by Orsayn

Ce document décrit ce qui existe dans le code, pas une intention. Les valeurs viennent de `src/app/globals.css`, `src/components/ui/`, `src/lib/motion.ts` et `src/lib/pdf/`. La maquette de référence (hors dépôt) est `design/maquettes/`.

Deux surfaces cohabitent, repérées par l’attribut `data-atelier-surface` posé sur `<html>` par `src/app/layout.tsx` :

- **`app`** : l’application des artisans et les pages vues par leurs clients. C’est l’objet de la refonte, décrite ci-dessous.
- **`cockpit`** : l’espace interne Orsayn (`/orsayn`). Il garde son langage propre, décrit en fin de document.

## 1. Principes

1. **Une chose principale par écran.** Le titre dit l’état (« 3 devis attendent »), pas le nom de la page.
2. **Un seul bouton plein par écran.** Les autres actions sont grises, en texte, ou rangées dans un menu.
3. **12 px entre un bouton plein et la note qui le suit.** Le rythme vertical est le même partout (voir §6).
4. **Créer ou modifier se fait dans une feuille** (`Sheet`) : elle monte du bas sur téléphone, s’ouvre au centre sur ordinateur. Deux niveaux de feuille au plus.
5. **Supprimer** : une action réversible se fait tout de suite, avec « Annuler » dans un `Hud` pendant quatre secondes. Une `AlertDialog` ne sert qu’à l’irréversible. Aucun `alert()` ni `confirm()` dans le code.
6. **Aucune fonction retirée.** L’essentiel est au premier plan, le reste derrière « Plus », dans le détail ou dans les réglages.
7. **Pas de décor sans rôle, mais jamais plat.** Les matières ont chacune un rôle (voir « Matières ») : l’arête sur les cartes, le verre sur les commandes, le relief plein sur l’action principale, la bordure magique sur un seul déclencheur de Sarah par écran. Les écrans métier restent sans 3D ; le lavis coloré est réservé à Sarah. Ce qui bouge suit un vrai progrès (saisie, envoi, réflexion), jamais en boucle décorative.
8. **Peu de mots, des chiffres palpables, pas de jargon.** On n’écrit jamais le nom d’un fournisseur technique (OpenRouter, Stripe) dans l’interface d’un client.
9. **Une seule assistante : Sarah** (`AI_NAME` dans `src/lib/brand.ts`). Elle fait le devis, le chantier, le catalogue ; il n’y a pas d’autre personnage.

Sur la fiche chantier mobile, l’ordre est : avancement et budget, onglets Travaux/Équipe/Argent/Photos et contenu actif, puis coordonnées et détails. Les onglets restent accessibles dans le premier écran à 390 × 844. Sur ordinateur, les coordonnées restent dans la colonne de gauche. « Préparer les tâches » annonce les propositions de Sarah depuis le devis, pas un import brut de lignes ; l’entrée conserve son contrôle de module et de permission.

Une facture fournisseur déjà ventilée s’ouvre en contrôle : chantiers et montants HT lisibles, accès à la pièce d’origine, puis « Modifier la répartition ». Une facture incomplète ou un brouillon non enregistré s’ouvre directement en édition ; fermer puis rouvrir ne perd pas les saisies. La reprise annonce explicitement le brouillon non enregistré. « Annuler les modifications » l’efface et relit la répartition enregistrée, plutôt que de conserver des valeurs locales qui la masquent.

Les pourcentages utilisent le format français. Le coût horaire affiché dans le bilan est la moyenne des coûts réellement enregistrés, pas le taux actuel multiplié rétroactivement par les heures. Un changement de taux ou une suppression de pointage relit ensemble les coûts autorisés et leur ventilation mensuelle ; les instantanés historiques restent la référence. Le mois est aussi relu après modification de dépense ou liaison/déliaison de facture. Le champ de taux édite le taux général réellement enregistré pour le membre, vide s’il n’existe pas ; un taux d’équipe prioritaire ou le défaut d’entreprise est expliqué séparément. Ce contexte d’édition est réservé aux gestionnaires autorisés. Le numéro de devis reste un bloc lisible dans le titre, avec retour à la ligne du groupe d’actions si nécessaire sur mobile.

Dans un devis en préparation, les repères « Client → Travaux → Relire » sont des commandes : choisir le client, ajouter ou retrouver les prestations, puis ouvrir la relecture. Les achats fournisseur suivent « Pièce d’origine → Répartition → Totaux », avec les restes HT et TVA visibles même à zéro. Les sous-pages d’entreprise gardent le retour « Entreprise » et la page courante plutôt qu’une rangée de sept raccourcis.

Sarah est accessible par un bouton nommé dans les commandes de navigation, pas par un lanceur flottant au-dessus du bouton principal d’un éditeur. À l’ouverture, l’écran est une scène (orbe, « Bonjour Prénom, on prépare quoi aujourd’hui ? », une phrase, le brief en lignes cliquables qui confient chaque point à Sarah), puis des cartes de demande rapide au-dessus du champ ; la première, « Dicter un devis », porte la bordure magique quand le rôle peut créer un devis : elle écrit « Prépare un devis : » dans le champ et démarre la dictée, rien ne part avant relecture et envoi. Une photo jointe ne promet aucun chiffrage. Les suggestions suivent les permissions et disparaissent dès que la conversation commence. Le champ mobile reste à 16 px ; « Joindre », « Dicter » et « Parler » sont des puces nommées de 30 px (cible de 44), « Envoyer » est un rond de 32 px nommé pour les lecteurs d’écran, éteint tant qu’il n’y a rien à envoyer. Pendant l’envoi, le champ passe en lecture seule plutôt que désactivé : le focus et le clavier restent. Une réponse perdue n’est pas présentée comme une demande non envoyée : le texte et la pièce jointe restent dans la fenêtre ; la page peut s’ouvrir à côté pour contrôle, puis un accord explicite et un clic manuel sont nécessaires pour renvoyer. Les commandes de déplacement et de masquage du cockpit restent distinctes.

À l’ouverture de Sarah, le début de l’accueil reste visible ; un lien de notification place plutôt la proposition concernée à portée de main. Une annulation reste en cours jusqu’à la réponse du serveur : en cas d’échec, la proposition demeure vérifiable et aucun succès n’est annoncé. Sur mobile, « Créer » reste nommé et l’aide clavier ne prend pas de place dans la conversation.

## 2. Thème et polices

- Thème : `next-themes`, stratégie par classe (`.dark` sur `<html>`), préférence système par défaut, clé de stockage `theme`. Un script inline (avec le nonce de la CSP) évite le flash au chargement.
- **Inter** (local, 400/500/600/700) : texte de l’application, variable `--font-inter`.
- **Geist** (local, variable) : titres et chiffres, variable `--font-geist`.
- **General Sans** : vues du cockpit seulement.
- Les nombres utilisent `font-variant-numeric: tabular-nums`.

## 3. Jetons (`--at-*`)

Ils sont définis sous `html[data-atelier-surface="app"]` (clair) et `html[data-atelier-surface="app"].dark` (sombre). Chaque couleur existe aussi en `-rgb` pour composer une opacité. Dans un module CSS, on écrit `var(--at-encre)`, jamais une valeur.

### Couleurs

| Jeton | Rôle | Clair | Sombre |
| --- | --- | --- | --- |
| `--at-fond` | fond de page | 242 242 247 | 0 0 0 |
| `--at-carte` | surface d’un groupe, d’une feuille | 253 253 254 | 27 27 27 |
| `--at-carte-2` | surface en retrait | 242 242 247 | 44 44 44 |
| `--at-encre` | texte principal | 26 26 26 | 242 242 247 |
| `--at-encre-2` | texte secondaire | 110 110 111 | 177 177 181 |
| `--at-encre-3` | texte discret, désactivé | 146 146 146 | 103 103 105 |
| `--at-trait` | filet de 0,5 px | 216 216 217 | 74 74 76 |
| `--at-remplissage` | fond de puce, de segment | 230 230 231 | 61 61 62 |
| `--at-accent` | aplat d’action (orange Atelier) | 255 159 28 | 255 159 28 |
| `--at-sur-accent` | texte posé sur l’accent | 13 13 13 | 13 13 13 |
| `--at-accent-texte` | accent utilisable en texte | 176 93 0 | 255 179 71 |
| `--at-hausse` / `--at-baisse` | hausse, baisse | 52 199 89 / 255 59 48 | 48 209 88 / 255 69 58 |
| `--at-danger-texte` | texte d’erreur, de suppression | mélange baisse + encre | idem |
| `--at-alerte`, `--at-alerte-texte` | avertissement | accent | accent |
| `--at-s1` … `--at-s5` | séries de graphiques | accent, bleu, vert, violet, gris | idem |

L’orange `#FF9F1C` ne tient pas en texte sur fond clair (environ 1,9:1). Il sert d’aplat avec un texte `--at-sur-accent`. Pour écrire en orange, on prend `--at-accent-texte`.

### Espaces, rayons, texte

- Espaces : `--at-espace-2, 4, 8, 12, 16, 20, 24, 32, 48`.
- Rayons : `--at-rayon-champ` 10, `--at-rayon-bouton-arrondi` 12, `--at-rayon-groupe-liste` 20, `--at-rayon-carte` 24, `--at-rayon-feuille` 26, `--at-rayon-menu` 16, `--at-rayon-alerte` 18, `--at-rayon-pilule` 999.
- Texte : titre large 34, titre 1 28, titre 2 22, titre 3 20, ligne 17, corps 17, accroche 16, sous-titre 15, note 13, légendes 12 et 11, chiffre vedette 44, prix 40. Chaque taille a son interligne, son approche et son poids (`--at-interligne-*`, `--at-approche-*`, `--at-poids-*`).

Tailwind expose ces jetons dans `@theme inline` : `bg-fond`, `bg-carte`, `text-encre`, `text-encre-2`, `border-trait`, `bg-remplissage`, `text-accent-texte`, `p-espace-16`, `text-titre-1`… Les écrans migrés préfèrent un module CSS.

### Matières

Définies dans `globals.css`, utilisées par jeton, jamais recopiées :

| Jeton | Où | Effet |
| --- | --- | --- |
| `--at-matiere-carte` | toute carte de contenu (`ListGroup`, `StatTile`, cartes d’écran) | filet extérieur de 0,5 px + lumière intérieure de 1 px : la « double bordure » qui finit le bord |
| `--at-verre-teinte`, `--at-verre-flou`, `--at-verre-arete` | commandes flottantes : barre d’onglets, dock, menu, retour d’action, champ et cartes de Sarah | verre clair, arête lumineuse en haut, plus faible en bas, aucun halo coloré |
| `--at-relief-plein` | bouton principal, bulle de l’artisan, envoi | verre de couleur : bandes de lumière haut et bas, flancs à peine assombris, ombre neutre |
| `--at-matiere-cadre` | chiffres secondaires (`StatTile`, paire sous le chiffre vedette) | double bordure visible : arête, filet, passe-partout, second filet |
| classe `at-feutre` | le chiffre ou la scène qui compte le plus, un par écran | noir mat à grain, surpiqûre pointillée ; les jetons d’encre sont redéfinis pour son contenu |
| classe `at-verre` et `Sheet` | ce qui flotte : champ posé sur le feutre, feuilles | verre teinté et flou |
| `--at-bordure-magique` | un seul élément par écran qui porte l’action IA | dégradé Atelier (aura 1 à 4) en bordure de 1,5 px |
| `--at-lavis` | fond de la feuille Sarah | trois halos doux, orange, rose, violet |

Rayons concentriques : un élément posé dans un autre prend le rayon du parent moins la marge. Grille de 4 points : 4, 8, 12, 16, 20, 24.

`/design/sarah?s=accueil|brief|conversation` (développement) ouvre la vraie feuille Sarah sur un faux moteur pour la relecture visuelle ; `/design` et ses sous-pages sont lisibles sans compte en développement seulement.

### Mouvement (`src/lib/motion.ts`)

Neuf rôles, un par intention : `appui` (0,1 s, échelle 0,97), `couleur` (0,32 s), `apparition` (0,24 s, 8 points au plus), `deplacement` (0,3 s), `entree` (ressort doux), `sortie` (0,2 s, plus courte que l’entrée), `pose` (ressort vif), `reussite` et `suivi`. Cinq ressorts : `doux`, `vif`, `rebondi`, `interactif`, `lent`. Le mouvement réduit est respecté : les durées tombent à 0,01–0,12 s.

Les cartes et leurs diagrammes répondent au doigt, sans boucle : les montants montent puis glissent d’un mois à l’autre (`CountUp`), les barres et l’anneau se posent puis se lisent au survol, au toucher ou au clavier (`Diagrams`), une carte qui ouvre une liste se soulève et s’enfonce (`.tappable`), l’icône d’une ligne suit l’appui. En mouvement réduit, seules les valeurs et les couleurs changent.

### Arrivée et attentes

- **Atelier prêt** (`components/auth/AtelierReady.tsx`) : la carte se pose (ressort rebondi) et la coche se trace, une seule fois par écran. Elle apparaît en fin d'onboarding, sur l'essai et à l'arrivée sur l'accueil (`?welcome=`). À l'arrivée sur l'accueil, `components/quotes/QuoteOnDemand.tsx` prend la place : l'artisan dit ou écrit les travaux, le devis s'écrit sur une feuille, le total monte. Les autres jours, l'accueil garde la même scène repliée en une entrée à bordure magique (`dashboard/DashboardQuote.tsx`) ; replier conserve la demande et le devis écrit. La dictée se met en pause pour montrer ce qui a été compris, l'écriture s'arrête à la demande, et la route `analyze-quote` retient la dernière correction dite. Aucune photo de chantier ne promet un chiffrage : sans mesures, les quantités seraient devinées.
- **Écrans** : les blocs de `Screen.module.css` apparaissent en 240 ms et 8 points, en cascade courte ; en mouvement réduit, fondu seul.
- **Attentes** : un squelette à la forme de l'écran (`PageSkeleton figures` pour les écrans à chiffres). Un geste sans argent ni envoi (tâche commencée ou terminée) s'applique tout de suite et revient seul en cas d'échec ; paiements et envois gardent leur attente visible.
- Relecture : `/design/arrivee?s=atelier|accueil|jour|matieres|activation|chargement` (développement).

## 4. Composants (`src/components/ui/`)

| Composant | Rôle |
| --- | --- |
| `Button` | `variant` primary, secondary, text, destructive ; `size` sm, md, lg ; `loading`, `loadingText` |
| `Field` | champ à libellé permanent : `type` text, email, tel, date, time, number, select, textarea ; `inputType`, `hint`, `error`, `loading` ; accepte les attributs natifs (`name`, `list`, `autoComplete`…) |
| `NumericInput`, `UnitSelect` | saisie numérique et unité (devis, catalogue) |
| `ListGroup`, `ListRow`, `CheckRow` | liste groupée à l’iOS : titre, description, pied ; ligne cliquable (lien ou bouton) avec contenu en tête et en queue |
| `SegmentedControl`, `FilterChips` | choix exclusif, filtres |
| `SearchField` | recherche contrôlée avec effacement |
| `Switch` | interrupteur, appliqué tout de suite |
| `Sheet` | feuille accessible : focus piégé, Échap, retour du focus, glisser pour fermer ; Annuler à gauche, action à droite |
| `AlertDialog` | confirmation d’une action irréversible |
| `Menu` | menu « Plus » (⋯) |
| `Hud` | retour d’action avec « Annuler » ou « Réessayer » |
| `StatusPill` | pastille d’état : wait, success, danger, neutral |
| `StatTile` | chiffre clé |
| `ProgressRing`, `Sparkline`, `SplitBar` | visuels de données : avancement en anneau, tendance en un trait, répartition d’un total en une barre (voir « Visuels de données ») |
| `EmptyState`, `ErrorState`, `Skeleton`, `PageSkeleton` | états vide, erreur, chargement |
| `Avatar` | initiales ou image |
| `Dock` | barre de total et d’action fixe en bas d’un éditeur |
| `SignaturePad` | signature manuscrite |
| `AssistantField` | champ de demande à l’assistante |
| `icons/AtelierIcons` | famille d’icônes maison (trait de 1,6 à 1,75) ; Lucide pour les icônes utilitaires |

### Visuels de données

Un chiffre reste le héros ; le visuel l'accompagne, jamais l'inverse. Trois pièces, toutes sur les jetons `--at-*`, sans dégradé ni ombre :

- **`ProgressRing`** : un avancement de 0 à 100. Un seul chiffre au centre, tracé qui se pose en un mouvement (`--at-duree-deplacement`). Teintes `accent`, `success`, `danger`, `neutral`. Utilisé pour l'avancement d'un chantier (fiche : 92 px ; liste : 34 px à la place des initiales dès qu'il existe des tâches).
- **`Sparkline`** : la tendance sur quelques points, sans axe ni légende ; le chiffre est à côté. Au moins deux valeurs, sinon rien n'est dessiné. Utilisé pour le facturé des six derniers mois (carte « Facturé » de l'accueil).
- **`SplitBar`** : un total réparti en parts (2 à 4), avec légende. Les parts à zéro disparaissent. Utilisé pour encaissé et à encaisser (accueil), devis par étape et factures par état (Documents), bénéfice, main-d'œuvre et dépenses (Rapports, vue Mois).

Règles : une teinte par sens (vert encaissé ou gardé, orange en attente, rouge en retard, bleu main-d'œuvre, gris neutre) ; trois visuels au plus par écran ; chaque visuel a un libellé lu à voix haute (`role="img"` et `aria-label`) ; l'animation d'apparition disparaît avec le mouvement réduit (les durées tombent à 0,01 s). Le graphique annuel de Rapports garde `recharts` : une barre pour le facturé, deux traits pour l'encaissé et l'année précédente.

- **`IconTile`** : pastille façon Réglages (carré aux coins doux, couleur pleine, glyphe blanc lucide). Titres de cartes, lignes de réglages et de rapports, nature d'une ligne du suivi.
- **`Diagrams`** : `MiniBars` (facturé par mois), `CompareBars` (période et précédente), `DotCount` (un point par devis ou chantier), `Donut` (où va le facturé, valeurs écrites à côté). Chiffres réels seulement ; rien n'est dessiné sans donnée.

La page `/design` (développement seulement) montre chaque composant dans tous ses états. Elle sert de preuve pour les portes qualité.

### Pièces par famille d’écran

- **Navigation** (`components/layout/`) : `Sidebar` (ordinateur), `TabBar` (téléphone, cinq lieux), `NavigationCommands` (recherche ⌘K, « + » global, cloche), `RouteShortcuts`. Les droits et les modules masquent ce qu’ils masquent (`NavigationAccess`).
- **Connexion et démarrage** (`components/auth/`) : `AuthLayout`, `AuthParts` (champs, erreurs, mot de passe, code à six chiffres), `useHydrated` (un bouton grisé par la saisie n’utilise `aria-disabled` qu’après hydratation, pour que les formulaires fonctionnent sans JavaScript).
- **Erreurs** (`components/errors/`) : `ErrorPage` (404, erreur, hors ligne, lien expiré, accès réservé), `ErrorActions`. Elle retombe sur des couleurs système pour fonctionner jusque dans `global-error.tsx`.
- **Assistante** (`components/sarah/`) : une feuille (`SarahSheet`) sur le moteur historique.
- **Panneaux de devis** (`components/quotes/`, `components/ai/`, `components/catalog/`) : feuilles et groupes de liste.

## 5. Structure d’un écran migré

Le `page.tsx` serveur et les server actions ne bougent pas. Le reste suit toujours la même coupe :

```
page.tsx            serveur : lecture des données, droits
XxxClient.tsx       assemblage de l'écran
useXxx.ts           état et actions (hook)
xxxModel.ts         calculs et règles pures, testés dans src/__tests__/
XxxSheets.tsx       feuilles de création et de modification
Xxx.module.css      styles, uniquement avec les jetons --at-*
```

Un fichier migré porte `// @atelier-migrated` (ou `/* @atelier-migrated */` en CSS). Ce marqueur active la règle ESLint `atelier/no-hardcoded-colors` (`eslint/rules/no-hardcoded-colors.mjs`), qui refuse toute couleur hexadécimale ou nommée (`orange`, `red`…). Sont acceptés les mots-clés système `Canvas`, `CanvasText`, `AccentColor`, `GrayText`, `LinkText`, utiles quand les jetons peuvent manquer (pages d’erreur globales, chargement partagé avec le cockpit).

Exceptions assumées, car ce sont des données et non du style : les couleurs d’équipe choisies par l’utilisateur (`EQUIPE_COLORS`, `equipesModel.ts`), les exemples de configuration client, l’intégration Leaflet.

## 6. Rythme et espacement

- Entre deux groupes d’une feuille : 20 px (`.detail` de `QuoteEditor.module.css`, partagé par les feuilles).
- Entre un bouton plein et la note qui le suit : 12 px (`.heroNote`, `.planFoot`…).
- Dans une liste : 44 px de hauteur de ligne au moins, 16 px de marge intérieure, filet de 0,5 px.
- Cibles tactiles : 44 px.

## 7. Qualité

- `npm run check` : typecheck, lint (règle des couleurs comprise), 897 tests.
- `npm run test:e2e` (Playwright, Supabase local) : navigation par rôle, six parcours quotidiens, facturation électronique, transport de l’authentification sans JavaScript.
- `scripts/render-pdf-samples.mts` : rend les dix PDF sur des jeux d’exemple (`.scratch/pdf/`).
- Mesure d’épure par écran : boutons pleins (1), onglets (5 au plus), couleurs codées en dur (0).

## 8. PDF (`src/lib/pdf/`)

Dix documents sur un socle commun : devis, facture, contrat, DGD, rapport de chantier, rapport mensuel, rapport de pilotage, rapport d’intervention, rapport d’heures, feuille de route.

- Polices : Inter (texte), Geist Bold et Geist Medium (titres), générées depuis la police variable du dépôt.
- `engine/kit.ts` : blocs partagés (en-tête réduit au logo, en-tête compact en page 2 et suivantes, métadonnées, parties, tableau à filets fins, totaux, notes, signature, pied de page centré avec pagination). L’échelle est celle de la maquette : 1 px = 0,75 pt.
- `engine/legal.ts` : pied de page légal, parties, garantie décennale.
- Une page quand le contenu tient. « Devis » et « Facture » sont petits et non gras.
- Intouchés : les invariants Factur-X (`facturx-*.ts`) et les mentions légales BTP (`btp-legal-mentions.ts`).

## 9. Cockpit Orsayn : règles prioritaires

Cette section s’applique au cockpit Orsayn et à tout nouvel asset visuel Orsayn. Elle prime sur les conventions génériques lorsqu’elles entrent en conflit.

- Pas de bande, bordure ou rail vertical coloré posé sur le côté d’une card ou d’un bento pour décorer. En particulier, pas de barre bleue, violette, ambre ou dégradée utilisée comme signal visuel générique : c’est du décor automatique sans information.
- Pas de gradients, halos, glow, glassmorphism ou ombres 3D ajoutés par défaut pour donner une impression « IA ». Une couleur ne sert que l’état, le focus, l’action ou une donnée réelle.
- Les surfaces restent sobres : blanc dominant, parchemin `#f4f3ec`, encre `#0d0d0d`, hairlines neutres de 1 px et bleu `#000ce1` utilisé avec parcimonie.
- Les cards gardent des rayons compacts (4–8 px), des espacements généreux et une hiérarchie lisible. Un séparateur neutre peut structurer une grille, mais ne doit pas devenir un accent décoratif.
- Le cockpit est clair uniquement. Le thème sombre global ne doit pas modifier ses surfaces, ses graphiques, sa navigation ou ses contrôles.

Toute nouvelle card, bento, illustration ou asset doit être relu avec cette question : « quelle information ce traitement apporte-t-il ? » Si la réponse est aucune, le traitement est à supprimer.

Le cockpit garde l’ancienne couche de jetons (`--bg-base`, `--text-primary`, `--accent-primary`, `--cockpit-*`, classes `.card`, `.input`, `.btn-pill`, `.cockpit-*`) dans `globals.css` et `tailwind.config.ts`. Aucun écran de la surface `app` ne l’utilise.

## 10. Fichiers de référence

- `src/app/globals.css` : jetons, thème, couche cockpit.
- `src/components/ui/` : composants (un module CSS par composant).
- `src/lib/motion.ts` : rôles de mouvement.
- `src/lib/brand.ts` : nom de l’assistante, logos.
- `eslint/rules/no-hardcoded-colors.mjs` : règle des couleurs.
- `docs/design/fondations.md`, `docs/design/qualification.md` : décisions de fondations et dossier de qualification.
- `docs/design/recherche-ux.md` : sources et motifs retenus.
