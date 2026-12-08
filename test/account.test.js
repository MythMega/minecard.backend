/**
 * Account deletion - regression tests of `POST /account/delete`.
 *
 * The route erases the online data of ONE authenticated account. Everything that belongs to
 * another player must stay untouched: their card, their saves, their received likes, their
 * follow list (which lives in the browser anyway) and the identifiers their history names.
 * What the deleted account shared with others (trades, likes sent/received) is moved to the
 * tombstone `deleted_user`, which is why the batch is checked statement by statement here.
 *
 * No framework: `node --test` and a D1 stand-in that records what the service prepares (see
 * `favorites.test.js` for the same approach). The real database was checked by hand through
 * `wrangler dev` and `wrangler d1 execute --local`.
 *
 * Run with `npm test`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  DELETED_USER_UUID,
  DELETED_USERNAME,
  handleAccountRequest,
  isDeletedUsername,
} from "../src/accountService.ts";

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
 * @param {{authCode?: string, tombstone?: boolean, cancelled?: number}} [options] - Rows and the
 *   number of trades the cancellation statement reports.
 * @returns {{db: object, batches: Array<Array<{sql: string, values: unknown[]}>>}} The fake and
 *   every batch it received.
 */
function accountDb({ authCode = AUTH_CODE, tombstone = true, cancelled = 0 } = {}) {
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
                if (/SELECT uuid FROM users WHERE uuid = \?/.test(sql)) {
                  return tombstone ? { uuid: DELETED_USER_UUID } : null;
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
  assert.equal(DELETED_USER_UUID, "00000000-0000-4000-8000-000000000000");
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

test("the tombstone account can never delete itself", async () => {
  const { db, batches } = accountDb();
  const result = await handleAccountRequest(
    deleteRequest({ uuid: DELETED_USER_UUID, auth_code: AUTH_CODE }),
    db,
    "/account/delete"
  );
  assert.equal(result.status, 403);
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

test("a missing tombstone asks for the admin script instead of half deleting", async () => {
  const { db, batches } = accountDb({ tombstone: false });
  const result = await handleAccountRequest(
    deleteRequest({ uuid: OWNER, auth_code: AUTH_CODE }),
    db,
    "/account/delete"
  );
  assert.equal(result.status, 503);
  assert.match(result.body.error, /create_deleted_user\.sql/);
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
  assert.deepEqual(result.body, {
    deleted: true,
    cancelled_trades: 2,
    reassigned_to: DELETED_USER_UUID,
  });
  assert.equal(batches.length, 1);
  // 19 since `booster_picks`, the public `yearlyrecap_user` shares and the `userreport` rows joined
  // the erased tables.
  assert.equal(batches[0].length, 19);
});

test("the batch keeps the history of other players and erases only this account", async () => {
  const { db, batches } = accountDb();
  await handleAccountRequest(
    deleteRequest({ uuid: OWNER, auth_code: AUTH_CODE }),
    db,
    "/account/delete"
  );
  const statements = batches[0];

  // 1. Open trades are closed first, so the counterpart's next refresh refunds its escrow.
  const cancel = findStatement(statements, /^UPDATE trades\s+SET status = 'cancelled'/);
  assert.deepEqual(cancel.values, [OWNER, OWNER]);
  assert.match(cancel.sql, /status IN \('pending', 'proposed', 'accepted'\)/);

  // 2. A trade between two deleted accounts cannot point at the tombstone twice.
  const selfTrades = findStatement(statements, /^DELETE FROM trades/);
  assert.deepEqual(selfTrades.values, [OWNER, DELETED_USER_UUID, DELETED_USER_UUID, OWNER]);

  // 3. The remaining history keeps a counterpart instead of a deleted UUID.
  const initiator = findStatement(statements, /UPDATE trades SET initiator_uuid = \?/);
  assert.deepEqual(initiator.values, [DELETED_USER_UUID, OWNER]);
  const responder = findStatement(statements, /UPDATE trades SET responder_uuid = \?/);
  assert.deepEqual(responder.values, [DELETED_USER_UUID, OWNER]);

  // 4. A like that would become a self-like of the tombstone disappears.
  const selfLikes = findStatement(statements, /^DELETE FROM like_daily_target\s+WHERE \(liker_uuid/);
  assert.deepEqual(selfLikes.values, [OWNER, DELETED_USER_UUID, DELETED_USER_UUID, OWNER]);

  // 5. Every other like row is moved, both directions, and the leftovers are removed.
  const liker = findStatement(statements, /UPDATE OR IGNORE like_daily_target SET liker_uuid/);
  assert.deepEqual(liker.values, [DELETED_USER_UUID, OWNER]);
  const target = findStatement(statements, /UPDATE OR IGNORE like_daily_target SET target_uuid/);
  assert.deepEqual(target.values, [DELETED_USER_UUID, OWNER]);
  const leftovers = findStatement(
    statements,
    /^DELETE FROM like_daily_target WHERE liker_uuid = \? OR target_uuid = \?/
  );
  assert.deepEqual(leftovers.values, [OWNER, OWNER]);

  // 6. The received-like counter is merged into the tombstone, never dropped.
  const merge = findStatement(statements, /INSERT INTO likes \(uuid, like_count/);
  assert.deepEqual(merge.values, [DELETED_USER_UUID, OWNER]);
  assert.match(merge.sql, /ON CONFLICT\(uuid\) DO UPDATE/);
  assert.match(merge.sql, /likes\.like_count \+ excluded\.like_count/);
  const ownLikes = findStatement(statements, /^DELETE FROM likes WHERE uuid = \?/);
  assert.deepEqual(ownLikes.values, [OWNER]);

  // 7. Every row that belongs to this account alone is deleted, and the account with them.
  for (const table of ["cards", "favorite", "wishlist", "saves", "yearlyrecap_user", "users"]) {
    const statement = findStatement(
      statements,
      new RegExp(`^DELETE FROM ${table} WHERE uuid = \\?$`)
    );
    assert.deepEqual(statement.values, [OWNER], `${table} must only delete this account`);
  }
});
