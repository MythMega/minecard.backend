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
 * size limit, CORS and malformed input. They also pin the booster offset of the launch year: the
 * admin publication (the route `tools/yearly_recap.bat` sends) adds the packs opened before the
 * database, and the public read returns the stored total without adding it again. No network and
 * no real database are involved.
 *
 * Run with `npm test`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  canShareRecapYear,
  handleYearlyRecapRequest,
  openRecapWindowAt,
  RECAP_SCHEDULE,
  windowForRecapYear,
} from "../src/yearlyRecapService.ts";

const OWNER = "6f9619ff-8b86-4d11-b42d-00cf4fc964ff";
const OTHER = "211d06bb-6cb7-492a-9d55-10a3d58d2885";
const AUTH_CODE = "AUTH123456789012";
const OTHER_AUTH = "OTHER12345678901";
const ADMIN_KEY = "test-admin-key";
// The launch-year offset is configuration: read it so these tests follow `src/yearlyRecapOffsets.json`.
const OFFSETS = JSON.parse(
  readFileSync(new URL("../src/yearlyRecapOffsets.json", import.meta.url), "utf8")
)["2026"].boostersBySet;
const OFFSET_A1 = OFFSETS.A1;
const OFFSET_A2 = OFFSETS.A2;
const OFFSET_TOTAL = OFFSET_A1 + OFFSET_A2;

/**
 * An instant inside the 2026 window (December 20th), used by every share test.
 *
 * The share route refuses a year whose window is not open AT THE SERVER INSTANT, so the tests
 * inject the instant instead of depending on the day they are run.
 */
const OPEN_WINDOW_MS = Date.UTC(2026, 11, 20, 12, 0, 0);

/**
 * D1 stand-in holding the two tables these routes use.
 *
 * Only the statements the recap service prepares are interpreted; anything else answers an empty
 * result so an accidental query is visible without crashing the whole suite.
 *
 * @returns {{db: object, users: Map<string, string>, recaps: Map<string, object>,
 *   community: Map<number, object>}} The fake and its inspectable rows.
 */
function recapDb() {
  const users = new Map();
  const recaps = new Map();
  const community = new Map();
  const openings = [];
  const stats = [];
  // Sum of `cards.points`, the lifetime points value shown on the profile cards.
  const cards = { points: 0 };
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
              if (/SELECT COALESCE\(SUM\(points\), 0\) AS total FROM cards/.test(sql)) {
                return { total: cards.points };
              }
              if (/SELECT payload FROM yearlyrecap WHERE year = \?/.test(sql)) {
                const row = community.get(values[0]);
                return row?.payload ? { payload: row.payload } : null;
              }
              if (/SELECT year, period_from, period_to, generated_at, payload FROM yearlyrecap WHERE year = \?/.test(sql)) {
                const row = community.get(values[0]);
                return row ? { ...row } : null;
              }
              if (/SELECT COUNT\(\*\) AS total[\s\S]*FROM booster_openings/.test(sql)) {
                const [from, to] = values;
                return {
                  total: openings.filter(
                    (row) => row.opened_at >= from && row.opened_at < to && row.godpack === 1
                  ).length,
                };
              }
              if (/SELECT COALESCE\(SUM\(godpacks\), 0\) AS total[\s\S]*FROM booster_opened_stats/.test(sql)) {
                const year = values[0];
                return {
                  total: stats
                    .filter((row) => row.year === year)
                    .reduce((sum, row) => sum + row.godpacks, 0),
                };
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
              if (
                /SELECT set_id AS key, COUNT\(\*\) AS total[\s\S]*FROM booster_openings/.test(sql)
              ) {
                const [from, to] = values;
                const groups = new Map();
                openings.forEach((row) => {
                  if (row.opened_at < from || row.opened_at >= to) return;
                  groups.set(row.set_id, (groups.get(row.set_id) ?? 0) + 1);
                });
                return {
                  results: [...groups.entries()].map(([key, total]) => ({ key, total })),
                };
              }
              if (/SELECT set_id AS key, opened AS total[\s\S]*FROM booster_opened_stats/.test(sql)) {
                const year = values[0];
                return {
                  results: stats
                    .filter((row) => row.year === year)
                    .map((row) => ({ key: row.set_id, total: row.opened })),
                };
              }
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
              if (/INSERT INTO yearlyrecap \(/.test(sql)) {
                const [year, periodFrom, periodTo, generatedAt, payload] = values;
                community.set(year, {
                  year,
                  period_from: periodFrom,
                  period_to: periodTo,
                  generated_at: generatedAt,
                  payload,
                });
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

  return { db, users, recaps, community, openings, stats, cards };
}

/**
 * Calls the worker with one request.
 *
 * @param {object} db - D1 stand-in.
 * @param {string} path - Path and query string, beginning with `/`.
 * @param {object} [options] - Method, body, extra headers and administration key.
 * @returns {Promise<{status: number, headers: Headers, body: object}>} The decoded answer.
 */
async function call(
  db,
  path,
  { method = "GET", body = null, headers = {}, adminKey, nowMs = OPEN_WINDOW_MS } = {}
) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body === null ? headers : { "Content-Type": "application/json", ...headers },
    body: body === null || method === "GET" ? undefined : JSON.stringify(body),
  });
  const response = await handleYearlyRecapRequest(
    request,
    { db, adminKey },
    new URL(request.url).pathname,
    nowMs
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
        year: 2026,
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

  // Another year is another row, as long as ITS OWN window is open: publishing 2027 while only
  // 2026 is open is refused (see the window test below).
  const third = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody({
      year: 2027,
      stats: { ...shareBody().stats, year: 2027 },
    }),
    nowMs: Date.UTC(2027, 11, 20, 12, 0, 0),
  });
  assert.equal(third.status, 200);
  assert.equal(recaps.size, 2, "another year is another share");
});

test("the share is refused outside every window and for a year not opened yet", async () => {
  const { db, users, recaps } = recapDb();
  users.set(OWNER, AUTH_CODE);

  // The preview shows a countdown and no statistic at all: a client calling the route directly
  // must not be able to publish one before the real opening.
  const preview = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody(),
    nowMs: Date.UTC(2026, 11, 10, 12, 0, 0),
  });
  assert.equal(preview.status, 403);
  assert.match(preview.body.error, /n'est pas ouvert/);
  assert.equal(preview.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(recaps.size, 0);

  // The 2026 window closed on December 31st: January belongs to the next preview.
  const after = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody(),
    nowMs: Date.UTC(2027, 0, 2, 12, 0, 0),
  });
  assert.equal(after.status, 403);
  assert.equal(recaps.size, 0);

  // A year the window has not opened cannot be published, even while an open window runs.
  const future = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody({
      year: 2027,
      stats: { ...shareBody().stats, year: 2027 },
    }),
  });
  assert.equal(future.status, 403);
  assert.equal(recaps.size, 0);

  // The season is checked after the authentication: a wrong code learns nothing about it.
  const anonymous = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody({ auth_code: "ZZZZZZZZZZZZZZZZ" }),
    nowMs: Date.UTC(2026, 11, 10, 12, 0, 0),
  });
  assert.equal(anonymous.status, 403);
  assert.doesNotMatch(anonymous.body.error, /ouvert/);

  // An older year stays shareable for as long as a window is open, like the page allows.
  const older = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody(),
    nowMs: Date.UTC(2027, 11, 20, 12, 0, 0),
  });
  assert.equal(older.status, 200, JSON.stringify(older.body));
  assert.equal(recaps.has(`2026:${OWNER}`), true);
});

test("the window helpers mirror the schedule of the game configuration", () => {
  const open = openRecapWindowAt(OPEN_WINDOW_MS);
  assert.equal(open.year, 2026);
  assert.equal(new Date(open.start).toISOString(), "2026-12-19T00:00:00.000Z");
  // The whole closing day belongs to the window.
  assert.equal(new Date(open.end).toISOString(), "2026-12-31T23:59:59.999Z");
  assert.deepEqual(windowForRecapYear(2026), open);

  assert.equal(openRecapWindowAt(Date.UTC(2026, 11, 18, 23, 59, 59)), null);
  assert.equal(openRecapWindowAt(Date.UTC(2026, 11, 19))?.year, 2026);
  assert.equal(openRecapWindowAt(Date.UTC(2027, 0, 1)), null);
  assert.equal(openRecapWindowAt(0), null);

  assert.equal(canShareRecapYear(2026, OPEN_WINDOW_MS), true);
  assert.equal(canShareRecapYear(2027, OPEN_WINDOW_MS), false);
  assert.equal(canShareRecapYear(2025, OPEN_WINDOW_MS), false);
  assert.equal(RECAP_SCHEDULE.firstYear, 2026);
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

test("the write refuses stats that contradict the shared year", async () => {
  const { db, users, recaps } = recapDb();
  users.set(OWNER, AUTH_CODE);
  const first = await call(db, "/yearlyrecap/share", { method: "POST", body: shareBody() });
  assert.equal(first.status, 200);
  const before = recaps.get(`2026:${OWNER}`).payload;
  const base = shareBody().stats;

  for (const stats of [
    { ...base, year: 2027 },
    { ...base, period: { from: "2026-01-01", to: "2027-01-01" } },
    { ...base, period: { from: "2026-12-31", to: "2026-01-01" } },
    { ...base, period: { from: "2026-02-30", to: "2026-03-01" } },
    { ...base, period: "2026" },
    { ...base, profile: [] },
    { ...base, counters: [] },
    { ...base, friends: new Array(6).fill({ name: "x" }) },
    { ...base, stars: -1 },
  ]) {
    const refused = await call(db, "/yearlyrecap/share", {
      method: "POST",
      body: shareBody({ stats }),
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
  }
  assert.equal(recaps.get(`2026:${OWNER}`).payload, before);
  assert.equal(recaps.size, 1);

  // A real period of the year and an older client without a year label stay accepted; the
  // server still owns the envelope.
  const noYear = { ...base, period: { from: "2026-01-01", to: "2026-12-31" } };
  delete noYear.year;
  const accepted = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody({ stats: noYear }),
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const stored = JSON.parse(recaps.get(`2026:${OWNER}`).payload);
  assert.equal(stored.year, 2026);
  assert.deepEqual(stored.period, { from: "2026-01-01", to: "2026-12-31" });
});

test("the write refuses a profile with malformed fields", async () => {
  const { db, users, recaps } = recapDb();
  users.set(OWNER, AUTH_CODE);
  const base = shareBody().stats;

  for (const profile of [
    { name: 42 },
    { title: ["level-3"] },
    { titleText: { text: "Cubiste" } },
    { icon: false },
    { photo: null },
    { level: 0 },
    { level: 1.5 },
    { level: "7" },
    { progress: -0.1 },
    { progress: 1.5 },
    { progress: "0.5" },
    { progress: null },
  ]) {
    const refused = await call(db, "/yearlyrecap/share", {
      method: "POST",
      body: shareBody({ stats: { ...base, profile } }),
    });
    assert.equal(refused.status, 400, JSON.stringify(profile));
  }
  assert.equal(recaps.size, 0);

  // The frozen identity of an archived year is a valid profile: text fields as strings, a
  // positive integer level (or null) and a progress between 0 and 1.
  const accepted = await call(db, "/yearlyrecap/share", {
    method: "POST",
    body: shareBody({
      stats: {
        ...base,
        profile: {
          name: "Steve",
          icon: "assets/img/profile/default/steve.png",
          photo: "",
          title: "level-3",
          titleText: "Cubiste",
          level: 7,
          progress: 0.4,
        },
      },
    }),
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const stored = JSON.parse(recaps.get(`2026:${OWNER}`).payload);
  assert.equal(stored.profile.level, 7);
  assert.equal(stored.profile.titleText, "Cubiste");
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

/**
 * Builds one stored community document.
 *
 * @param {number} year - Recap year.
 * @param {object} [boosters] - Booster block, already recorded by the worker.
 * @returns {string} The JSON payload of `yearlyrecap`.
 */
function communityPayload(year, boosters = { total: 10, bySet: { A1: 6, A2: 4 } }) {
  return JSON.stringify({
    year,
    period: { from: `${year}-01-01`, to: `${year}-12-06` },
    generatedAt: "2026-12-06T00:00:00.000Z",
    users: { total: 10, new: 2 },
    trades: { total: 3, byRarity: { "2": 3 } },
    likes: { sent: 5 },
    boosters,
    friendPicks: { total: 1, byRarity: { "3": 1 } },
  });
}

test("the community read serves the stored document untouched", async () => {
  const { db, community } = recapDb();
  community.set(2026, {
    year: 2026,
    period_from: "2026-01-01",
    period_to: "2026-12-06",
    generated_at: "2026-12-06T00:00:00.000Z",
    payload: communityPayload(2026),
  });

  // The offset belongs to the admin publication, never to a read: the document comes back exactly
  // as `yearlyrecap` stored it, even for the launch year.
  const launch = await call(db, "/yearlyrecap?year=2026");
  assert.equal(launch.status, 200);
  assert.deepEqual(launch.body.recap.boosters, { total: 10, bySet: { A1: 6, A2: 4 } });
  assert.deepEqual(launch.body.recap.likes, { sent: 5 }, "the other totals stay untouched");

  assert.equal((await call(db, "/yearlyrecap?year=2028")).status, 404);
});

test("the admin publication stores the offset and the read never adds it again", async () => {
  const { db, community } = recapDb();

  const unconfigured = await call(db, "/admin/yearlyrecap?year=2026", { method: "POST" });
  assert.equal(unconfigured.status, 503);

  const denied = await call(db, "/admin/yearlyrecap?year=2026", {
    method: "POST",
    headers: { "x-admin-key": "wrong" },
    adminKey: ADMIN_KEY,
  });
  assert.equal(denied.status, 403);

  const computed = await call(db, "/admin/yearlyrecap?year=2026", {
    method: "POST",
    headers: { "x-admin-key": ADMIN_KEY },
    adminKey: ADMIN_KEY,
  });
  assert.equal(computed.status, 200, JSON.stringify(computed.body));
  // The fake database counts nothing, so the answer is only the offset.
  assert.deepEqual(computed.body.recap.boosters, {
    total: OFFSET_TOTAL,
    bySet: { A1: OFFSET_A1, A2: OFFSET_A2 },
    godpacks: 0,
  });
  // The default period covers the whole year, December 31st included.
  assert.deepEqual(computed.body.recap.period, { from: "2026-01-01", to: "2027-01-01" });

  // The offset is stored WITH the publication, and a later read adds nothing on top of it.
  const stored = JSON.parse(community.get(2026).payload);
  assert.equal(stored.boosters.total, OFFSET_TOTAL);
  assert.deepEqual(stored.boosters.bySet, { A1: OFFSET_A1, A2: OFFSET_A2 });

  const read = await call(db, "/yearlyrecap?year=2026");
  assert.deepEqual(read.body.recap.boosters, {
    total: OFFSET_TOTAL,
    bySet: { A1: OFFSET_A1, A2: OFFSET_A2 },
    godpacks: 0,
  });
});
test("the community computation reads the yearly booster stats and counts their godpacks", async () => {
  const { db, stats } = recapDb();
  stats.push(
    { year: 2026, set_id: "A1", opened: 2, godpacks: 1 },
    { year: 2026, set_id: "A2", opened: 1, godpacks: 1 },
    // Another year is another row: the 2026 total must not see it.
    { year: 2027, set_id: "A2", opened: 1, godpacks: 1 }
  );

  const computed = await call(db, "/admin/yearlyrecap?year=2026", {
    method: "POST",
    headers: { "x-admin-key": ADMIN_KEY },
    adminKey: ADMIN_KEY,
  });
  assert.equal(computed.status, 200, JSON.stringify(computed.body));
  // The godpack count is a part of the booster total, never added to it.
  assert.equal(computed.body.recap.boosters.godpacks, 2);
  // 2 recorded A1 + 1 recorded A2, plus the launch-year offsets.
  assert.equal(computed.body.recap.boosters.bySet.A1, 2 + OFFSET_A1);
  assert.equal(computed.body.recap.boosters.bySet.A2, 1 + OFFSET_A2);
  assert.equal(computed.body.recap.boosters.total, 2 + OFFSET_A1 + 1 + OFFSET_A2);

  const read = await call(db, "/yearlyrecap?year=2026");
  assert.equal(read.body.recap.boosters.godpacks, 2);
});

test("a custom period still counts the dated openings inside it", async () => {
  const { db, openings } = recapDb();
  openings.push(
    { set_id: "A1", godpack: 0, opened_at: "2026-03-01 10:00:00" },
    { set_id: "A1", godpack: 1, opened_at: "2026-12-14 23:59:59" },
    // After the custom end, so outside the period.
    { set_id: "A2", godpack: 1, opened_at: "2026-12-15 00:00:00" }
  );
  const computed = await call(db, "/admin/yearlyrecap?year=2026&from=2026-01-01&until=2026-12-15", {
    method: "POST",
    headers: { "x-admin-key": ADMIN_KEY },
    adminKey: ADMIN_KEY,
  });
  assert.equal(computed.status, 200, JSON.stringify(computed.body));
  assert.equal(computed.body.recap.boosters.godpacks, 1);
  assert.equal(computed.body.recap.boosters.bySet.A1, 2 + OFFSET_A1);
});

test("the admin publication stores the saves counters and the points of the profile cards", async () => {
  const { db, cards, community } = recapDb();
  cards.points = 1200;

  const computed = await call(db, "/admin/yearlyrecap?year=2026", {
    method: "POST",
    headers: { "x-admin-key": ADMIN_KEY },
    adminKey: ADMIN_KEY,
    body: {
      minePicks: { total: 99, byRarity: { "1": 2, "3": 1 } },
      blocks: { total: 999, byKind: { "material.stone": 5, "material.obsidian": 1 } },
      trophies: { total: 7 },
    },
  });
  assert.equal(computed.status, 200, JSON.stringify(computed.body));
  // 2026 is the first year: the whole lifetime snapshot is the year's quantity.
  // The sent totals are ignored, the maps are summed again.
  assert.deepEqual(computed.body.recap.minePicks, {
    total: 3,
    byRarity: { "1": 2, "3": 1 },
  });
  assert.deepEqual(computed.body.recap.blocks, {
    total: 6,
    byKind: { "material.stone": 5, "material.obsidian": 1 },
  });
  assert.deepEqual(computed.body.recap.points, { total: 1200 });
  assert.deepEqual(computed.body.recap.trophies, { total: 7 });
  assert.deepEqual(computed.body.recap.lifetime, {
    minePicks: { total: 3, byRarity: { "1": 2, "3": 1 } },
    blocks: { total: 6, byKind: { "material.stone": 5, "material.obsidian": 1 } },
    points: { total: 1200 },
    trophies: { total: 7 },
  });

  const stored = JSON.parse(community.get(2026).payload);
  assert.deepEqual(stored.lifetime, computed.body.recap.lifetime);
});

test("the next year subtracts the lifetime snapshot stored by the previous year", async () => {
  const { db, cards, community } = recapDb();
  cards.points = 1000;
  const first = await call(db, "/admin/yearlyrecap?year=2026", {
    method: "POST",
    headers: { "x-admin-key": ADMIN_KEY },
    adminKey: ADMIN_KEY,
    body: {
      minePicks: { byRarity: { "1": 2, "3": 1 } },
      blocks: { byKind: { "material.stone": 5 } },
      trophies: { total: 7 },
    },
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.recap.minePicks.total, 3);

  cards.points = 1500;
  const second = await call(db, "/admin/yearlyrecap?year=2027", {
    method: "POST",
    headers: { "x-admin-key": ADMIN_KEY },
    adminKey: ADMIN_KEY,
    body: {
      minePicks: { byRarity: { "1": 5, "2": 2 } },
      blocks: { byKind: { "material.stone": 8, "material.obsidian": 1 } },
      trophies: { total: 9 },
    },
  });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  // Only the growth of the lifetime counters belongs to 2027; a counter that went backwards
  // (for example a deleted account) never produces a negative number.
  assert.deepEqual(second.body.recap.minePicks, {
    total: 5,
    byRarity: { "1": 3, "2": 2 },
  });
  assert.deepEqual(second.body.recap.blocks, {
    total: 4,
    byKind: { "material.stone": 3, "material.obsidian": 1 },
  });
  assert.deepEqual(second.body.recap.points, { total: 500 });
  assert.deepEqual(second.body.recap.trophies, { total: 2 });
  assert.deepEqual(JSON.parse(community.get(2027).payload).lifetime, {
    minePicks: { total: 7, byRarity: { "1": 5, "2": 2 } },
    blocks: { total: 9, byKind: { "material.stone": 8, "material.obsidian": 1 } },
    points: { total: 1500 },
    trophies: { total: 9 },
  });
});

test("a malformed saves body is refused and stores nothing", async () => {
  const { db, community } = recapDb();
  for (const raw of ["[]", "not json", '"text"']) {
    const request = new Request("https://worker.test/admin/yearlyrecap?year=2026", {
      method: "POST",
      headers: { "x-admin-key": ADMIN_KEY, "Content-Type": "application/json" },
      body: raw,
    });
    const response = await handleYearlyRecapRequest(
      request,
      { db, adminKey: ADMIN_KEY },
      new URL(request.url).pathname,
      OPEN_WINDOW_MS
    );
    assert.equal(response.status, 400, raw);
  }
  assert.equal(community.size, 0);
});
