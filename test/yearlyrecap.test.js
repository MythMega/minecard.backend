/**
 * Shared personal yearly recaps - regression tests of `/yearlyrecap/user` and
 * `/yearlyrecap/share`.
 *
 * The routes are public in read and private in write:
 *   - `GET /yearlyrecap/user` lists the years or returns one stored document without any account;
 *   - `POST /yearlyrecap/share` requires the `uuid` + `auth_code` pair, caps the document at
 *     64 000 bytes and upserts one row per `(year, uuid)`.
 *
 * The tests drive the real recap route handler with a small D1 stand-in. They cover the two cases that
 * change data - the FIRST share of a year (create) and a later one (update) - plus authentication,
 * size limit, CORS and malformed input. No network and no real database are involved.
 *
 * Run with `npm test`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { handleYearlyRecapRequest } from "../src/yearlyRecapService.ts";

const OWNER = "6f9619ff-8b86-4d11-b42d-00cf4fc964ff";
const OTHER = "211d06bb-6cb7-492a-9d55-10a3d58d2885";
const AUTH_CODE = "AUTH123456789012";
const OTHER_AUTH = "OTHER12345678901";

/**
 * D1 stand-in holding the two tables these routes use.
 *
 * Only the statements the recap service prepares are interpreted; anything else answers an empty
 * result so an accidental query is visible without crashing the whole suite.
 *
 * @returns {{db: object, users: Map<string, string>, recaps: Map<string, object>}} The fake and its
 *   inspectable rows.
 */
function recapDb() {
  const users = new Map();
  const recaps = new Map();
  const keyOf = (year, uuid) => `${year}:${uuid}`;

  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async first() {
              if (/SELECT auth_code FROM users WHERE uuid = \?/.test(sql)) {
                const uuid = values[0];
                return users.has(uuid) ? { auth_code: users.get(uuid) } : null;
              }
              if (/SELECT year, uuid, generated_at, payload FROM yearlyrecap_user/.test(sql)) {
                const row = recaps.get(keyOf(values[0], values[1]));
                return row ? { ...row } : null;
              }
              if (/SELECT year FROM yearlyrecap_user WHERE uuid = \?/.test(sql)) {
                const uuid = values[0];
                const years = [...recaps.values()]
                  .filter((row) => row.uuid === uuid)
                  .map((row) => ({ year: row.year }))
                  .sort((left, right) => left.year - right.year);
                return { results: years };
              }
              return null;
            },
            async all() {
              if (/SELECT year FROM yearlyrecap_user WHERE uuid = \?/.test(sql)) {
                const uuid = values[0];
                return {
                  results: [...recaps.values()]
                    .filter((row) => row.uuid === uuid)
                    .map((row) => ({ year: row.year }))
                    .sort((left, right) => left.year - right.year),
                };
              }
              return { results: [] };
            },
            async run() {
              if (/INSERT INTO users \(uuid, auth_code\)/.test(sql)) {
                const [uuid, authCode] = values;
                if (!users.has(uuid)) users.set(uuid, authCode);
                return { success: true, meta: { changes: 1 } };
              }
              if (/INSERT INTO yearlyrecap_user/.test(sql)) {
                const [year, uuid, generatedAt, payload] = values;
                recaps.set(keyOf(year, uuid), {
                  year,
                  uuid,
                  generated_at: generatedAt,
                  payload,
                });
                return { success: true, meta: { changes: 1 } };
              }
              return { success: true, meta: { changes: 0 } };
            },
          };
        },
      };
    },
  };

  return { db, users, recaps };
}

/**
 * Calls the worker with one request.
 *
 * @param {object} db - D1 stand-in.
 * @param {string} path - Path and query string, beginning with `/`.
 * @param {object} [options] - Method and body.
 * @returns {Promise<{status: number, headers: Headers, body: object}>} The decoded answer.
 */
async function call(db, path, { method = "GET", body = null } = {}) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body === null ? undefined : { "Content-Type": "application/json" },
    body: body === null || method === "GET" ? undefined : JSON.stringify(body),
  });
  const response = await handleYearlyRecapRequest(
    request,
    { db, adminKey: undefined },
    new URL(request.url).pathname
  );
  assert.ok(response, `expected a yearly recap answer for ${path}`);
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, headers: response.headers, body: payload };
}

/**
 * Builds one valid share body.
 *
 * @param {object} [overrides] - Fields to replace.
 * @returns {object} The body.
 */
function shareBody(overrides = {}) {
  return {
    uuid: OWNER,
    auth_code: AUTH_CODE,
    year: 2026,
    stats: {
      version: 1,
      year: 2026,
      profile: { name: "Steve", level: 12 },
      counters: { boosters: 42, crafts: 7 },
      friends: [{ uuid: OTHER, name: "Alex", xp: 320 }],
      stars: 3,
    },
    ...overrides,
  };
}

/**
 * Seeds a row directly, as a previous successful share would have.
 *
 * @param {Map<string, object>} recaps - Row store of the fake.
 * @param {number} year - Recap year.
 * @param {string} [uuid] - Owner.
 * @param {object} [stats] - Stored statistics.
 * @returns {void}
 */
function seedRecap(recaps, year, uuid = OWNER, stats = { title: "2026" }) {
  recaps.set(`${year}:${uuid}`, {
    year,
    uuid,
    generated_at: "2026-12-06T10:00:00.000Z",
    payload: JSON.stringify({ ...stats, year, generatedAt: "2026-12-06T10:00:00.000Z" }),
  });
}

test("the public read and write carry the CORS headers the page needs", async () => {
  const { db } = recapDb();
  const read = await call(db, `/yearlyrecap/user?uuid=${OWNER}`);
  assert.equal(read.headers.get("Access-Control-Allow-Origin"), "*");
  assert.match(read.headers.get("Access-Control-Allow-Headers"), /X-Minecard-Env/);
  assert.match(read.headers.get("Access-Control-Allow-Methods"), /POST/);
});

test("the public read lists the shared years and serves one without authentication", async () => {
  const { db, recaps } = recapDb();
  seedRecap(recaps, 2026, OWNER, { title: "first" });
  seedRecap(recaps, 2027, OWNER, { title: "second" });
  seedRecap(recaps, 2026, OTHER, { title: "other" });

  const listed = await call(db, `/yearlyrecap/user?uuid=${OWNER.toUpperCase()}`);
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get("Access-Control-Allow-Origin"), "*");
  assert.deepEqual(listed.body, { uuid: OWNER, years: [2026, 2027] });

  // `yeah` is the parameter the Share button actually writes into the copied URL.
  const one = await call(db, `/yearlyrecap/user?uuid=${OWNER}&yeah=2027`);
  assert.equal(one.status, 200);
  assert.equal(one.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(one.body.year, 2027);
  assert.equal(one.body.uuid, OWNER);
  assert.equal(one.body.generatedAt, "2026-12-06T10:00:00.000Z");
  assert.deepEqual(one.body.stats, {
    title: "second",
    year: 2027,
    generatedAt: "2026-12-06T10:00:00.000Z",
  });

  // `year` stays accepted for links written by hand or by another client.
  const alias = await call(db, `/yearlyrecap/user?uuid=${OWNER}&year=2027`);
  assert.equal(alias.status, 200);
  assert.equal(alias.body.year, 2027);

  const missing = await call(db, `/yearlyrecap/user?uuid=${OWNER}&year=2028`);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("Access-Control-Allow-Origin"), "*");
});

test("the public read refuses a malformed UUID, year and method", async () => {
  const { db } = recapDb();
  assert.equal((await call(db, "/yearlyrecap/user")).status, 400);
  assert.equal((await call(db, "/yearlyrecap/user?uuid=not-a-uuid")).status, 400);
  assert.equal((await call(db, `/yearlyrecap/user?uuid=${OWNER}&year=1999`)).status, 400);
  assert.equal((await call(db, `/yearlyrecap/user?uuid=${OWNER}`, { method: "POST", body: {} })).status, 405);
});

test("the first share of a year creates exactly one row", async () => {
  const { db, users, recaps } = recapDb();
  users.set(OWNER, AUTH_CODE);

  const result = await call(db, "/yearlyrecap/share", { method: "POST", body: shareBody() });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.ok, true);
  assert.equal(result.body.year, 2026);
  assert.equal(result.body.uuid, OWNER);
  assert.match(result.body.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), "*");

  assert.equal(recaps.size, 1);
  const row = recaps.get(`2026:${OWNER}`);
  assert.equal(row.year, 2026);
  assert.equal(row.uuid, OWNER);
  const stored = JSON.parse(row.payload);
  assert.equal(stored.version, 1);
  assert.equal(stored.year, 2026);
  assert.equal(stored.profile.name, "Steve");
  assert.deepEqual(stored.counters, { boosters: 42, crafts: 7 });
  assert.equal(stored.generatedAt, row.generated_at);
});

test("a second share of the same year updates the row instead of accumulating one", async () => {
  const { db, users, recaps } = recapDb();
  users.set(OWNER, AUTH_CODE);

  const first = await call(db, "/yearlyrecap/share", { method: "POST", body: shareBody() });
  assert.equal(first.status, 200);
  const firstGeneratedAt = first.body.generatedAt;

  const second = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody({
      stats: {
        version: 99,
        year: 1999,
        profile: { name: "Alex" },
        counters: { boosters: 43 },
      },
    }),
  });
  assert.equal(second.status, 200);
  assert.equal(recaps.size, 1, "the same (year, uuid) must stay one row");

  const stored = JSON.parse(recaps.get(`2026:${OWNER}`).payload);
  assert.equal(stored.profile.name, "Alex");
  assert.deepEqual(stored.counters, { boosters: 43 });
  // The envelope is server-owned, even when the body tries to replace it.
  assert.equal(stored.version, 1);
  assert.equal(stored.year, 2026);
  assert.equal(typeof second.body.generatedAt, "string");
  assert.ok(second.body.generatedAt >= firstGeneratedAt);

  const third = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody({ year: 2027 }),
  });
  assert.equal(third.status, 200);
  assert.equal(recaps.size, 2, "another year is another share");
});

test("the write refuses a wrong code, a malformed pair and an unknown stats shape", async () => {
  const { db, users, recaps } = recapDb();
  users.set(OWNER, AUTH_CODE);

  const wrong = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody({ auth_code: "ZZZZZZZZZZZZZZZZ" }),
  });
  assert.equal(wrong.status, 403);
  assert.equal(recaps.size, 0);

  for (const body of [
    shareBody({ uuid: "not-a-uuid" }),
    shareBody({ auth_code: "short" }),
    shareBody({ year: 1999 }),
    shareBody({ stats: null }),
    shareBody({ stats: [] }),
  ]) {
    const refused = await call(db, "/yearlyrecap/share", { method: "POST", body });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
  }
  assert.equal(recaps.size, 0);
});

test("a brand new account claims its code on its first share", async () => {
  const { db, users, recaps } = recapDb();
  const result = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody({ uuid: OTHER, auth_code: OTHER_AUTH }),
  });

  assert.equal(result.status, 200);
  assert.equal(users.get(OTHER), OTHER_AUTH);
  assert.equal(recaps.has(`2026:${OTHER}`), true);
});

test("a document above 64 000 bytes is refused after authentication", async () => {
  const { db, users, recaps } = recapDb();
  users.set(OWNER, AUTH_CODE);

  const result = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody({ stats: { title: "x".repeat(65000) } }),
  });

  assert.equal(result.status, 413);
  assert.equal(recaps.size, 0);
});

test("an oversized document from a wrong code is still refused as unauthenticated", async () => {
  const { db, users, recaps } = recapDb();
  users.set(OWNER, AUTH_CODE);

  const result = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody({
      auth_code: "ZZZZZZZZZZZZZZZZ",
      stats: { title: "x".repeat(65000) },
    }),
  });

  assert.equal(result.status, 403);
  assert.equal(recaps.size, 0);
});
