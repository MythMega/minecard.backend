# Rapports d'erreur et d'état

Le jeu peut envoyer deux sortes de rapports au worker, et l'administrateur les lit depuis la page
`admin/reports.html` du dépôt du jeu.

| Type | Origine |
| --- | --- |
| `error` | La boîte de dialogue d'erreur du jeu : un échec que le joueur a vraiment rencontré. |
| `state` | Le bouton « Envoyer un rapport d'état » des paramètres : aucun échec, seulement la console (lignes `info` comprises), la vue affichée et le navigateur. C'est ce qui rend corrigeable un défaut qui ne lève rien — un bouton caché derrière un overlay, une feuille de style qu'un appareil rend mal, etc. |

Une ligne = un rapport complet, tel que le jeu l'a construit (`js/utils/ErrorReport.js` côté jeu).
L'enveloppe seule est fixe : `uuid`, date serveur, `type`, `code`, `done`. Ajouter une sonde au
rapport ne demande donc aucune migration.

## La table

`sql/schema/16-user-reports.sql` :

```sql
CREATE TABLE IF NOT EXISTS userreport (
  code TEXT PRIMARY KEY,                          -- 16 caractères A-Z0-9, générés par le worker
  uuid TEXT NOT NULL,                             -- auteur du rapport
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  type TEXT NOT NULL CHECK (type IN ('error', 'state')),
  text TEXT NOT NULL CHECK (length(text) > 0),
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 250), -- mots du joueur, facultatif
  done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  FOREIGN KEY (uuid) REFERENCES users(uuid) ON DELETE CASCADE
);
```

Appliquer la migration :

```bash
npx wrangler d1 execute minecard-db --file=./sql/schema/16-user-reports.sql --remote
npx wrangler d1 execute minecard-db-test --file=./sql/schema/16-user-reports.sql --remote
npx wrangler d1 execute minecard-db --file=./sql/schema/16-user-reports.sql --local

# La note du joueur (colonne ajoutée après coup) :
npx wrangler d1 execute minecard-db --file=./sql/schema/17-user-report-note.sql --remote
npx wrangler d1 execute minecard-db-test --file=./sql/schema/17-user-report-note.sql --remote
npx wrangler d1 execute minecard-db --file=./sql/schema/17-user-report-note.sql --local
```

`userreport` fait partie des tables sauvegardées et restaurées par `/admin/backup` et
`/admin/restore` (voir `doc/admin-backup.md`). La suppression d'un compte efface ses rapports.

## Envoyer un rapport (joueur)

```bash
curl -X POST https://minecard-backend.jordanmorindev.workers.dev/reports \
  -H "Content-Type: application/json" \
  -d '{"uuid":"6f9619ff-8b86-4d11-b42d-00cf4fc964ff","auth_code":"AUTH123456789012","type":"state","text":"=== MineCards state report ===\n…","note":"le bouton Collection reste vide"}'
```

```json
{ "ok": true, "code": "K4T8M2QX9PZR6WBN", "created": true }
```

- La paire `uuid` + `auth_code` est celle de toutes les routes privées (`src/authService.ts`).
- `type` vaut `error` ou `state` ; `text` est limité à 64 000 octets.
- `note` est **facultatif** et limité à **250 caractères** : c'est le seul champ écrit par le joueur
  (le texte du rapport, lui, est construit par le jeu). Il est enregistré tel quel, sans les espaces
  de début et de fin ; une note vide est stockée comme une chaîne vide, jamais `NULL`.
- **Idempotence** : le même rapport (même joueur, même type, même texte, même note) renvoie le MÊME `code`
  avec `created: false` et n'écrit aucune seconde ligne. Un joueur qui renvoie son rapport, ou un
  navigateur qui rejoue la requête, ne remplit donc pas la table.
- Refus : `400` (paire, type ou texte invalide), `403` (code d'authentification faux), `413`
  (texte trop gros), `500` (base).

## Lire les rapports (administrateur)

Les trois routes exigent l'en-tête `x-admin-key` (secret `adminkey`, comme les sauvegardes) et
répondent avec CORS : la page d'administration du jeu les appelle depuis le navigateur.

```bash
# Rapports à traiter (20 par page)
curl -H "x-admin-key: $ADMIN_KEY" \
  "https://minecard-backend.jordanmorindev.workers.dev/admin/reports?status=pending&page=1"

# Rapports terminés
curl -H "x-admin-key: $ADMIN_KEY" \
  "https://minecard-backend.jordanmorindev.workers.dev/admin/reports?status=done&page=1"

# Un rapport complet
curl -H "x-admin-key: $ADMIN_KEY" \
  "https://minecard-backend.jordanmorindev.workers.dev/admin/reports/one?code=K4T8M2QX9PZR6WBN"

# Terminer un rapport (ou le rouvrir avec done: false)
curl -X POST -H "x-admin-key: $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"code":"K4T8M2QX9PZR6WBN","done":true}' \
  https://minecard-backend.jordanmorindev.workers.dev/admin/reports/done
```

Liste :

```json
{
  "ok": true,
  "status": "pending",
  "page": 1,
  "pages": 3,
  "total": 41,
  "limit": 20,
  "reports": [
    {
      "code": "K4T8M2QX9PZR6WBN",
      "uuid": "6f9619ff-8b86-4d11-b42d-00cf4fc964ff",
      "type": "state",
      "created_at": "2026-12-08T21:14:03.000Z",
      "done": false,
      "username": "Steve",
      "profile_picture_id": "steve_01",
      "note": "le bouton Collection reste vide",
      "preview": "=== MineCards state report === View: opening Browser: Chrome 132"
    }
  ]
}
```

`username` et `profile_picture_id` viennent de `cards` (jointure gauche) : un joueur qui n'a jamais
publié sa carte est listé avec `null`, pas écarté. `page` au-delà de la dernière page retombe sur la
dernière page non vide. `done` est un booléen dans les réponses, un entier `0`/`1` en base.

Refus : `400` (`status`, `page`, `code` ou `done` invalide), `401` (en-tête absent), `403` (clé
fausse), `503` (secret `adminkey` non configuré), `404` (code inconnu).

## Confidentialité

Un rapport contient ce que le joueur a joint : pseudo, navigateur, appareil, console, et pour un
rapport d'erreur la pile d'appels. Il ne contient jamais `auth_code` ni le contenu de la sauvegarde.
Les lignes ne sont lisibles qu'avec la clé d'administration, le code à 16 caractères n'est pas un
secret mais seulement un identifiant stable, et la suppression du compte efface ses rapports.
