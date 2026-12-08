/**
 * User reports - regression tests of `/reports` and `/admin/reports*`.
 *
 * The routes are private in write and admin-only in read:
 *   - `POST /reports` requires the `uuid` + `auth_code` pair, accepts `error` or `state`, caps the
 *     text at 64 000 bytes and answers the SAME code when the same player sends the same text
 *     again (one row, `created: false`);
 *   - `GET /admin/reports` lists 20 reports per page, pending or done, with the pseudo and the
 *     picture of the author when the player published a card;
 *   - `GET /admin/reports/one` returns the whole text of one report;
 *   - `POST /admin/reports/done` closes a report, or reopens it.
 *
 * The tests drive the real report routes with a small D1 stand-in: no network, no real database.
 * They pin the two cases that change data (a first report and a duplicate), the pagination, the
 * join with `cards`, the triage flags and the three refusals of the administration key.
 *
 * Run with `npm test`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { handleReportRequest, REPORTS_PAGE_SIZE } from "../src/reportService.ts";

const OWNER = "6f9619ff-8b86-4d11-b42d-00cf4fc964ff";
const OTHER = "211d06bb-6cb7-492a-9d55-10a3d58d2885";
const AUTH_CODE = "AUTH123456789012";
const OTHER_AUTH = "OTHER12345678901";
const ADMIN_KEY = "test-admin-key";

/**
 * D1 stand-in holding the tables the report routes use.
 *
 * Only the statements the service prepares are interpreted; anything else answers an empty result,
 * so an accidental query stays visible without crashing the suite.
 *
 * @returns {{db: object, users: Map<string, string>, reports: Map<string, object>,
 *   cards: Map<string, object>}} The fake and its inspectable rows.
 */
function reportDb() {
  const users = new Map();
  const reports = new Map();
  const cards = new Map();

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
              if (/SELECT code FROM userreport WHERE uuid = \? AND type = \? AND text = \?/.test(sql)) {
                const [uuid, type, text, note] = values;
                const row = [...reports.values()].find(
                  (candidate) =>
                    candidate.uuid === uuid &&
                    candidate.type === type &&
                    candidate.text === text &&
                    (candidate.note ?? "") === note
                );
                return row ? { code: row.code } : null;
              }
              if (/SELECT code FROM userreport WHERE code = \?/.test(sql)) {
                const row = reports.get(values[0]);
                return row ? { code: row.code } : null;
              }
              if (/SELECT COUNT\(\*\) AS total FROM userreport WHERE done = \?/.test(sql)) {
                const done = values[0];
                return {
                  total: [...reports.values()].filter((row) => row.done === done).length,
                };
              }
              if (/FROM userreport r[\s\S]*WHERE r\.code = \?/.test(sql)) {
                const row = reports.get(values[0]);
                if (!row) return null;
                const card = cards.get(row.uuid) ?? null;
                return {
                  ...row,
                  username: card?.username ?? null,
                  profile_picture_id: card?.profile_picture_id ?? null,
                };
              }
              return null;
            },
            async all() {
              if (/FROM userreport r[\s\S]*LIMIT \? OFFSET \?/.test(sql)) {
                const [done, limit, offset] = values;
                const rows = [...reports.values()]
                  .filter((row) => row.done === done)
                  .sort(
                    (left, right) =>
                      right.created_at.localeCompare(left.created_at) ||
                      right.code.localeCompare(left.code)
                  )
                  .slice(offset, offset + limit)
                  .map((row) => {
                    const card = cards.get(row.uuid) ?? null;
                    return {
                      code: row.code,
                      uuid: row.uuid,
                      type: row.type,
                      created_at: row.created_at,
                      done: row.done,
                      username: card?.username ?? null,
                      profile_picture_id: card?.profile_picture_id ?? null,
                      note: row.note ?? "",
                      preview: row.text.slice(0, 400),
                    };
                  });
                return { results: rows };
              }
              return { results: [] };
            },
            async run() {
              if (/INSERT INTO users \(uuid, auth_code\)/.test(sql)) {
                const [uuid, authCode] = values;
                if (!users.has(uuid)) users.set(uuid, authCode);
                return { success: true, meta: { changes: 1 } };
              }
              if (/INSERT INTO userreport \(code, uuid, created_at, type, text, note, done\)/.test(sql)) {
                const [code, uuid, createdAt, type, text, note] = values;
                if (reports.has(code)) throw new Error("UNIQUE constraint failed: userreport.code");
                reports.set(code, {
                  code,
                  uuid,
                  created_at: createdAt,
                  type,
                  text,
                  note,
                  done: 0,
                });
                return { success: true, meta: { changes: 1 } };
              }
              if (/UPDATE userreport SET done = \? WHERE code = \?/.test(sql)) {
                const [done, code] = values;
                const row = reports.get(code);
                if (!row) return { success: true, meta: { changes: 0 } };
                row.done = done;
                return { success: true, meta: { changes: 1 } };
              }
              return { success: true, meta: { changes: 0 } };
            },
          };
        },
      };
    },
  };

  return { db, users, reports, cards };
}

/**
 * Calls the worker with one request.
 *
 * @param {object} db - D1 stand-in.
 * @param {string} path - Path and query string, beginning with `/`.
 * @param {object} [options] - Method, body, extra headers and administration key.
 * @returns {Promise<{status: number, headers: Headers, body: object}>} The decoded answer.
 */
async function call(db, path, { method = "GET", body = null, headers = {}, adminKey } = {}) {
  // The administration key is sent as a header, never as a query parameter: the helper mirrors
  // what the admin page does, so a test only has to pass the key once.
  const sent = adminKey === undefined ? headers : { "x-admin-key": adminKey, ...headers };
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body === null ? sent : { "Content-Type": "application/json", ...sent },
    body: body === null || method === "GET" ? undefined : JSON.stringify(body),
  });
  const response = await handleReportRequest(
    request,
    { db, adminKey },
    new URL(request.url).pathname
  );
  assert.ok(response, `expected a report answer for ${path}`);
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, headers: response.headers, body: payload };
}

/**
 * Builds one valid report body.
 *
 * @param {object} [overrides] - Fields to replace.
 * @returns {object} The body.
 */
function reportBody(overrides = {}) {
  return {
    uuid: OWNER,
    auth_code: AUTH_CODE,
    type: "state",
    text: "=== MineCards state report ===\nView: opening\nBrowser: Chrome 132",
    ...overrides,
  };
}

/**
 * Seeds one stored report, as a previous send would have.
 *
 * @param {Map<string, object>} reports - Row store of the fake.
 * @param {object} [options] - Code, owner, kind, date, triage flag, note and text.
 * @returns {string} The code of the seeded row.
 */
function seedReport(reports, { code = "AAAABBBBCCCCDDDD", uuid = OWNER, type = "error", createdAt = "2026-12-08T10:00:00.000Z", done = 0, note = "", text = "boom" } = {}) {
  reports.set(code, { code, uuid, created_at: createdAt, type, text, note, done });
  return code;
}

test("a first report is stored and answered with a 16 character code", async () => {
  const { db, users, reports } = reportDb();
  users.set(OWNER, AUTH_CODE);

  const result = await call(db, "/reports", { method: "POST", body: reportBody() });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.ok, true);
  assert.equal(result.body.created, true);
  assert.match(result.body.code, /^[A-Z0-9]{16}$/);
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), "*");

  assert.equal(reports.size, 1);
  const row = reports.get(result.body.code);
  assert.equal(row.uuid, OWNER);
  assert.equal(row.type, "state");
  assert.equal(row.done, 0);
  assert.match(row.text, /state report/);
  assert.match(row.created_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(row.note, "", "a report sent without a note stores an empty one, never NULL");
});

test("the note of the player is stored, truncated nowhere, listed and read whole", async () => {
  const { db, users, reports } = reportDb();
  users.set(OWNER, AUTH_CODE);

  const note = "  Le bouton Collection reste vide depuis la mise à jour.  ";
  const sent = await call(db, "/reports", { method: "POST", body: reportBody({ note }) });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(reports.get(sent.body.code).note, note.trim(), "the note is stored trimmed");

  const list = await call(db, "/admin/reports", { adminKey: ADMIN_KEY });
  assert.equal(list.status, 200);
  assert.equal(list.body.reports[0].note, note.trim());

  const one = await call(db, `/admin/reports/one?code=${sent.body.code}`, { adminKey: ADMIN_KEY });
  assert.equal(one.status, 200);
  assert.equal(one.body.report.note, note.trim());
});

test("a note is capped at 250 characters, and two notes make two reports", async () => {
  const { db, users, reports } = reportDb();
  users.set(OWNER, AUTH_CODE);

  const tooLong = await call(db, "/reports", {
    method: "POST",
    body: reportBody({ note: "a".repeat(251) }),
  });
  assert.equal(tooLong.status, 400, "one character above the limit must be refused");
  assert.match(tooLong.body.error, /250/);

  const atLimit = await call(db, "/reports", {
    method: "POST",
    body: reportBody({ note: "a".repeat(250) }),
  });
  assert.equal(atLimit.status, 200, "250 characters is the note, not more");

  // The same text with another note is another report: the note is part of what the player sent,
  // so it takes part in the idempotence check instead of being silently dropped.
  const other = await call(db, "/reports", {
    method: "POST",
    body: reportBody({ note: "un autre mot" }),
  });
  assert.equal(other.status, 200);
  assert.notEqual(other.body.code, atLimit.body.code);
  assert.equal(reports.size, 2);

  const again = await call(db, "/reports", {
    method: "POST",
    body: reportBody({ note: "a".repeat(250) }),
  });
  assert.equal(again.body.code, atLimit.body.code, "the very same note still deduplicates");
  assert.equal(again.body.created, false);
});

test("the same report sent twice keeps one row and answers the same code", async () => {
  const { db, reports, users } = reportDb();
  users.set(OWNER, AUTH_CODE);

  const first = await call(db, "/reports", { method: "POST", body: reportBody() });
  const second = await call(db, "/reports", { method: "POST", body: reportBody() });

  assert.equal(second.status, 200);
  assert.equal(second.body.code, first.body.code);
  assert.equal(second.body.created, false);
  assert.equal(reports.size, 1, "a retried report must not accumulate rows");

  // The other kind of report, on the same account, is another row: an error and a status report
  // are two different documents even when their text happens to match.
  const error = await call(db, "/reports", {
    method: "POST",
    body: reportBody({ type: "error" }),
  });
  assert.equal(error.status, 200);
  assert.notEqual(error.body.code, first.body.code);
  assert.equal(reports.size, 2);
});

test("a report is refused without a valid pair, a known kind or a bounded text", async () => {
  const { db, reports, users } = reportDb();
  users.set(OWNER, AUTH_CODE);

  const wrongCode = await call(db, "/reports", {
    method: "POST",
    body: reportBody({ auth_code: "ZZZZZZZZZZZZZZZZ" }),
  });
  assert.equal(wrongCode.status, 403);

  for (const body of [
    reportBody({ uuid: "not-a-uuid" }),
    reportBody({ auth_code: "short" }),
    reportBody({ type: "crash" }),
    reportBody({ text: "   " }),
    reportBody({ text: 42 }),
  ]) {
    const refused = await call(db, "/reports", { method: "POST", body });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
  }
  assert.equal(reports.size, 0);

  const tooBig = await call(db, "/reports", {
    method: "POST",
    body: reportBody({ text: "x".repeat(65000) }),
  });
  assert.equal(tooBig.status, 413);
  assert.equal(reports.size, 0);

  // A malformed body and a wrong method never reach the table either.
  const request = new Request("https://worker.test/reports", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{not json",
  });
  const broken = await handleReportRequest(request, { db, adminKey: ADMIN_KEY }, "/reports");
  assert.equal(broken.status, 400);

  assert.equal(
    (await call(db, "/reports")).status,
    405,
    "the submission route only accepts a POST"
  );
  assert.equal(reports.size, 0);
});

test("a brand new account claims its code on its first report", async () => {
  const { db, users, reports } = reportDb();

  const result = await call(db, "/reports", {
    method: "POST",
    body: reportBody({ uuid: OTHER, auth_code: OTHER_AUTH }),
  });

  assert.equal(result.status, 200);
  assert.equal(users.get(OTHER), OTHER_AUTH);
  assert.equal(reports.size, 1);
});

test("the admin list pages by 20, per list, with the pseudo and picture of the author", async () => {
  const { db, reports, cards } = reportDb();
  cards.set(OWNER, { username: "Steve", profile_picture_id: "steve_01" });

  // 25 pending rows: two pages, newest first, 20 then 5.
  for (let index = 0; index < 25; index += 1) {
    const code = `PENDING${String(index).padStart(9, "0")}`;
    seedReport(reports, {
      code,
      createdAt: `2026-12-0${1 + Math.floor(index / 10)}T10:${String(index % 60).padStart(2, "0")}:00.000Z`,
      text: `pending ${index}\nsecond line`,
    });
  }
  seedReport(reports, { code: "DONEDONEDONEDONE", done: 1, type: "state", text: "done" });

  const first = await call(db, "/admin/reports?status=pending&page=1", { adminKey: ADMIN_KEY });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.limit, REPORTS_PAGE_SIZE);
  assert.equal(first.body.total, 25);
  assert.equal(first.body.pages, 2);
  assert.equal(first.body.reports.length, 20);
  assert.equal(first.body.reports[0].done, false);
  assert.equal(first.body.reports[0].username, "Steve");
  assert.equal(first.body.reports[0].profile_picture_id, "steve_01");
  assert.doesNotMatch(first.body.reports[0].preview, /\n/, "the preview stays on one line");
  assert.ok(first.body.reports[0].preview.length <= 160);

  const second = await call(db, "/admin/reports?status=pending&page=2", { adminKey: ADMIN_KEY });
  assert.equal(second.body.reports.length, 5);

  // A page past the end falls back to the last one holding rows.
  const beyond = await call(db, "/admin/reports?status=pending&page=9", { adminKey: ADMIN_KEY });
  assert.equal(beyond.body.page, 2);
  assert.equal(beyond.body.reports.length, 5);

  const done = await call(db, "/admin/reports?status=done", { adminKey: ADMIN_KEY });
  assert.equal(done.body.total, 1);
  assert.equal(done.body.pages, 1);
  assert.equal(done.body.reports[0].code, "DONEDONEDONEDONE");
  assert.equal(done.body.reports[0].done, true);

  // No card ever published: the account is listed without a pseudo, not dropped.
  seedReport(reports, { code: "NOCARDNOCARDNOCA", uuid: OTHER, done: 1, createdAt: "2026-12-09T10:00:00.000Z" });
  const other = await call(db, "/admin/reports?status=done", { adminKey: ADMIN_KEY });
  assert.equal(other.body.total, 2);
  assert.equal(other.body.reports[0].username, null);

  assert.equal(
    (await call(db, "/admin/reports?status=weird", { adminKey: ADMIN_KEY })).status,
    400
  );
});

test("one report is read with its whole text, and an unknown code is a 404", async () => {
  const { db, reports, cards } = reportDb();
  cards.set(OWNER, { username: "Alex", profile_picture_id: "alex_02" });
  const code = seedReport(reports, { text: "line 1\nline 2\n" + "x".repeat(500) });

  const result = await call(db, `/admin/reports/one?code=${code}`, { adminKey: ADMIN_KEY });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.report.code, code);
  assert.equal(result.body.report.username, "Alex");
  assert.equal(result.body.report.done, false);
  assert.match(result.body.report.text, /line 2/);
  assert.equal(result.body.report.text.length, "line 1\nline 2\n".length + 500);

  // The code is case-insensitive, and a malformed one is a 400 rather than a database read.
  assert.equal(
    (await call(db, `/admin/reports/one?code=${code.toLowerCase()}`, { adminKey: ADMIN_KEY })).status,
    200
  );
  assert.equal(
    (await call(db, "/admin/reports/one?code=short", { adminKey: ADMIN_KEY })).status,
    400
  );
  assert.equal(
    (await call(db, "/admin/reports/one?code=AAAABBBBCCCCDDDE", { adminKey: ADMIN_KEY })).status,
    404
  );
});

test("a report is closed, then reopened, and an unknown code is a 404", async () => {
  const { db, reports } = reportDb();
  const code = seedReport(reports);

  const closed = await call(db, "/admin/reports/done", {
    method: "POST",
    body: { code, done: true },
    adminKey: ADMIN_KEY,
  });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.done, true);
  assert.equal(reports.get(code).done, 1);

  // A finished report can come back to the pending list when it turns out not to be fixed.
  const reopened = await call(db, "/admin/reports/done", {
    method: "POST",
    body: { code: code.toLowerCase(), done: false },
    adminKey: ADMIN_KEY,
  });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.done, false);
  assert.equal(reports.get(code).done, 0);

  const unknown = await call(db, "/admin/reports/done", {
    method: "POST",
    body: { code: "AAAABBBBCCCCDDDE", done: true },
    adminKey: ADMIN_KEY,
  });
  assert.equal(unknown.status, 404);

  for (const body of [{ code, done: "yes" }, { code: "short", done: true }]) {
    const refused = await call(db, "/admin/reports/done", {
      method: "POST",
      body,
      adminKey: ADMIN_KEY,
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
  }
});

test("the administration routes refuse a missing configuration, a missing key and a wrong key", async () => {
  const { db, reports } = reportDb();
  seedReport(reports);

  const unconfigured = await call(db, "/admin/reports", { adminKey: undefined });
  assert.equal(unconfigured.status, 503);

  // A caller with no key at all: the helper adds the header from `adminKey`, so this one calls the
  // handler directly with a bare request.
  const bare = new Request("https://worker.test/admin/reports");
  const anonymous = await handleReportRequest(bare, { db, adminKey: ADMIN_KEY }, "/admin/reports");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("Access-Control-Allow-Origin"), "*");

  const wrong = await call(db, "/admin/reports", {
    headers: { "x-admin-key": "wrong" },
    adminKey: ADMIN_KEY,
  });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.headers.get("Access-Control-Allow-Origin"), "*");

  const ok = await call(db, "/admin/reports", {
    headers: { "x-admin-key": ADMIN_KEY },
    adminKey: ADMIN_KEY,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.reports.length, 1);

  // Any other path of the subtree is a 404 of the report handler, not of the backup one.
  const other = await call(db, "/admin/reports/whatever", {
    headers: { "x-admin-key": ADMIN_KEY },
    adminKey: ADMIN_KEY,
  });
  assert.equal(other.status, 404);
});
