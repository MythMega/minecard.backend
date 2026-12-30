/**
 * Yearly recap ("Block Recap") - the community tab of `blockyrecap.html`.
 *
 * Routes:
 *   GET  /yearlyrecap?year=YYYY                 PUBLIC, CORS enabled: the stored row.
 *   POST /admin/yearlyrecap?year=YYYY           ADMIN (x-admin-key): recompute and store it.
 *   GET  /yearlyrecap/user?uuid=…[&year=YYYY]   PUBLIC, CORS enabled: a shared personal recap.
 *   POST /yearlyrecap/share                     PLAYER (uuid + auth_code): publish a year.
 *
 * THE SEASON IS ENFORCED HERE TOO
 *   The share route only accepts a year whose window is OPEN at the server instant (see
 *   `RECAP_SCHEDULE`), and never a year the window has not opened yet: the page itself hides every
 *   statistic during the preview, and a client that calls the route directly must meet the same
 *   rule.
 *
 * WHY A TABLE
 *   The page must not aggregate production data per visit. `POST` scans the dated tables once
 *   (`trades`, `like_daily_target`, `booster_openings`, `booster_picks`) and writes one JSON
 *   document; `GET` is then a primary-key read. A new year is a new row, never a subtraction of a
 *   previous recap: the source rows keep their dates, so a recomputation stays exact.
 *
 * PERIOD
 *   The whole calendar year: January 1st up to January 1st of the next year (end exclusive), so
 *   December 31st is included. It can be overridden with
 *   `?from=YYYY-MM-DD&until=YYYY-MM-DD`, which is what `tools/yearly_recap.bat` passes. The end day
 *   is exclusive, like every `created_at < …` comparison of the worker.
 *
 * WHAT IS COUNTED
 *   - users: accounts created before the end of the period, and the ones created inside it;
 *   - trades: COMPLETED trades whose closing date falls inside the period, per rarity;
 *   - likes: `like_daily_target` rows written inside the period (one per like sent);
 *   - boosters: `booster_opened_stats` for the year (one row per year and extension, incremented
 *     when an opening is uploaded - see `src/pickService.ts`), plus the historical offset of
 *     `yearlyRecapOffsets.json`; a custom period that is not the full year falls back to
 *     `booster_openings` inside that period;
 *   - friend picks: `booster_picks` taken inside the period, per rarity;
 *   - mine picks, blocks mined and trophies: lifetime counters read from the latest save of
 *     every account by `tools/yearly_recap.bat` (sent in the POST body); the year takes the
 *     difference with the `lifetime` snapshot stored in the previous year's recap (2026 is the
 *     first year and keeps the whole total);
 *   - points: lifetime sum of `cards.points` (the value shown on profile cards). It follows the
 *     same previous-year subtraction through the stored `lifetime` snapshot.
 *
 * OFFSETS
 *   The recorded totals only exist since the database was introduced: the packs opened before it
 *   are missing from every total. `yearlyRecapOffsets.json` carries that debt per recap year and
 *   per extension, and it is added by the ADMIN
 *   computation only - the `POST /admin/yearlyrecap` that `tools/yearly_recap.bat` sends. The
 *   published row therefore already contains it, and the public `GET` serves the row untouched.
 *
 * Reference: `sql/schema/14-yearly-recap.sql` and `docs/yearly-recap.md` of the game repository.
 */

import { checkAdminKey } from "./adminService.ts";
import { authenticateForWrite, isWellFormedAuth, UUID_PATTERN } from "./authService.ts";
import recapOffsets from "./yearlyRecapOffsets.json" with { type: "json" };

/** Smallest year accepted, matching the first recap of the game. */
const MIN_YEAR = 2026;

/** Largest year accepted: keeps a typo from writing an absurd row. */
const MAX_YEAR = 9999;

/**
 * Seasonal window of a recap, mirroring `yearlyRecap` of the game's `settings/config.json`.
 *
 * The game decides when the PAGE shows a year (`YearlyRecapManager` in
 * `projets/minecards/js/business/YearlyRecapManager.js`), and this copy decides when a share may be
 * WRITTEN. Both must agree: during the preview the page shows a countdown and no statistic at all,
 * so a client calling the route directly must not be able to publish one. Moving the window in the
 * configuration therefore means moving it here too.
 */
export const RECAP_SCHEDULE = {
  firstYear: 2026,
  startMonth: 12,
  startDay: 19,
  endMonth: 12,
  endDay: 31,
} as const;

/** One recap window, in epoch milliseconds, end inclusive. */
export interface RecapWindow {
  year: number;
  start: number;
  end: number;
}

/**
 * Builds the window of one recap year.
 *
 * The end is the last millisecond of `endDay`, so the whole closing day belongs to the window. A
 * window that closes before it opens (`12-20` to `01-05`) runs into the NEXT year, which keeps a
 * winter window configurable without touching this file.
 *
 * @param {number} year - Year the window opens for.
 * @returns {RecapWindow} The window, in epoch milliseconds.
 */
export function windowForRecapYear(year: number): RecapWindow {
  const { startMonth, startDay, endMonth, endDay } = RECAP_SCHEDULE;
  const start = Date.UTC(year, startMonth - 1, startDay);
  let end = Date.UTC(year, endMonth - 1, endDay + 1) - 1;
  if (end < start) {
    end = Date.UTC(year + 1, endMonth - 1, endDay + 1) - 1;
  }
  return { year, start, end };
}

/**
 * Reads the recap window open at one instant.
 *
 * The current and the previous calendar year are both tested, so January of a window running into
 * the next year still belongs to the year that opened it.
 *
 * @param {number} nowMs - Instant to test, in epoch milliseconds.
 * @returns {RecapWindow|null} The open window, or null outside every window.
 */
export function openRecapWindowAt(nowMs: number): RecapWindow | null {
  if (!Number.isFinite(nowMs) || nowMs <= 0) return null;
  const currentYear = new Date(nowMs).getUTCFullYear();
  const candidates = [currentYear, currentYear - 1]
    .filter((year) => year >= RECAP_SCHEDULE.firstYear)
    .map((year) => windowForRecapYear(year))
    .filter((window) => nowMs >= window.start && nowMs <= window.end);
  candidates.sort((left, right) => right.start - left.start || right.year - left.year);
  return candidates[0] ?? null;
}

/**
 * Tells whether the recap of one year may be published at one instant.
 *
 * Same rule as `YearlyRecapManager.canShareYear()` in the game: a year older than the open one
 * stays shareable for as long as the window is open, a future year never is, and outside every
 * window nothing may be published at all.
 *
 * @param {number} year - Year whose recap would be published.
 * @param {number} nowMs - Instant to test, in epoch milliseconds.
 * @returns {boolean} True when the share is allowed.
 */
export function canShareRecapYear(year: number, nowMs: number): boolean {
  const open = openRecapWindowAt(nowMs);
  return Boolean(
    open &&
      Number.isInteger(year) &&
      year >= RECAP_SCHEDULE.firstYear &&
      year <= open.year
  );
}

/** Default first day of the covered period. */
const DEFAULT_START_MONTH_DAY = "01-01";

/** Default first day AFTER the covered period: January 1st of the next year. */
const DEFAULT_END_MONTH_DAY = "01-01";

/** CORS headers of the public read. The admin write is called from a terminal. */
const PUBLIC_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Minecard-Env",
};

/** One period, both days `YYYY-MM-DD`, the end exclusive. */
export interface RecapPeriod {
  from: string;
  to: string;
}

/** Lifetime counters of the community, stored so the next year can subtract them. */
export interface LifetimeStats {
  minePicks: { total: number; byRarity: Record<string, number> };
  blocks: { total: number; byKind: Record<string, number> };
  points: { total: number };
  trophies: { total: number };
}

/** Community totals stored in `yearlyrecap.payload`. */
export interface YearlyRecapPayload {
  year: number;
  period: RecapPeriod;
  generatedAt: string;
  users: { total: number; new: number };
  trades: { total: number; byRarity: Record<string, number> };
  likes: { sent: number };
  boosters: { total: number; bySet: Record<string, number>; godpacks: number };
  friendPicks: { total: number; byRarity: Record<string, number> };
  minePicks: { total: number; byRarity: Record<string, number> };
  blocks: { total: number; byKind: Record<string, number> };
  points: { total: number };
  trophies: { total: number };
  /** Lifetime snapshot taken when the year was published, used by the next year. */
  lifetime: LifetimeStats;
}

/** Lifetime counters read from the saves by the batch script. */
export interface RecapSavesInput {
  minePicksByRarity: Record<string, number>;
  blocksByKind: Record<string, number>;
  trophies: number;
}

/** Extra booster openings of one year, keyed by extension. */
interface RecapOffset {
  boostersBySet?: Record<string, number>;
}

/** Offsets per recap year (`"2026"`), read from `yearlyRecapOffsets.json`. */
const BOOSTER_OFFSETS: Record<string, RecapOffset> = recapOffsets;

/** Options of the recap routes. */
export interface YearlyRecapContext {
  db: D1Database;
  /** Value of the `adminkey` secret; undefined when it was never configured. */
  adminKey: string | undefined;
}

/** Largest public personal document accepted by the share route, in bytes. */
const MAX_SHARED_STATS_BYTES = 64000;

/** A row of `yearlyrecap_user`. */
interface SharedRecapRow {
  year: number;
  uuid: string;
  generated_at: string;
  payload: string;
}

interface SharedYearRow {
  year: number;
}

/**
 * A shared personal recap. The shape is deliberately open: the page sends everything it shows,
 * so adding a displayed statistic does not require a worker change.
 */
export interface SharedRecapStats {
  version?: number;
  year?: number;
  generatedAt?: string;
  period?: RecapPeriod;
  profile?: {
    name?: string;
    title?: string;
    titleText?: string;
    icon?: string;
    photo?: string;
    level?: number | null;
    progress?: number;
  };
  counters?: Record<string, unknown>;
  friends?: Array<{ uuid?: string; name?: string; avatar?: string; xp?: number }>;
  stars?: number;
  [key: string]: unknown;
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
 * @returns {RecapPeriod} January 1st to January 1st of the next year (end exclusive), by default.
 */
function defaultPeriod(year: number): RecapPeriod {
  return {
    from: `${year}-${DEFAULT_START_MONTH_DAY}`,
    to: `${year + 1}-${DEFAULT_END_MONTH_DAY}`,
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
 * Reads a `{ key: count }` map out of an untrusted JSON value.
 *
 * Keys are trimmed and bounded, values are non-negative whole numbers; anything else is dropped.
 *
 * @param {unknown} raw - Raw map.
 * @returns {Record<string, number>} The cleaned map, zeros dropped.
 */
function readCountMap(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(result).length >= 200) break;
    const name = key.trim();
    if (name === "" || name.length > 80) continue;
    const count = Math.max(0, Math.trunc(Number(value) || 0));
    if (count > 0) result[name] = count;
  }
  return result;
}

/**
 * Reads the lifetime counters sent by the batch script in the POST body.
 *
 * Expected shape: `{ minePicks: { byRarity }, blocks: { byKind }, trophies: { total } }`.
 * An empty body (older bat or direct call) yields empty counters instead of a refusal.
 *
 * @param {unknown} parsed - Parsed JSON body, or null when the body was empty.
 * @returns {RecapSavesInput|null} The counters, or null when the shape is unusable.
 */
function readSavesInput(parsed: unknown): RecapSavesInput | null {
  if (parsed === null) {
    return { minePicksByRarity: {}, blocksByKind: {}, trophies: 0 };
  }
  if (typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const body = parsed as Record<string, unknown>;
  const minePicks = body.minePicks && typeof body.minePicks === "object" ? body.minePicks : {};
  const blocks = body.blocks && typeof body.blocks === "object" ? body.blocks : {};
  const trophiesEntry = body.trophies;
  const trophiesValue =
    trophiesEntry && typeof trophiesEntry === "object"
      ? (trophiesEntry as Record<string, unknown>).total
      : trophiesEntry;
  return {
    minePicksByRarity: readCountMap((minePicks as Record<string, unknown>).byRarity),
    blocksByKind: readCountMap((blocks as Record<string, unknown>).byKind),
    trophies: Math.max(0, Math.trunc(Number(trophiesValue) || 0)),
  };
}

/**
 * Subtracts the lifetime snapshot of a previous year from the current one.
 *
 * @param {LifetimeStats} current - Lifetime counters now.
 * @param {LifetimeStats|null} previous - Snapshot stored by the previous year, or null.
 * @returns {LifetimeStats} The counters of the year (current when there is no baseline).
 */
export function subtractLifetime(current: LifetimeStats, previous: LifetimeStats | null): LifetimeStats {
  if (!previous) return current;
  const minePicksByRarity = subtractGroups(
    current.minePicks.byRarity ?? {},
    previous.minePicks?.byRarity ?? {}
  );
  const blocksByKind = subtractGroups(
    current.blocks.byKind ?? {},
    previous.blocks?.byKind ?? {}
  );
  return {
    minePicks: { total: sumGroups(minePicksByRarity), byRarity: minePicksByRarity },
    blocks: { total: sumGroups(blocksByKind), byKind: blocksByKind },
    points: { total: Math.max(0, (current.points?.total ?? 0) - (previous.points?.total ?? 0)) },
    trophies: {
      total: Math.max(0, (current.trophies?.total ?? 0) - (previous.trophies?.total ?? 0)),
    },
  };
}

/**
 * Subtracts two `{ key: count }` maps, never below zero.
 *
 * @param {Record<string, number>} after - Current map.
 * @param {Record<string, number>} before - Previous map.
 * @returns {Record<string, number>} The difference, zeros dropped.
 */
function subtractGroups(
  after: Record<string, number>,
  before: Record<string, number>
): Record<string, number> {
  const keys = new Set([...Object.keys(after), ...Object.keys(before)]);
  const map: Record<string, number> = {};
  keys.forEach((key) => {
    const difference = Math.max(0, (after[key] ?? 0) - (before[key] ?? 0));
    if (difference > 0) map[key] = difference;
  });
  return map;
}

/**
 * Adds the booster openings that predate the database to one document.
 *
 * It is added by the admin computation, before the row is stored: `yearlyrecap.payload` is the
 * community total the page reads, and a public `GET` returns it as is. Publishing a year
 * (`tools/yearly_recap.bat`) is therefore the only moment the debt is added - never twice, and
 * never on a read.
 *
 * @param {YearlyRecapPayload} recap - Stored or freshly computed document.
 * @returns {YearlyRecapPayload} A copy with the offsets added to `boosters.bySet` and
 *   `boosters.total` summed again, or the document itself when its year has no offset.
 */
export function applyRecapOffsets(recap: YearlyRecapPayload): YearlyRecapPayload {
  const offsets = BOOSTER_OFFSETS?.[String(recap?.year)]?.boostersBySet;
  if (!offsets || typeof offsets !== "object") return recap;

  const recorded = recap.boosters && typeof recap.boosters === "object" ? recap.boosters : null;
  const bySet =
    recorded?.bySet && typeof recorded.bySet === "object" ? { ...recorded.bySet } : {};
  let changed = false;

  Object.entries(offsets).forEach(([setId, value]) => {
    const extra = Math.max(0, Math.trunc(Number(value) || 0));
    if (setId.trim() === "" || extra <= 0) return;
    bySet[setId] = Math.max(0, Math.trunc(Number(bySet[setId]) || 0)) + extra;
    changed = true;
  });
  if (!changed) return recap;

  // Spreading the recorded block keeps the other booster fields of the publication.
  return {
    ...recap,
    boosters: { ...(recorded ?? {}), total: sumGroups(bySet), bySet },
  };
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
  period: RecapPeriod,
  savesInput: RecapSavesInput = { minePicksByRarity: {}, blocksByKind: {}, trophies: 0 }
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
  // A full calendar year is read from the yearly counters, which keep every opening even after
  // `booster_openings` trimmed an account to its ten newest packs. A custom period cannot be
  // sliced out of yearly rows, so it falls back to the dated openings of the period.
  const fullYear =
    period.from === `${year}-${DEFAULT_START_MONTH_DAY}` &&
    period.to === `${year + 1}-${DEFAULT_END_MONTH_DAY}`;
  const boosters = fullYear
    ? await db
        .prepare(
          `SELECT set_id AS key, opened AS total
             FROM booster_opened_stats
            WHERE year = ?`
        )
        .bind(year)
        .all<GroupRow>()
    : await db
        .prepare(
          `SELECT set_id AS key, COUNT(*) AS total
             FROM booster_openings
            WHERE opened_at >= ? AND opened_at < ?
            GROUP BY set_id`
        )
        .bind(from, to)
        .all<GroupRow>();
  const godpacks = fullYear
    ? await db
        .prepare(
          `SELECT COALESCE(SUM(godpacks), 0) AS total
             FROM booster_opened_stats
            WHERE year = ?`
        )
        .bind(year)
        .first<CountRow>()
    : await db
        .prepare(
          `SELECT COUNT(*) AS total
             FROM booster_openings
            WHERE opened_at >= ? AND opened_at < ?
              AND godpack = 1`
        )
        .bind(from, to)
        .first<CountRow>();
  const picks = await db
    .prepare(
      `SELECT card_rarity AS key, COUNT(*) AS total
         FROM booster_picks
        WHERE picked_at >= ? AND picked_at < ?
        GROUP BY card_rarity`
    )
    .bind(from, to)
    .all<GroupRow>();

  const cardsPoints = await db
    .prepare("SELECT COALESCE(SUM(points), 0) AS total FROM cards")
    .bind()
    .first<CountRow>();

  const tradesByRarity = readGroups(trades.results ?? []);
  const boostersBySet = readGroups(boosters.results ?? []);
  const picksByRarity = readGroups(picks.results ?? []);
  const minePicksByRarity = readCountMap(savesInput.minePicksByRarity);
  const blocksByKind = readCountMap(savesInput.blocksByKind);
  const currentLifetime: LifetimeStats = {
    minePicks: { total: sumGroups(minePicksByRarity), byRarity: minePicksByRarity },
    blocks: { total: sumGroups(blocksByKind), byKind: blocksByKind },
    points: { total: Math.max(0, Math.trunc(Number(cardsPoints?.total) || 0)) },
    trophies: { total: Math.max(0, Math.trunc(Number(savesInput.trophies) || 0)) },
  };

  // The previous year's stored snapshot is the baseline: 2026 is the first year, so it keeps
  // everything. A previous year without a snapshot (published before this feature) gives no
  // baseline either, and the year keeps the whole total rather than inventing a subtraction.
  let previousLifetime: LifetimeStats | null = null;
  if (year > MIN_YEAR) {
    try {
      const previous = await db
        .prepare("SELECT payload FROM yearlyrecap WHERE year = ?")
        .bind(year - 1)
        .first<{ payload: string }>();
      if (previous?.payload) {
        const parsed = JSON.parse(previous.payload) as { lifetime?: LifetimeStats };
        if (parsed?.lifetime && typeof parsed.lifetime === "object") {
          previousLifetime = parsed.lifetime;
        }
      }
    } catch (error) {
      console.error("Previous yearly recap baseline read failed:", error);
    }
  }
  const yearly = subtractLifetime(currentLifetime, previousLifetime);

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
    boosters: {
      total: sumGroups(boostersBySet),
      bySet: boostersBySet,
      godpacks: Math.max(0, Math.trunc(Number(godpacks?.total) || 0)),
    },
    friendPicks: { total: sumGroups(picksByRarity), byRarity: picksByRarity },
    minePicks: yearly.minePicks,
    blocks: yearly.blocks,
    points: yearly.points,
    trophies: yearly.trophies,
    lifetime: currentLifetime,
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

  let rawBody = "";
  try {
    rawBody = (await request.text()).trim();
  } catch {
    rawBody = "";
  }
  let savesInput: RecapSavesInput | null;
  if (rawBody === "") {
    savesInput = readSavesInput(null);
  } else {
    try {
      savesInput = readSavesInput(JSON.parse(rawBody));
    } catch {
      savesInput = null;
    }
  }
  if (savesInput === null) {
    return jsonResponse({ error: "Le corps de la requête est invalide." }, 400);
  }

  try {
    const computed = await computeYearlyRecap(context.db, year, period, savesInput);
    // The offset belongs to the publication, not to the read: the admin route stores the total the
    // page must show, and `GET` never adds anything to it.
    const recap = applyRecapOffsets(computed);
    await storeRecap(context.db, recap);
    console.log(
      `Yearly recap ${year}: ${recap.users.total} users, ${recap.trades.total} trades, ` +
        `${recap.boosters.total} boosters (${computed.boosters.total} recorded), ` +
        `${recap.boosters.godpacks} godpacks, ` +
        `${recap.friendPicks.total} friend picks.`
    );
    return jsonResponse({ recap }, 200);
  } catch (error) {
    console.error("Yearly recap computation failed:", error);
    return jsonResponse({ error: "Le calcul du récapitulatif a échoué." }, 500);
  }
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
 * Reads a UUID from a query parameter or a body field.
 *
 * @param {unknown} value - Raw value.
 * @returns {string} The normalized UUID, or an empty string.
 */
function readUuid(value: unknown): string {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return UUID_PATTERN.test(text) ? text : "";
}

/**
 * `GET /yearlyrecap/user?uuid=…&year=…` - one shared personal recap.
 *
 * Without `year`, the route answers the years the player already shared, which fills the year
 * picker of a visitor. The row is public: the UUID is the share identifier, not an authentication
 * secret, and it never exposes `auth_code`.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<Response>} The shared document, the year list, or an error.
 */
async function readSharedRecap(request: Request, db: D1Database): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse({ error: "Méthode non autorisée." }, 405, PUBLIC_HEADERS);
  }
  const url = new URL(request.url);
  const uuid = readUuid(url.searchParams.get("uuid"));
  if (uuid === "") {
    return jsonResponse({ error: "Paramètre 'uuid' invalide." }, 400, PUBLIC_HEADERS);
  }

  const rawYear = url.searchParams.get("year") ?? url.searchParams.get("yeah");
  if (rawYear === null || rawYear === "") {
    try {
      const rows = await db
        .prepare("SELECT year FROM yearlyrecap_user WHERE uuid = ? ORDER BY year ASC")
        .bind(uuid)
        .all<SharedYearRow>();
      const years = (rows.results ?? [])
        .map((row) => Math.max(0, Math.trunc(Number(row.year) || 0)))
        .filter((year) => year > 0);
      return jsonResponse({ uuid, years }, 200, PUBLIC_HEADERS);
    } catch (error) {
      console.error("Shared yearly recap years read failed:", error);
      return jsonResponse({ error: "La table 'yearlyrecap_user' est introuvable." }, 500, PUBLIC_HEADERS);
    }
  }

  const year = readYear(rawYear);
  if (year === null) {
    return jsonResponse({ error: "Paramètre 'year' invalide." }, 400, PUBLIC_HEADERS);
  }

  let row: SharedRecapRow | null;
  try {
    row = await db
      .prepare("SELECT year, uuid, generated_at, payload FROM yearlyrecap_user WHERE year = ? AND uuid = ?")
      .bind(year, uuid)
      .first<SharedRecapRow>();
  } catch (error) {
    console.error("Shared yearly recap read failed:", error);
    return jsonResponse({ error: "La table 'yearlyrecap_user' est introuvable." }, 500, PUBLIC_HEADERS);
  }

  if (!row) {
    return jsonResponse({ error: "Récapitulatif partagé introuvable.", year }, 404, PUBLIC_HEADERS);
  }

  try {
    return jsonResponse(
      {
        year: row.year,
        uuid: row.uuid,
        generatedAt: row.generated_at,
        stats: JSON.parse(row.payload),
      },
      200,
      PUBLIC_HEADERS
    );
  } catch (error) {
    console.error("Shared yearly recap payload is not valid JSON:", error);
    return jsonResponse({ error: "Récapitulatif partagé illisible." }, 500, PUBLIC_HEADERS);
  }
}

/** Day pattern of a recap period bound. */
const RECAP_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Tells whether a value is a plain JSON object.
 *
 * @param {unknown} value - Value to test.
 * @returns {boolean} True for an object that is not null and not an array.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Tells whether a value is a real `YYYY-MM-DD` day inside one recap year.
 *
 * @param {unknown} value - Day to test.
 * @param {number} year - Recap year.
 * @returns {boolean} True when the day exists and belongs to the year.
 */
function isDayInRecapYear(value: unknown, year: number): value is string {
  if (typeof value !== "string" || !RECAP_DAY_PATTERN.test(value)) return false;
  if (value < `${year}-01-01` || value > `${year}-12-31`) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * Checks that a shared stats document does not contradict the year it is published under.
 *
 * The server owns the envelope (`version`, `year`, `generatedAt`), but overwriting a lie still
 * stores it beside the real year: a body that labels itself 1999 under 2026, or a period that
 * reaches January of the next year, is refused instead of silently accepted. The displayed
 * statistics stay open (a new one needs no worker change); their known shapes are checked.
 *
 * @param {unknown} stats - `stats` field of the share body.
 * @param {number} year - Recap year the body is published under.
 * @returns {string|null} The refusal message, or null when the document is consistent.
 */
function validateSharedStats(stats: unknown, year: number): string | null {
  if (!isPlainRecord(stats)) return "Le champ 'stats' est requis.";
  if (stats.year !== undefined && stats.year !== year) {
    return "L'année du document ne correspond pas à l'année partagée.";
  }
  if (stats.period !== undefined && stats.period !== null) {
    if (!isPlainRecord(stats.period)) return "La période du récapitulatif est invalide.";
    const { from, to } = stats.period;
    if (!isDayInRecapYear(from, year) || !isDayInRecapYear(to, year) || from > to) {
      return "La période du récapitulatif doit rester dans l'année partagée.";
    }
  }
  if (stats.profile !== undefined) {
    if (!isPlainRecord(stats.profile)) {
      return "Le profil du récapitulatif est invalide.";
    }
    const profile = stats.profile;
    const textFields = ["name", "title", "titleText", "icon", "photo"];
    if (textFields.some((field) => profile[field] !== undefined && typeof profile[field] !== "string")) {
      return "Un champ texte du profil du récapitulatif est invalide.";
    }
    const { level, progress } = profile;
    if (
      level !== undefined &&
      level !== null &&
      (!Number.isInteger(level) || (level as number) <= 0)
    ) {
      return "Le niveau du profil du récapitulatif est invalide.";
    }
    if (
      progress !== undefined &&
      (typeof progress !== "number" ||
        !Number.isFinite(progress) ||
        progress < 0 ||
        progress > 1)
    ) {
      return "La progression du profil du récapitulatif est invalide.";
    }
  }
  if (stats.counters !== undefined && !isPlainRecord(stats.counters)) {
    return "Les compteurs du récapitulatif sont invalides.";
  }
  if (stats.friends !== undefined) {
    if (
      !Array.isArray(stats.friends) ||
      stats.friends.length > 5 ||
      !stats.friends.every(isPlainRecord)
    ) {
      return "La liste d'amis du récapitulatif est invalide.";
    }
  }
  if (stats.stars !== undefined) {
    if (!Number.isInteger(stats.stars) || (stats.stars as number) < 0) {
      return "Le nombre d'étoiles du récapitulatif est invalide.";
    }
  }
  return null;
}

/**
 * `POST /yearlyrecap/share` - publishes the personal recap of one year.
 *
 * The body carries the same `uuid`/`auth_code` pair as the other private writes, plus a `stats`
 * document built by the page. The server overwrites `year` and `generatedAt`, caps the document
 * size, and upserts one row per (year, uuid).
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<Response>} The stored share, or a refusal.
 */
async function writeSharedRecap(
  request: Request,
  db: D1Database,
  nowMs: number
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Méthode non autorisée." }, 405, PUBLIC_HEADERS);
  }

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return jsonResponse({ error: "JSON invalide." }, 400, PUBLIC_HEADERS);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonResponse({ error: "Corps de requête invalide." }, 400, PUBLIC_HEADERS);
  }

  const body = parsed as Record<string, unknown>;
  const uuid = readUuid(body.uuid);
  const authCode = readString(body, "auth_code").toUpperCase();
  if (!isWellFormedAuth(uuid, authCode)) {
    return jsonResponse({ error: "Le champ 'uuid' ou 'auth_code' est invalide." }, 400, PUBLIC_HEADERS);
  }

  const year = readYear(String(body.year ?? ""));
  if (year === null) {
    return jsonResponse({ error: "Paramètre 'year' invalide." }, 400, PUBLIC_HEADERS);
  }

  const statsError = validateSharedStats(body.stats, year);
  if (statsError !== null) {
    return jsonResponse({ error: statsError }, 400, PUBLIC_HEADERS);
  }
  const stats = body.stats as Record<string, unknown>;

  try {
    if (!(await authenticateForWrite(db, uuid, authCode))) {
      return jsonResponse({ error: "Code d'authentification invalide." }, 403, PUBLIC_HEADERS);
    }
  } catch (error) {
    console.error("Shared yearly recap authentication failed:", error);
    return jsonResponse({ error: "L'authentification a échoué." }, 500, PUBLIC_HEADERS);
  }

  // Checked AFTER the authentication on purpose: an unauthenticated caller learns nothing about
  // the season from this route.
  if (!canShareRecapYear(year, nowMs)) {
    return jsonResponse(
      { error: "Le récapitulatif de cette année n'est pas ouvert." },
      403,
      PUBLIC_HEADERS
    );
  }

  const generatedAt = new Date(nowMs).toISOString();
  let payload: string;
  try {
    // The server owns the envelope: a client cannot label its document with another format
    // version or another year. Only the displayed statistics come from the body, after
    // `validateSharedStats` checked that they do not contradict the year.
    payload = JSON.stringify({ ...stats, version: 1, year, generatedAt });
  } catch (error) {
    console.error("Shared yearly recap payload cannot be serialized:", error);
    return jsonResponse({ error: "Le récapitulatif n'est pas sérialisable." }, 400, PUBLIC_HEADERS);
  }
  if (new TextEncoder().encode(payload).length > MAX_SHARED_STATS_BYTES) {
    return jsonResponse({ error: "Le récapitulatif est trop volumineux." }, 413, PUBLIC_HEADERS);
  }

  try {
    await db
      .prepare(
        `INSERT INTO yearlyrecap_user (year, uuid, generated_at, payload)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(year, uuid) DO UPDATE SET
           generated_at = excluded.generated_at,
           payload = excluded.payload`
      )
      .bind(year, uuid, generatedAt, payload)
      .run();
    return jsonResponse({ ok: true, year, uuid, generatedAt }, 200, PUBLIC_HEADERS);
  } catch (error) {
    console.error("Shared yearly recap write failed:", error);
    return jsonResponse({ error: "Le partage n'a pas pu être enregistré." }, 500, PUBLIC_HEADERS);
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
  path: string,
  nowMs: number = Date.now()
): Promise<Response | null> {
  if (path === "/yearlyrecap/share") {
    return writeSharedRecap(request, context.db, nowMs);
  }
  if (path === "/yearlyrecap/user") {
    return readSharedRecap(request, context.db);
  }
  if (path === "/yearlyrecap") {
    return readRecap(request, context.db);
  }
  if (path === "/admin/yearlyrecap") {
    return writeRecap(request, context);
  }
  return null;
}
