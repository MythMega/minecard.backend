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
 *   `POST /picks/friends` receives the friend UUIDs the client drew (the same one
 *   may come up twice), plus the `uuid|code` identifiers of the packs that client
 *   already received in the last five days. For each friend, the last ten
 *   openings younger than 72 h are read; the ones already received are dropped,
 *   two picks can never be the same pack, and one is drawn at random among what
 *   is left. A friend with nothing fresh simply contributes nothing, and the
 *   client keeps an auto-generated pack in that row instead.
 *
 * THE PREFERRED EXTENSION
 *   The body may carry `preferred_set`, the extension the player chose in the
 *   settings. It is a hint, never a filter: for each friend the draw happens
 *   among the fresh packs of that extension when the friend opened one, and
 *   among all of them otherwise. A friend who never opened it still gives a
 *   pack, and a client that does not send the field gets exactly the previous
 *   behaviour.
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
 * The same friend may appear twice on purpose: the client draws ten friends and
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
 * `preferred_set` narrows each friend's draw to that extension when the friend has a fresh pack
 * there; it is optional, never required and never refused.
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
          `${FRIEND_PICKS_MAX} sont ignorées.`,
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

  for (const friend of activeFriends) {
    if (picks.length >= FRIEND_PICKS_MAX) break;
    const rows = await readRecentOpenings(db, friend, cutoff);
    const candidates = rows.filter((row) => {
      const key = `${friend}|${row.code}`;
      return !seen.has(key) && !taken.has(key) && parseCards(row.cards).length > 0;
    });
    if (candidates.length === 0) continue;

    // The extension the player asked for, when that friend recently opened one: the draw is
    // narrowed to it so the board really shows what the settings promise. A friend with no such
    // pack still gives one of theirs, so the preference can never empty the answer.
    const preferred =
      preferredSet === ""
        ? []
        : candidates.filter((candidate) => candidate.set_id === preferredSet);
    const row = drawOne(preferred.length > 0 ? preferred : candidates);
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
