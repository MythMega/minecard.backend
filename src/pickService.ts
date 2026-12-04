/**
 * Friend picks ("Picks d'amis") - MineCards backend.
 *
 * A Mine Pick board holds ten packs, and its first rows may be packs a followed
 * player really opened: the client asks for up to five, and each one is a pack of
 * a friend, less than 72 h old, with its five cards and the identity of the
 * player it comes from.
 *
 * WHY THE OPENINGS ARE UPLOADED
 *   The game keeps its last ten openings in `user_state["boosterHistory"]` (with
 *   the shareable code of each pack), but an online save is the deflate blob the
 *   game exports, not something the worker can read. `POST /picks/openings`
 *   therefore receives each opening after it was written, keyed by
 *   `(uuid, code)`, so a retry or a second device can never duplicate one, and
 *   the ten most recent of an account are kept.
 *
 * WHAT A FRIEND PICK IS
 *   `POST /picks/friends` receives the friend UUIDs the client drew (the same one
 *   may come up twice), plus the `uuid|code` identifiers of the packs that client
 *   already received in the last five days. For each friend, the last ten
 *   openings younger than 72 h are read; the ones already received are dropped,
 *   two picks can never be the same pack, and one is drawn at random among what
 *   is left. A friend with nothing fresh simply contributes nothing, and the
 *   client keeps an auto-generated pack in that row instead.
 *
 * AUTHENTICATION
 *   `uuid` + `auth_code`, exactly like the online saves (`src/authService.ts`):
 *   an upload may create the account row, a read needs an existing code.
 *
 * Reference: `sql/schema/12-friend-picks.sql` and `doc/friend-picks.md`.
 */

import { authenticateForRead, authenticateForWrite, isWellFormedAuth } from "./authService.ts";

/** Openings kept per account: the friend pick only ever reads the newest ones. */
export const OPENINGS_KEPT_PER_ACCOUNT = 10;

/** Maximum number of friend packs one request may return (the board has ten rows). */
export const FRIEND_PICKS_MAX = 5;

/** Maximum age of a pack a friend pick may take, in hours. */
export const FRIEND_PICK_MAX_AGE_HOURS = 72;

/** Maximum number of already-received identifiers a client may send. */
export const FRIEND_PICKS_MAX_SEEN = 500;

/** Maximum number of openings one upload may carry (the client keeps ten). */
const OPENINGS_SENT_MAX = 10;

/** Maximum number of card keys of one pack (a god pack is five, a guard rail is welcome). */
const CARD_KEYS_MAX = 12;

/** One stored opening row. */
interface OpeningRow {
  code: string;
  set_id: string;
  opened_at: string;
  godpack: number;
  cards: string;
}

/** Identity of a player, read from its published card. */
interface IdentityRow {
  uuid: string;
  username: string;
  profile_picture_id: string;
}

/** One opening as the client sends it. */
interface SentOpening {
  code: string;
  setId: string;
  openedAt: string;
  godpack: boolean;
  cards: string[];
}

/** Result of one pick route, wrapped into a JSON response by `index.ts`. */
export interface PickRouteResult {
  status: number;
  body: unknown;
}

/**
 * Reads a body field as a trimmed string.
 *
 * @param {Record<string, unknown>} body - Request body.
 * @param {string} field - Field name.
 * @returns {string} The value, or an empty string.
 */
function readString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Checks the shape of a code or an extension id.
 *
 * Both travel in a query string or a JSON body and end up in SQL parameters, but
 * they also end up in the `uuid|code` identifier the client stores: refusing
 * anything outside URL-safe ASCII keeps that identifier unambiguous.
 *
 * @param {unknown} value - Raw value.
 * @param {number} max - Maximum length.
 * @returns {string} The value, or an empty string when it is not usable.
 */
function readToken(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return text !== "" && text.length <= max && /^[A-Za-z0-9_.:-]+$/.test(text) ? text : "";
}

/**
 * Reads one `YYYY-MM-DDTHH:MM:SS(.sss)Z` timestamp as milliseconds.
 *
 * @param {unknown} value - Raw timestamp.
 * @returns {number} The epoch milliseconds, or NaN when it cannot be read.
 */
function readTimestamp(value: unknown): number {
  if (typeof value !== "string" || value.trim() === "") return Number.NaN;
  return Date.parse(value);
}

/**
 * Normalizes one opening sent by the client.
 *
 * @param {unknown} value - Entry of the `openings` list.
 * @returns {SentOpening|null} The opening, or null when it cannot be stored.
 */
function normalizeOpening(value: unknown): SentOpening | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const code = readToken(entry.code, 64);
  const setId = readToken(entry.set_id, 40);
  const openedAt = readTimestamp(entry.opened_at);
  if (code === "" || setId === "" || !Number.isFinite(openedAt)) return null;

  const cards = Array.isArray(entry.cards)
    ? entry.cards
        .map((key) => (typeof key === "string" ? key.trim() : ""))
        .filter((key) => key !== "" && key.length <= 160)
    : [];
  if (cards.length === 0 || cards.length > CARD_KEYS_MAX) return null;

  return {
    code,
    setId,
    openedAt: new Date(openedAt).toISOString(),
    godpack: entry.godpack === true,
    cards,
  };
}

/**
 * Normalizes the `openings` list of an upload, dropping the unusable entries.
 *
 * An empty result is refused by the route: an upload that carries nothing is a
 * client bug, and answering 201 would hide it.
 *
 * @param {unknown} value - Raw `openings` field.
 * @returns {SentOpening[]|null} The openings, or null when the field is not a list.
 */
function normalizeOpenings(value: unknown): SentOpening[] | null {
  if (!Array.isArray(value)) return null;
  return value
    .slice(0, OPENINGS_SENT_MAX)
    .map(normalizeOpening)
    .filter((opening): opening is SentOpening => opening !== null);
}

/**
 * Normalizes the friend UUIDs of a request.
 *
 * The same friend may appear twice on purpose: the client draws five friends and
 * two rows may come from the same player, as long as they are two different
 * packs. Duplicates are kept, the cap and the shape are not.
 *
 * @param {unknown} value - Raw `friends` field.
 * @param {string} ownUuid - UUID of the player asking (never a source).
 * @returns {string[]|null} The UUIDs, or null when the field is not a list.
 */
function normalizeFriends(value: unknown, ownUuid: string): string[] | null {
  if (!Array.isArray(value)) return null;
  return value
    .map((uuid) => (typeof uuid === "string" ? uuid.trim().toLowerCase() : ""))
    .filter((uuid) => uuid !== "" && uuid !== ownUuid)
    .slice(0, FRIEND_PICKS_MAX);
}

/**
 * Normalizes the identifiers of the packs the client already received.
 *
 * @param {unknown} value - Raw `seen` field.
 * @returns {Set<string>} The `uuid|code` identifiers.
 */
function normalizeSeen(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set();
  const seen = new Set<string>();
  value.slice(0, FRIEND_PICKS_MAX_SEEN).forEach((entry) => {
    if (typeof entry !== "string") return;
    const text = entry.trim();
    if (text !== "" && text.length <= 200) seen.add(text);
  });
  return seen;
}

/**
 * Parses the stored card keys of one opening.
 *
 * @param {unknown} value - `cards` column.
 * @returns {string[]} The keys, or an empty list when the column cannot be read.
 */
function parseCards(value: unknown): string[] {
  if (typeof value !== "string" || value === "") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === "string" && key !== "")
      : [];
  } catch {
    return [];
  }
}

/**
 * Stores the openings of one upload and trims the account to its newest ones.
 *
 * `ON CONFLICT` makes the upload idempotent: the client sends its last ten
 * openings after every opening (and once at boot), so the same pack necessarily
 * arrives several times.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} uuid - Player UUID.
 * @param {SentOpening[]} openings - Openings to store.
 * @returns {Promise<void>} Resolves once every row is written.
 */
async function insertOpenings(
  db: D1Database,
  uuid: string,
  openings: SentOpening[]
): Promise<void> {
  for (const opening of openings) {
    await db
      .prepare(
        `INSERT INTO booster_openings (uuid, code, set_id, opened_at, godpack, cards)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(uuid, code) DO UPDATE SET
           set_id = excluded.set_id,
           opened_at = excluded.opened_at,
           godpack = excluded.godpack,
           cards = excluded.cards`
      )
      .bind(
        uuid,
        opening.code,
        opening.setId,
        opening.openedAt,
        opening.godpack ? 1 : 0,
        JSON.stringify(opening.cards)
      )
      .run();
  }

  // Kept per account: the feature never reads further than the ten newest, and a
  // player opening packs for months must not grow a table nobody reads.
  await db
    .prepare(
      `DELETE FROM booster_openings
       WHERE uuid = ?
         AND code NOT IN (
           SELECT code FROM booster_openings
           WHERE uuid = ?
           ORDER BY opened_at DESC, code DESC
           LIMIT ${OPENINGS_KEPT_PER_ACCOUNT}
         )`
    )
    .bind(uuid, uuid)
    .run();
}

/**
 * Reads the openings of one player that are still fresh.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} uuid - Player UUID.
 * @param {string} cutoff - Oldest acceptable `opened_at`, as an ISO timestamp.
 * @returns {Promise<OpeningRow[]>} The rows, newest first.
 */
async function readRecentOpenings(
  db: D1Database,
  uuid: string,
  cutoff: string
): Promise<OpeningRow[]> {
  const result = await db
    .prepare(
      `SELECT code, set_id, opened_at, godpack, cards
       FROM booster_openings
       WHERE uuid = ? AND opened_at >= ?
       ORDER BY opened_at DESC, code DESC
       LIMIT ${OPENINGS_KEPT_PER_ACCOUNT}`
    )
    .bind(uuid, cutoff)
    .all<OpeningRow>();
  return result?.results ?? [];
}

/**
 * Reads the pseudo and the avatar of the players a pick comes from.
 *
 * The card is public and already published (a followed player has one), so the
 * pick carries them: the Mine Pick row shows whose pack it is.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string[]} uuids - Player UUIDs.
 * @returns {Promise<Record<string, IdentityRow>>} The identities, keyed by UUID.
 */
async function readIdentities(
  db: D1Database,
  uuids: string[]
): Promise<Record<string, IdentityRow>> {
  const wanted = Array.from(new Set(uuids));
  if (wanted.length === 0) return {};
  const placeholders = wanted.map(() => "?").join(", ");
  const result = await db
    .prepare(
      `SELECT uuid, username, profile_picture_id
       FROM cards
       WHERE uuid IN (${placeholders})`
    )
    .bind(...wanted)
    .all<IdentityRow>();
  const identities: Record<string, IdentityRow> = {};
  (result?.results ?? []).forEach((row) => {
    if (typeof row?.uuid === "string") identities[row.uuid] = row;
  });
  return identities;
}

/**
 * Draws one entry at random from a list.
 *
 * `Math.random()` is enough here: the pick is not a security decision, and the
 * client stores what it received for the rest of the day.
 *
 * @param {T[]} list - Candidates.
 * @returns {T} One of them.
 */
function drawOne<T>(list: T[]): T {
  return list[Math.floor(Math.random() * list.length)];
}

/**
 * `POST /picks/openings` - stores the recent openings of one account.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @returns {Promise<PickRouteResult>} The result.
 */
async function uploadOpenings(
  db: D1Database,
  body: Record<string, unknown>
): Promise<PickRouteResult> {
  const uuid = readString(body, "uuid").toLowerCase();
  const authCode = readString(body, "auth_code").toUpperCase();
  if (!isWellFormedAuth(uuid, authCode)) {
    return { status: 400, body: { error: "Le champ 'uuid' ou 'auth_code' est invalide." } };
  }

  const openings = normalizeOpenings(body.openings);
  if (openings === null || openings.length === 0) {
    return {
      status: 400,
      body: {
        error: `Le champ 'openings' doit être une liste d'au plus ${OPENINGS_SENT_MAX} ouvertures valides.`,
      },
    };
  }

  if (!(await authenticateForWrite(db, uuid, authCode))) {
    return { status: 403, body: { error: "Code d'authentification invalide pour cet UUID." } };
  }

  await insertOpenings(db, uuid, openings);
  return {
    status: 201,
    body: { stored: openings.length, kept: OPENINGS_KEPT_PER_ACCOUNT },
  };
}

/**
 * `POST /picks/friends` - draws one fresh pack per requested friend.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @returns {Promise<PickRouteResult>} The result.
 */
async function friendPicks(
  db: D1Database,
  body: Record<string, unknown>
): Promise<PickRouteResult> {
  const uuid = readString(body, "uuid").toLowerCase();
  const authCode = readString(body, "auth_code").toUpperCase();
  if (!isWellFormedAuth(uuid, authCode)) {
    return { status: 400, body: { error: "Le champ 'uuid' ou 'auth_code' est invalide." } };
  }

  const friends = normalizeFriends(body.friends, uuid);
  if (friends === null) {
    return {
      status: 400,
      body: { error: `Le champ 'friends' doit être une liste d'au plus ${FRIEND_PICKS_MAX} UUID.` },
    };
  }
  if (!(await authenticateForRead(db, uuid, authCode))) {
    return { status: 403, body: { error: "Code d'authentification invalide pour cet UUID." } };
  }

  const seen = normalizeSeen(body.seen);
  const cutoff = new Date(Date.now() - FRIEND_PICK_MAX_AGE_HOURS * 3_600_000).toISOString();
  // `uuid|code` already offered by THIS answer: two rows for the same friend must
  // never show the same pack twice.
  const taken = new Set<string>();
  const picks: Array<{
    uuid: string;
    code: string;
    set_id: string;
    opened_at: string;
    godpack: boolean;
    cards: string[];
  }> = [];

  for (const friend of friends) {
    if (picks.length >= FRIEND_PICKS_MAX) break;
    const rows = await readRecentOpenings(db, friend, cutoff);
    const candidates = rows.filter((row) => {
      const key = `${friend}|${row.code}`;
      return !seen.has(key) && !taken.has(key) && parseCards(row.cards).length > 0;
    });
    if (candidates.length === 0) continue;

    const row = drawOne(candidates);
    taken.add(`${friend}|${row.code}`);
    picks.push({
      uuid: friend,
      code: row.code,
      set_id: row.set_id,
      opened_at: row.opened_at,
      godpack: row.godpack === 1,
      cards: parseCards(row.cards),
    });
  }

  const identities = await readIdentities(
    db,
    picks.map((pick) => pick.uuid)
  );

  return {
    status: 200,
    body: {
      picks: picks.map((pick) => ({
        ...pick,
        username:
          typeof identities[pick.uuid]?.username === "string"
            ? identities[pick.uuid].username.trim()
            : "",
        avatar:
          typeof identities[pick.uuid]?.profile_picture_id === "string"
            ? identities[pick.uuid].profile_picture_id.trim()
            : "",
      })),
      max_age_hours: FRIEND_PICK_MAX_AGE_HOURS,
    },
  };
}

/**
 * Answers the friend-pick routes.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @param {string} path - Normalized pathname (no trailing slash).
 * @returns {Promise<PickRouteResult|null>} The result, or null when the path is not a pick route.
 */
export async function handlePickRequest(
  request: Request,
  db: D1Database,
  path: string
): Promise<PickRouteResult | null> {
  if (!path.startsWith("/picks")) return null;

  if (request.method !== "POST") {
    return { status: 405, body: { error: "Méthode non autorisée." } };
  }
  if (path !== "/picks/openings" && path !== "/picks/friends") {
    return { status: 404, body: { error: "Route introuvable." } };
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json<unknown>();
    body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return { status: 400, body: { error: "JSON invalide." } };
  }

  return path === "/picks/openings" ? uploadOpenings(db, body) : friendPicks(db, body);
}
