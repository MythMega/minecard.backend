# Échanges (trades) — API, schéma et cycle de vie

Deux joueurs échangent **une carte de même rareté**. Le worker est la source de
vérité du **cycle de vie** d'un échange ; la collection, les Sparks, le stock
d'**Œil de l'End** et les statistiques restent locaux au navigateur.

- Schéma : [`sql/schema/03-trade-table.sql`](../sql/schema/03-trade-table.sql)
- Migration rareté 6 : [`sql/schema/11-trade-rarity-6.sql`](../sql/schema/11-trade-rarity-6.sql)
- Code : [`src/tradeService.ts`](../src/tradeService.ts), routé par `src/index.ts`
- Côté jeu : `js/business/TradeManager.js` et `js/UI/views/TradeView.js`

## Règles

| Règle | Valeur |
| --- | --- |
| Raretés échangeables | 1 à 6 ; la rareté 6 (Unique) à partir de **4 étoiles d'amitié** |
| Cartes échangées | même rareté **exactement** |
| Coût en Œil de l'End | 1 par rareté, 5 pour la rareté 6 (tout le stock) |
| Coût en Sparks | rareté² (rareté 4 = 16 Sparks, rareté 6 = 36) |
| Stock d'Œil de l'End | 5 maximum, +1 par jour UTC, **stocké localement** |
| Demandes ouvertes simultanées | 1 par initiateur (`pending` + `proposed`) |
| Délai | 24 h sans interaction, plafonné à 5 jours après la création ; expiration automatique et remboursement des deux côtés |
| Cartes proposées | uniquement des doublons (vérifié côté client) |
| Statistiques | **locales** (`user_state["trades"].stats`), jamais en base |

Le coût est identique pour les deux joueurs : chacun paie
`rareté` Œils de l'End et `rareté²` Sparks pour la carte qu'il met dans
l'échange. Aucune des deux cartes ne peut être « plus chère » que l'autre,
puisque la rareté est la même. La rareté 6 coûte **5 Œils** (`trades.prices` du
jeu) et 36 Sparks avant réduction d'amitié.

La XP d'amitié vit dans la sauvegarde du joueur, pas dans le worker : chaque
requête de rareté 6 porte donc `friendship_stars`, le nombre d'étoiles que ce
joueur a avec l'autre, et le worker refuse en dessous de 4 (`400`). Ce contrôle
empêche un client ancien ou fautif d'ouvrir la rareté ; le vrai verrou reste le
dialogue du jeu, qui n'offre la carte qu'à partir de 4 étoiles.

## Authentification

Chaque requête porte `uuid` + `auth_code`, exactement comme `POST /cards` :
`/trades` en paramètres de requête, les `POST` dans le corps JSON. Aucune route
n'accepte une requête sans les deux champs : le worker répond `403` avant toute
lecture d'échange.

Un joueur doit avoir **publié sa carte de dresseur** (ligne dans `users`) pour
échanger : c'est la seule table qui contient le code secret. Une paire
invalide reçoit `403`.

## Statuts

| Statut | Phase |
| --- | --- |
| `pending` | A a proposé une carte, en attente de B |
| `proposed` | B a répondu avec une carte de même rareté, en attente de A |
| `accepted` | A a accepté ; les deux cartes sont verrouillées, chacun peut récupérer |
| `completed` | Les deux joueurs ont récupéré leur carte |
| `declined` | B a refusé (remboursement de A) |
| `cancelled` | A a annulé, ou un joueur a refusé la carte reçue (remboursement des deux) |
| `expired` | 24 h sans interaction (ou 5 jours après la création) sur un échange encore remboursable (remboursement des deux) |

Un retrait de contre-proposition par B (`cancel` sur un trade `proposed`) ne
crée pas un statut à part : le trade revient à `pending` et B récupère sa
carte et ses Œils de l'End.

### Délai glissant

L'échéance d'un échange est `expires_at = min(maintenant + 24 h, created_at + 5 jours)`,
calculée avec l'horloge du worker. Chaque interaction sur l'échange (création,
contre-proposition, acceptation, réponse rapide, retrait d'une contre-proposition)
repousse donc l'échéance de 24 h, sans jamais dépasser **5 jours après la création**.
Une lecture (`GET /trades`) n'est pas une interaction : elle ne repousse rien.

Le balayage de `GET /trades` passe en `expired` les échanges `pending` et `proposed` dont
l'échéance est passée, ainsi que les échanges `accepted` dont **aucune** carte n'a encore
été récupérée. Dès qu'un joueur a récupéré sa carte, l'échange n'expire plus : le clore
rembourserait l'autre côté alors que la carte récupérée est déjà partie, ce qui la
dupliquerait.

## Courses de statut

Une action peut arriver après que l'autre joueur a déjà fait évoluer l'échange.
Chaque transition est gardée par un `WHERE … AND status IN (…)` : elle répond
`409` quand elle n'est plus possible, sans rien modifier.

| Action tardive | Réponse |
| --- | --- |
| `accept` après un retrait de B | `409`, le trade reste `pending` |
| `claim` sur un échange refusé, annulé ou expiré | `409`, « échange clos » |
| `respond` après une annulation | `409` |
| `cancel` / `claim` après acceptation puis récupération | `409` ou `200` inchangé |
| deuxième refus, deuxième contre-proposition | `409` |

Le client traduit `409` en `trade.error.conflict` et `404` en
`trade.error.notFound`, ferme le dialogue fautif et recharge la liste. L'escrow
local (carte, Sparks, Œils) n'est remboursé qu'à la réconciliation avec le
nouveau statut : une action refusée ne rembourse donc rien, et une fermeture ne
rembourse jamais deux fois.

## Remboursements

Le worker ne stocke ni carte, ni Sparks, ni Œils de l'End : il ne fait que
renvoyer le statut. Le client tient un registre local de ce qui est mis en jeu
(`user_state["trades"].escrows` : carte, Sparks et Œils) et le rend lui-même
quand il voit un statut clos (`declined`, `cancelled`, `expired`) ou une
contre-proposition retirée. Ce registre est la raison pour laquelle un
remboursement ne peut pas être appliqué deux fois, même après un rechargement.

## Routes

Toutes les réponses sont du JSON. Les erreurs suivent le format existant
`{ "error": "message" }`.

### `GET /trades?uuid=…&auth_code=…`

Liste les échanges du joueur et **expire d'abord** ceux qui sont restés 24 h sans
interaction, ou qui atteignent 5 jours après leur création (voir « Délai glissant »).
Aucun solde n'est renvoyé : les Œils de l'End sont locaux.

```json
{
  "incoming": [ { "id": "…", "status": "pending", "my_role": "responder", "…": "…" } ],
  "outgoing": [ { "id": "…", "status": "proposed", "my_role": "initiator", "…": "…" } ],
  "history": [ { "id": "…", "status": "completed", "…": "…" } ]
}
```

Un trade est rendu sous cette forme :

```json
{
  "id": "3f0f…",
  "status": "proposed",
  "rarity": 3,
  "sparks_cost": 9,
  "ender_eyes_cost": 3,
  "my_role": "initiator",
  "initiator": {
    "uuid": "…", "username": "Steve",
    "card": { "key": "SERIE-A1 / W001_classic", "card_id": "SERIE-A1 / W001",
              "style": "classic", "set": "A1", "rarity": 3, "name": "Creeper" },
    "claimed": false
  },
  "responder": { "uuid": "…", "username": "Alex", "card": { "…": "…" }, "claimed": false },
  "created_at": "2026-11-20 12:00:00"
}
```

`card` peut être `null` tant que B n'a rien proposé. `initiator.claimed` et
`responder.claimed` indiquent qui a déjà récupéré sa carte.

### `POST /trades` — créer une demande (A)

```json
{
  "uuid": "…", "auth_code": "…",
  "responder_uuid": "…",
  "rarity": 3,
  "friendship_stars": 3,
  "card": { "key": "…", "card_id": "…", "style": "classic", "set": "A1",
            "rarity": 3, "name": "Creeper" }
}
```

Pour la rareté 6, `friendship_stars` doit valoir au moins 4, sinon la réponse est
`400` et rien n'est écrit.

La date d'initiation est écrite par l'horloge du **worker** (`created_at`) et
l'échéance en découle (`expires_at = maintenant + 24 h`) : une horloge client faussée ne
peut ni allonger ni raccourcir le délai. Les interactions suivantes repoussent cette
échéance de 24 h, plafonnée à 5 jours après `created_at`. Aucun chemin d'illustration
n'est envoyé : le receveur résout l'image depuis son propre catalogue avec `card.key`.

- `201` : `{ "trade": { … } }`
- `404` : le destinataire n'a pas publié sa carte
- `409` : demande déjà en cours (le solde d'Œils est vérifié par le client)

### `POST /trades/respond` — refuser ou contre-proposer (B)

```json
{ "uuid": "…", "auth_code": "…", "trade_id": "…", "action": "deny" }
```

```json
{ "uuid": "…", "auth_code": "…", "trade_id": "…", "action": "propose",
  "friendship_stars": 3,
  "card": { "…": "…", "rarity": 3 } }
```

Comme pour la création, une contre-proposition de rareté 6 exige
`friendship_stars >= 4` et reçoit `400` sinon.

`deny` clôt le trade, et le client rembourse A depuis son escrow. `propose`
remplace une éventuelle contre-proposition précédente ; le client rend l'ancien
escrow et en enregistre un nouveau. La carte doit avoir exactement la rareté du
trade.

### `POST /trades/accept` — accepter la contre-proposition (A)

```json
{ "uuid": "…", "auth_code": "…", "trade_id": "…" }
```

Passe le trade en `accepted` et repousse l'échéance de 24 h (plafond de 5 jours).
Aucun remboursement : les deux côtés gardent leurs ressources engagées jusqu'à la
récupération.

### `POST /trades/cancel` — annuler (A) ou retirer sa contre-proposition (B)

```json
{ "uuid": "…", "auth_code": "…", "trade_id": "…" }
```

- A sur `pending`/`proposed` → `cancelled` ; le client rembourse les deux côtés.
- B sur `proposed` → retour à `pending` et l'échéance est repoussée de 24 h (plafond de
  5 jours) ; le client rembourse B uniquement.

### `POST /trades/refuse` — refuser une carte reçue et clore pour les deux

```json
{ "uuid": "…", "auth_code": "…", "trade_id": "…" }
```

Appelée par le joueur qui découvre que la carte reçue n'est pas échangeable
(promo, extension fermée) : le worker ne peut pas en juger, seule la
configuration du jeu le sait. Le trade passe en `cancelled` pour **les deux**
joueurs, qui remboursent alors chacun leur escrow au rafraîchissement suivant.
C'est ce qui remplace l'annulation impossible d'un trade déjà `accepted`.

Refusée (`409`) dès qu'une des deux cartes a été récupérée : le trade serait
clos alors que l'un a déjà la carte de l'autre, et le remboursement la
dupliquerait.

### `POST /trades/claim` — récupérer la carte reçue

```json
{ "uuid": "…", "auth_code": "…", "trade_id": "…" }
```

Marque la récupération du joueur. Quand les **deux** ont récupéré, le trade
passe en `completed`. Répondre `completed` deux fois est sans effet. Dès qu'une carte
est récupérée, l'échange ne peut plus expirer.

### `POST /trades/missing` — les cartes que l'autre joueur possède

```json
{ "uuid": "…", "auth_code": "…", "partner_uuid": "…", "rarity": 3 }
```

Lit la **sauvegarde en ligne la plus récente** du partenaire (`saves.save_blob`),
la décompresse (Base64 + `deflate`, le format de `SaveFile`) et renvoie les clés
de `stores.collection` : c'est ce que le dialogue d'échange met en aura.

```json
{
  "exists": true,
  "saved_at": "2026-11-29 10:00:00",
  "cards": ["SERIE-A1 _ W001_classic", "SERIE-A1 _ W002_fullart"],
  "rarity": 3,
  "rarity_known": false
}
```

La sauvegarde ne porte qu'une **clé de collection**, pas la rareté de la carte,
et le worker n'a pas de catalogue : il ne peut donc pas filtrer par `rarity`. Il
renvoie toutes les clés avec `rarity_known: false`, et le client garde les
cartes de la rareté de l'échange. Une sauvegarde absente répond
`200 { exists: false, cards: [] }` (ce n'est pas une erreur), une sauvegarde
illisible `422 { code: "invalidSave" }`, un partenaire mal formé `400` et une
paire `uuid`/`auth_code` invalide `403`. Seules des **clés de collection** d'une
sauvegarde envoyée en ligne sont exposées, jamais le reste du fichier, et
uniquement à un joueur authentifié.

## Trade rapide (carte demandée)

Un échange peut **nommer la carte attendue** : `POST /trades` accepte un champ optionnel
`wanted_card_key` (la clé de collection d'une carte que le destinataire possède en double). Il est
stocké tel quel dans `trades.wanted_card_key`, sans interprétation : le worker ne connaît pas le
catalogue. Un échange sans ce champ suit le cycle classique, sans aucun changement.

Côté jeu, `js/business/FastTradeManager.js` propose des échanges équilibrés (une carte que l'autre
n'a pas contre une carte que vous n'avez pas, même rareté), triés par prix, et envoie la carte reçue
comme `wanted_card_key`. Le destinataire voit la carte demandée dans la vue de l'échange.

### `POST /trades/respond` avec `action: "fast"`

Le destinataire confirme la carte demandée au lieu d'en choisir une :

```json
{
  "uuid": "…", "auth_code": "…", "trade_id": "…",
  "action": "fast", "friendship_stars": 3,
  "card": { "key": "…", "card_id": "…", "style": "classic", "set": "A1", "rarity": 3, "name": "…" }
}
```

Le worker vérifie, dans cet ordre :

1. l'échange nomme bien une carte (`wanted_card_key` non nul), sinon `400 { code: "noWantedCard" }` ;
2. la rareté 6 exige 4 étoiles d'amitié, comme partout ;
3. `card.key` est exactement `wanted_card_key`, sinon `400 { code: "wantedMismatch" }` — un
   destinataire qui préfère une autre carte utilise `action: "propose"` et reprend le workflow lent ;
4. la **sauvegarde en ligne la plus récente du destinataire** contient cette clé **au moins deux
   fois** (`saves`, `save_blob` décompressé, quantités additionnées). Pas de sauvegarde, une
   sauvegarde illisible ou un seul exemplaire refusent : `409 { code: "wantedUnavailable" }` ou
   `422 { code: "invalidSave" }`.

Si tout est valide, l'échange passe directement à `accepted` (colonne `fast_accepted_at`) : les deux
joueurs n'ont plus qu'à récupérer la carte reçue, comme pour une contre-proposition acceptée. La mise
à jour est gardée par `WHERE status IN ('pending', 'proposed')`, donc une réponse tardive reçoit
`409` sans rien modifier.

`POST /trades/missing` renvoie maintenant aussi `quantities` (clé -> nombre d'exemplaires) en plus de
`cards` : c'est ce qui permet au client de ne proposer que des doublons.

## Statistiques (locales)

Le worker ne tient **aucune** statistique d'échanges : elles vivent dans la
sauvegarde du joueur (`user_state["trades"].stats`, voir `TradeManager`),
comme les tirages, les ventes ou les Sparks. Le client incrémente un compteur
la première fois qu'il observe une transition de statut :

| Compteur | Sens |
| --- | --- |
| `completed` | échanges conclus |
| `cancelled` | annulés par l'initiateur |
| `declined` | refusés par le destinataire |
| `expired` | expirés après 24 h sans interaction (ou au bout de 5 jours) |
| `sparksSpent` | Sparks réellement dépensés (échanges conclus uniquement) |
| `enderEyesSpent` | Œils de l'End réellement dépensés |
| `cardsGiven` / `cardsReceived` | cartes données / reçues |

Un échange remboursé incrémente son compteur d'issue mais **pas**
`sparksSpent` : les Sparks sont revenus. Le détail est aussi conservé par
rareté (`byRarity`).

## Installation

```bash
npx wrangler d1 execute minecard-db --file=./sql/schema/03-trade-table.sql --remote
# base déjà créée avant la rareté 6 : reconstruire la table une fois
npx wrangler d1 execute minecard-db --file=./sql/schema/11-trade-rarity-6.sql --remote
# délai glissant : recalcule l'échéance des échanges ouverts depuis leur dernière interaction
npx wrangler d1 execute minecard-db --file=./sql/schema/22-trade-sliding-expiry.sql --remote
npx wrangler deploy
```

Les scripts `03` et `11` conservent les échanges existants : `03` ne crée que ce qui
manque, et `11` recopie chaque ligne avant de reposer les index. `22` ne change aucun
statut : il recalcule seulement `expires_at` des échanges encore ouverts à partir de leur
dernière interaction (`updated_at`), avec le plafond de 5 jours.

## Tests live (trade rapide)

Le scénario complet tourne contre un worker déployé, sur la base jetable par défaut :

```bash
node test/live/fast-trade.live.mjs --url=https://minecard-backend.jordanmorindev.workers.dev
# ou : npm run test:live:fast
```

Il crée trois comptes `TESTUSERBDD <run> …`, puis vérifie chaque cas : carte demandée
invalide, tiers et initiateur refusés, absence de sauvegarde, un seul exemplaire, sauvegarde
plus récente qui ne compte pas, mauvaise carte, sauvegarde illisible, échange sans carte
demandée, rejeu sur un échange clos, récupération des deux côtés, repli sur la
contre-proposition classique, quantités de `POST /trades/missing`. Rien n'est supprimé : le
nettoyage est `sql/schema/admin/clean_testuserbdd_accounts.sql`.

## Notes de conception

- **Pas de clé étrangère** vers `users` dans `trades` : un trade peut survivre à
  la republication d'une carte, et l'historique ne doit pas disparaître avec
  elle. L'authentification vérifie déjà l'existence de `users`.
- **Un seul index partiel** (`initiator_uuid` sur `pending`/`proposed`) garantit
  la règle « une demande à la fois » même en cas de requêtes concurrentes :
  l'insertion perdante répond `409` et le client rembourse son escrow.
- **Aucune table de monnaie** : le stock d'Œils de l'End vit dans la sauvegarde
  (`user_state["trades"]`, avec le jour UTC du dernier rafraîchissement). Une
  requête d'échange ne fait donc qu'une lecture d'authentification, au lieu de
  lire, remettre à niveau puis dépenser une ligne de monnaie.
- **Un `accepted` non réclamé expire comme les autres** : tant qu'aucune carte n'a été
  récupérée, le clore et rembourser les deux côtés est sûr. En revanche, dès qu'un joueur
  a récupéré sa carte, l'échange n'expire plus : l'expirer après qu'un joueur a récupéré
  sa carte créerait une duplication.
- **Aucune donnée de collection** n'est envoyée au worker en dehors du payload
  de la carte échangée, sauf les clés lues à la demande dans une sauvegarde
  **en ligne** (`POST /trades/missing`, pour l'aura des cartes manquantes) : le
  reste du jeu continue de fonctionner hors ligne.
