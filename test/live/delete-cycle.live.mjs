/**
 * Deletion / come-back cycle - live checks against a LOCAL worker.
 *
 * Publishes two throwaway accounts, gives one a like, an open trade and a friend pick, deletes its
 * online data, then checks the new contract:
 *   - the trainer card is emptied and renamed `deleted_user`, its UUID is untouched;
 *   - the likes, the two sides of the trade and the picks stay on that UUID, closed but readable;
 *   - the account is refused everywhere (like, be liked, trade, upload a pack, take from its pack,
 *     upload a save, lookup) while nothing is lost;
 *   - publishing the card again brings the very same account back, with its counters, its trade
 *     history, its packs and the daily like it already received.
 *
 * HOW TO RUN
 *   1. create a local database and apply every migration, in order, then
 *      `npx wrangler d1 execute minecard-db --local --file=./schema.sql`-style setup for 01..18;
 *   2. `npx wrangler dev --port 8787 --ip 127.0.0.1 --persist-to <same state dir>`
 *      (add `--persist-to` to BOTH commands so they share one database);
 *   3. `node test/live/delete-cycle.live.mjs` (or `npm run test:live:cycle`).
 *
 * The accounts are random on every run, so it can be replayed on the same database. Point it at a
 * deployed worker only with `MINECARD_API_BASE`, and clean the accounts it leaves behind with
 * `sql/schema/admin/clear_user.sql`.
 */
const BASE = process.env.MINECARD_API_BASE ?? "http://127.0.0.1:8787";

/** Random v4 UUID, the shape every route accepts. */
const uuid = () => crypto.randomUUID();

/** Random 16-character secret code, the shape `POST /cards` issues. */
const code = () =>
  Array.from({ length: 16 }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"[Math.floor(Math.random() * 36)]).join("");

const A = uuid();
const B = uuid();
const CODE_A = code();
const CODE_B = code();
const PACK = `PACK${code().slice(0, 10)}`;
const CARD_KEY = "SERIE-A1 _ C001_classic";
const NAME_A = `CycleA${code().slice(0, 4)}`;
const NAME_B = `CycleB${code().slice(0, 4)}`;

let failures = 0;

/**
 * Records and prints one assertion.
 *
 * @param {string} name - What is checked.
 * @param {boolean} ok - Result.
 * @param {unknown} [detail] - Anything useful when it fails.
 */
function check(name, ok, detail) {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
}

/**
 * Calls the worker.
 *
 * @param {string} method - HTTP method.
 * @param {string} path - Path and query.
 * @param {object} [body] - JSON body.
 * @returns {Promise<{status: number, body: any}>} The answer.
 */
async function call(method, path, body) {
  const init =
    body === undefined
      ? { method }
      : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const response = await fetch(BASE + path, init);
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

/**
 * Body of a card publication.
 *
 * @param {string} accountUuid - Account.
 * @param {string} username - Pseudo.
 * @returns {object} The payload.
 */
function cardPayload(accountUuid, username) {
  return {
    uuid: accountUuid,
    auth_code: accountUuid === A ? CODE_A : CODE_B,
    username,
    background_card_id: "default",
    profile_picture_id: "default",
    title_id: "default",
    card_color_id: "default",
    username_color_id: "default",
    location_id: "default",
    card_layout: "fullart",
    profile_icon_size: "huge",
    profile_icon_align: "center",
    profile_icon_shape: "normal",
    card_rarity: 4,
    title_color_id: "crimson",
    open_booster: 10,
    different_cards: 20,
    date_first_card: "2026-10-30",
    level: 39,
    block_mined: 2130,
    picks: 125,
    points: 82118,
    wishlist_cards: [CARD_KEY],
    favorite_cards: ["SERIE-A1 _ P005_fullart"],
    favorite_trophies: ["booster:a1:opened:gold"],
  };
}

/**
 * Reads one public card of the batch route.
 *
 * @param {string} accountUuid - Account.
 * @returns {Promise<object|null>} The card, or null.
 */
async function readCard(accountUuid) {
  const answer = await call("GET", `/cards?uuids=${accountUuid}`);
  return (answer.body?.cards ?? [])[0] ?? null;
}

/** One rarity 1 trade from the initiator to the responder. */
const tradeBody = (from, fromCode, to) => ({
  uuid: from,
  auth_code: fromCode,
  responder_uuid: to,
  rarity: 1,
  friendship_stars: 5,
  card: { key: CARD_KEY, card_id: "SERIE-A1 / C001", style: "classic", set: "A1", rarity: 1, name: "Creeper" },
});

// --------------------------------------------------------------- 1. two accounts
let answer = await call("POST", "/cards", cardPayload(A, NAME_A));
check("A publie sa carte", answer.status === 201, answer);
answer = await call("POST", "/cards", cardPayload(B, NAME_B));
check("B publie sa carte", answer.status === 201, answer);

// --------------------------------------------------------------- 2. shared history
answer = await call("POST", "/likes/friend", { uuid: B, auth_code: CODE_B, target_uuid: A });
check("B like A", answer.status === 200 && answer.body.likes === 1, answer);

answer = await call("POST", "/trades", tradeBody(A, CODE_A, B));
check("A propose un échange à B", answer.status === 201, answer);

answer = await call("POST", "/picks/openings", {
  uuid: A,
  auth_code: CODE_A,
  openings: [
    {
      code: PACK,
      set_id: "A1",
      opened_at: new Date().toISOString(),
      cards: [{ key: CARD_KEY, rarity: 2 }, { key: "SERIE-A1 _ C002_classic", rarity: 1 }],
    },
  ],
});
check("A envoie une ouverture", answer.status === 201, answer);

answer = await call("POST", "/picks/selected", {
  uuid: B,
  auth_code: CODE_B,
  owner: A,
  code: PACK,
  card: { key: CARD_KEY, name: "Creeper" },
});
check("B pioche dans le pack de A", answer.status === 201 && answer.body.stored === true, answer);

answer = await call("GET", `/trades?uuid=${A}&auth_code=${CODE_A}`);
check("A voit son échange en cours", (answer.body?.outgoing?.length ?? 0) === 1, answer.body);

// --------------------------------------------------------------- 3. deletion
answer = await call("POST", "/account/delete", { uuid: A, auth_code: CODE_A });
check(
  "A supprime ses données en ligne (1 échange annulé)",
  answer.status === 200 && answer.body.cancelled_trades === 1,
  answer
);

let card = await readCard(A);
check("la carte de A devient deleted_user", card?.username === "deleted_user", card);
check("la carte de A est vidée", card?.level === 1 && card?.points === 0 && card?.card_rarity === 1, card);

answer = await call("GET", `/lookup?query=${A}`);
check(
  "A n'est plus trouvable par UUID, et le refus explique pourquoi",
  answer.status === 403 && answer.body?.code === "deletedUser",
  answer
);
answer = await call("GET", `/lookup?query=${NAME_A}`);
check("son ancien pseudo est redevenu libre", answer.body?.found === false, answer.body);
answer = await call("GET", "/lookup?query=deleted_user");
check(
  "le pseudo réservé est refusé pour la même raison",
  answer.status === 403 && answer.body?.code === "deletedUser",
  answer
);

answer = await call("GET", `/likes?uuid=${A}`);
check("les likes reçus restent sur l'UUID", answer.body?.likes === 1, answer.body);

answer = await call("GET", `/trades?uuid=${A}&auth_code=${CODE_A}`);
check(
  "l'échange reste sur l'UUID, annulé",
  (answer.body?.history?.length ?? 0) === 1 && answer.body.history[0].status === "cancelled",
  answer.body
);
check(
  "l'historique nomme deleted_user",
  answer.body?.history?.[0]?.initiator?.username === "deleted_user",
  answer.body?.history?.[0]
);

answer = await call("GET", `/picks/selected?uuid=${A}&auth_code=${CODE_A}`);
check("la piochée de B reste sur l'UUID", (answer.body?.picks?.length ?? 0) === 1, answer.body);

// --------------------------------------------------------------- 4. blocked actions
answer = await call("POST", "/likes/friend", { uuid: A, auth_code: CODE_A, target_uuid: B });
check(
  "A supprimé ne peut plus liker, et le refus nomme son propre compte",
  answer.status === 403 && answer.body?.code === "accountUnavailable",
  answer
);
answer = await call("POST", "/likes/friend", { uuid: B, auth_code: CODE_B, target_uuid: A });
check(
  "A supprimé ne peut plus être liké, et le refus nomme le compte visé",
  answer.status === 403 && answer.body?.code === "deletedUser",
  answer
);
answer = await call("POST", "/trades", tradeBody(B, CODE_B, A));
check(
  "on ne peut plus échanger avec A supprimé, et le refus explique pourquoi",
  answer.status === 403 && answer.body?.code === "deletedUser",
  answer
);
answer = await call("POST", "/trades", tradeBody(A, CODE_A, B));
check("A supprimé ne peut plus échanger", answer.status === 403, answer);
answer = await call("POST", "/picks/openings", {
  uuid: A,
  auth_code: CODE_A,
  openings: [
    { code: `PACK${code().slice(0, 9)}`, set_id: "A1", opened_at: new Date().toISOString(), cards: [{ key: CARD_KEY, rarity: 1 }] },
  ],
});
check(
  "A supprimé ne peut plus envoyer d'ouverture",
  answer.status === 403 && answer.body?.code === "accountUnavailable",
  answer
);
answer = await call("POST", "/saves", { uuid: A, auth_code: CODE_A, save: "H4sIAAAA" });
check(
  "A supprimé ne peut plus envoyer de sauvegarde",
  answer.status === 403 && answer.body?.code === "accountUnavailable",
  answer
);
answer = await call("POST", "/picks/friends", { uuid: B, auth_code: CODE_B, friends: [A] });
check("le pack de A supprimé n'est plus distribué", (answer.body?.picks?.length ?? -1) === 0, answer.body);
answer = await call("POST", "/picks/selected", {
  uuid: B,
  auth_code: CODE_B,
  owner: A,
  code: PACK,
  card: { key: CARD_KEY, name: "Creeper" },
});
check(
  "on ne peut plus piocher chez A supprimé, et le refus explique pourquoi",
  answer.status === 403 && answer.body?.code === "deletedUser",
  answer
);

// --------------------------------------------------------------- 5. come back
answer = await call("POST", "/cards", cardPayload(A, NAME_A));
check("A republie sa carte", answer.status === 200 && answer.body.action === "updated", answer);

card = await readCard(A);
check(
  "la carte de A est de retour",
  card?.username === NAME_A && card?.level === 39 && card?.points === 82118,
  card
);

answer = await call("GET", `/lookup?query=${NAME_A}`);
check("A est de nouveau trouvable", answer.body?.found === true && answer.body.uuid === A, answer.body);

answer = await call("GET", `/likes?uuid=${A}`);
check("ses likes n'ont pas bougé", answer.body?.likes === 1, answer.body);

answer = await call("POST", "/likes/friend", { uuid: A, auth_code: CODE_A, target_uuid: B });
check("A peut de nouveau liker", answer.status === 200, answer);
answer = await call("POST", "/likes/friend", { uuid: B, auth_code: CODE_B, target_uuid: A });
check(
  "B a déjà liké A aujourd'hui : la réservation du jour a survécu",
  answer.status === 409 && answer.body.liked_today === true,
  answer
);

answer = await call("GET", `/trades?uuid=${A}&auth_code=${CODE_A}`);
check(
  "l'historique d'échanges est revenu sous son pseudo",
  (answer.body?.history?.length ?? 0) === 1 && answer.body.history[0].initiator.username === NAME_A,
  answer.body
);

answer = await call("POST", "/picks/friends", { uuid: B, auth_code: CODE_B, friends: [A] });
check("le pack de A est de nouveau distribuable", (answer.body?.picks?.length ?? 0) === 1, answer.body);

answer = await call("POST", "/picks/selected", {
  uuid: B,
  auth_code: CODE_B,
  owner: A,
  code: PACK,
  card: { key: "SERIE-A1 _ C002_classic", name: "Zombie" },
});
check("on peut de nouveau piocher chez A", answer.status === 201, answer);

answer = await call("POST", "/saves", { uuid: A, auth_code: CODE_A, save: "H4sIAAAA" });
check("A peut de nouveau envoyer une sauvegarde", answer.status === 201, answer);

answer = await call("POST", "/cards", cardPayload(A, NAME_A));
check("une republication sans changement passe", answer.status === 200, answer);

// --------------------------------------------------------------- 6. account without a card
const C = uuid();
const CODE_C = code();
answer = await call("POST", "/saves", { uuid: C, auth_code: CODE_C, save: "H4sIAAAA" });
check("C, sans carte, peut envoyer une sauvegarde", answer.status === 201, answer);
answer = await call("POST", "/account/delete", { uuid: C, auth_code: CODE_C });
check("C supprime ses données sans avoir publié de carte", answer.status === 200, answer);
const cardC = await readCard(C);
check("C reçoit la carte anonyme, donc l'état supprimé", cardC?.username === "deleted_user", cardC);

console.log(
  failures === 0
    ? `\nCYCLE OK (accounts ${A} / ${B}, clean them with sql/schema/admin/clear_user.sql)`
    : `\n${failures} ÉCHEC(S)`
);
process.exit(failures === 0 ? 0 : 1);
