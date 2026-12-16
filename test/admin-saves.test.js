/**
 * Administration saves export - regression test of `GET /admin/saves/latest`.
 *
 * The route returns the newest save of every account (one row per player, the
 * one with the highest id) and is protected by the same administration key as
 * `/admin/backup`: no key, wrong key and wrong method are refused, and the
 * response carries no CORS header.
 *
 * Run with `npm test`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { handleAdminRequest } from "../src/adminService.ts";

const ADMIN_KEY = "test-admin-key";

function saveDb(rows) {
  return {
    prepare(sql) {
      return {
        async all() {
          if (!/MAX\(id\)/.test(sql)) return { results: [] };
          const latest = new Map();
          rows.forEach((row, index) => {
            const previous = latest.get(row.uuid);
            if (!previous || row.id > previous.id) latest.set(row.uuid, { ...row, index });
          });
          return {
            results: [...latest.values()]
              .sort((left, right) => left.uuid.localeCompare(right.uuid))
              .map((row) => ({
                uuid: row.uuid,
                save: row.save_blob,
                saved_at: row.created_at,
              })),
          };
        },
      };
    },
  };
}

async function call(db, path, { method = "GET", adminKey = ADMIN_KEY, headerKey = ADMIN_KEY } = {}) {
  const headers = headerKey === null ? {} : { "x-admin-key": headerKey };
  const request = new Request(`https://worker.test${path}`, { method, headers });
  const configuredKey = adminKey === null ? undefined : adminKey;
  const response = await handleAdminRequest(request, { db, adminKey: configuredKey }, path);
  assert.ok(response, `expected an answer for ${path}`);
  return { status: response.status, headers: response.headers, body: await response.json() };
}

test("the admin saves route keeps only the newest save of each account", async () => {
  const db = saveDb([
    { id: 1, uuid: "a", save_blob: "old-a", created_at: "2026-12-01 10:00:00" },
    { id: 3, uuid: "a", save_blob: "new-a", created_at: "2026-12-03 10:00:00" },
    { id: 2, uuid: "b", save_blob: "only-b", created_at: "2026-12-02 10:00:00" },
  ]);

  const result = await call(db, "/admin/saves/latest");
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal(result.body.count, 2);
  assert.deepEqual(
    result.body.saves.map((row) => [row.uuid, row.save]),
    [
      ["a", "new-a"],
      ["b", "only-b"],
    ]
  );
  assert.equal(result.body.saves[0].saved_at, "2026-12-03 10:00:00");
});

test("the admin saves route requires the administration key and GET", async () => {
  const db = saveDb([]);
  assert.equal((await call(db, "/admin/saves/latest", { headerKey: null })).status, 401);
  assert.equal((await call(db, "/admin/saves/latest", { headerKey: "wrong" })).status, 403);
  assert.equal((await call(db, "/admin/saves/latest", { adminKey: null })).status, 503);
  assert.equal((await call(db, "/admin/saves/latest", { method: "POST" })).status, 405);
});
