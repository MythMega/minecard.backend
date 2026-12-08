/**
 * User reports - the "rapport d'erreur" and the "rapport d'état" of the game.
 *
 * Reference: `sql/schema/16-user-reports.sql`, `doc/reports.md`, and the game side
 * (`js/UI/views/SettingsView.js` for the button, `js/utils/ErrorReport.js` for the text).
 *
 * WHAT IT STORES
 *   Two kinds of report reach this table:
 *     `error` a failure the game caught (the crash dialog the player was shown);
 *     `state` the voluntary status report of the settings panel - no failure, just the console
 *             (info lines included), the visible view and the browser, for the bugs nobody throws
 *             on: a button hidden behind an overlay, a stylesheet a device renders wrong, ...
 *   The text is stored as-is. The envelope (uuid, date, type, code, done, note) is the only fixed
 *   part, so a new probe in the report does not need a migration. The `note` is the one field the
 *   PLAYER writes: a few words typed in the settings, capped at 250 characters
 *   (`sql/schema/17-user-report-note.sql`).
 *
 * THE CODE
 *   A 16 character A-Z0-9 token, PRIMARY KEY of the row, generated here with
 *   `crypto.getRandomValues` (no dependency). It is what the player gets back and what the admin
 *   page opens, downloads and closes a report with. It also makes the route IDEMPOTENT: the same
 *   player sending the same text twice gets the SAME code back, and no second row is written -
 *   a player who taps "envoyer" again, or whose request is retried by the browser, cannot flood
 *   the table.
 *
 * WHO MAY DO WHAT
 *   - `POST /reports` is public in the sense that any player may send one, but it authenticates
 *     the `uuid` + `auth_code` pair first: a report is always attributed to a real account, and
 *     an anonymous script cannot write rows.
 *   - Everything under `/admin/reports` needs the `x-admin-key` header (the same secret as the
 *     backup routes). Unlike the backup dump, these answers carry CORS headers: the admin page is
 *     a static page of the game, so the operator reads the reports from their browser.
 *
 * ROUTES
 *   POST /reports                 { uuid, auth_code, type, text, note? } -> { ok, code, created }
 *   GET  /admin/reports?status&page     pending|done, 20 per page       -> { ok, ..., reports }
 *   GET  /admin/reports/one?code        one report, full text           -> { ok, report }
 *   POST /admin/reports/done            { code, done }                  -> { ok, code, done }
 */

import { checkAdminKey } from "./adminService.ts";
import { authenticateForWrite, isWellFormedAuth, UUID_PATTERN } from "./authService.ts";

/** Reports listed per page of the admin page. */
export const REPORTS_PAGE_SIZE = 20;

/** Largest report accepted, in bytes once encoded as UTF-8. */
const MAX_REPORT_BYTES = 64000;

/**
 * Largest note a report may carry, in characters.
 *
 * Mirrors the `CHECK` of `sql/schema/17-user-report-note.sql`, the `maxlength` of the game field and
 * the cap of the admin page: one number, four places, and this is the one that answers a 400.
 */
const MAX_NOTE_CHARS = 250;

/** Kinds the `type` column accepts (`sql/schema/16-user-reports.sql`). */
const REPORT_TYPES = new Set(["error", "state"]);

/** Alphabet of the report code: upper-case letters and digits, nothing a font can confuse with `/`. */
const CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** Length of a report code, shared with the admin page and the game. */
export const REPORT_CODE_LENGTH = 16;

/** Codes tried before giving up, when the random one already exists. */
const CODE_ATTEMPTS = 5;

/** Characters of the report previewed in the admin list. */
const PREVIEW_CHARS = 160;

/**
 * CORS of these routes.
 *
 * The player's settings panel sends a report from the game page, and the admin page reads them
 * from the operator's browser: both cross an origin, so the answers have to be readable. The
 * administration key is still required, and it is the only thing that protects the rows.
 */
const PUBLIC_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Minecard-Env, x-admin-key",
};

/** Options of the report routes. */
export interface ReportContext {
  db: D1Database;
  /** Value of the `adminkey` secret; undefined when it was never configured. */
  adminKey: string | undefined;
}

/** One row of `userreport`, joined with the published card of its author. */
interface ReportRow {
  code: string;
  uuid: string;
  type: string;
  created_at: string;
  done: number;
  username: string | null;
  profile_picture_id: string | null;
  note?: string | null;
  preview?: string | null;
  text?: string;
}

/** One row as the admin page reads it: `done` as a boolean, no SQLite integer. */
interface ReportSummary {
  code: string;
  uuid: string;
  type: string;
  created_at: string;
  done: boolean;
  username: string | null;
  profile_picture_id: string | null;
  note: string;
  preview: string;
}

interface CountRow {
  total: number;
}

interface CodeRow {
  code: string;
}

function jsonResponse(
  data: unknown,
  status: number,
  headers: Record<string, string> = PUBLIC_HEADERS
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

/**
 * Reads a trimmed string field out of a parsed JSON body.
 *
 * @param {Record<string, unknown>} body - Parsed body.
 * @param {string} field - Field name.
 * @returns {string} The value, or an empty string.
 */
function readString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Reads a UUID out of a body field.
 *
 * @param {unknown} value - Raw value.
 * @returns {string} The normalized UUID, or an empty string.
 */
function readUuid(value: unknown): string {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return UUID_PATTERN.test(text) ? text : "";
}

/**
 * Builds one random report code.
 *
 * `crypto.getRandomValues` is the only randomness a Worker has without a dependency, and it is
 * the one that must be used here: a report code ends up in a public issue, so it has to be
 * unguessable enough that nobody can read a report they were not given.
 *
 * @returns {string} Sixteen characters of `A-Z0-9`.
 */
function buildReportCode(): string {
  const bytes = new Uint8Array(REPORT_CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const byte of bytes) {
    // 36 letters and digits: `byte % 36` is uniform enough for an identifier, and one byte per
    // character keeps the loop trivial.
    code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  }
  return code;
}

/**
 * Collapses a report text into the one-line preview of the admin list.
 *
 * @param {string|null} text - Stored text (already truncated by the query).
 * @returns {string} A single line of at most `PREVIEW_CHARS` characters.
 */
function buildPreview(text: string | null): string {
  const flat = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  return flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS - 1).trimEnd()}…` : flat;
}

/**
 * Counts the UTF-8 bytes of a text.
 *
 * @param {string} text - Text to measure.
 * @returns {number} Its size in bytes.
 */
function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * `POST /reports` - a player sends an error report or a status report.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<Response>} `{ ok, code, created }`, or an error.
 */
async function writeReport(request: Request, db: D1Database): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Méthode non autorisée." }, 405);
  }

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return jsonResponse({ error: "JSON invalide." }, 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonResponse({ error: "Corps de requête invalide." }, 400);
  }

  const body = parsed as Record<string, unknown>;
  const uuid = readUuid(body.uuid);
  const authCode = readString(body, "auth_code").toUpperCase();
  if (!isWellFormedAuth(uuid, authCode)) {
    return jsonResponse({ error: "Le champ 'uuid' ou 'auth_code' est invalide." }, 400);
  }

  const type = readString(body, "type").toLowerCase();
  if (!REPORT_TYPES.has(type)) {
    return jsonResponse({ error: "Le champ 'type' doit valoir 'error' ou 'state'." }, 400);
  }

  const text = typeof body.text === "string" ? body.text : "";
  if (text.trim() === "") {
    return jsonResponse({ error: "Le champ 'text' est requis." }, 400);
  }
  if (byteLength(text) > MAX_REPORT_BYTES) {
    return jsonResponse({ error: "Le rapport est trop volumineux." }, 413);
  }

  // The player's own words, optional. Refused rather than truncated: a note cut in the middle of
  // its sentence reads as a bug of the report, and the field is capped on the game side anyway.
  const note = readString(body, "note");
  if (note.length > MAX_NOTE_CHARS) {
    return jsonResponse(
      { error: `Le champ 'note' ne doit pas dépasser ${MAX_NOTE_CHARS} caractères.` },
      400
    );
  }

  try {
    if (!(await authenticateForWrite(db, uuid, authCode))) {
      return jsonResponse({ error: "Code d'authentification invalide." }, 403);
    }
  } catch (error) {
    console.error("User report authentication failed:", error);
    return jsonResponse({ error: "L'authentification a échoué." }, 500);
  }

  try {
    // Idempotence: the very same report from the very same player is one row, whatever the number
    // of taps, retries or reloads. The player gets the code of the row that already exists.
    const existing = await db
      .prepare(
        "SELECT code FROM userreport WHERE uuid = ? AND type = ? AND text = ? AND note = ? LIMIT 1"
      )
      .bind(uuid, type, text, note)
      .first<CodeRow>();
    if (existing?.code) {
      return jsonResponse({ ok: true, code: existing.code, created: false }, 200);
    }

    const createdAt = new Date().toISOString();
    for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
      const code = buildReportCode();
      try {
        await db
          .prepare(
            "INSERT INTO userreport (code, uuid, created_at, type, text, note, done) " +
              "VALUES (?, ?, ?, ?, ?, ?, 0)"
          )
          .bind(code, uuid, createdAt, type, text, note)
          .run();
        return jsonResponse({ ok: true, code, created: true }, 200);
      } catch (collision) {
        // A code collision is the only error worth retrying: any other failure (a missing table,
        // a closed database) would fail again with a fresh code, so it is reported as such.
        const taken = await db
          .prepare("SELECT code FROM userreport WHERE code = ?")
          .bind(code)
          .first<CodeRow>();
        if (!taken) throw collision;
      }
    }

    return jsonResponse({ error: "Le code du rapport n'a pas pu être généré." }, 500);
  } catch (error) {
    console.error("User report write failed:", error);
    return jsonResponse({ error: "Le rapport n'a pas pu être enregistré." }, 500);
  }
}

/**
 * `GET /admin/reports?status=pending|done&page=1` - the reports of one list, newest first.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<Response>} The page of reports, with the total and the number of pages.
 */
async function listReports(request: Request, db: D1Database): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse({ error: "Méthode non autorisée." }, 405);
  }

  const url = new URL(request.url);
  const status = (url.searchParams.get("status") ?? "pending").trim().toLowerCase();
  if (status !== "pending" && status !== "done") {
    return jsonResponse({ error: "Le paramètre 'status' doit valoir 'pending' ou 'done'." }, 400);
  }
  const doneFlag = status === "done" ? 1 : 0;

  const rawPage = Number(url.searchParams.get("page") ?? "1");
  let page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;

  try {
    const countRow = await db
      .prepare("SELECT COUNT(*) AS total FROM userreport WHERE done = ?")
      .bind(doneFlag)
      .first<CountRow>();
    const total = Math.max(0, Math.trunc(Number(countRow?.total) || 0));
    const pages = Math.ceil(total / REPORTS_PAGE_SIZE);
    // A page past the end falls back to the last one holding rows, so a report closed while the
    // operator sits on the last page does not empty the screen.
    if (pages > 0 && page > pages) page = pages;

    const offset = (page - 1) * REPORTS_PAGE_SIZE;
    const rows = await db
      .prepare(
        `SELECT r.code, r.uuid, r.type, r.created_at, r.done, r.note,
                c.username, c.profile_picture_id, substr(r.text, 1, 400) AS preview
         FROM userreport r
         LEFT JOIN cards c ON c.uuid = r.uuid
         WHERE r.done = ?
         ORDER BY r.created_at DESC, r.code DESC
         LIMIT ? OFFSET ?`
      )
      .bind(doneFlag, REPORTS_PAGE_SIZE, offset)
      .all<ReportRow>();

    const reports: ReportSummary[] = (rows.results ?? []).map((row) => ({
      code: String(row.code ?? ""),
      uuid: String(row.uuid ?? ""),
      type: String(row.type ?? ""),
      created_at: String(row.created_at ?? ""),
      done: Number(row.done) === 1,
      username: row.username ?? null,
      profile_picture_id: row.profile_picture_id ?? null,
      note: String(row.note ?? ""),
      preview: buildPreview(row.preview ?? null),
    }));

    return jsonResponse(
      { ok: true, status, page, pages, total, limit: REPORTS_PAGE_SIZE, reports },
      200
    );
  } catch (error) {
    console.error("User report list failed:", error);
    return jsonResponse({ error: "Les rapports n'ont pas pu être lus." }, 500);
  }
}

/**
 * `GET /admin/reports/one?code=…` - one report with its whole text.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<Response>} The report, or 404 when the code is unknown.
 */
async function readReport(request: Request, db: D1Database): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse({ error: "Méthode non autorisée." }, 405);
  }

  const url = new URL(request.url);
  const code = (url.searchParams.get("code") ?? "").trim().toUpperCase();
  if (!new RegExp(`^[A-Z0-9]{${REPORT_CODE_LENGTH}}$`).test(code)) {
    return jsonResponse({ error: "Paramètre 'code' invalide." }, 400);
  }

  try {
    const row = await db
      .prepare(
        `SELECT r.code, r.uuid, r.type, r.created_at, r.done, r.note,
                c.username, c.profile_picture_id, r.text
         FROM userreport r
         LEFT JOIN cards c ON c.uuid = r.uuid
         WHERE r.code = ?`
      )
      .bind(code)
      .first<ReportRow>();
    if (!row) {
      return jsonResponse({ error: "Ce rapport est introuvable." }, 404);
    }

    return jsonResponse(
      {
        ok: true,
        report: {
          code: String(row.code ?? ""),
          uuid: String(row.uuid ?? ""),
          type: String(row.type ?? ""),
          created_at: String(row.created_at ?? ""),
          done: Number(row.done) === 1,
          username: row.username ?? null,
          profile_picture_id: row.profile_picture_id ?? null,
          note: String(row.note ?? ""),
          text: String(row.text ?? ""),
        },
      },
      200
    );
  } catch (error) {
    console.error("User report read failed:", error);
    return jsonResponse({ error: "Le rapport n'a pas pu être lu." }, 500);
  }
}

/**
 * `POST /admin/reports/done` - closes a report, or reopens it.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<Response>} `{ ok, code, done }`, or 404 when the code is unknown.
 */
async function setReportDone(request: Request, db: D1Database): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Méthode non autorisée." }, 405);
  }

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return jsonResponse({ error: "JSON invalide." }, 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonResponse({ error: "Corps de requête invalide." }, 400);
  }

  const body = parsed as Record<string, unknown>;
  const code = readString(body, "code").toUpperCase();
  if (!new RegExp(`^[A-Z0-9]{${REPORT_CODE_LENGTH}}$`).test(code)) {
    return jsonResponse({ error: "Paramètre 'code' invalide." }, 400);
  }
  if (typeof body.done !== "boolean") {
    return jsonResponse({ error: "Le champ 'done' doit être un booléen." }, 400);
  }
  const done = body.done;

  try {
    // Existence first: `UPDATE` answers no row count through this binding, and a 404 has to mean
    // "unknown code", not "it did not change".
    const existing = await db
      .prepare("SELECT code FROM userreport WHERE code = ?")
      .bind(code)
      .first<CodeRow>();
    if (!existing) {
      return jsonResponse({ error: "Ce rapport est introuvable." }, 404);
    }

    await db
      .prepare("UPDATE userreport SET done = ? WHERE code = ?")
      .bind(done ? 1 : 0, code)
      .run();
    return jsonResponse({ ok: true, code, done }, 200);
  } catch (error) {
    console.error("User report update failed:", error);
    return jsonResponse({ error: "Le rapport n'a pas pu être mis à jour." }, 500);
  }
}

/**
 * Answers 401/403/503 with the CORS headers, when the caller may not read the reports.
 *
 * The refusal of `adminService` is built for a terminal and carries no CORS header: re-wrapping it
 * here keeps ONE set of messages for the whole administration API, and the admin page can still
 * read what went wrong instead of seeing an opaque network error.
 *
 * @param {Request} request - Incoming request.
 * @param {string|undefined} adminKey - Configured key.
 * @returns {Promise<Response|null>} The refusal, or null when the caller may continue.
 */
async function adminRefusal(
  request: Request,
  adminKey: string | undefined
): Promise<Response | null> {
  const refusal = checkAdminKey(request, adminKey);
  if (!refusal) return null;
  let payload: unknown = { error: "Accès refusé." };
  try {
    payload = await refusal.json();
  } catch {
    // The generic message above is enough: the status carries the reason.
  }
  return jsonResponse(payload, refusal.status);
}

/**
 * Answers the report routes.
 *
 * @param {Request} request - Incoming request.
 * @param {ReportContext} context - D1 binding and configured administration key.
 * @param {string} path - Normalized pathname (no trailing slash).
 * @returns {Promise<Response|null>} The response, or null for any other path.
 */
export async function handleReportRequest(
  request: Request,
  context: ReportContext,
  path: string
): Promise<Response | null> {
  if (path === "/reports") {
    return writeReport(request, context.db);
  }
  if (!path.startsWith("/admin/reports")) return null;

  const refusal = await adminRefusal(request, context.adminKey);
  if (refusal) return refusal;

  if (path === "/admin/reports") {
    return listReports(request, context.db);
  }
  if (path === "/admin/reports/one") {
    return readReport(request, context.db);
  }
  if (path === "/admin/reports/done") {
    return setReportDone(request, context.db);
  }
  return jsonResponse({ error: "Route introuvable." }, 404);
}
