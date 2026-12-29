/**
 * Friend picks ("Picks d'amis") - MineCards backend.
 *
 * A Mine Pick board holds ten packs, and its first rows may be packs a followed
 * player really opened: the client asks for up to ten, and each one is a pack of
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
 *   `POST /picks/friends` receives the whole follow list of the client (just the
 *   UUIDs), plus the `uuid|code` identifiers of the packs that client already
 *   received in the last five days. The worker selects up to ten packs among the
 *   fresh openings of those friends: those younger than 72 h, the ones already
 *   received, and the packs this client already took a card from (`booster_picks`)
 *   are dropped. A friend with nothing fresh simply contributes nothing, and the
 *   client keeps an auto-generated pack in that row instead.
 *
 * THE GOD PACKS COME FIRST
 *   A pack whose opening was flagged `godpack` is placed before every normal pack
 *   of the answer, as long as the client never received it nor picked from it.
 *   The remaining rows are filled by drawing, round after round, one pack per
 *   friend at random: a friend who has several fresh packs can fill several rows
 *   when the others have none left, and every row is a different pack.
 *
 * THE PREFERRED EXTENSION
 *   The body may carry `preferred_set`, the extension the player chose in the
 *   settings. It is a hint, never a filter: when a friend has fresh packs of that
 *   extension, the first pack drawn from them comes from it, and the others from
 *   their remaining packs. A friend who never opened it still gives a pack, and a
 *   client that does not send the field gets exactly the previous behaviour.
 *
 * HOW A PICK IS PAID
 *   An opening is stored with the rarity of each of its cards, and a pick is paid
 *   `1 + rarity` from THAT record: the picker's payload only names the card, so
 *   claiming a rarer one can no longer raise the amount (`1 + rarity` lands on
 *   both sides of the friendship). A pack uploaded before the rarities travelled
 *   with the keys holds no number, and its picks pay the floor.
 *
 * AUTHENTICATION
 *   `uuid` + `auth_code`, exactly like the online saves (`src/authService.ts`):
 *   an upload may create the account row, a read needs an existing code.
 *
 * Reference: `sql/schema/12-friend-picks.sql` and `doc/friend-picks.md`.
 */

import {
  UUID_PATTERN,
  authenticateForRead,
  authenticateForWrite,
  isWellFormedAuth,
} from "./authService.ts";
import {
  deletedAccountsAmong,
  deletedPlayerRefusal,
  isDeletedAccount,
  ownAccountRefusal,
} from "./accountService.ts";

/** Openings kept per account: the friend pick only ever reads the newest ones. */
export const OPENINGS_KEPT_PER_ACCOUNT = 10;

/** Maximum number of friend packs one request may return (the board has ten rows). */
export const FRIEND_PICKS_MAX = 10;

/**
 * Maximum number of friend UUIDs one request may carry.
 *
 * The client sends its whole follow list, and the game caps that list at 100 players: the same
 * ceiling keeps every `IN (...)` query of the request inside the bound parameters of D1.
 */
export const FRIENDS_LIST_MAX = 100;

/** Number of friend UUIDs bound in one openings query (D1 caps the bound parameters of a query). */
const FRIEND_READ_BATCH = 80;

/** Maximum age of a pack a friend pick may take, in hours. */
export const FRIEND_PICK_MAX_AGE_HOURS = 72;

/** Maximum number of already-received identifiers a client may send. */
export const FRIEND_PICKS_MAX_SEEN = 500;

/** Longest `preferred_set` accepted: an extension id, the same shape an opening stores. */
const PREFERRED_SET_MAX = 40;

/** Maximum number of cards one read of a pack owner may return (and one ack may mark). */
export const TAKEN_PICKS_MAX = 20;

/** Longest card key accepted from a picker (a collection key, `<cardId>_<style>`). */
const CARD_KEY_MAX = 160;

/** Longest card name accepted from a picker (only a fallback for the owner's display). */
const CARD_NAME_MAX = 120;

/** Maximum number of openings one upload may carry (the client keeps ten). */
const OPENINGS_SENT_MAX = 10;

/** Maximum number of card keys of one pack (a god pack is five, a guard rail is welcome). */
const CARD_KEYS_MAX = 12;

/** Rarest card a pack can hold: the ceiling of the XP a pick can pay. */
const CARD_RARITY_MAX = 6;

/**
 * Rarity a pick pays when its pack does not declare one, in the scale of the game.
 *
 * The floor, deliberately: a pack uploaded before the rarities were stored pays what its commonest
 * card pays instead of trusting the number a picker sends.
 */
const CARD_RARITY_MIN = 1;

/**
 * Clock skew tolerated on an `opened_at`, in milliseconds.
 *
 * A pack cannot be opened in the future, but a client whose clock runs a little fast must not lose
 * its whole history: a few minutes ahead is accepted, anything further is refused.
 */
export const OPENED_AT_MAX_SKEW_MS = 5 * 60_000;

/** One stored pick, as its owner reads it back. */
interface TakenRow {
  picker_uuid: string;
  code: string;
  card_key: string;
  card_name: string;
  card_rarity: number;
  xp: number;
  picked_at: string;
}

/** One stored opening row, with the owner it was read for. */
interface OpeningRow {
  uuid: string;
  code: string;
  set_id: string;
  opened_at: string;
  godpack: number;
  cards: string;
}

/**
 * Fresh packs of one friend, split by the preferred extension.
 *
 * `preferred` is drawn first and `other` only once it is empty, so the preference is honoured
 * without ever wasting a friend's remaining packs when the board still has rows to fill.
 */
interface CandidatePool {
  preferred: OpeningRow[];
  other: OpeningRow[];
}

/** Identity of a player, read from its published card. */
interface IdentityRow {
  uuid: string;
  username: string;
  profile_picture_id: string;
}

/** One card of an opening: its collection key, and the rarity the pack really drew. */
interface SentCard {
  key: string;
  /** Rarity of the card in the pack, or null when the upload did not declare one. */
  rarity: number | null;
}

/** One opening as the client sends it. */
interface SentOpening {
  code: string;
  setId: string;
  openedAt: string;
  godpack: boolean;
  cards: SentCard[];
}

/** Paths that write something: the only ones a POST may target. */
const PICK_WRITE_PATHS = new Set([
  "/picks/openings",
  "/picks/friends",
  "/picks/selected",
  "/picks/selected/read",
]);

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
 * Reads one card of an opening.
 *
 * The key is what a friend may take, the rarity is what the pick pays (`1 + rarity`): it is stored
 * WITH the card so the amount comes from the pack the owner opened, never from the payload of the
 * player who takes a card from it.
 *
 * A plain key string is the shape older clients sent, and is still accepted: it is stored with no
 * rarity, and a pick made from it pays the floor instead of trusting the picker.
 *
 * @param {unknown} value - Entry of the `cards` list.
 * @returns {SentCard|null} The card, or null when it cannot be stored.
 */
function normalizeSentCard(value: unknown): SentCard | null {
  if (typeof value === "string") {
    const key = readCardKey(value);
    return key === "" ? null : { key, rarity: null };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const key = readCardKey(entry.key);
  if (key === "") return null;
  const rarity = Math.trunc(Number(entry.rarity));
  const usable =
    Number.isInteger(rarity) && rarity >= CARD_RARITY_MIN && rarity <= CARD_RARITY_MAX;
  return { key, rarity: usable ? rarity : null };
}

/**
 * Normalizes one opening sent by the client.
 *
 * An opening dated in the future would stay "younger than 72 hours" forever, so the same pack would
 * be offered to friends for as long as its author kept uploading it: the timestamp is bounded here,
 * on the future side only (the past is bounded by the read, which asks for the last 72 hours).
 *
 * @param {unknown} value - Entry of the `openings` list.
 * @param {number} [now=Date.now()] - Reference instant, in milliseconds.
 * @returns {SentOpening|null} The opening, or null when it cannot be stored.
 */
function normalizeOpening(value: unknown, now: number = Date.now()): SentOpening | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const code = readToken(entry.code, 64);
  const setId = readToken(entry.set_id, 40);
  const openedAt = readTimestamp(entry.opened_at);
  if (code === "" || setId === "" || !Number.isFinite(openedAt)) return null;
  if (openedAt > now + OPENED_AT_MAX_SKEW_MS) return null;

  const cards = Array.isArray(entry.cards)
    ? entry.cards
        .map((card) => normalizeSentCard(card))
        .filter((card): card is SentCard => card !== null)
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
  // One clock for the whole upload: two openings of the same pack cannot disagree on "now".
  const now = Date.now();
  return value
    .slice(0, OPENINGS_SENT_MAX)
    .map((entry) => normalizeOpening(entry, now))
    .filter((opening): opening is SentOpening => opening !== null);
}

/**
 * Normalizes the friend UUIDs of a request.
 *
 * The client sends its whole follow list: duplicates, malformed entries and the player's own UUID
 * are dropped, and the list is capped at `FRIENDS_LIST_MAX`. An entry that is not a UUID can never
 * be an owner of openings, so it is not worth a query either.
 *
 * @param {unknown} value - Raw `friends` field.
 * @param {string} ownUuid - UUID of the player asking (never a source).
 * @returns {string[]|null} The UUIDs, or null when the field is not a list.
 */
function normalizeFriends(value: unknown, ownUuid: string): string[] | null {
  if (!Array.isArray(value)) return null;
  const kept: string[] = [];
  const known = new Set<string>();
  for (const raw of value) {
    if (kept.length >= FRIENDS_LIST_MAX) break;
    const uuid = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (uuid === "" || uuid === ownUuid || known.has(uuid)) continue;
    if (!UUID_PATTERN.test(uuid)) continue;
    known.add(uuid);
    kept.push(uuid);
  }
  return kept;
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
 * Parses the stored cards of one opening.
 *
 * Both shapes are read: the `{ key, rarity }` of this version, and the plain key strings older
 * uploads hold. A row stored with strings has no rarity, so its picks pay the floor.
 *
 * @param {unknown} value - `cards` column.
 * @returns {SentCard[]} The cards, or an empty list when the column cannot be read.
 */
function parsePackCards(value: unknown): SentCard[] {
  if (typeof value !== "string" || value === "") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed
          .map((card) => normalizeSentCard(card))
          .filter((card): card is SentCard => card !== null)
      : [];
  } catch {
    return [];
  }
}

/**
 * Reads the card keys of one stored opening.
 *
 * @param {unknown} value - `cards` column.
 * @returns {string[]} The keys, or an empty list when the column cannot be read.
 */
function parseCards(value: unknown): string[] {
  return parsePackCards(value).map((card) => card.key);
}

/**
 * Stores the openings of one upload, counts the new ones per year and extension, and trims the
 * account to its newest ones.
 *
 * The insert uses `DO NOTHING` so a repeated upload (the client sends its last ten openings after
 * every opening and once at boot) is recognized as already stored: only a really new opening
 * increments `booster_opened_stats`. An existing row is refreshed in place without counting it
 * again. The trim then only deletes rows from `booster_openings`; the yearly counter keeps them.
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
    const godpack = opening.godpack ? 1 : 0;
    const cards = JSON.stringify(opening.cards);
    const inserted = await db
      .prepare(
        `INSERT INTO booster_openings (uuid, code, set_id, opened_at, godpack, cards)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(uuid, code) DO NOTHING`
      )
      .bind(uuid, opening.code, opening.setId, opening.openedAt, godpack, cards)
      .run();

    if ((inserted?.meta?.changes ?? 0) > 0) {
      const year = new Date(opening.openedAt).getUTCFullYear();
      await db
        .prepare(
          `INSERT INTO booster_opened_stats (year, set_id, opened, godpacks, updated_at)
           VALUES (?, ?, 1, ?, datetime('now'))
           ON CONFLICT(year, set_id) DO UPDATE SET
             opened = opened + 1,
             godpacks = godpacks + excluded.godpacks,
             updated_at = datetime('now')`
        )
        .bind(year, opening.setId, godpack)
        .run();
      continue;
    }

    await db
      .prepare(
        `UPDATE booster_openings
            SET set_id = ?, opened_at = ?, godpack = ?, cards = ?
          WHERE uuid = ? AND code = ?`
      )
      .bind(opening.setId, opening.openedAt, godpack, cards, uuid, opening.code)
      .run();
  }

  // Kept per account: the feature never reads further than the ten newest, and a
  // player opening packs for months must not grow a table nobody reads. The yearly
  // counters of `booster_opened_stats` keep the total of every deleted opening.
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
 * Reads the fresh openings of every requested friend, in batches.
 *
 * A pack this client already took a card from (`booster_picks` keyed by picker and code) is not a
 * candidate any more, whatever its age or its god-pack flag: the pick is already paid on both
 * sides of the friendship. The `NOT EXISTS` keeps that filter inside the same query, so a large
 * follow list stays one round trip per batch.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string[]} friendUuids - Friend UUIDs.
 * @param {string} cutoff - Oldest acceptable `opened_at`, as an ISO timestamp.
 * @param {string} pickerUuid - UUID of the player asking (the picks already made by them).
 * @returns {Promise<OpeningRow[]>} The rows, not ordered across friends.
 */
async function readRecentOpeningsForFriends(
  db: D1Database,
  friendUuids: string[],
  cutoff: string,
  pickerUuid: string
): Promise<OpeningRow[]> {
  const rows: OpeningRow[] = [];
  for (let start = 0; start < friendUuids.length; start += FRIEND_READ_BATCH) {
    const batch = friendUuids.slice(start, start + FRIEND_READ_BATCH);
    if (batch.length === 0) continue;
    const placeholders = batch.map(() => "?").join(", ");
    const result = await db
      .prepare(
        `SELECT o.uuid, o.code, o.set_id, o.opened_at, o.godpack, o.cards
         FROM booster_openings o
         WHERE o.uuid IN (${placeholders})
           AND o.opened_at >= ?
           AND NOT EXISTS (
             SELECT 1 FROM booster_picks p
             WHERE p.picker_uuid = ? AND p.code = o.code
           )
         ORDER BY o.opened_at DESC, o.code DESC`
      )
      .bind(...batch, cutoff, pickerUuid)
      .all<OpeningRow>();
    rows.push(...(result?.results ?? []));
  }
  return rows;
}

/**
 * Splits the fresh packs of one friend for the preferred extension.
 *
 * @param {OpeningRow[]} rows - Fresh packs of one friend.
 * @param {string} preferredSet - Preferred extension, or an empty string.
 * @returns {CandidatePool} The packs of the preferred extension, then the others.
 */
function buildCandidatePool(rows: OpeningRow[], preferredSet: string): CandidatePool {
  if (preferredSet === "") return { preferred: [], other: [...rows] };
  return {
    preferred: rows.filter((row) => row.set_id === preferredSet),
    other: rows.filter((row) => row.set_id !== preferredSet),
  };
}

/**
 * Draws one pack from a friend's pool, preferring the preferred extension while it has one.
 *
 * @param {CandidatePool} pool - Packs left for that friend (mutated: the drawn pack is removed).
 * @returns {OpeningRow|null} The pack, or null when the friend has nothing left.
 */
function takeFromPool(pool: CandidatePool): OpeningRow | null {
  const source = pool.preferred.length > 0 ? pool.preferred : pool.other;
  if (source.length === 0) return null;
  return source.splice(Math.floor(Math.random() * source.length), 1)[0];
}

/**
 * Shuffles a list in place with the Fisher-Yates algorithm.
 *
 * @param {T[]} list - List to shuffle.
 * @returns {T[]} The same list, shuffled.
 */
function shuffle<T>(list: T[]): T[] {
  for (let index = list.length - 1; index > 0; index -= 1) {
    const target = Math.floor(Math.random() * (index + 1));
    [list[index], list[target]] = [list[target], list[index]];
  }
  return list;
}

/**
 * Draws packs from a set of per-friend pools, one friend per round.
 *
 * Every round visits the friends in a random order and takes one pack from each friend who has
 * one left, until the board is full or every pool is empty. That keeps the answer diverse (one
 * pack per friend first) while still letting a single friend fill the remaining rows when nobody
 * else has a fresh pack.
 *
 * @param {Map<string, CandidatePool>} pools - Packs left per friend (mutated).
 * @param {SelectedPick[]} selected - Packs already chosen (mutated).
 * @param {Set<string>} drawn - `uuid|code` identifiers already chosen (mutated).
 * @returns {void}
 */
function drawRounds(
  pools: Map<string, CandidatePool>,
  selected: SelectedPick[],
  drawn: Set<string>
): void {
  const order = shuffle(Array.from(pools.keys()));
  let drew = true;
  while (selected.length < FRIEND_PICKS_MAX && drew) {
    drew = false;
    for (const friend of order) {
      if (selected.length >= FRIEND_PICKS_MAX) break;
      const pool = pools.get(friend);
      if (!pool) continue;
      const row = takeFromPool(pool);
      if (!row) continue;
      const key = `${friend}|${row.code}`;
      if (drawn.has(key)) continue;
      drawn.add(key);
      selected.push({
        uuid: friend,
        code: row.code,
        set_id: row.set_id,
        opened_at: row.opened_at,
        godpack: row.godpack === 1,
        cards: parseCards(row.cards),
      });
      drew = true;
    }
  }
}

/** One pack chosen for the answer, before the identity of its owner is read. */
interface SelectedPick {
  uuid: string;
  code: string;
  set_id: string;
  opened_at: string;
  godpack: boolean;
  cards: string[];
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
 * `POST /picks/friends` - selects up to ten fresh packs among the friends sent by the client.
 *
 * The available god packs come first; the remaining rows are drawn round after round, one pack per
 * friend at random, until ten packs are picked or no fresh pack is left. `preferred_set` is a
 * hint: a friend's packs of that extension are drawn first, the others fill what is left.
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
      // This 400 is about the SHAPE only: a longer list is truncated by `normalizeFriends()`, never
      // refused, so the message must not promise a limit that is silently applied.
      body: {
        error:
          `Le champ 'friends' doit être une liste d'UUID ; les entrées au-delà de ` +
          `${FRIENDS_LIST_MAX} sont ignorées.`,
      },
    };
  }
  if (!(await authenticateForRead(db, uuid, authCode))) {
    return { status: 403, body: { error: "Code d'authentification invalide pour cet UUID." } };
  }

  const seen = normalizeSeen(body.seen);
  // A hint, never a filter, and never a reason to refuse the answer: an unusable value is dropped,
  // because losing the packs of the day over a preference would be the wrong trade.
  const preferredSet = readToken(body.preferred_set, PREFERRED_SET_MAX);
  const cutoff = new Date(Date.now() - FRIEND_PICK_MAX_AGE_HOURS * 3_600_000).toISOString();
  // A deleted account keeps its openings, but it is not a player any more: its packs are not
  // dealt, exactly as if it had never uploaded one.
  const deletedFriends = await deletedAccountsAmong(db, friends);
  const activeFriends = friends.filter((friend) => !deletedFriends.has(friend));

  // The packs of the follow list are read in batches, without the ones this client already took a
  // card from and without the ones it received in the last five days.
  const rows = await readRecentOpeningsForFriends(db, activeFriends, cutoff, uuid);
  const byFriend = new Map<string, OpeningRow[]>();
  for (const row of rows) {
    const key = `${row.uuid}|${row.code}`;
    if (seen.has(key)) continue;
    if (parseCards(row.cards).length === 0) continue;
    const list = byFriend.get(row.uuid) ?? [];
    if (list.length < OPENINGS_KEPT_PER_ACCOUNT) list.push(row);
    byFriend.set(row.uuid, list);
  }

  // God packs have their own pools, drawn first: a fresh god pack of a friend always lands in the
  // answer before any normal pack, and never twice.
  const godPools = new Map<string, CandidatePool>();
  const normalPools = new Map<string, CandidatePool>();
  for (const [friend, list] of byFriend) {
    const godpacks = list.filter((row) => row.godpack === 1);
    const normal = list.filter((row) => row.godpack !== 1);
    if (godpacks.length > 0) {
      godPools.set(friend, buildCandidatePool(godpacks, preferredSet));
    }
    if (normal.length > 0) {
      normalPools.set(friend, buildCandidatePool(normal, preferredSet));
    }
  }

  // `uuid|code` already offered by THIS answer: two rows must never show the same pack twice.
  const drawn = new Set<string>();
  const picks: SelectedPick[] = [];
  drawRounds(godPools, picks, drawn);
  drawRounds(normalPools, picks, drawn);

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
 * XP one pick pays to the friendship of its two players: `1 + rarity`.
 *
 * Computed HERE and stored with the pick, so the owner's side applies exactly
 * what the picker's side applied (the same number, never a second formula).
 *
 * @param {number} rarity - Rarity of the picked card (1 to 6).
 * @returns {number} The XP, 2 to 7.
 */
export function pickXp(rarity: number): number {
  return 1 + rarity;
}

/**
 * Rarity a pick is paid with: the one the PACK drew, never the one the picker claims.
 *
 * The picker only names a card. Its amount comes from the opening the owner uploaded, so a client
 * that reports a common card as a legendary is paid a common card's XP on both sides of the
 * friendship. A pack stored without rarities (an upload older than this rule) pays the floor.
 *
 * @param {SentCard[]} cards - Cards of the pack, as stored.
 * @param {string} key - Key of the card being picked.
 * @returns {number|null} The rarity (1 to 6), or null when the pack does not hold that card.
 */
function packRarity(cards: SentCard[], key: string): number | null {
  const found = cards.find((card) => card.key === key);
  if (!found) return null;
  return found.rarity ?? CARD_RARITY_MIN;
}

/**
 * Reads a collection key.
 *
 * `readToken()` cannot be used here: the keys the game builds carry SPACES
 * (`SERIE-A1 _ P003_classic`), and refusing them would reject every real pick.
 * The value is only ever compared and stored as a bound parameter, never in SQL.
 *
 * @param {unknown} value - Raw `key` field.
 * @returns {string} The key, or an empty string when it cannot be used.
 */
function readCardKey(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return text.length <= CARD_KEY_MAX ? text : "";
}

/**
 * Reads the card of a pick.
 *
 * The worker never resolves the card: the key is the collection key the game
 * wrote, and the name is only a fallback for an owner whose catalogue does not
 * hold it yet. The rarity a body may still carry is IGNORED on purpose:
 * `recordTaken()` prices the pick from the pack it was stored from.
 *
 * @param {unknown} value - Raw `card` field.
 * @returns {{key: string, name: string}|null} The card, or null.
 */
function normalizeTakenCard(value: unknown): { key: string; name: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const key = readCardKey(entry.key);
  if (key === "") return null;
  const name = typeof entry.name === "string" ? entry.name.trim().slice(0, CARD_NAME_MAX) : "";
  return { key, name };
}

/**
 * `POST /picks/selected` - stores the card one player took from a friend's pack.
 *
 * The pick is what tells the OWNER what left their pack, and what pays their
 * side of the friendship. It is refused when its code is not one of the
 * owner's own openings: a pick has to match a pack that really exists.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @returns {Promise<PickRouteResult>} The result.
 */
async function recordTaken(
  db: D1Database,
  body: Record<string, unknown>
): Promise<PickRouteResult> {
  const uuid = readString(body, "uuid").toLowerCase();
  const authCode = readString(body, "auth_code").toUpperCase();
  if (!isWellFormedAuth(uuid, authCode)) {
    return { status: 400, body: { error: "Le champ 'uuid' ou 'auth_code' est invalide." } };
  }

  const owner = readString(body, "owner").toLowerCase();
  const code = readToken(body.code, 64);
  const card = normalizeTakenCard(body.card);
  if (!UUID_PATTERN.test(owner) || code === "" || card === null || owner === uuid) {
    return { status: 400, body: { error: "Le champ 'owner', 'code' ou 'card' est invalide." } };
  }

  if (!(await authenticateForWrite(db, uuid, authCode))) {
    return { status: 403, body: { error: "Code d'authentification invalide pour cet UUID." } };
  }

  // A pack uploaded by an account that has since deleted its data is still stored, but nobody may
  // take from it: the pick would pay a friendship the account can no longer see.
  if (await isDeletedAccount(db, owner)) {
    return deletedPlayerRefusal();
  }

  // The pack has to be one of the owner's uploads: a pick is not a gift the
  // picker can invent.
  const opening = await db
    .prepare("SELECT cards FROM booster_openings WHERE uuid = ? AND code = ?")
    .bind(owner, code)
    .first<{ cards: string }>();
  if (!opening) {
    return { status: 409, body: { error: "Ce pack n'appartient pas à ce joueur." } };
  }

  // The card has to be one of the cards THAT pack held, and the pack is what says
  // how rare it is: the XP of both sides of the friendship is `1 + rarity`, priced
  // from the opening, never from a number the picker sends.
  const rarity = packRarity(parsePackCards(opening.cards), card.key);
  if (rarity === null) {
    return { status: 409, body: { error: "Cette carte ne vient pas de ce pack." } };
  }

  const xp = pickXp(rarity);
  const result = await db
    .prepare(
      `INSERT INTO booster_picks
         (picker_uuid, code, owner_uuid, card_key, card_name, card_rarity, xp, picked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(picker_uuid, code) DO NOTHING`
    )
    .bind(uuid, code, owner, card.key, card.name, rarity, xp, new Date().toISOString())
    .run();

  const stored = (result?.meta?.changes ?? 0) > 0;
  return { status: 201, body: { stored, xp } };
}

/**
 * `GET /picks/selected` - the picks made from the packs of one player.
 *
 * Only the UNREAD ones: the client marks what it has shown, so a player who
 * opens the game twice is told each pick once.
 *
 * @param {D1Database} db - D1 binding.
 * @param {URLSearchParams} query - Query string of the request.
 * @returns {Promise<PickRouteResult>} The result.
 */
async function readTaken(db: D1Database, query: URLSearchParams): Promise<PickRouteResult> {
  const uuid = (query.get("uuid") ?? "").trim().toLowerCase();
  const authCode = (query.get("auth_code") ?? "").trim().toUpperCase();
  if (!isWellFormedAuth(uuid, authCode)) {
    return { status: 400, body: { error: "Le champ 'uuid' ou 'auth_code' est invalide." } };
  }
  if (!(await authenticateForRead(db, uuid, authCode))) {
    return { status: 403, body: { error: "Code d'authentification invalide pour cet UUID." } };
  }

  const result = await db
    .prepare(
      `SELECT picker_uuid, code, card_key, card_name, card_rarity, xp, picked_at
       FROM booster_picks
       WHERE owner_uuid = ? AND read_at IS NULL
       ORDER BY picked_at ASC
       LIMIT ${TAKEN_PICKS_MAX}`
    )
    .bind(uuid)
    .all<TakenRow>();

  const rows = result?.results ?? [];
  const identities = await readIdentities(
    db,
    rows.map((row) => row.picker_uuid)
  );

  return {
    status: 200,
    body: {
      picks: rows.map((row) => ({
        id: `${row.picker_uuid}|${row.code}`,
        code: row.code,
        card_key: row.card_key,
        card_name: row.card_name,
        card_rarity: row.card_rarity,
        xp: row.xp,
        picked_at: row.picked_at,
        picker: {
          uuid: row.picker_uuid,
          username:
            typeof identities[row.picker_uuid]?.username === "string"
              ? identities[row.picker_uuid].username.trim()
              : "",
          avatar:
            typeof identities[row.picker_uuid]?.profile_picture_id === "string"
              ? identities[row.picker_uuid].profile_picture_id.trim()
              : "",
        },
      })),
    },
  };
}

/**
 * `POST /picks/selected/read` - marks picks as told.
 *
 * The identifiers are the ones the read returned, so a pick that arrives
 * between the two calls stays unread instead of being silently swallowed.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @returns {Promise<PickRouteResult>} The result.
 */
async function ackTaken(
  db: D1Database,
  body: Record<string, unknown>
): Promise<PickRouteResult> {
  const uuid = readString(body, "uuid").toLowerCase();
  const authCode = readString(body, "auth_code").toUpperCase();
  if (!isWellFormedAuth(uuid, authCode)) {
    return { status: 400, body: { error: "Le champ 'uuid' ou 'auth_code' est invalide." } };
  }
  if (!Array.isArray(body.ids)) {
    return { status: 400, body: { error: "Le champ 'ids' doit être une liste." } };
  }
  if (!(await authenticateForWrite(db, uuid, authCode))) {
    return { status: 403, body: { error: "Code d'authentification invalide pour cet UUID." } };
  }

  const now = new Date().toISOString();
  let read = 0;
  for (const entry of body.ids.slice(0, TAKEN_PICKS_MAX)) {
    if (typeof entry !== "string") continue;
    const [picker, ...rest] = entry.split("|");
    const code = rest.join("|");
    if (!UUID_PATTERN.test(picker) || code === "" || code.length > 64) continue;
    const result = await db
      .prepare(
        `UPDATE booster_picks SET read_at = ?
         WHERE owner_uuid = ? AND picker_uuid = ? AND code = ? AND read_at IS NULL`
      )
      .bind(now, uuid, picker, code)
      .run();
    read += result?.meta?.changes ?? 0;
  }
  return { status: 200, body: { read } };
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

  // The picks made from the packs of a player are read, everything else is written.
  if (path === "/picks/selected" && request.method === "GET") {
    return readTaken(db, new URL(request.url).searchParams);
  }

  if (request.method !== "POST") {
    return { status: 405, body: { error: "Méthode non autorisée." } };
  }
  if (!PICK_WRITE_PATHS.has(path)) {
    return { status: 404, body: { error: "Route introuvable." } };
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json<unknown>();
    body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return { status: 400, body: { error: "JSON invalide." } };
  }

  // A deleted account keeps its packs and its picks, but no longer plays: one check covers every
  // write route below, whatever it does with the account.
  if (await isDeletedAccount(db, readString(body, "uuid").toLowerCase())) {
    return ownAccountRefusal();
  }

  switch (path) {
    case "/picks/openings":
      return uploadOpenings(db, body);
    case "/picks/selected":
      return recordTaken(db, body);
    case "/picks/selected/read":
      return ackTaken(db, body);
    default:
      return friendPicks(db, body);
  }
}
