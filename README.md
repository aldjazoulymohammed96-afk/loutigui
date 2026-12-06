# LOUTIGUI — SaaS de gestion locative (UEMOA / Afrique francophone)

Plateforme multi-locataires pour propriétaires bailleurs, diaspora et agences immobilières : patrimoine, baux, échéanciers, encaissements, quittances certifiées, relances et abonnements.

> **Aucun mode démonstration, aucune interface factice et aucun paiement simulé.** Chaque action est persistée et contrôlée côté serveur.

**URL de production à utiliser : `https://loutigui.vercel.app`.** L'ancienne URL `https://loutigui-ws7b.vercel.app` est figée sur un déploiement sans base de données configurée : `/api/health` y répond `503`, ne l'utilisez pas.

---

## 1. Démarrage

```bash
npm install
cp .env.example .env.local
# Renseigner au minimum SESSION_SECRET, puis les fournisseurs souhaités
npm run dev
```

Variables obligatoires et optionnelles : voir `.env.example`.

| Variable | Rôle | Obligatoire |
| --- | --- | --- |
| `TURSO_DATABASE_URL` | Base Turso/libSQL persistante (`libsql://…`) | **Oui en production** |
| `TURSO_AUTH_TOKEN` | Token d'accès à la base Turso | **Oui en production** |
| `SESSION_SECRET` | Signature HMAC du cookie de session (≥ 32 caractères aléatoires) | **Oui en production** |
| `CRON_SECRET` | Protection du cron `/api/cron/reminders` | **Oui en production** |
| `APP_URL` | URL publique utilisée dans les liens email / paiement | Recommandé |
| `SASPAY_API_KEY`, `SASPAY_WEBHOOK_SECRET` | Abonnements SasPay | Pour les abonnements |
| `PAYMENT_PROVIDER`, `PAYMENT_API_URL`, `PAYMENT_API_KEY`, `PAYMENT_WEBHOOK_SECRET` | Passerelle Mobile Money des loyers | Pour le paiement en ligne |
| `SMS_PROVIDER`, `TWILIO_*` ou `SMS_GATEWAY_*` | Relances SMS réelles | Pour les SMS |
| `EMAIL_PROVIDER` (`resend`, `brevo`, `sendgrid`), `RESEND_API_KEY` / `BREVO_API_KEY` / `SENDGRID_API_KEY`, `EMAIL_FROM` | Relances email réelles | Pour les emails |

Générer un secret :

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

Commandes :

```bash
npm run dev     # développement
npm run lint    # ESLint
npx tsc --noEmit
npm run build   # build de production
npm run start   # serveur de production
```

---

## 2. Sécurité implémentée

- **Sessions serveur** : cookie `loutigui_session` `HttpOnly`, `SameSite=Lax`, `Secure` en production, signé HMAC-SHA256, durée 7 jours. Aucun jeton ni mot de passe dans `localStorage`.
- **Vérification réelle** : le cookie est vérifié cryptographiquement dans chaque route API via `requireAuth()` ; le middleware bloque les pages privées.
- **Isolation multi-tenant** : toutes les lectures/écritures sont filtrées par `organizationId`. Une organisation ne peut jamais accéder aux données d'une autre.
- **Mots de passe** : hachage `scrypt` avec sel aléatoire (`src/lib/password.ts`). Migration automatique des anciens mots de passe en clair au premier chargement. Aucun champ de credential n'est renvoyé par les API ni les exports.
- **Validation runtime** : tous les payloads sont validés avec `zod` (`src/lib/validation.ts`).
- **Rôles** : `OWNER`, `AGENCY_ADMIN`, `MANAGER`, `ACCOUNTANT`, `FIELD_AGENT` ; contrôle fin par route (organisation, encaissement, export).
- **Rate limiting** : connexion, inscription, réinitialisation, vérification de quittance et envoi manuel de relances. Les clés IP ne lisent que les en-têtes posés par la plateforme (`x-vercel-forwarded-for`).
- **Réinitialisation de mot de passe** : jeton à usage unique, valable 1 heure, stocké haché, envoyé uniquement si une passerelle email est réellement configurée.
- **Réponses API robustes** : le client refuse une réponse HTML (page d'erreur Vercel 403/503) et affiche un message stable au lieu de planter sur `Unexpected token '<'`.
- **Sessions révocables** : chaque cookie porte un `tokenVersion` comparé à celui de l'utilisateur ; un changement ou une réinitialisation du mot de passe invalide immédiatement les anciens cookies.
- **En-têtes de sécurité** : `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, HSTS et `Content-Security-Policy-Report-Only` (observation avant application stricte).
- **Journal d'audit** : connexions, créations/modifications/suppressions, encaissements, export, activation d'abonnement. Consultable dans Paramètres (administrateurs).

---

## 3. Paiements — aucun simulateur

- Le bouton « Payer maintenant » crée une **session de paiement réelle** chez le fournisseur configuré (`POST /api/payments/intent`) et redirige vers sa page sécurisée.
- Aucune quittance n'est émise à cette étape. Seul le **webhook signé** `POST /api/webhooks/payments` (`x-payment-signature: sha256=…`, HMAC du corps brut) confirme la transaction et génère la quittance.
- Les webhooks rejoués sont idempotents : la référence de transaction est réservée de façon atomique dans Turso (`loutigui_processed_payments`) avant toute écriture métier.
- Si la passerelle n'est pas configurée, l'API répond **503** avec un message explicite : jamais de succès factice.
- Les abonnements utilisent SasPay : un **lien de paiement réel** est créé à chaque tentative, avec un mapping `token → (organisation, forfait, montant)` enregistré côté serveur avant redirection, contrôle du montant/devise, webhook `SASPAY_WEBHOOK_SECRET` idempotent et réconciliation des liens pendants. Les détails d'erreur du fournisseur restent dans les logs serveur.

### Configuration SasPay (abonnements)

Le skill officiel est installé dans `.opencode/skills/saspay/SKILL.md` (ID `saspay`) et les règles permanentes dans `AGENTS.md`. `npm run check:saspay` valide la présence et la forme des variables, puis appelle `GET /pricing/my-rates/` en lecture seule **sans afficher les secrets**.

1. Dans `app.saspay.me` → **Développeur**, générer une clé `sk_test_...` pour le développement et une clé `sk_live_...` pour la production. Elle est lue uniquement dans `SASPAY_API_KEY` côté serveur : jamais dans le navigateur, les logs ou le dépôt.
2. Créer le webhook vers `https://<votre-domaine>/api/webhooks/saspay/v2` avec l'événement `transaction.success`, puis copier immédiatement le `signing_secret` (affiché une seule fois) dans `SASPAY_WEBHOOK_SECRET`. L'ancien chemin `/api/webhooks/saspay` n'existe plus.
3. Vérifier la configuration avec `GET https://api.saspay.me/api/v1/pricing/my-rates/` (appel authentifié en lecture seule) et déclencher l'événement `webhook.test` depuis le tableau de bord pour valider la signature.
4. Le statut est revérifié auprès de `GET /payment-links/{id}/transactions/` pour les liens, et de `GET /checkout-sessions/{id}/status/` pour les anciennes sessions. Seul `SUCCESS` active l'abonnement ; un statut `PENDING` ne livre rien. Ne jamais effectuer de paiement de test avec une clé live.
5. Le lien est créé avec `show_confirmation_page: false` et un `redirect_url` signé : le payeur revient directement sur `/abonnement/callback`. Il saisit lui-même le numéro du compte Mobile Money qui paie (aucun `customer_phone` prérempli). Les liens non payés expirent après 2 h ; un bouton « Vérifier mon paiement » permet de rattraper un retour manqué.
6. `APP_URL` doit être l'URL publique canonique du site (sans `/` final). Toute modification de variable Vercel nécessite un redéploiement.

---

## 4. Relances

Le cron quotidien `GET/POST /api/cron/reminders` (protégé par `CRON_SECRET`, déclaré dans `vercel.json`) :

1. génère les échéances du mois pour chaque bail actif (idempotent),
2. met à jour les statuts (`UPCOMING` → `OVERDUE`) et applique les pénalités après le délai de grâce,
3. envoie les séquences J-3 / Jour J / J+3 / J+7 / mise en demeure J+15 par SMS et/ou email, sans doublon,
4. envoie le rapport quotidien à l'organisation si le digest est activé.

Un fournisseur non configuré renvoie une erreur explicite et l'échec est journalisé : aucun envoi n'est simulé.

---

## 5. Persistance Turso (libSQL)

### Production (Vercel, serveur sans disque persistant)

Définir `TURSO_DATABASE_URL` et `TURSO_AUTH_TOKEN` dans les variables d'environnement. Créez la base sur [turso.tech](https://turso.tech) ; l'URL ressemble à `libsql://ma-base-org.turso.io`.

La table `loutigui_state` est créée automatiquement au premier accès. Chaque opération du store s'exécute de façon atomique :

1. le document d'état et sa version sont lus depuis Turso ;
2. la logique métier existante s'applique sur une copie isolée ;
3. l'écriture utilise un **compare-and-swap** (`UPDATE … WHERE version = ?`) ; en cas de conflit, l'opération est rejouée sur la version la plus récente (8 tentatives maximum).

Plusieurs instances serverless ne peuvent donc pas écraser les données de l'autre, sans transaction interactive ni verrou de ligne. Ainsi `recordPayment()` (échéance + paiement + quittance + séquence), `createLease()`, les relances et le journal d'audit restent atomiques. Aucun fichier n'est écrit sur le serveur. `SESSION_SECRET` et `CRON_SECRET` sont obligatoires en production.

### Import des données locales

Pour transférer un `data/db.json` existant vers Turso :

```bash
TURSO_DATABASE_URL="libsql://…" TURSO_AUTH_TOKEN="…" npm run db:import
```

Le script applique un `UPSERT` de la base complète ; la migration des anciens formats et des mots de passe en clair s'applique ensuite automatiquement au premier accès. `data/db.json` et `data/.session-secret` restent exclus du dépôt.

### Développement local

Sans `TURSO_DATABASE_URL`, le même store utilise `data/db.json` avec écriture atomique (fichier temporaire + `rename`). Ce mode est réservé au poste de travail : le système de fichiers de Vercel est en lecture seule et éphémère.

Pour tester le backend libSQL sans cloud : `TURSO_DATABASE_URL=file:data/loutigui.db npm run dev`. Aucun Docker n'est nécessaire.

> Le schéma relationnel normalisé (`organizations`, `users`, `leases`, `installments`, `receipts`, …) décrit dans les versions précédentes du README n'a pas été retenu : le document transactionnel conserve exactement les règles métier validées, avec contrôle de concurrence et isolation multi-tenant. Une normalisation ultérieure peut être faite sans changer les routes API, le store étant le seul point d'accès aux données.

### Déploiement Vercel

1. Créer une base Turso et récupérer son URL (`libsql://…`) et son token.
2. Dans **Vercel → Project → Settings → Environment Variables**, définir au minimum :

   ```text
   TURSO_DATABASE_URL=libsql://…
   TURSO_AUTH_TOKEN=<token Turso>
   SESSION_SECRET=<secret aléatoire ≥ 32 caractères>
   CRON_SECRET=<secret aléatoire>
   NEXT_PUBLIC_SITE_URL=https://<votre-domaine>
   APP_URL=https://<votre-domaine>
   ```

3. Si vous migrez depuis une installation locale : `TURSO_DATABASE_URL="libsql://…" TURSO_AUTH_TOKEN="…" npm run db:import`.
4. Redéployer. La table `loutigui_state` est créée automatiquement au premier accès.
5. Ajouter les variables des fournisseurs réels (Twilio, Resend/Brevo/SendGrid, passerelle Mobile Money, SasPay) uniquement si les services sont activés.

Aucune écriture sur le système de fichiers n'est nécessaire en production. Une URL `DATABASE_URL` PostgreSQL est refusée explicitement.

### Qualité, supervision et sauvegardes

- `npm test` exécute 19 tests Vitest (mot de passe, sessions, validation, limiteur distribué, store multi-tenant). Le flux CI `.github/workflows/ci.yml` lance `lint`, `tsc`, `test` et `build` à chaque push.
- `GET /api/health` vérifie la connexion Turso et renvoie `200`/`503` sans exposer la configuration : à brancher sur UptimeRobot, Better Stack ou une sonde équivalente.
- Les erreurs serveur sont écrites en JSON structuré via `src/lib/logger.ts` (exploitable par un log drain Vercel). `@vercel/analytics` mesure le trafic depuis le navigateur.
- Le limiteur de débit est partagé dans Turso (`loutigui_rate_limits`, CAS sur `version`) : la limite s'applique à toutes les instances serverless. En production, l'absence de `TURSO_DATABASE_URL` fait échouer la requête plutôt que de la laisser passer.
- `npm run db:backup` exporte l'état Turso dans `backups/` (fichier ignoré par Git, contient des empreintes de mots de passe). Le workflow `.github/workflows/backup.yml` le lance chaque jour à 03:00 UTC et conserve l'artefact 30 jours. Définir les secrets GitHub `TURSO_DATABASE_URL` et `TURSO_AUTH_TOKEN` dans **Settings → Secrets and variables → Actions** (ils sont distincts des variables Vercel).

---

## 6. Forfaits

| Forfait | Lots | Utilisateurs | SMS / mois |
| --- | ---: | ---: | ---: |
| STARTER | 10 | 1 | 50 |
| PRO | 35 | 5 | 300 |
| AGENCE | illimité | 20 | 2 000 |

Les limites sont contrôlées côté serveur (`src/lib/plans.ts`) à la création d'un lot ou d'un utilisateur. Le statut d'abonnement (essai 7 jours, actif, expiré) est calculé serveur.

---

## 7. Structure utile

```
src/lib/data-store.ts        logique métier multi-tenant, migration, CRUD
src/lib/db-state.ts          backend Turso/libSQL avec CAS / repli JSON local
src/lib/db-types.ts          contrat de sérialisation de l'état
src/lib/auth.ts              sessions, rôles, sanitization, erreurs API
src/lib/session.ts           cookie signé
src/lib/password.ts          scrypt + politique mot de passe
src/lib/validation.ts        schémas zod
src/lib/rate-limit.ts        limiteur de débit partagé (Turso, CAS)
src/lib/logger.ts            logs serveur structurés
scripts/backup-turso.mjs     export sauvegarde de l'état Turso
src/lib/payment-provider.ts  passerelle de paiement + webhook HMAC
src/lib/notification-service.ts  SMS/email réels
src/lib/reminder-engine.ts   envoi de relances partagé (cron + manuel)
src/middleware.ts            protection des pages
src/app/api/                 routes API contrôlées
```

*Développé dans le respect du PRD et du TRD LOUTIGUI V1.0.*
