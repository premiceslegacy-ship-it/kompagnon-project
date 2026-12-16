# Lecture de PDF pour Atelier clé en main

Le propriétaire autorise l’assistance d’Atelier à lire les PDF du dépôt. `pdftotext` lit le texte natif ; sur macOS, `scan` utilise Apple Vision pour les pages numérisées. Chaque PDF est traité séparément. Les tableaux CSV/XLSX restent dans l’application. La proposition est modifiable : seule la confirmation du propriétaire ajoute les fiches.

## Traitement des PDF
### Scanner local macOS

Depuis la racine du dépôt, compiler puis lancer :

```sh
cd workers/hermes-reprise
swiftc -O scan.swift -o scan
./scan chemin/vers/document.pdf
```

Le seul résultat en sortie standard est un tableau JSON de chaînes, une par page dans l’ordre du PDF. Les pages sans texte natif substantiel passent par Vision (`fr-FR`, reconnaissance précise). Une page blanche garde sa place dans le tableau. Un document entièrement vide ou illisible renvoie le code 2 sans sortie partielle ; les limites de traitement renvoient le code 3. Le scanner refuse plus de 60 pages, 10 Mio d’entrée et 85 000 caractères ; il limite chaque raster à 16 Mio, traite les pages séquentiellement, plafonne le raster cumulé à 80 Mpx et borne le CPU à 25 s (30 s au plus). Il n’écrit aucun fichier et n’effectue aucune requête réseau.

Tests synthétiques locaux (macOS) :

```sh
swiftc -O scan_tests.swift -o scan_tests
./scan_tests ./scan
```


### Exécution Hermes

Utiliser un environnement dédié, sans identifiants de clients ni accès à la base. Installer Python avec le runtime Hermes (`agent.auxiliary_client` et `cryptography`), Poppler, `llama-server` et un modèle GGUF vérifié. Sur Mac, conserver `reader.sb` et le binaire `scan` à côté du programme. Chaque décodeur est isolé du réseau. Le moteur auxiliaire d’Hermes n’a ni outil, ni mémoire de conversation, ni droit de confirmation. Placer l’état sur un volume chiffré, privé (0700), sans synchronisation ni sauvegarde des fichiers temporaires.

Déployer `relay/wrangler.jsonc` sur une origine HTTPS réservée. Créer des secrets aléatoires indépendants, non versionnés :

- Relais : `PUSH_SECRET` pour le dépôt et `PULL_SECRET` pour le retrait. Le relais ne reçoit que des tickets chiffrés, avec une durée de vie d’une heure ; un 202 ne signifie pas que le PDF a été lu.
- Application : `ATELIER_HERMES_DISPATCH_SECRET` correspond à `PUSH_SECRET`. `ATELIER_HERMES_READER_PROVIDER` est le nom présenté à la personne au moment de donner son accord. Retirer cette configuration pour suspendre les nouveaux dépôts PDF.
- Application et lecteur uniquement : `ATELIER_HERMES_DISPATCH_URL` (origine du relais) et `ATELIER_HERMES_ENVELOPE_KEY` (32 octets en hexadécimal minuscule). Ne pas donner cette clé au relais.
- Lecteur seul : `ATELIER_HERMES_PULL_SECRET` correspond à `PULL_SECRET`. Définir `ATELIER_HERMES_STATE_DIR`, `ATELIER_HERMES_APP_ORIGIN`, `ATELIER_HERMES_QUEUE_KEY` (32 octets en base64, distincts de la clé de transport) et `ATELIER_HERMES_WEIGHTS` (chemin du modèle local). Ne pas changer de fournisseur sans renouveler le consentement.

Lancer une seule instance de `<python-du-runtime-Hermes> -I runner.py --config /chemin/reader.json`. Ce fichier privé (0600), hors du répertoire des exécutables, contient les paramètres du lecteur sous forme de paires nom/valeur. Le lecteur interroge le relais en sortie, sans port public. Le Mac doit rester éveillé et connecté. Après quatre minutes sans contact, les nouveaux envois sont refusés et peuvent être relancés. Les tickets déjà en attente sont repris au retour, avant expiration du dossier. Au-delà d’une heure, demander un nouveau dépôt. Limites : 5 fichiers, 10 Mo au total, 60 pages et 85 000 caractères par lot, 26 000 caractères par PDF. Valider un dossier fictif avant toute activation réelle.

La capacité et la proposition en attente sont chiffrées dans SQLite ; un seul lot à la fois, quarante en attente maximum, suppression à l’issue du traitement ou à expiration (une heure). Le worker ne fournit aucune URL au modèle et n’accepte ni chemin de pièce ni URL de callback dans une demande. Le serveur Atelier demeure responsable de l’expiration de la capacité, de la validation des champs, de la correction et de l’application atomique du lot après confirmation. Sur arrêt brutal, redémarrer le service avant réouverture et effacer ses seuls répertoires temporaires inachevés. Ne pas publier des extraits de documents dans les logs.
