#!/usr/bin/env node
/**
 * Live check of the FAST trade ("trade rapide") against a RUNNING MineCards worker.
 *
 * WHAT IT CHECKS
 *   - `POST /trades` keeps the wanted card, refuses a wanted key that is the offered card or a
 *     malformed one, and still creates a plain request without it;
 *   - `POST /trades/respond { action: "fast" }` accepts at once ONLY when the responder named the
 *     wanted card AND their NEWEST online save holds it twice:
 *       * no save at all          -> 409 wantedUnavailable
 *       * one copy                -> 409 wantedUnavailable
 *       * another card            -> 400 wantedMismatch
 *       * an older save has two   -> 409 (only the newest save counts)
 *       * two copies in newest    -> 200 accepted, fast: true
 *       * unreadable save         -> 422 invalidSave
 *       * no wanted card on trade -> 400 noWantedCard
 *       * closed trade            -> 409
 *       * outsider / initiator    -> 403
 *   - the fallback stays intact: a responder who answers with another card keeps the slow
 *     `proposed` -> `accept` -> `claim` workflow, and a plain refusal still declines;
 *   - both sides claim an accepted fast trade and the row ends `completed`;
 *   - `POST /trades/missing` returns the copies of every key (`quantities`), an empty set for a
 *     partner without a save, and 422 for an unreadable one.
 *
 * USAGE
 *   node test/live/fast-trade.live.mjs --url=https://minecard-backend.jordanmorindev.workers.dev
 *   npm run test:live:fast
 *
 * OPTIONS (or the matching environment variable)
 *   --url=<base>     Worker origin to test.      WORKER_URL (default http://127.0.0.1:8787)
 *   --prefix=<text>  Username prefix of the accounts created. LIVE_PREFIX (default "TESTUSERBDD")
 *   --prod           Target the PRODUCTION database instead of the disposable one. The test
 *                    database is the default on purpose: the script writes trades and saves.
 *
 * WHAT IT LEAVES BEHIND
 *   `<prefix> <run> …` accounts, their published cards, their saves and their trades. Nothing is
 *   deleted: the default prefix marks them for `sql/schema/admin/clean_testuserbdd_accounts.sql`.
 *
 * EXIT CODE
 *   0 when every check passed, 1 otherwise (each failure is printed with its status).
 */
import { randomUUID, randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";

/**
 * Parses `--key=value` and `--flag`, keeping environment fallbacks.
 *
 * @param {string[]} argv - Arguments, without the node and script names.
 * @returns {{url: string, prefix: string, testDb: boolean}} The options.
 */
function readOptions(argv) {
  const flags = new Map();
  for (const entry of argv) {
    if (!entry.startsWith("--")) continue;
    const [key, ...rest] = entry.slice(2).split("=");
    flags.set(key, rest.length > 0 ? rest.join("=") : true);
  }
  const read = (name, env, fallback) => {
    const value = flags.get(name);
    if (typeof value === "string") return value;
    return process.env[env] ?? fallback;
  };
  return {
    url: read("url", "WORKER_URL", "http://127.0.0.1:8787").replace(/\/+$/, ""),
    prefix: read("prefix", "LIVE_PREFIX", "TESTUSERBDD"),
    testDb: !flags.has("prod"),
  };
}

const OPTIONS = readOptions(process.argv.slice(2));
const RUN = randomBytes(3).toString("hex");
const RESULTS = [];

/** Trade rarity used by every scenario (rarity 6 has its own friendship rule). */
const RARITY = 2;
/** Card the initiator asks for, and the card they give. Keys are opaque to the worker. */
const WANTED = "fast_wanted_classic";
const GIVEN = "fast_given_classic";
const OTHER = "fast_other_classic";

/**
 * Records and prints one check.
 *
 * @param {string} name - What is checked, in French (the language of the product).
 * @param {boolean} ok - Outcome.
 * @param {unknown} [detail] - Value worth printing on failure.
 */
function check(name, ok, detail = "") {
  RESULTS.push({ name, ok: Boolean(ok) });
  const suffix = detail === "" || detail === undefined ? "" : ` | ${String(detail)}`;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${suffix}`);
}

/**
 * Sends one JSON request and decodes the answer.
 *
 * @param {string} method - HTTP verb.
 * @param {string} path - Path and query string, starting with `/`.
 * @param {object|undefined} body - JSON body.
 * @returns {Promise<{status: number, body: any}>} The answer.
 */
async function call(method, path, body) {
  const init = { method, headers: { "user-agent": "minecards-fast-trade-check" } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers["content-type"] = "application/json";
  }
  if (OPTIONS.testDb) init.headers["x-minecard-env"] = "test";
  const response = await fetch(OPTIONS.url + path, { ...init, signal: AbortSignal.timeout(60000) });
  const text = await response.text();
  let parsed;
  try {
    parsed = text === "" ? {} : JSON.parse(text);
  } catch {
    parsed = { raw: text.slice(0, 200) };
  }
  return { status: response.status, body: parsed };
}

/** @returns {string} A 16-character code, shaped like the one the game generates. */
function authCode() {
  return randomBytes(8).toString("hex").toUpperCase();
}

/**
 * Body of `POST /cards`, with every field the trainer card requires.
 *
 * @param {string} uuid - Player UUID.
 * @param {string} code - Secret code.
 * @param {string} username - Displayed name.
 * @returns {object} The payload.
 */
function cardBody(uuid, code, username) {
  return {
    uuid,
    auth_code: code,
    username,
    background_card_id: "default",
    profile_picture_id: "none",
    title_id: "none",
    card_color_id: "auto",
    username_color_id: "auto",
    location_id: "assets/img/card_back.png",
    card_layout: "classic",
    profile_icon_size: "normal",
    profile_icon_align: "center",
    profile_icon_shape: "normal",
    card_rarity: 1,
    title_color_id: "auto",
    open_booster: 0,
    different_cards: 0,
    date_first_card: "2026-01-01",
    level: 1,
    block_mined: 0,
    picks: 0,
    points: 10,
  };
}

/**
 * Publishes a fresh trainer card and returns the account.
 *
 * @param {string} label - Suffix of the username.
 * @returns {Promise<{uuid: string, code: string, status: number}>} The account.
 */
async function newPlayer(label) {
  const uuid = randomUUID();
  const code = authCode();
  const { status } = await call("POST", "/cards", cardBody(uuid, code, `${OPTIONS.prefix} ${RUN} ${label}`));
  return { uuid, code, status };
}

/**
 * Card payload of one side of a trade.
 *
 * @param {number} rarity - Rarity, 1 to 6.
 * @param {string} key - Collection key.
 * @returns {object} The payload.
 */
function tradeCard(rarity, key) {
  return {
    key,
    card_id: key.split("_")[0],
    style: "classic",
    set: "A1",
    rarity,
    name: `${OPTIONS.prefix} card`,
  };
}

/**
 * Base64 of the deflated `.save` container the worker reads (see `readSaveCollection`).
 *
 * @param {{key: string, quantity: number}[]} collection - Rows of the collection store.
 * @returns {string} The save blob accepted by `POST /saves`.
 */
function saveBlob(collection) {
  const payload = { version: 1, stores: { collection } };
  return deflateSync(Buffer.from(JSON.stringify(payload), "utf8")).toString("base64");
}

/**
 * Uploads one synthetic online save for a player.
 *
 * @param {{uuid: string, code: string}} player - Account.
 * @param {{key: string, quantity: number}[]} collection - Rows of the collection store.
 * @returns {Promise<{status: number, body: any}>} The answer.
 */
async function uploadSave(player, collection) {
  return call("POST", "/saves", { uuid: player.uuid, auth_code: player.code, save: saveBlob(collection) });
}

/**
 * Answers an open request with the fast confirmation.
 *
 * @param {{uuid: string, code: string}} player - Responder.
 * @param {string} tradeId - Trade to confirm.
 * @param {string} cardKey - Card they give back.
 * @returns {Promise<{status: number, body: any}>} The answer.
 */
async function fastRespond(player, tradeId, cardKey) {
  return call("POST", "/trades/respond", {
    uuid: player.uuid,
    auth_code: player.code,
    trade_id: tradeId,
    action: "fast",
    card: tradeCard(RARITY, cardKey),
  });
}

/**
 * Creates one request from A to B.
 *
 * @param {{uuid: string, code: string}} initiator - Player A.
 * @param {{uuid: string}} responder - Player B.
 * @param {string} cardKey - Card A gives.
 * @param {string} [wantedKey] - Card A asks for, if any.
 * @returns {Promise<{status: number, body: any}>} The answer.
 */
function createTrade(initiator, responder, cardKey, wantedKey) {
  const body = {
    uuid: initiator.uuid,
    auth_code: initiator.code,
    responder_uuid: responder.uuid,
    rarity: RARITY,
    card: tradeCard(RARITY, cardKey),
  };
  if (wantedKey !== undefined) body.wanted_card_key = wantedKey;
  return call("POST", "/trades", body);
}

/**
 * Reads every trade of one player.
 *
 * @param {{uuid: string, code: string}} player - Account.
 * @returns {Promise<{status: number, body: any}>} The answer.
 */
function listTrades(player) {
  return call("GET", `/trades?uuid=${player.uuid}&auth_code=${player.code}`);
}

async function run() {
  const alice = await newPlayer("Fast A");
  const bob = await newPlayer("Fast B");
  const carol = await newPlayer("Fast C");
  check(
    "POST /cards crée les trois comptes",
    alice.status === 201 && bob.status === 201 && carol.status === 201,
    `${alice.status}, ${bob.status}, ${carol.status}`
  );

  // --- Refus à la création ----------------------------------------------------------------
  let answer = await createTrade(alice, bob, GIVEN, GIVEN);
  check(
    "carte demandée = carte proposée → 400 invalidWantedCard",
    answer.status === 400 && answer.body.code === "invalidWantedCard",
    `${answer.status} ${answer.body.code ?? answer.body.error ?? ""}`
  );

  answer = await createTrade(alice, bob, GIVEN, "a".repeat(121));
  check(
    "carte demandée trop longue → 400 invalidWantedCard",
    answer.status === 400 && answer.body.code === "invalidWantedCard",
    `${answer.status} ${answer.body.code ?? ""}`
  );

  answer = await createTrade(alice, bob, GIVEN, "fast\u0001wanted");
  check(
    "carte demandée avec un caractère de contrôle → 400",
    answer.status === 400 && answer.body.code === "invalidWantedCard",
    `${answer.status} ${answer.body.code ?? ""}`
  );

  // --- Demande avec carte demandée -------------------------------------------------------
  answer = await createTrade(alice, bob, GIVEN, WANTED);
  const fastId = answer.body.trade?.id ?? "";
  check(
    "POST /trades garde la carte demandée",
    answer.status === 201 && answer.body.trade?.status === "pending" && answer.body.trade?.wanted_card_key === WANTED,
    `${answer.status} · ${answer.body.trade?.wanted_card_key ?? "null"}`
  );

  answer = await listTrades(bob);
  let row = (answer.body.incoming ?? []).find((trade) => trade.id === fastId);
  check(
    "le destinataire voit la carte demandée",
    answer.status === 200 && row?.wanted_card_key === WANTED && row?.fast_accepted === false,
    JSON.stringify(row?.wanted_card_key ?? null)
  );

  answer = await fastRespond(carol, fastId, WANTED);
  check("un tiers ne peut pas valider → 403", answer.status === 403, answer.status);
  answer = await fastRespond(alice, fastId, WANTED);
  check("l'initiateur ne peut pas répondre à sa demande → 403", answer.status === 403, answer.status);

  // --- Validation rapide : les trois cas de la sauvegarde --------------------------------
  answer = await fastRespond(bob, fastId, WANTED);
  check(
    "sans sauvegarde en ligne → 409 wantedUnavailable",
    answer.status === 409 && answer.body.code === "wantedUnavailable",
    `${answer.status} ${answer.body.code ?? ""}`
  );

  let uploaded = await uploadSave(bob, [{ key: WANTED, quantity: 1 }]);
  check("POST /saves accepte une sauvegarde de test", uploaded.status === 201, uploaded.status);

  answer = await fastRespond(bob, fastId, WANTED);
  check(
    "un seul exemplaire → 409 wantedUnavailable",
    answer.status === 409 && answer.body.code === "wantedUnavailable",
    `${answer.status} ${answer.body.code ?? ""}`
  );

  uploaded = await uploadSave(bob, [{ key: WANTED, quantity: 2 }]);
  answer = await fastRespond(bob, fastId, OTHER);
  check(
    "une autre carte → 400 wantedMismatch",
    uploaded.status === 201 && answer.status === 400 && answer.body.code === "wantedMismatch",
    `${answer.status} ${answer.body.code ?? ""}`
  );

  // The previous save has two copies: only the NEWEST one may count.
  uploaded = await uploadSave(bob, [{ key: WANTED, quantity: 1 }]);
  answer = await fastRespond(bob, fastId, WANTED);
  check(
    "une sauvegarde plus récente avec un seul exemplaire → 409",
    uploaded.status === 201 && answer.status === 409 && answer.body.code === "wantedUnavailable",
    `${answer.status} ${answer.body.code ?? ""}`
  );

  uploaded = await uploadSave(bob, [
    { key: WANTED, quantity: 2 },
    { key: OTHER, quantity: 1 },
  ]);
  answer = await fastRespond(bob, fastId, WANTED);
  check(
    "deux exemplaires dans la sauvegarde la plus récente → accepté d'un coup",
    uploaded.status === 201 && answer.status === 200 && answer.body.status === "accepted" && answer.body.fast === true,
    `${answer.status} · ${answer.body.status ?? answer.body.error ?? ""}`
  );

  answer = await listTrades(bob);
  row = (answer.body.incoming ?? []).find((trade) => trade.id === fastId);
  check(
    "la ligne porte l'acceptation rapide",
    answer.status === 200 && row?.status === "accepted" && row?.fast_accepted === true && row?.wanted_card_key === WANTED,
    JSON.stringify({ status: row?.status, fast: row?.fast_accepted, wanted: row?.wanted_card_key })
  );

  answer = await listTrades(alice);
  const outgoing = (answer.body.outgoing ?? []).find((trade) => trade.id === fastId);
  check(
    "l'initiateur voit aussi l'acceptation rapide",
    answer.status === 200 && outgoing?.status === "accepted" && outgoing?.fast_accepted === true,
    JSON.stringify({ status: outgoing?.status, fast: outgoing?.fast_accepted })
  );

  answer = await fastRespond(bob, fastId, WANTED);
  check("rejouer sur un échange clos → 409", answer.status === 409, answer.status);

  answer = await call("POST", "/trades/claim", { uuid: alice.uuid, auth_code: alice.code, trade_id: fastId });
  check("l'initiateur récupère la carte demandée", answer.status === 200, answer.status);
  answer = await call("POST", "/trades/claim", { uuid: bob.uuid, auth_code: bob.code, trade_id: fastId });
  check(
    "les deux récupérations closent l'échange",
    answer.status === 200 && answer.body.status === "completed",
    `${answer.status} · ${answer.body.status ?? answer.body.error ?? ""}`
  );

  // --- Repli sur le workflow classique (contre-proposition) ------------------------------
  answer = await createTrade(alice, bob, GIVEN, WANTED);
  const changeId = answer.body.trade?.id ?? "";
  check("nouvelle demande avec carte demandée", answer.status === 201 && changeId !== "", answer.status);

  answer = await call("POST", "/trades/respond", {
    uuid: bob.uuid,
    auth_code: bob.code,
    trade_id: changeId,
    action: "propose",
    card: tradeCard(RARITY, OTHER),
  });
  check(
    "contre-proposition classique → 200 proposed",
    answer.status === 200 && answer.body.status === "proposed",
    `${answer.status} · ${answer.body.status ?? answer.body.error ?? ""}`
  );

  answer = await call("POST", "/trades/accept", { uuid: alice.uuid, auth_code: alice.code, trade_id: changeId });
  check(
    "l'initiateur accepte la contre-proposition",
    answer.status === 200 && answer.body.status === "accepted",
    `${answer.status} · ${answer.body.status ?? ""}`
  );

  await call("POST", "/trades/claim", { uuid: bob.uuid, auth_code: bob.code, trade_id: changeId });
  answer = await call("POST", "/trades/claim", { uuid: alice.uuid, auth_code: alice.code, trade_id: changeId });
  check(
    "l'ancien workflow va jusqu'à completed",
    answer.status === 200 && answer.body.status === "completed",
    `${answer.status} · ${answer.body.status ?? answer.body.error ?? ""}`
  );

  // --- Demande classique sans carte demandée --------------------------------------------
  answer = await createTrade(alice, bob, GIVEN);
  const plainId = answer.body.trade?.id ?? "";
  check(
    "demande classique sans carte demandée",
    answer.status === 201 && answer.body.trade?.wanted_card_key === null,
    `${answer.status} · ${answer.body.trade?.wanted_card_key ?? "null"}`
  );

  answer = await fastRespond(bob, plainId, WANTED);
  check(
    "validation rapide sans carte demandée → 400 noWantedCard",
    answer.status === 400 && answer.body.code === "noWantedCard",
    `${answer.status} ${answer.body.code ?? ""}`
  );

  answer = await call("POST", "/trades/respond", {
    uuid: bob.uuid,
    auth_code: bob.code,
    trade_id: plainId,
    action: "deny",
  });
  check(
    "refus classique inchangé → 200 declined",
    answer.status === 200 && answer.body.status === "declined",
    `${answer.status} · ${answer.body.status ?? ""}`
  );

  // --- Sauvegarde illisible ---------------------------------------------------------------
  answer = await createTrade(alice, bob, GIVEN, OTHER);
  const brokenId = answer.body.trade?.id ?? "";
  check("troisième demande créée", answer.status === 201 && brokenId !== "", answer.status);

  uploaded = await call("POST", "/saves", {
    uuid: bob.uuid,
    auth_code: bob.code,
    save: "ceci n-est pas une sauvegarde",
  });
  answer = await fastRespond(bob, brokenId, OTHER);
  check(
    "sauvegarde illisible → 422 invalidSave",
    uploaded.status === 201 && answer.status === 422 && answer.body.code === "invalidSave",
    `${answer.status} ${answer.body.code ?? ""}`
  );

  answer = await call("POST", "/trades/missing", {
    uuid: alice.uuid,
    auth_code: alice.code,
    partner_uuid: bob.uuid,
    rarity: RARITY,
  });
  check(
    "POST /trades/missing sur une sauvegarde illisible → 422",
    answer.status === 422 && answer.body.code === "invalidSave",
    `${answer.status} ${answer.body.code ?? ""}`
  );

  answer = await call("POST", "/trades/cancel", { uuid: alice.uuid, auth_code: alice.code, trade_id: brokenId });
  check(
    "annulation de la demande classique → 200 cancelled",
    answer.status === 200 && answer.body.status === "cancelled",
    `${answer.status} · ${answer.body.status ?? answer.body.error ?? ""}`
  );

  // --- Quantités du partenaire ------------------------------------------------------------
  uploaded = await uploadSave(bob, [
    { key: WANTED, quantity: 3 },
    { key: GIVEN, quantity: 1 },
  ]);
  answer = await call("POST", "/trades/missing", {
    uuid: alice.uuid,
    auth_code: alice.code,
    partner_uuid: bob.uuid,
    rarity: RARITY,
  });
  const quantities = answer.body.quantities ?? {};
  check(
    "POST /trades/missing renvoie les quantités",
    uploaded.status === 201 &&
      answer.status === 200 &&
      answer.body.exists === true &&
      quantities[WANTED] === 3 &&
      quantities[GIVEN] === 1 &&
      (answer.body.cards ?? []).includes(WANTED),
    JSON.stringify(quantities)
  );

  answer = await call("POST", "/trades/missing", {
    uuid: alice.uuid,
    auth_code: alice.code,
    partner_uuid: carol.uuid,
    rarity: RARITY,
  });
  check(
    "partenaire sans sauvegarde → exists false, quantités vides",
    answer.status === 200 &&
      answer.body.exists === false &&
      Object.keys(answer.body.quantities ?? {}).length === 0,
    JSON.stringify({ exists: answer.body.exists, quantities: answer.body.quantities })
  );

  answer = await call("POST", "/trades/missing", {
    uuid: alice.uuid,
    auth_code: "WRONGCODE0000000",
    partner_uuid: bob.uuid,
  });
  check("POST /trades/missing avec un mauvais code → 403", answer.status === 403, answer.status);
}

const started = Date.now();
console.log(
  `Worker: ${OPTIONS.url} · run ${RUN} · préfixe "${OPTIONS.prefix}"` +
    (OPTIONS.testDb ? " · base DB_TEST" : " · base de PRODUCTION")
);

try {
  await run();
} catch (error) {
  check("scénario interrompu par une erreur réseau", false, error instanceof Error ? error.message : String(error));
}

const failed = RESULTS.filter((result) => !result.ok);
console.log();
console.log(`${RESULTS.length - failed.length}/${RESULTS.length} vérifications passées en ${Math.round((Date.now() - started) / 100) / 10} s`);
if (failed.length > 0) {
  console.log(`ÉCHECS : ${failed.map((result) => result.name).join(" | ")}`);
}
const databaseName = OPTIONS.testDb ? "minecard-db-test" : "minecard-db";
console.log(
  "Nettoyage des comptes de test :\n" +
    `  npx wrangler d1 execute ${databaseName} --file=./sql/schema/admin/clean_testuserbdd_accounts.sql --remote`
);
process.exitCode = failed.length === 0 ? 0 : 1;
