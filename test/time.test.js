/**
 * UTC clock - regression tests of `GET /time`.
 *
 * The game reads this route during its boot, before the daily quota and the released extensions
 * are decided (`DateSyncManager`), so it must answer with the server time whatever the database
 * says, from any origin, and never be cached by a proxy. No framework: `node --test` and the
 * worker's own default export.
 *
 * Run with `npm test`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { handleTimeRequest } from "../src/timeService.ts";

/** Calls the route the way the router does, with a normalized path. */
function call(path, init = {}) {
  const normalized = path.replace(/\/+$/, "") || "/";
  const response = handleTimeRequest(new Request(`https://example.com${path}`, init), normalized);
  assert.ok(response, `expected /time to answer for ${path}`);
  return response;
}

test("GET /time answers the current UTC time in milliseconds", async () => {
  const before = Date.now();
  const response = await call("/time");
  const after = Date.now();

  assert.equal(response.status, 200);
  const body = await response.json();

  assert.equal(typeof body.now, "number");
  assert.ok(Number.isInteger(body.now));
  assert.ok(body.now >= before && body.now <= after, `expected ${body.now} between ${before} and ${after}`);
  assert.equal(body.unixtime, Math.floor(body.now / 1000));
  assert.equal(body.iso, new Date(body.now).toISOString());
});

test("GET /time is readable from the page and never served stale", async () => {
  const response = await call("/time");
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.match(response.headers.get("Content-Type"), /^application\/json/);
});

test("a trailing slash still reaches the clock", async () => {
  const response = await call("/time/");
  assert.equal(response.status, 200);
  assert.equal(typeof (await response.json()).now, "number");
});

test("the clock answers a CORS preflight", async () => {
  const response = await call("/time", { method: "OPTIONS" });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
});

test("a method other than GET is refused instead of answering a clock", async () => {
  const response = await call("/time", { method: "POST" });
  assert.equal(response.status, 405);
  assert.equal((await response.json()).error !== undefined, true);
});

test("every other path is left to the router", () => {
  assert.equal(handleTimeRequest(new Request("https://example.com/cards"), "/cards"), null);
});
