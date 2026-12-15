# Lecture de PDF pour Atelier clé en main

Le client dépose un PDF avec couche texte après avoir choisi sa reprise et accepté le prestataire de lecture indiqué. Le modèle ne voit que les pages utiles au dossier. Un PDF numérisé doit être remplacé par un export lisible. Le dépôt CSV/XLSX et la confirmation finale restent dans l’application. Une proposition Hermes ne vaut pas accord du client.

## Exécution

Sous un **compte système dédié**, sans accès au domicile de Samuel, aux sessions personnelles Hermes ni aux secrets de l’application, installer le runtime Python d’Hermes Agent (avec `run_agent.AIAgent` et `cryptography`) et Poppler (`pdftotext`). Prévoir des limites de mémoire, CPU, quota disque et sortie réseau sur le service et ses enfants. Placer l’état sur un volume chiffré, privé (0700), sans synchronisation ni sauvegarde des fichiers temporaires. Le sous-processus de lecture utilise un HOME vierge par lot, zéro outil et aucun droit de confirmation. Le service d’inférence doit avoir un contrat adapté aux données client et un plafond de dépense ; ne jamais lui donner la clé Sarah du client.

Dans le gestionnaire de secrets du service, définir :
- `ATELIER_HERMES_STATE_DIR`, `ATELIER_HERMES_PORT` (8789 par défaut), `ATELIER_HERMES_APP_ORIGIN` : origine Atelier fixe.
- `ATELIER_HERMES_QUEUE_KEY` : 32 octets aléatoires encodés en base64, distincts de `ATELIER_HERMES_DISPATCH_SECRET` (secret de transport dédié). Vider/terminer la file avant rotation de la clé de file.
- `MIGRATION_MODEL_URL` (base HTTPS compatible OpenAI), `MIGRATION_MODEL` et `MIGRATION_MODEL_KEY` : accès d’inférence dédié à la prestation de reprise. Aucun fournisseur par défaut. Les seules exceptions HTTP sont les services de test sur loopback.

Lancer `<python-du-runtime-Hermes> -I runner.py` depuis le répertoire du worker. Un seul processus par file. Écoute loopback ; exposer uniquement POST /v1/jobs via un reverse proxy HTTPS authentifié, sans logs de corps ou d’autorisation, limites de taille, cadence et délai. Côté app, configurer `ATELIER_HERMES_DISPATCH_URL` (origine HTTPS fixe) et le secret partagé. Un statut 202 atteste uniquement l’admission durable. Ne pas activer ce routage avant test de bout en bout sur un dossier fictif ; aucun service n’est activé par ce fichier.

Utiliser le Python de l’environnement installé qui importe directement `run_agent`, pas le lanceur d’auto-installation de la CLI Hermes : avec un HOME temporaire ce dernier tenterait une nouvelle installation à chaque dossier. Côté app, renseigner également `ATELIER_HERMES_READER_PROVIDER` avec le nom du prestataire réellement autorisé à lire ces PDF. Ne pas activer la lecture en son absence.

La capacité et la proposition en attente sont chiffrées dans SQLite ; un seul lot à la fois, quarante en attente maximum, suppression à l’issue du traitement ou à expiration (une heure). Le worker ne fournit aucune URL au modèle et n’accepte ni chemin de pièce ni URL de callback dans une demande. Le serveur Atelier demeure responsable de l’expiration de la capacité, de la validation des champs, de la correction et de l’application atomique du lot après confirmation. Sur arrêt brutal, redémarrer le service avant réouverture et effacer ses seuls répertoires temporaires inachevés. Ne pas publier des extraits de documents dans les logs.
