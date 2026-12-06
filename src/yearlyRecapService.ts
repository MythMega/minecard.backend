/**
 * Yearly recap ("Block Recap") - the community tab of `blockyrecap.html`.
 *
 * Two routes:
 *   GET  /yearlyrecap?year=YYYY          PUBLIC, CORS enabled: the stored row.
 *   POST /admin/yearlyrecap?year=YYYY    ADMIN (x-admin-key): recompute and store it.
 *
 * WHY A TABLE
 *   The page must not aggregate production data per visit. `POST` scans the dated tables once
 *   (`trades`, `like_daily_target`, `booster_openings`, `booster_picks`) and writes one JSON
 *   document; `GET` is then a primary-key read. A new year is a new row, never a subtraction of a
 *   previous recap: the source rows keep their dates, so a recomputation stays exact.
 *
 * PERIOD
 *   January 1st up to the start day of the recap window (December 6 by default). It can be
 *   overridden with `?from=YYYY-MM-DD&until=YYYY-MM-DD`, which is what
 *   `tools/yearly_recap.bat` passes when the window of `settings/config.json` changes. The end day
 *   is exclusive, like every `created_at < …` comparison of the worker.
 *
 * WHAT IS COUNTED
 *   - users: accounts created before the end of the period, and the ones created inside it;
 *   - trades: COMPLETED trades whose closing date falls inside the period, per rarity;
 *   - likes: `like_daily_target` rows written inside the period (one per like sent);
 *   - boosters: `booster_openings` uploaded inside the period, per extension;
 *   - friend picks: `booster_picks` taken inside the period, per rarity.
 *
 *   The blocked-mined total has no dated server-side row (`cards.block_mined` is a lifetime
 *   counter), so it is deliberately left out instead of printing a misleading lifetime number.
 *
 * Reference: `sql/schema/14-yearly-recap.sql` and `docs/yearly-recap.md` of the game repository.
 */

import { checkAdminKey } from "./adminService";

/** Smallest year accepted, matching the first recap of the game. */
const MIN_YEAR = 2026;

/** Largest year accepted: keeps a typo from writing an absurd row. */
const MAX_YEAR = 9999;

/** Default first day of the covered period. */
const DEFAULT_START_MONTH_DAY = "01-01";

/** Default first day AFTER the covered period (the recap window opens on December 6). */
const DEFAULT_END_MONTH_DAY = "12-06";

/** CORS headers of the public read. The admin write is called from a terminal. */
const PUBLIC_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

/** One period, both days `YYYY-MM-DD`, the end exclusive. */
export interface RecapPeriod {
  from: string;
  to: string;
}

/** Community totals stored in `yearlyrecap.payload`. */
export interface YearlyRecapPayload {
  year: number;
  period: RecapPeriod;
  generatedAt: string;
  users: { total: number; new: number };
  trades: { total: number; byRarity: Record<string, number> };
  likes: { sent: number };
  boosters: { total: number; bySet: Record<string, number> };
  friendPicks: { total: number; byRarity: Record<string, number> };
}

/** Options of the recap routes. */
export interface YearlyRecapContext {
  db: D1Database;
  /** Value of the `adminkey` secret; undefined when it was never configured. */
  adminKey: string | undefined;
}

/** A row of `yearlyrecap`. */
interface RecapRow {
  year: number;
  period_from: string;
  period_to: string;
  generated_at: string;
  payload: string;
}

interface CountRow {
  total: number;
}

interface GroupRow {
  key: string | number;
  total: number;
}

function jsonResponse(
  data: unknown,
  status: number,
  headers: Record<string, string> = {}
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
 * Validates a `YYYY-MM-DD` day.
 *
 * @param {string|null} value - Query parameter.
 * @param {string} fallback - Day used when the value is missing or malformed.
 * @returns {string} A real calendar day.
 */
function readDay(value: string | null, fallback: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return fallback;
  const time = Date.parse(`${text}T00:00:00.000Z`);
  if (!Number.isFinite(time)) return fallback;
  return new Date(time).toISOString().slice(0, 10) === text ? text : fallback;
}

/**
 * Reads the requested year.
 *
 * @param {string|null} value - `year` query parameter.
 * @returns {number|null} The year, or null when it is not a valid recap year.
 */
function readYear(value: string | null): number | null {
  const year = Number(value);
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) return null;
  return year;
}

/**
 * Builds the default period of one year.
 *
 * @param {number} year - Recap year.
 * @returns {RecapPeriod} January 1st to December 6 (exclusive), by default.
 */
function defaultPeriod(year: number): RecapPeriod {
  return {
    from: `${year}-${DEFAULT_START_MONTH_DAY}`,
    to: `${year}-${DEFAULT_END_MONTH_DAY}`,
  };
}

/**
 * Converts a `YYYY-MM-DD` day into the `YYYY-MM-DD HH:MM:SS` form D1 stores.
 *
 * @param {string} day - Calendar day.
 * @returns {string} Midnight of that day.
 */
function sqlInstant(day: string): string {
  return `${day} 00:00:00`;
}

/**
 * Reads a `{ key: count }` map out of grouped rows.
 *
 * @param {GroupRow[]} rows - Rows with a `key` and a `total`.
 * @returns {Record<string, number>} The map, zeros dropped.
 */
function readGroups(rows: GroupRow[]): Record<string, number> {
  const result: Record<string, number> = {};
  rows.forEach((row) => {
    const key = String(row.key ?? "").trim();
    const total = Math.max(0, Math.trunc(Number(row.total) || 0));
    if (key !== "" && total > 0) result[key] = total;
  });
  return result;
}

/**
 * Sums a `{ key: count }` map.
 *
 * @param {Record<string, number>} map - Grouped counts.
 * @returns {number} The total.
 */
function sumGroups(map: Record<string, number>): number {
  return Object.values(map).reduce((sum, value) => sum + value, 0);
}

/**
 * Computes the community recap of one period.
 *
 * @param {D1Database} db - D1 binding.
 * @param {number} year - Recap year.
 * @param {RecapPeriod} period - Covered period, end exclusive.
 * @returns {Promise<YearlyRecapPayload>} The document stored in `yearlyrecap.payload`.
 */
export async function computeYearlyRecap(
  db: D1Database,
  year: number,
  period: RecapPeriod
): Promise<YearlyRecapPayload> {
  const from = sqlInstant(period.from);
  const to = sqlInstant(period.to);

  const usersTotal = await db
    .prepare("SELECT COUNT(*) AS total FROM users WHERE created_at < ?")
    .bind(to)
    .first<CountRow>();
  const usersNew = await db
    .prepare("SELECT COUNT(*) AS total FROM users WHERE created_at >= ? AND created_at < ?")
    .bind(from, to)
    .first<CountRow>();
  const trades = await db
    .prepare(
      `SELECT rarity AS key, COUNT(*) AS total
         FROM trades
        WHERE status = 'completed'
          AND COALESCE(closed_at, updated_at, created_at) >= ?
          AND COALESCE(closed_at, updated_at, created_at) < ?
        GROUP BY rarity`
    )
    .bind(from, to)
    .all<GroupRow>();
  const likes = await db
    .prepare("SELECT COUNT(*) AS total FROM like_daily_target WHERE created_at >= ? AND created_at < ?")
    .bind(from, to)
    .first<CountRow>();
  const boosters = await db
    .prepare(
      `SELECT set_id AS key, COUNT(*) AS total
         FROM booster_openings
        WHERE opened_at >= ? AND opened_at < ?
        GROUP BY set_id`
    )
    .bind(from, to)
    .all<GroupRow>();
  const picks = await db
    .prepare(
      `SELECT card_rarity AS key, COUNT(*) AS total
         FROM booster_picks
        WHERE picked_at >= ? AND picked_at < ?
        GROUP BY card_rarity`
    )
    .bind(from, to)
    .all<GroupRow>();

  const tradesByRarity = readGroups(trades.results ?? []);
  const boostersBySet = readGroups(boosters.results ?? []);
  const picksByRarity = readGroups(picks.results ?? []);

  return {
    year,
    period,
    generatedAt: new Date().toISOString(),
    users: {
      total: Math.max(0, Math.trunc(Number(usersTotal?.total) || 0)),
      new: Math.max(0, Math.trunc(Number(usersNew?.total) || 0)),
    },
    trades: { total: sumGroups(tradesByRarity), byRarity: tradesByRarity },
    likes: { sent: Math.max(0, Math.trunc(Number(likes?.total) || 0)) },
    boosters: { total: sumGroups(boostersBySet), bySet: boostersBySet },
    friendPicks: { total: sumGroups(picksByRarity), byRarity: picksByRarity },
  };
}

/**
 * Stores one computed recap.
 *
 * @param {D1Database} db - D1 binding.
 * @param {YearlyRecapPayload} recap - Document to store.
 * @returns {Promise<void>} Resolves once the row is written.
 */
async function storeRecap(db: D1Database, recap: YearlyRecapPayload): Promise<void> {
  await db
    .prepare(
      `INSERT INTO yearlyrecap (year, period_from, period_to, generated_at, payload)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(year) DO UPDATE SET
         period_from = excluded.period_from,
         period_to = excluded.period_to,
         generated_at = excluded.generated_at,
         payload = excluded.payload`
    )
    .bind(
      recap.year,
      recap.period.from,
      recap.period.to,
      recap.generatedAt,
      JSON.stringify(recap)
    )
    .run();
}

/**
 * `GET /yearlyrecap?year=…` - the stored community recap.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<Response>} The recap, or 404 while the year is not published.
 */
async function readRecap(request: Request, db: D1Database): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse({ error: "Méthode non autorisée." }, 405, PUBLIC_HEADERS);
  }
  const year = readYear(new URL(request.url).searchParams.get("year"));
  if (year === null) {
    return jsonResponse({ error: "Paramètre 'year' invalide." }, 400, PUBLIC_HEADERS);
  }

  let row: RecapRow | null;
  try {
    row = await db
      .prepare("SELECT year, period_from, period_to, generated_at, payload FROM yearlyrecap WHERE year = ?")
      .bind(year)
      .first<RecapRow>();
  } catch (error) {
    console.error("Yearly recap read failed:", error);
    return jsonResponse({ error: "La table 'yearlyrecap' est introuvable." }, 500, PUBLIC_HEADERS);
  }

  if (!row) {
    return jsonResponse({ error: "Récapitulatif non publié.", year }, 404, PUBLIC_HEADERS);
  }

  try {
    return jsonResponse({ recap: JSON.parse(row.payload) }, 200, PUBLIC_HEADERS);
  } catch (error) {
    console.error("Yearly recap payload is not valid JSON:", error);
    return jsonResponse({ error: "Récapitulatif illisible." }, 500, PUBLIC_HEADERS);
  }
}

/**
 * `POST /admin/yearlyrecap?year=…&from=…&until=…` - recomputes and stores one year.
 *
 * @param {Request} request - Incoming request.
 * @param {YearlyRecapContext} context - D1 binding and administration key.
 * @returns {Promise<Response>} The computed recap.
 */
async function writeRecap(request: Request, context: YearlyRecapContext): Promise<Response> {
  const refusal = checkAdminKey(request, context.adminKey);
  if (refusal) return refusal;
  if (request.method !== "POST") {
    return jsonResponse({ error: "Méthode non autorisée." }, 405);
  }

  const url = new URL(request.url);
  const year = readYear(url.searchParams.get("year"));
  if (year === null) {
    return jsonResponse({ error: "Paramètre 'year' invalide." }, 400);
  }

  const fallback = defaultPeriod(year);
  const period: RecapPeriod = {
    from: readDay(url.searchParams.get("from"), fallback.from),
    to: readDay(url.searchParams.get("until"), fallback.to),
  };
  if (period.to <= period.from) {
    return jsonResponse({ error: "La fin de la période doit suivre son début." }, 400);
  }

  try {
    const recap = await computeYearlyRecap(context.db, year, period);
    await storeRecap(context.db, recap);
    console.log(
      `Yearly recap ${year}: ${recap.users.total} users, ${recap.trades.total} trades, ` +
        `${recap.boosters.total} boosters, ${recap.friendPicks.total} friend picks.`
    );
    return jsonResponse({ recap }, 200);
  } catch (error) {
    console.error("Yearly recap computation failed:", error);
    return jsonResponse({ error: "Le calcul du récapitulatif a échoué." }, 500);
  }
}

/**
 * Answers the yearly recap routes.
 *
 * @param {Request} request - Incoming request.
 * @param {YearlyRecapContext} context - D1 binding and administration key.
 * @param {string} path - Normalized pathname (no trailing slash).
 * @returns {Promise<Response|null>} The response, or null for any other path.
 */
export async function handleYearlyRecapRequest(
  request: Request,
  context: YearlyRecapContext,
  path: string
): Promise<Response | null> {
  if (path === "/yearlyrecap") {
    return readRecap(request, context.db);
  }
  if (path === "/admin/yearlyrecap") {
    return writeRecap(request, context);
  }
  return null;
}
