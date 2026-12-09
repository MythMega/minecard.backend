/**
 * Account deletion - regression tests of `POST /account/delete`.
 *
 * The route erases the ONLINE IDENTITY of one authenticated account and keeps the account: the
 * trainer card is emptied and renamed `deleted_user`, the rows that belong to the card alone are
 * deleted, and everything the player shared with others (likes, trades, booster openings, picks)
 * stays on its own UUID so the same account can come back by publishing a card again.
 *
 * No framework: `node --test` and a D1 stand-in that records what the service prepares (see
 * `favorites.test.js` for the same approach). The real database was checked by hand through
 * `wrangler dev` and `wrangler d1 execute --local`.
 *
 * Run with `npm test`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { DELETED_USERNAME, handleAccountRequest, isDeletedUsername } from "../src/accountService.ts";

const OWNER = "6f9619ff-8b86-4d11-b42d-00cf4fc964ff";
const AUTH_CODE = "ABCDEFGH12345678";

/**
 * Builds a `Request` for the deletion route.
 *
 * @param {unknown} body - Body to send, serialized unless it is a string.
 * @param {string} [method] - HTTP method.
 * @returns {Request} The request.
 */
function deleteRequest(body, method = "POST") {
  return new Request("https://worker.test/account/delete", {
    method,
    headers: { "Content-Type": "application/json" },
    body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

/**
 * D1 stand-in for one deletion.
 *
 * @param {{authCode?: string, cancelled?: number}} [options] - Stored code and the number of trades
 *   the cancellation statement reports.
 * @returns {{db: object, batches: Array<Array<{sql: string, values: unknown[]}>>}} The fake and
 *   every batch it received.
 */
function accountDb({ authCode = AUTH_CODE, cancelled = 0 } = {}) {
  const batches = [];
  return {
    batches,
    db: {
      prepare(sql) {
        return {
          bind(...values) {
            return {
              sql,
              values,
              async first() {
                if (/SELECT auth_code FROM users/.test(sql)) {
                  return values[0] === OWNER ? { auth_code: authCode } : null;
                }
                return null;
              },
              async run() {
                return { success: true, meta: { changes: 1 } };
              },
            };
          },
        };
      },
      async batch(statements) {
        batches.push(statements);
        return statements.map((_, index) => ({
          success: true,
          meta: { changes: index === 0 ? cancelled : 1 },
        }));
      },
    },
  };
}

/** @param {{sql: string, values: unknown[]}[]} statements - One received batch. */
function findStatement(statements, pattern) {
  const found = statements.filter((statement) => pattern.test(statement.sql));
  assert.equal(found.length, 1, `expected exactly one statement matching ${pattern}`);
  return found[0];
}

test("the reserved pseudo is refused, even inside another name", () => {
  assert.equal(DELETED_USERNAME, "deleted_user");
  assert.equal(isDeletedUsername("deleted_user"), true);
  assert.equal(isDeletedUsername("Deleted_User_Fan"), true);
  assert.equal(isDeletedUsername("Steve"), false);
  assert.equal(isDeletedUsername(null), false);
});

test("another route is left to the caller", async () => {
  const { db } = accountDb();
  assert.equal(await handleAccountRequest(deleteRequest({}), db, "/cards"), null);
});

test("only POST is accepted", async () => {
  const { db } = accountDb();
  const result = await handleAccountRequest(deleteRequest(null, "GET"), db, "/account/delete");
  assert.equal(result.status, 405);
});

test("a malformed body is refused before touching the database", async () => {
  const { db, batches } = accountDb();
  const result = await handleAccountRequest(deleteRequest("{"), db, "/account/delete");
  assert.equal(result.status, 400);
  assert.equal(batches.length, 0);
});

test("a malformed UUID or secret code is refused", async () => {
  const { db, batches } = accountDb();
  for (const body of [
    { uuid: "not-a-uuid", auth_code: AUTH_CODE },
    { uuid: OWNER, auth_code: "short" },
    {},
  ]) {
    const result = await handleAccountRequest(deleteRequest(body), db, "/account/delete");
    assert.equal(result.status, 400);
  }
  assert.equal(batches.length, 0);
});

test("a wrong secret code deletes nothing", async () => {
  const { db, batches } = accountDb({ authCode: "ZZZZZZZZZZZZZZZZ" });
  const result = await handleAccountRequest(
    deleteRequest({ uuid: OWNER, auth_code: AUTH_CODE }),
    db,
    "/account/delete"
  );
  assert.equal(result.status, 403);
  assert.equal(batches.length, 0);
});

test("a valid deletion runs one batch and reports the cancelled trades", async () => {
  const { db, batches } = accountDb({ cancelled: 2 });
  const result = await handleAccountRequest(
    deleteRequest({ uuid: OWNER.toUpperCase(), auth_code: AUTH_CODE.toLowerCase() }),
    db,
    "/account/delete"
  );

  assert.equal(result.status, 200);
  // No `reassigned_to`: nothing leaves this UUID any more.
  assert.deepEqual(result.body, { cancelled_trades: 2 });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 7);
});

test("the card is emptied in place and renamed, never deleted", async () => {
  const { db, batches } = accountDb();
  await handleAccountRequest(
    deleteRequest({ uuid: OWNER, auth_code: AUTH_CODE }),
    db,
    "/account/delete"
  );
  const statements = batches[0];

  // An UPSERT, not an UPDATE: an account that never published a card gets the anonymous one too.
  const card = findStatement(statements, /^INSERT INTO cards/);
  assert.deepEqual(card.values, [OWNER, DELETED_USERNAME]);
  assert.match(card.sql, /ON CONFLICT\(uuid\) DO UPDATE/);
  assert.match(card.sql, /card_rarity/, "the rarity falls back to the schema default");
  assert.doesNotMatch(card.sql, /date_first_card = excluded/, "the first-card date is kept");
  assert.doesNotMatch(
    statements.map((statement) => statement.sql).join("\n"),
    /DELETE FROM cards/,
    "the row must survive for the trade history to name its counterpart"
  );
});

test("open trades are cancelled but their rows stay on the account", async () => {
  const { db, batches } = accountDb();
  await handleAccountRequest(
    deleteRequest({ uuid: OWNER, auth_code: AUTH_CODE }),
    db,
    "/account/delete"
  );
  const statements = batches[0];

  const cancel = findStatement(statements, /^UPDATE trades\s+SET status = 'cancelled'/);
  assert.deepEqual(cancel.values, [OWNER, OWNER]);
  assert.match(cancel.sql, /status IN \('pending', 'proposed', 'accepted'\)/);

  const sql = statements.map((statement) => statement.sql).join("\n");
  for (const pattern of [
    /DELETE FROM trades/,
    /UPDATE trades SET initiator_uuid = \?/,
    /UPDATE trades SET responder_uuid = \?/,
  ]) {
    assert.doesNotMatch(sql, pattern, "the history of the account is kept on its own UUID");
  }
});

test("the received likes and the daily likes are kept", async () => {
  const { db, batches } = accountDb();
  await handleAccountRequest(
    deleteRequest({ uuid: OWNER, auth_code: AUTH_CODE }),
    db,
    "/account/delete"
  );
  const sql = batches[0].map((statement) => statement.sql).join("\n");

  assert.doesNotMatch(sql, /DELETE FROM likes/);
  assert.doesNotMatch(sql, /DELETE FROM like_daily_target/);
  assert.doesNotMatch(sql, /INSERT INTO likes/);
});

test("the booster openings and picks are kept, because the account can come back", async () => {
  const { db, batches } = accountDb();
  await handleAccountRequest(
    deleteRequest({ uuid: OWNER, auth_code: AUTH_CODE }),
    db,
    "/account/delete"
  );
  const sql = batches[0].map((statement) => statement.sql).join("\n");

  assert.doesNotMatch(sql, /DELETE FROM booster_openings/);
  assert.doesNotMatch(sql, /DELETE FROM booster_picks/);
});

test("what the card alone displayed leaves, and the account row stays", async () => {
  const { db, batches } = accountDb();
  await handleAccountRequest(
    deleteRequest({ uuid: OWNER, auth_code: AUTH_CODE }),
    db,
    "/account/delete"
  );
  const statements = batches[0];

  for (const table of ["favorite", "wishlist", "saves", "yearlyrecap_user", "userreport"]) {
    const statement = findStatement(
      statements,
      new RegExp(`^DELETE FROM ${table} WHERE uuid = \\?$`)
    );
    assert.deepEqual(statement.values, [OWNER], `${table} must only delete this account`);
  }

  assert.doesNotMatch(
    statements.map((statement) => statement.sql).join("\n"),
    /^DELETE FROM users/m,
    "the account row is what makes the comeback possible"
  );
});
