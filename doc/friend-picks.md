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
      "cards": ["A2_12", "A2_3", "A2_44", "A2_7", "A2_90"]
    }
  ]
}
```

- `uuid` + `auth_code` : la paire des sauvegardes en ligne (`src/authService.ts`). Un compte sans
  ligne `users` la crée avec ce code, comme le premier envoi de sauvegarde.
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
  "seen": ["<uuid>|<code>", "…"]
}
```

- `friends` : les amis tirés par le client (le même peut apparaître plusieurs fois : deux lignes
  peuvent venir du même joueur, jamais du même pack). Cinq au maximum.
- `seen` : les identifiants `<uuid>|<code>` des packs déjà reçus pendant les cinq derniers jours.
- Pour chaque ami : les **dix dernières ouvertures de moins de 72 h**, moins celles déjà reçues,
  moins celles déjà tirées dans cette réponse ; une est tirée au hasard. Un ami sans pack frais
  n'apporte simplement rien, et le client garde un pack auto-généré à cette ligne.
- Réponse : `{ "picks": [{ "uuid", "username", "avatar", "code", "set_id", "opened_at", "godpack",
  "cards" }], "max_age_hours": 72 }`.

## Base de données

`sql/schema/12-friend-picks.sql` crée `booster_openings` (une ligne par pack envoyé) et son index
`(uuid, opened_at DESC)`. Aucune autre table : le pseudo et l'avatar viennent de `cards`, que l'ami
a déjà publiée.

## Côté jeu

`js/business/FriendPickManager.js` :

- choisit cinq amis au hasard dans la liste suivie (répétitions autorisées) au premier chargement du
  jour, envoie la liste et les packs déjà reçus, et **écrit le résultat dans la sauvegarde**
  (`user_state["friendPicks"]`) ;
- garde les codes des packs reçus **cinq jours** et les renvoie au worker, pour ne pas les revoir ;
- envoie au worker les dix dernières ouvertures locales, au démarrage et après chaque ouverture ;
- publie `FRIEND_PICKS_UPDATED`, ce qui déclenche une **sauvegarde automatique** (désactivable avec
  les autres sources dans les options développeur : source `friendpick`).

`MinePickManager` place ces packs **en tête du plateau** (les lignes 1 à 5), remplace les packs
simulés correspondants, et complète avec les packs auto-générés s'il y en a moins de cinq.
`MinePick` pioche une carte normalement, puis crédite l'amitié du joueur concerné de
`1 + rareté de la carte piochée` XP.
