# Cache dashboard : état observé et protocole

**État au 8 décembre 2026 :** le cache dashboard existe déjà dans le code. L’audit source et les mesures locales synthétiques ci-dessous ne justifient pas de nouveau cache ni de correction de performance pour l’instant. Les mesures HTTP utilisent le serveur Node fourni, pas le Worker OpenNext ni une trace navigateur.

## Architecture actuellement présente

- `src/lib/data/queries/dashboard-cached.ts` enveloppe `getDashboardStats`, `getPrevMonthKPIs`, `getBillingTrend` et `getDashboardSetupReadiness` dans `unstable_cache`, avec `revalidate: 60`.
- La clé reçoit les arguments de chaque fonction : `orgId` et mois, plus le booléen composite `canViewChantierRisks` pour les statistiques. Le wrapper résout ce booléen avec les permissions `chantiers.expenses.view` et `chantiers.view` avant l’appel cache.
- Le dashboard résout `orgId` via `getCurrentOrganizationId()` hors du cache. Ce chemin vérifie l’utilisateur avec `auth.getUser()` et lit son membership actif. Le contexte de rôle et les permissions sont également résolus côté session.
- **Ces clés ne sont pas une frontière d’autorisation.** `createAdminClient()` utilise le service role et contourne RLS. Les gardes de page, la résolution de l’organisation, les filtres de données, les rôles et les permissions doivent rester corrects indépendamment d’un hit cache. Le rôle n’est pas un argument des caches KPI, tendance ou readiness ; la page actuelle ne rend la tendance qu’avec `dashboard.view_ca` et la readiness qu’au rôle `owner`. Cela ne prouve pas l’isolation entre rôles ou organisations.
- `open-next.config.ts` branche les caches KV configurés dans `wrangler.jsonc`. Les mesures HTTP ci-dessous utilisent `next start` et le cache local sur disque du serveur fourni : elles ne qualifient ni OpenNext ni KV.
## Protections vérifiées et assertions non démontrées

- Dans le code : `createClient()` lit la session cookie ; `getCurrentOrganizationId()` réutilise `auth.getUser()` et le membership actif. Le dashboard reçoit ses permissions depuis le contexte de session ; `canViewChantierRisks` est calculé avant le cache et fait partie des arguments des statistiques. La page conditionne les chiffres CA à `dashboard.view_ca` et la checklist au rôle `owner`.
- En local : la session owner authentifiée a résolu le membership Morel et lu le chantier cible via RLS ; la lecture du résumé de coûts a rendu 2 984 € HT, conforme à cette fixture.
- Non vérifiés : un second tenant sur le même mois, deux rôles du même tenant, le refus d’accès aux propres coûts, toutes les branches de filtre organisation, les erreurs, les mutations, l’invalidation réelle et les hits KV sur Worker. L’organisation Morel n’a qu’un membership actif `owner` ; les acteurs synthétiques A/B/viewer des fixtures d’isolation ne sont pas présents dans cette base locale.
- Le changement de mois teste seulement un argument différent de cache ; il ne teste ni l’organisation ni le rôle. Les anciennes affirmations « isolation confirmée », « environ 5× », HTML sans fuite et tests 153/153 ne sont pas reproduites ici et ne valent pas preuve actuelle.
- Le commentaire actuel de la page cite aussi un p95 d’environ 10 s sans cache ; aucune trace ni protocole correspondant n’a été observé ici. Ce n’est pas un chiffre actuel vérifié.


## Invalidation observée

- Aucun `revalidateTag` ni `updateTag` n’est présent dans les mutations recherchées ; les enveloppes n’ont pas de tags.
- Plusieurs mutations appellent `revalidatePath('/dashboard')`. Le code ne démontre pas que ces appels invalident les entrées `unstable_cache`. Ne pas promettre une actualisation immédiate après mutation : le TTL de 60 s est configuré, mais sa fraîcheur effective doit être exercée sur le runtime livré.
- Vérification à faire dans la qualification locale : remplir une entrée, changer une donnée de dashboard via l’action autorisée, puis relire sans et avec expiration/invalidation attendue. Ne pas exécuter ce scénario sur une base partagée ou réelle.

## Mesures de diagnostic réellement effectuées

Cible autorisée : base synthétique `atelier-personas-20261206`, API locale `127.0.0.1:56321`, DB `127.0.0.1:56322`. Le statut explicite et `supabase/config.toml` correspondaient au projet attendu. L’acteur owner a été résolu via membership actif limité à l’organisation Morel ; les lectures métier ci-dessous ont utilisé un client utilisateur authentifié (RLS), pas un client service role. Ces mesures DAL directes n’étaient pas dans un contexte Next.

| Opération | Premier appel | Répétitions | Résultat et limites |
|---|---:|---:|---|
| `getDashboardStats('2026-12')`, branche des alertes de marge désactivée | 19 requêtes PostgREST, 235,75 ms | 8 runs : 19 appels/run, p50 26,10 ms, p95 51,21 ms | HTTP 2xx ; mesure du DAL seul, pas de la page, et pas de la branche service role utilisée pour les alertes de marge. |
| Groupe parallèle `getDashboardStats` + KPI mois précédent + tendance 6 mois + readiness | 28 appels, 166,61 ms | 8 runs : 28 appels/run, p50 32,07 ms, p95 77,85 ms | Client utilisateur ; branche des alertes de marge désactivée. N’inclut pas les autres chargements du dashboard ni le cache. |
| `getChantierCostSummaries` pour le chantier synthétique donné | 4 appels, 56,94 ms | 8 runs : 4 appels/run, p50 9,18 ms, p95 26,15 ms | Coût calculé 2 984 € HT, conforme à la fixture ; RLS utilisateur. |
| Chaîne de lecture détail devis (3 sélections séquentielles, équivalentes à `getQuoteById`) | 3 appels, 25,71 ms | 8 runs : p50 9,77 ms, p95 11,75 ms | 1 section et 3 lignes ; requêtes directes source-équivalentes, pas la page complète de l’éditeur. |

Les « premiers appels » ne sont **pas** des mesures de cache froid ; les répétitions ne sont **pas** des hits cache chaud. Les runs répétés donnent seulement un ordre de grandeur sur ce petit jeu local réutilisé. Avec huit échantillons, le p95 est le maximum observé et n’est pas une estimation robuste. Aucun goulot démontré par ces chiffres ; aucune latence de production ou Core Web Vital ne peut en être déduite.

## Mesures HTTP du serveur fourni

Serveur parent fourni : `http://localhost:3466`, Node 24.22.1, Next 16.4.5 en `next start`, artefact `.next` existant (non construit par cette contribution), annoncé source-équivalent à `main`. Session owner synthétique générée en mémoire ; requêtes séquentielles, corps contrôlés en mémoire et jamais imprimés. Première réponse puis huit répétitions identiques. Cache non réinitialisé ; l’état initial est inconnu, donc aucun accès n’est qualifié de « froid » et aucune répétition de « hit chaud ». Tous les statuts étaient 200 et le contrôle de contenu indiqué a réussi.

| Route | Premier accès : TTFB / total / octets | 8 répétitions : TTFB p50 / p95 ; total p50 / p95 | Contrôle |
|---|---:|---:|---|
| `/dashboard?mois=2026-12` | 1 823,06 / 2 316,15 ms / 53 376 | 135,86 / 1 153,40 ms ; 143,31 / 1 164,88 ms | Libellés dashboard attendus ; session owner. La branche de permission marge n’a pas été forcée à `false`, contrairement au test DAL précédent, mais aucun compteur n’établit ici qu’un résultat de marge a été produit. |
| `/chantiers/{id synthétique}` | 386,48 / 628,65 ms / 69 823 | 219,34 / 612,64 ms ; 399,79 / 809,20 ms | Titre du chantier présent. |
| `/finances/quote-editor?id={devis synthétique}` | 177,71 / 291,03 ms / 68 246 | 133,24 / 304,99 ms ; 181,39 / 327,83 ms | Identifiant ou numéro du devis présent. |
| `/api/sarah/page-context?pathname=/dashboard` | 285,71 / 286,23 ms / 42 | 168,64 / 399,67 ms ; 168,89 / 399,99 ms | JSON avec libellé dashboard et contexte nul. |
| `/api/sarah/actions` | 236,93 / 237,10 ms / 14 | 96,95 / 107,87 ms ; 97,08 / 108,01 ms | JSON avec tableau `actions`. |

TTFB est le délai jusqu’aux en-têtes HTTP ; « total » inclut la lecture complète du corps. Avec n=8, le p95 au rang le plus proche est le maximum observé. Ces temps ne séparent pas serveur/DB/rendu et ne sont pas des Core Web Vitals. Aucun compteur DAL n’a été recueilli pour ces requêtes complètes. Sarah a été exercée en GET seulement ; aucun POST ni appel IA.


## Mesure navigateur de la candidate intégrée

Même instance synthétique Morel, `localhost:3466`, Node 24.22.1 et Next 16.4.5 en production locale. Chrome, largeur émulée 390 px, acteur owner, service worker contourné, sans limitation CPU/réseau. Un premier document puis cinq répétitions par route. Le navigateur et le serveur ne sont pas vidés de leurs caches. Des qualifications et un build du site s’exécutaient sur la même machine : ce relevé ne constitue pas un avant/après comparable aux appels HTTP précédents.

| Document | Premier TTFB / document complet | 5 répétitions : TTFB p50 / maximum | Document complet p50 / maximum |
|---|---:|---:|---:|
| Dashboard, décembre 2026 | 189 / 430 ms | 230 / 293 ms | 253 / 319 ms |
| Fiche chantier synthétique | 675 / 943 ms | 316 / 385 ms | 559 / 637 ms |
| Éditeur du devis synthétique | 638 / 883 ms | 344 / 1 201 ms | 702 / 1 397 ms |

Les dix-huit documents ont répondu HTTP 200. TTFB = `responseStart - requestStart` ; document complet = `responseEnd - startTime`, via `PerformanceNavigationTiming`. Ces mesures ne couvrent pas toute l’hydratation, ne sont pas des Core Web Vitals et ne qualifient pas le Worker de production. Avec cinq répétitions, le p95 serait seulement le maximum. Aucun gain de vitesse ni nouvel état de cache n’est revendiqué. Aucun POST IA ou vocal n’a été nécessaire.

## Limites restantes et protocole

- Les GET dashboard, fiche chantier, éditeur devis et Sarah contexte/actions sont mesurés dans les conditions HTTP décrites ci-dessus. La liste chantiers n’a pas été exercée. Les routes de lecture Sarah ont été utilisées sans POST ni fournisseur IA.
- Aucun accès ne peut être étiqueté « froid » ou « chaud » : le cache du serveur `next start` est local sur disque, son état n’a pas été observé et il n’a pas été réinitialisé. Il n’y a ni invalidation par mutation, ni test d’isolation cross-tenant ou cross-role dans ce run.
- Les seules identités alternatives connues par les fixtures d’isolation (Tenant A, Tenant B, Viewer) sont absentes de la base locale ; aucun second rôle ou tenant n’a été créé. L’isolation et la visibilité négative des coûts restent donc `NOT_TESTED`.
- Pour une future correction justifiée : garder le même serveur/runtime, acteur, fixture et geste avant/après ; relever TTFB, durée HTTP totale, octets et compteurs de requêtes. Qualifier un accès « froid » uniquement si l’absence de l’entrée est vérifiée. N’utiliser que des comptes synthétiques déjà présents pour tester les mêmes mois entre organisations et les permissions entre rôles.

Les temps HTTP ici ne sont pas des Core Web Vitals : aucune trace navigateur hydratée n’a été recueillie. Node `next start` ne qualifie pas le Worker OpenNext ni son binding KV.
