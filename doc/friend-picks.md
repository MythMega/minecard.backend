# Picks d'amis

Une ligne du plateau Mine Pick peut être un booster qu'un ami a réellement ouvert : le joueur
pioche alors une carte de **son** pack, gagne de l'XP d'amitié avec lui, et le pack disparaît du
plateau comme n'importe quel autre.

## Pourquoi les ouvertures sont envoyées

La partie garde ses **dix dernières ouvertures** dans `user_state["boosterHistory"]`, avec le code
partageable de chaque pack. Le worker ne peut pas lire cette liste : une sauvegarde en ligne est le
blob deflate que le jeu exporte, pas une structure SQL. Le client **envoie donc chaque ouverture**
juste après l'avoir écrite, et le tirage d'un pick d'ami se contente de lire les plus récentes.

C'est l'option la plus simple et la plus fiable : aucun format de sauvegarde à décoder côté serveur,
aucune donnée privée lue (le client n'envoie que le code, l'extension, la date et les clés des cinq
cartes), et une ouverture perdue se rattrape toute seule puisque le client renvoie ses dix dernières
ouvertures à chaque envoi et au démarrage (l'écriture est idempotente).

## Routes

### `POST /picks/openings`

```json
{
  "uuid": "…",
  "auth_code": "…",
  "openings": [
    {
      "code": "eJyN…",
      "set_id": "A2",
      "opened_at": "2026-12-04T10:12:00.000Z",
      "godpack": false,
      "cards": [
        { "key": "A2_12", "rarity": 3 },
        { "key": "A2_3", "rarity": 1 },
        { "key": "A2_44", "rarity": 5 },
        { "key": "A2_7", "rarity": 1 },
        { "key": "A2_90", "rarity": 2 }
      ]
    }
  ]
}
```

- `uuid` + `auth_code` : la paire des sauvegardes en ligne (`src/authService.ts`). Un compte sans
  ligne `users` la crée avec ce code, comme le premier envoi de sauvegarde.
- `cards` : la clé de collection de chaque carte **avec la rareté que le pack a tirée**. C'est ce
  nombre, et non celui du corps d'une pioche, qui paie `1 + rareté` aux deux côtés de l'amitié. Une
  simple liste de clés est encore acceptée (les clients plus anciens) : elle est stockée sans rareté,
  et une pioche faite depuis ce pack paie le plancher (`1 + 1`) au lieu de faire confiance au pioché.
- Clé `(uuid, code)` : renvoyer dix fois le même pack ne crée qu'une ligne (`ON CONFLICT … DO
  UPDATE`).
- Un compte ne garde que ses **dix ouvertures les plus récentes** ; le reste est supprimé à chaque
  envoi.
- Réponse : `{ "stored": 10, "kept": 10 }`.

### `POST /picks/friends`

```json
{
  "uuid": "…",
  "auth_code": "…",
  "friends": ["…", "…"],
  "seen": ["<uuid>|<code>", "…"],
  "preferred_set": "A2"
}
```

- `friends` : **toute la liste d'amis du client** (les UUID seulement). Les doublons, le propre UUID
  du joueur et les entrées qui ne sont pas des UUID sont ignorés ; la liste est tronquée à 100
  entrées (la limite du jeu), jamais refusée. Seule une valeur qui n'est pas une liste donne un 400.
- `seen` : les identifiants `<uuid>|<code>` des packs déjà reçus pendant les cinq derniers jours.
- `preferred_set` (facultatif) : l'extension choisie par le joueur dans Paramètres › Jeu. Ce n'est
  pas un filtre : pour chaque ami, le premier pack tiré vient de ses packs frais **de cette
  extension** s'il en a un, et les suivants de tous ses autres packs. Un ami qui n'a rien ouvert
  dans cette extension donne quand même un pack, donc la préférence ne peut jamais vider la
  réponse ; une valeur inutilisable est ignorée (pas de refus), parce que perdre la réponse
  entière pour une préférence serait le mauvais échange. Une requête sans le champ se comporte
  exactement comme avant.
- Le worker lit les **dix dernières ouvertures de moins de 72 h de chaque ami**, moins celles déjà
  reçues (`seen`), moins celles où ce client a déjà pioché une carte (`booster_picks`, clé
  `picker_uuid` + `code`).
- Sélection : les **god packs** disponibles passent en premier (autant que possible, jamais deux
  fois le même pack). Les lignes restantes sont remplies par tours : à chaque tour, un pack tiré
  au hasard chez chaque ami qui en a encore, jusqu'à dix packs ou plus rien à proposer. Un ami
  avec plusieurs packs frais peut donc remplir plusieurs lignes quand les autres n'ont plus rien.
  Un ami sans pack frais n'apporte simplement rien, et le client garde un pack auto-généré.
- Réponse : `{ "picks": [{ "uuid", "username", "avatar", "code", "set_id", "opened_at", "godpack",
  "cards" }], "max_age_hours": 72 }`, god packs en tête.

## Ce que l'on a pioché (et l'XP des deux côtés)

Le pack se joue sur l'appareil du **pioché**, mais il appartient à quelqu'un d'autre : le
propriétaire doit apprendre qu'une carte est sortie de son pack, et les deux joueurs doivent finir
avec la **même** XP d'amitié. Trois routes le font, et l'XP est **stockée avec la pioche** —
`1 + rareté`, calculée par le worker — pour que les deux côtés appliquent le même nombre. La rareté
est celle enregistrée avec le pack à son téléversement : le corps de `POST /picks/selected` ne nomme
que la carte, et une rareté qu'il prétendrait est ignorée (un pack stocké sans rareté paie `2`).

### `POST /picks/selected`

- Corps : `{ "uuid", "auth_code", "owner", "code", "card": { "key", "name", "rarity" } }`.
- Le worker refuse (`409`) un `code` qui n'est pas une ouverture du propriétaire : une pioche ne
  s'invente pas, sinon n'importe quel client offrirait de l'XP illimitée. `owner` égal au pioché est
  refusé (`400`), la rareté doit être de 1 à 6.
- Idempotent : la clé `(picker_uuid, code)` fait qu'un renvoi répond `{ "stored": false }`.
- Bornes : une ouverture datée dans le **futur** est refusée (`OPENED_AT_MAX_SKEW_MS` = 5 minutes de
  tolérance pour une horloge un peu en avance) — sinon elle resterait « de moins de 72 h » pour
  toujours et le même pack serait proposé indéfiniment. Un pack de plus de 12 clés est refusé.
- Réponse : `{ "stored": boolean, "xp": number }` (`xp` = `1 + rareté`).

### `GET /picks/selected?uuid=<propriétaire>&auth_code=<code>`

- Les pioches **non encore annoncées** faites dans les packs de ce joueur (20 au plus, de la plus
  ancienne à la plus récente), avec l'identité du pioché :
  `{ "picks": [{ "id", "code", "card_key", "card_name", "card_rarity", "xp", "picked_at",
  "picker": { "uuid", "username", "avatar" } }] }`.
- `id` vaut `<pioché>|<code>` : c'est ce que l'accusé de lecture renvoie.

### `POST /picks/selected/read`

- Corps : `{ "uuid", "auth_code", "ids": ["<pioché>|<code>", …] }` : marque les pioches annoncées.
  Un accusé précis (et non « tout ») évite d'avaler une pioche arrivée entre la lecture et l'accusé.
- Réponse : `{ "read": number }`.

Côté jeu, `MinePickManager.pick()` crédite l'amitié du pioché (`1 + rareté`) puis **rapporte** la
pioche ; `FriendPickManager.refreshTaken()` lit celles faites chez soi, crédite l'amitié du pioché
avec l'`xp` **stocké** (jamais recalculé), publie `FRIEND_PICK_TAKEN` — le jeu annonce « X, ton ami, a pioché
<carte> depuis ton booster » — puis accuse réception. Un rapport qui n'a pas pu partir attend dans
`user_state["friendPicks"].outbox` et repart au démarrage suivant.

## Base de données

`sql/schema/12-friend-picks.sql` crée `booster_openings` (une ligne par pack envoyé) et son index
`(uuid, opened_at DESC)`. `sql/schema/13-friend-picks-taken.sql` crée `booster_picks` (une ligne par
carte prise, clé `(picker_uuid, code)`, index `(owner_uuid, read_at)`). Le pseudo et l'avatar
viennent de `cards`, que le joueur a déjà publiée.

## Côté jeu

`js/business/FriendPickManager.js` :

- envoie **toute la liste suivie** (les UUID seulement), les packs déjà reçus et l'extension
  préférée (`preferred_set`) au premier chargement du jour, et **écrit le résultat dans la
  sauvegarde** (`user_state["friendPicks"]`) ; le worker choisit lui-même les dix packs parmi les
  amis, god packs en premier ;
- garde les codes des packs reçus **cinq jours** et les renvoie au worker, pour ne pas les revoir ;
- envoie au worker les dix dernières ouvertures locales, au démarrage et après chaque ouverture ;
- publie `FRIEND_PICKS_UPDATED`, ce qui déclenche une **sauvegarde automatique** (désactivable avec
  les autres sources dans les options développeur : source `friendpick`).

`MinePickManager` place ces packs **en tête du plateau** (les lignes 1 à 10), remplace les packs
simulés correspondants, et complète avec les packs auto-générés s'il y en a moins de dix.
`MinePick` pioche une carte normalement, puis crédite l'amitié du joueur concerné de
`1 + rareté de la carte piochée` XP, et rapporte la pioche au worker (`POST /picks/selected`) pour
que le propriétaire du pack crédite **la même** XP de son côté et reçoive la notification.

## Migrations

```
npx wrangler d1 execute minecard-db --file=./sql/schema/12-friend-picks.sql --remote
npx wrangler d1 execute minecard-db --file=./sql/schema/13-friend-picks-taken.sql --remote
```
