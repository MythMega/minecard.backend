/**
 * Trades - regression tests of the rarity 6 opening.
 *
 * The rule: rarity 6 (Unique) is tradable from four friendship stars. The friendship XP itself
 * lives in the player's save, so each request carries the stars it used (`friendship_stars`) and
 * the worker refuses a rarity 6 trade below four. The table check was widened for existing
 * databases in `sql/schema/11-trade-rarity-6.sql`.
 *
 * No framework: `node --test`, and a D1 stand-in that records the statements (see
 * `favorites.test.js` for the same approach). The real database was checked through
 * `wrangler d1 execute --local` with the schema files.
 *
 * Run with `npm test`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";

import {
  getTradeCost,
  handleTradeRequest,
  isRarityOpenAtFriendship,
  readWantedCardKey,
  TRADE_EXPIRY_HOURS,
  TRADE_MAX_LIFETIME_DAYS,
} from "../src/tradeService.ts";

const INITIATOR = "6f9619ff-8b86-d011-b42d-00cf4fc964ff";
const RESPONDER = "7a8b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const AUTH_CODE = "ABCDEFGH12345678";

/** Body of a rarity 6 request, as the client sends it from four stars. */
function tradeBody(stars) {
  return {
    uuid: INITIATOR,
    auth_code: AUTH_CODE,
    responder_uuid: RESPONDER,
    rarity: 6,
    friendship_stars: stars,
    card: {
      key: "SERIE-A1 _ V001_classic",
      card_id: "SERIE-A1 / V001",
      style: "classic",
      set: "A1",
      rarity: 6,
      name: "Unique",
    },
  };
}

/**
 * D1 stand-in for one trade creation or one proposal.
 *
 * @param {{rarity?: number, stars?: number}} [options] - Row and request shape.
 * @returns {{db: object, inserts: Array<{sql: string, values: unknown[]}>}} The fake and its writes.
 */
function tradeDb({ rarity = 6, stars = 4 } = {}) {
  const inserts = [];
  const card = {
    key: "SERIE-A1 _ V001_classic",
    card_id: "SERIE-A1 / V001",
    style: "classic",
    set: "A1",
    rarity,
    name: "Unique",
  };
  const row = {
    id: "trade-id",
    status: "pending",
    rarity,
    initiator_uuid: INITIATOR,
    responder_uuid: RESPONDER,
    initiator_card_key: card.key,
    initiator_card_json: JSON.stringify(card),
    responder_card_key: null,
    responder_card_json: null,
    sparks_cost: getTradeCost(rarity).sparks,
    ender_eyes_cost: getTradeCost(rarity).enderEyes,
    created_at: "2026-11-24 00:00:00",
    updated_at: "2026-11-24 00:00:00",
    expires_at: "2026-11-25 00:00:00",
    initiator_claimed_at: null,
    responder_claimed_at: null,
    closed_at: null,
  };
  return {
    inserts,
    db: {
      prepare(sql) {
        const record = { sql, values: [] };
        return {
          bind(...values) {
            record.values = values;
            return {
              async first() {
                if (/SELECT auth_code FROM users/.test(sql)) return { auth_code: AUTH_CODE };
                // The responder has a published card: the route reads its pseudo (a deleted account
                // carries the reserved one and is refused before this point).
                if (/SELECT username FROM cards WHERE uuid/.test(sql)) return { username: "Répondeur" };
                if (/SELECT id FROM trades WHERE initiator_uuid/.test(sql)) return null;
                if (/SELECT \* FROM trades WHERE id/.test(sql)) return row;
                return null;
              },
              async all() {
                if (/FROM cards WHERE uuid IN/.test(sql)) {
                  return {
                    results: [
                      { uuid: INITIATOR, username: "Initiateur" },
                      { uuid: RESPONDER, username: "Répondeur" },
                    ],
                  };
                }
                return { results: [] };
              },
              async run() {
                if (/INSERT INTO trades/.test(sql)) inserts.push(record);
                return { success: true, meta: { changes: 1 } };
              },
            };
          },
        };
      },
    },
  };
}

test("rarity 6 costs five Ender Eyes and its squared Sparks", () => {
  assert.deepEqual(getTradeCost(6), { sparks: 36, enderEyes: 5 });
  // The other rarities keep the legacy rule of the worker.
  assert.deepEqual(getTradeCost(1), { sparks: 1, enderEyes: 1 });
  assert.deepEqual(getTradeCost(5), { sparks: 25, enderEyes: 5 });
});

test("rarity 6 needs four friendship stars, every other rarity does not", () => {
  assert.equal(isRarityOpenAtFriendship(6, 4), true);
  assert.equal(isRarityOpenAtFriendship(6, 5), true);
  assert.equal(isRarityOpenAtFriendship(6, 3), false);
  assert.equal(isRarityOpenAtFriendship(6, 0), false);
  // A missing or malformed star count cannot open the rarity.
  assert.equal(isRarityOpenAtFriendship(6, Number(undefined)), false);
  assert.equal(isRarityOpenAtFriendship(6, 4.5), false);
  assert.equal(isRarityOpenAtFriendship(5, 0), true);
  assert.equal(isRarityOpenAtFriendship(1, 0), true);
});

test("creating a rarity 6 trade below four stars is refused before any write", async () => {
  const { db, inserts } = tradeDb();
  const result = await handleTradeRequest(
    new Request("https://worker.test/trades", {
      method: "POST",
      body: JSON.stringify(tradeBody(3)),
    }),
    db,
    "/trades"
  );

  assert.equal(result.status, 400);
  assert.match(result.body.error, /4 étoiles/);
  assert.equal(inserts.length, 0);
});

test("creating a rarity 6 trade from four stars stores the price of the table", async () => {
  const { db, inserts } = tradeDb();
  const result = await handleTradeRequest(
    new Request("https://worker.test/trades", {
      method: "POST",
      body: JSON.stringify(tradeBody(4)),
    }),
    db,
    "/trades"
  );

  assert.equal(result.status, 201);
  assert.equal(result.body.trade.rarity, 6);
  assert.equal(inserts.length, 1);
  const values = inserts[0].values;
  // (id, rarity, initiator, responder, key, json, wanted_card, sparks, eyes)
  assert.equal(values[1], 6);
  assert.equal(values[6], null);
  assert.equal(values[7], 36);
  assert.equal(values[8], 5);
});

test("the responder side of a rarity 6 trade is gated on its own stars", async () => {
  const { db } = tradeDb();
  const body = (stars) => ({
    uuid: RESPONDER,
    auth_code: AUTH_CODE,
    trade_id: "trade-id",
    action: "propose",
    friendship_stars: stars,
    card: {
      key: "SERIE-A1 _ V002_classic",
      card_id: "SERIE-A1 / V002",
      style: "classic",
      set: "A1",
      rarity: 6,
      name: "Unique",
    },
  });

  const refused = await handleTradeRequest(
    new Request("https://worker.test/trades/respond", {
      method: "POST",
      body: JSON.stringify(body(3)),
    }),
    db,
    "/trades/respond"
  );
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /4 étoiles/);

  const accepted = await handleTradeRequest(
    new Request("https://worker.test/trades/respond", {
      method: "POST",
      body: JSON.stringify(body(4)),
    }),
    db,
    "/trades/respond"
  );
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, "proposed");
});

/**
 * Builds the text of a v1 `.save` file around one collection, exactly like `SaveFile` does.
 *
 * @param {object[]} collection - Rows of the `collection` store.
 * @returns {string} Base64 of the deflate stream.
 */
function saveBlob(collection) {
  const payload = {
    version: 1,
    exportedAt: "2026-11-29T10:00:00.000Z",
    stores: { collection, user_state: {}, redeemed_codes: [], gifts_received: [] },
  };
  return deflateSync(Buffer.from(JSON.stringify(payload))).toString("base64");
}

/**
 * D1 stand-in for the missing-cards route: one auth row and, optionally, one online save.
 *
 * @param {{save?: string|null, authCode?: string}} [options] - Stored rows.
 * @returns {object} The fake database.
 */
function missingDb({ save = null, authCode = AUTH_CODE } = {}) {
  return {
    prepare(sql) {
      return {
        bind() {
          return {
            async first() {
              if (/SELECT auth_code FROM users/.test(sql)) return { auth_code: authCode };
              if (/FROM saves WHERE uuid/.test(sql)) {
                return save === null
                  ? null
                  : { save_blob: save, created_at: "2026-11-29 10:00:00" };
              }
              return null;
            },
            async all() {
              return { results: [] };
            },
            async run() {
              return { success: true, meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };
}

/**
 * Calls the missing-cards route the way the game does.
 *
 * @param {object} db - Fake database.
 * @param {object} body - Request body.
 * @returns {Promise<{status: number, body: object}>} The route result.
 */
function askMissing(db, body) {
  return handleTradeRequest(
    new Request("https://worker.test/trades/missing", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    db,
    "/trades/missing"
  );
}

test("the missing-cards route reads the collection keys of the partner's newest save", async () => {
  const save = saveBlob([
    { key: "SERIE-A1 _ W001_classic", quantity: 2 },
    { key: "SERIE-A1 _ W002_fullart", quantity: 1 },
    // A row that no longer owns anything, a duplicate and a malformed row own nothing.
    { key: "SERIE-A1 _ W003_classic", quantity: 0 },
    { key: "SERIE-A1 _ W001_classic", quantity: 5 },
    { key: 42, quantity: 1 },
    null,
  ]);
  const result = await askMissing(missingDb({ save }), {
    uuid: INITIATOR,
    auth_code: AUTH_CODE,
    partner_uuid: RESPONDER,
    rarity: 3,
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.exists, true);
  assert.equal(result.body.saved_at, "2026-11-29 10:00:00");
  assert.deepEqual(result.body.cards, [
    "SERIE-A1 _ W001_classic",
    "SERIE-A1 _ W002_fullart",
  ]);
  // The copies of one key are summed: the fast trade only offers a duplicate.
  assert.deepEqual(result.body.quantities, {
    "SERIE-A1 _ W001_classic": 7,
    "SERIE-A1 _ W002_fullart": 1,
  });
  // The worker has no card catalogue: it returns every key and the client filters the rarity.
  assert.equal(result.body.rarity, 3);
  assert.equal(result.body.rarity_known, false);
});

test("the missing-cards route answers an empty list when the partner never uploaded a save", async () => {
  const result = await askMissing(missingDb(), {
    uuid: INITIATOR,
    auth_code: AUTH_CODE,
    partner_uuid: RESPONDER,
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, {
    exists: false,
    saved_at: null,
    cards: [],
    quantities: {},
    rarity: null,
    rarity_known: false,
  });
});

test("the missing-cards route refuses a malformed partner and an unreadable save", async () => {
  const malformed = await askMissing(missingDb(), {
    uuid: INITIATOR,
    auth_code: AUTH_CODE,
    partner_uuid: "not-a-uuid",
  });
  assert.equal(malformed.status, 400);

  const invalidRarity = await askMissing(missingDb(), {
    uuid: INITIATOR,
    auth_code: AUTH_CODE,
    partner_uuid: RESPONDER,
    rarity: 7,
  });
  assert.equal(invalidRarity.status, 400);

  const unreadable = await askMissing(missingDb({ save: "bm90IGEgZGVmbGF0ZSBzdHJlYW0=" }), {
    uuid: INITIATOR,
    auth_code: AUTH_CODE,
    partner_uuid: RESPONDER,
  });
  assert.equal(unreadable.status, 422);
  assert.equal(unreadable.body.code, "invalidSave");
});

/**
 * D1 stand-in for the fast answer: one auth row, one trade row and, optionally, one online save.
 *
 * @param {{save?: string|null, status?: string, wanted?: string|null, authCode?: string}} [options]
 *   - Stored rows and trade shape.
 * @returns {{db: object, writes: Array<{sql: string, values: unknown[]}>}} The fake and its writes.
 */
function fastDb({ save = null, status = "pending", wanted = "SERIE-A1 _ W002_classic", authCode = AUTH_CODE } = {}) {
  const writes = [];
  const initiatorCard = {
    key: "SERIE-A1 _ W001_classic",
    card_id: "SERIE-A1 / W001",
    style: "classic",
    set: "A1",
    rarity: 3,
    name: "Creeper",
  };
  const row = {
    id: "trade-id",
    status,
    rarity: 3,
    initiator_uuid: INITIATOR,
    responder_uuid: RESPONDER,
    initiator_card_key: initiatorCard.key,
    initiator_card_json: JSON.stringify(initiatorCard),
    responder_card_key: null,
    responder_card_json: null,
    wanted_card_key: wanted,
    fast_accepted_at: null,
    sparks_cost: 9,
    ender_eyes_cost: 3,
    created_at: "2026-12-01 00:00:00",
    updated_at: "2026-12-01 00:00:00",
    expires_at: "2026-12-02 00:00:00",
    initiator_claimed_at: null,
    responder_claimed_at: null,
    closed_at: null,
  };
  return {
    writes,
    db: {
      prepare(sql) {
        return {
          bind(...values) {
            return {
              async first() {
                if (/SELECT auth_code FROM users/.test(sql)) return { auth_code: authCode };
                if (/FROM saves WHERE uuid/.test(sql)) {
                  return save === null
                    ? null
                    : { save_blob: save, created_at: "2026-12-01 00:00:00" };
                }
                if (/SELECT \* FROM trades WHERE id/.test(sql)) return row;
                return null;
              },
              async all() {
                return { results: [] };
              },
              async run() {
                writes.push({ sql, values });
                return { success: true, meta: { changes: 1 } };
              },
            };
          },
        };
      },
    },
  };
}

/**
 * Body of a fast answer, as the responder's client sends it.
 *
 * @param {{key?: string, stars?: number}} [options] - Card key and friendship stars.
 * @returns {object} The JSON body.
 */
function fastBody({ key = "SERIE-A1 _ W002_classic", stars = 3 } = {}) {
  return {
    uuid: RESPONDER,
    auth_code: AUTH_CODE,
    trade_id: "trade-id",
    action: "fast",
    friendship_stars: stars,
    card: {
      key,
      card_id: "SERIE-A1 / W002",
      style: "classic",
      set: "A1",
      rarity: 3,
      name: "Skeleton",
    },
  };
}

/**
 * Calls the fast answer route the way the game does.
 *
 * @param {object} db - Fake database.
 * @param {object} body - Request body.
 * @returns {Promise<{status: number, body: object}>} The route result.
 */
function answerFast(db, body) {
  return handleTradeRequest(
    new Request("https://worker.test/trades/respond", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    db,
    "/trades/respond"
  );
}

test("the wanted key stays opaque but is bounded", () => {
  assert.equal(readWantedCardKey("  SERIE-A1 _ W002_classic  "), "SERIE-A1 _ W002_classic");
  assert.equal(readWantedCardKey(""), null);
  assert.equal(readWantedCardKey("   "), null);
  assert.equal(readWantedCardKey(42), null);
  assert.equal(readWantedCardKey("x".repeat(121)), null);
  assert.equal(readWantedCardKey("SERIE\u0000A1"), null);
});

test("a fast answer accepts the trade at once when the save holds the card twice", async () => {
  const { db, writes } = fastDb({
    save: saveBlob([{ key: "SERIE-A1 _ W002_classic", quantity: 2 }]),
  });
  const result = await answerFast(db, fastBody());

  assert.equal(result.status, 200);
  assert.equal(result.body.status, "accepted");
  assert.equal(result.body.fast, true);
  const update = writes.find((write) => /SET status = 'accepted'/.test(write.sql));
  assert.ok(update, "the trade must be accepted in one statement");
  assert.match(update.sql, /fast_accepted_at = datetime\('now'\)/);
  assert.equal(update.values[0], "SERIE-A1 _ W002_classic");
});

test("a fast answer is refused when the save holds a single copy", async () => {
  const { db, writes } = fastDb({
    save: saveBlob([{ key: "SERIE-A1 _ W002_classic", quantity: 1 }]),
  });
  const result = await answerFast(db, fastBody());
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "wantedUnavailable");
  assert.equal(writes.length, 0);
});

test("a fast answer is refused without an online save, or with an unreadable one", async () => {
  const noSave = await answerFast(fastDb().db, fastBody());
  assert.equal(noSave.status, 409);
  assert.equal(noSave.body.code, "wantedUnavailable");

  const unreadable = await answerFast(
    fastDb({ save: "bm90IGEgZGVmbGF0ZSBzdHJlYW0=" }).db,
    fastBody()
  );
  assert.equal(unreadable.status, 422);
  assert.equal(unreadable.body.code, "invalidSave");
});

test("a fast answer only accepts the card the initiator asked for", async () => {
  const { db } = fastDb({
    save: saveBlob([{ key: "SERIE-A1 _ W003_classic", quantity: 4 }]),
  });
  const result = await answerFast(db, fastBody({ key: "SERIE-A1 _ W003_classic" }));
  assert.equal(result.status, 400);
  assert.equal(result.body.code, "wantedMismatch");
});

test("a fast answer needs a request that named a card", async () => {
  const { db } = fastDb({
    wanted: null,
    save: saveBlob([{ key: "SERIE-A1 _ W002_classic", quantity: 2 }]),
  });
  const result = await answerFast(db, fastBody());
  assert.equal(result.status, 400);
  assert.equal(result.body.code, "noWantedCard");
});

test("a fast answer on a closed trade changes nothing", async () => {
  const { db, writes } = fastDb({
    status: "declined",
    save: saveBlob([{ key: "SERIE-A1 _ W002_classic", quantity: 2 }]),
  });
  const result = await answerFast(db, fastBody());
  assert.equal(result.status, 409);
  assert.equal(writes.length, 0);
});

test("the missing-cards route authenticates the caller before reading any save", async () => {
  const result = await askMissing(missingDb({ authCode: "ZZZZZZZZZZZZZZZZ" }), {
    uuid: INITIATOR,
    auth_code: AUTH_CODE,
    partner_uuid: RESPONDER,
  });
  assert.equal(result.status, 403);
});

/** SQL expression of the sliding deadline shared by every interaction. */
const NEXT_EXPIRY = `min(datetime('now', '+${TRADE_EXPIRY_HOURS} hours'), datetime(created_at, '+${TRADE_MAX_LIFETIME_DAYS} days'))`;

/**
 * D1 stand-in that records every write and serves one configurable trade row.
 *
 * @param {{status?: string, initiatorClaimed?: string|null,
 *   responderClaimed?: string|null}} [options] - Stored trade shape.
 * @returns {{db: object, writes: Array<{sql: string, values: unknown[]}>}} The fake and its writes.
 */
function expiryDb({
  status = "pending",
  initiatorClaimed = null,
  responderClaimed = null,
} = {}) {
  const writes = [];
  const initiatorCard = {
    key: "SERIE-A1 _ W001_classic",
    card_id: "SERIE-A1 / W001",
    style: "classic",
    set: "A1",
    rarity: 3,
    name: "Creeper",
  };
  const responderCard = {
    key: "SERIE-A1 _ W002_classic",
    card_id: "SERIE-A1 / W002",
    style: "classic",
    set: "A1",
    rarity: 3,
    name: "Skeleton",
  };
  const hasProposal = status !== "pending";
  const row = {
    id: "trade-id",
    status,
    rarity: 3,
    initiator_uuid: INITIATOR,
    responder_uuid: RESPONDER,
    initiator_card_key: initiatorCard.key,
    initiator_card_json: JSON.stringify(initiatorCard),
    responder_card_key: hasProposal ? responderCard.key : null,
    responder_card_json: hasProposal ? JSON.stringify(responderCard) : null,
    wanted_card_key: null,
    fast_accepted_at: null,
    sparks_cost: 9,
    ender_eyes_cost: 3,
    created_at: "2026-12-01 00:00:00",
    updated_at: "2026-12-01 00:00:00",
    expires_at: "2026-12-02 00:00:00",
    initiator_claimed_at: initiatorClaimed,
    responder_claimed_at: responderClaimed,
    closed_at: null,
  };
  const db = {
    prepare(sql) {
      return {
        // The sweep runs a statement without any bound value.
        async run() {
          writes.push({ sql, values: [] });
          return { success: true, meta: { changes: 1 } };
        },
        bind(...values) {
          return {
            async first() {
              if (/SELECT auth_code FROM users/.test(sql)) return { auth_code: AUTH_CODE };
              if (/SELECT username FROM cards WHERE uuid/.test(sql)) return { username: "Répondeur" };
              if (/SELECT \* FROM trades WHERE id/.test(sql)) return row;
              return null;
            },
            async all() {
              if (/FROM cards WHERE uuid IN/.test(sql)) {
                return {
                  results: [
                    { uuid: INITIATOR, username: "Initiateur" },
                    { uuid: RESPONDER, username: "Répondeur" },
                  ],
                };
              }
              return { results: [] };
            },
            async run() {
              writes.push({ sql, values });
              return { success: true, meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };
  return { db, writes };
}

/**
 * Calls one trade route with a JSON body.
 *
 * @param {object} db - Fake database.
 * @param {string} path - Route path.
 * @param {object} body - JSON body.
 * @returns {Promise<{status: number, body: object}>} The route result.
 */
function callTrade(db, path, body) {
  return handleTradeRequest(
    new Request(`https://worker.test${path}`, { method: "POST", body: JSON.stringify(body) }),
    db,
    path
  );
}

/**
 * Calls `GET /trades` as the initiator.
 *
 * @param {object} db - Fake database.
 * @returns {Promise<{status: number, body: object}>} The route result.
 */
function listAsInitiator(db) {
  return handleTradeRequest(
    new Request(
      `https://worker.test/trades?uuid=${INITIATOR}&auth_code=${AUTH_CODE}`,
      { method: "GET" }
    ),
    db,
    "/trades"
  );
}

test("the sliding deadline is 24 h and never passes five days after creation", () => {
  assert.equal(TRADE_EXPIRY_HOURS, 24);
  assert.equal(TRADE_MAX_LIFETIME_DAYS, 5);
});

test("a counter-proposal pushes the deadline 24 h ahead, capped at five days", async () => {
  const { db, writes } = expiryDb({ status: "pending" });
  const result = await callTrade(db, "/trades/respond", {
    uuid: RESPONDER,
    auth_code: AUTH_CODE,
    trade_id: "trade-id",
    action: "propose",
    friendship_stars: 3,
    card: {
      key: "SERIE-A1 _ W002_classic",
      card_id: "SERIE-A1 / W002",
      style: "classic",
      set: "A1",
      rarity: 3,
      name: "Skeleton",
    },
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.status, "proposed");
  const update = writes.find((write) => /SET status = 'proposed'/.test(write.sql));
  assert.ok(update, "the proposal must be written");
  assert.ok(update.sql.includes(`expires_at = ${NEXT_EXPIRY}`), update.sql);
});

test("accepting a proposal pushes the deadline 24 h ahead, capped at five days", async () => {
  const { db, writes } = expiryDb({ status: "proposed" });
  const result = await callTrade(db, "/trades/accept", {
    uuid: INITIATOR,
    auth_code: AUTH_CODE,
    trade_id: "trade-id",
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.status, "accepted");
  const update = writes.find((write) => /SET status = 'accepted'/.test(write.sql));
  assert.ok(update, "the acceptance must be written");
  assert.ok(update.sql.includes(`expires_at = ${NEXT_EXPIRY}`), update.sql);
});

test("a fast answer pushes the deadline 24 h ahead, capped at five days", async () => {
  const { db, writes } = fastDb({
    save: saveBlob([{ key: "SERIE-A1 _ W002_classic", quantity: 2 }]),
  });
  const result = await answerFast(db, fastBody());

  assert.equal(result.status, 200);
  const update = writes.find((write) => /SET status = 'accepted'/.test(write.sql));
  assert.ok(update, "the fast acceptance must be written");
  assert.ok(update.sql.includes(`expires_at = ${NEXT_EXPIRY}`), update.sql);
});

test("withdrawing a proposal pushes the deadline 24 h ahead, capped at five days", async () => {
  const { db, writes } = expiryDb({ status: "proposed" });
  const result = await callTrade(db, "/trades/cancel", {
    uuid: RESPONDER,
    auth_code: AUTH_CODE,
    trade_id: "trade-id",
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.status, "pending");
  const update = writes.find((write) => /SET status = 'pending'/.test(write.sql));
  assert.ok(update, "the withdrawal must be written");
  assert.ok(update.sql.includes(`expires_at = ${NEXT_EXPIRY}`), update.sql);
});

test("the list expires overdue trades, unclaimed accepted trades included", async () => {
  const { db, writes } = expiryDb({ status: "accepted" });
  const result = await listAsInitiator(db);

  assert.equal(result.status, 200);
  const sweep = writes.find((write) => /SET status = 'expired'/.test(write.sql));
  assert.ok(sweep, "the sweep must run before the lists are read");
  assert.match(sweep.sql, /status IN \('pending', 'proposed'\)/);
  assert.match(sweep.sql, /status = 'accepted'/);
  assert.match(sweep.sql, /initiator_claimed_at IS NULL/);
  assert.match(sweep.sql, /responder_claimed_at IS NULL/);
  assert.match(sweep.sql, /expires_at <= datetime\('now'\)/);
});

