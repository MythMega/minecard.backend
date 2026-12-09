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
  // (id, rarity, initiator, responder, key, json, sparks, eyes)
  assert.equal(values[1], 6);
  assert.equal(values[6], 36);
  assert.equal(values[7], 5);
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

test("the missing-cards route authenticates the caller before reading any save", async () => {
  const result = await askMissing(missingDb({ authCode: "ZZZZZZZZZZZZZZZZ" }), {
    uuid: INITIATOR,
    auth_code: AUTH_CODE,
    partner_uuid: RESPONDER,
  });
  assert.equal(result.status, 403);
});

