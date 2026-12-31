// The extension is explicit: Node runs this module in the tests (`npm test`), and it needs one
// (see `allowImportingTsExtensions`). The worker bundles it exactly the same way.
import bans from "./bans.json" with { type: "json" };
import { writeFavorites } from "./favoriteService.ts";
import { writeWishlist } from "./wishlistService.ts";

export interface UpsertCardInput {
  uuid: string;
  auth_code: string;
  username: string;
  background_card_id: string;
  profile_picture_id: string;
  title_id: string;
  card_color_id: string;
  username_color_id: string;
  location_id: string;
  card_layout: string;
  profile_icon_size: string;
  profile_icon_align: string;
  profile_icon_shape: string;
  card_rarity: number;
  title_color_id: string;
  /** Id of the frame/info background colour of the profile card (`framebackg_default` when absent). */
  frame_background_id?: string;
  /** Id of the animated card effect (`""` when absent: no effect). */
  card_effect_id?: string;
  open_booster: number;
  different_cards: number;
  date_first_card: string;
  level: number;
  block_mined: number;
  picks: number;
  points: number;
  /** Favourite collection keys (`<cardId>_<style>`), up to seven, in profile order. */
  favorite_cards?: string[];
  /** Featured trophy ids, up to seven, in profile order. */
  favorite_trophies?: string[];
  /** Share code of the binder the profile pins on its card (opaque to the worker). */
  binder_code?: string;
  /** Collection keys of the wishlist, up to ten, in display order. */
  wishlist_cards?: string[];
}

export interface PublicCard {
  uuid: string;
  username: string;
  background_card_id: string;
  profile_picture_id: string;
  title_id: string;
  card_color_id: string;
  username_color_id: string;
  location_id: string;
  card_layout: string;
  profile_icon_size: string;
  profile_icon_align: string;
  profile_icon_shape: string;
  card_rarity: number;
  title_color_id: string;
  frame_background_id: string;
  card_effect_id: string;
  open_booster: number;
  different_cards: number;
  date_first_card: string;
  level: number;
  block_mined: number;
  picks: number;
  points: number;
  updated_at: string;
}

interface ExistingUserRow {
  uuid: string;
  auth_code: string;
}

/** Frame background written on insert when the payload omits it (the shipped look). */
const DEFAULT_FRAME_BACKGROUND_ID = "framebackg_default";

/** Card effect written on insert when the payload omits it (empty means no effect). */
const DEFAULT_CARD_EFFECT_ID = "";

export type UpsertResult =
  | { status: 201; action: "created"; card: PublicCard }
  | { status: 200; action: "updated"; card: PublicCard }
  | { status: 403; error: string }
  | { status: 409; error: string; code?: string };

/** Message of the 409 answered when another account already uses the pseudo. */
export const USERNAME_TAKEN_ERROR = "Ce pseudo est déjà pris par un autre joueur.";

/** Message of the 409 answered when the pseudo is banned, reserved or deleted. */
export const RESERVED_USERNAME_ERROR = "Ce pseudo est réservé.";

/** Message of the 409 answered when the pseudo breaks the pseudo rules. */
export const INVALID_USERNAME_ERROR =
  "Ce pseudo n'accepte que les lettres A-Z, les chiffres et _ - ', avec au moins 3 lettres dont 2 différentes.";

/** Machine-readable code of the banned or reserved pseudo refusal, read by the game. */
export const RESERVED_USERNAME_CODE = "reservedUsername";

/** Machine-readable code of the malformed pseudo refusal, read by the game. */
export const INVALID_USERNAME_CODE = "invalidUsername";

/** Characters a pseudo may contain: letters A-Za-z, digits, `_`, `-` and `'`. */
const USERNAME_ALLOWED_PATTERN = /^[A-Za-z0-9_'-]+$/;

/** Minimum number of letters a pseudo must hold. */
const USERNAME_MIN_LETTERS = 3;

/** Minimum number of different letters a pseudo must hold. */
const USERNAME_MIN_DISTINCT_LETTERS = 2;

/**
 * Tells whether a pseudo follows the same rules as the game (`js/business/PseudoRules.js`).
 *
 * @param {unknown} value - Candidate pseudo.
 * @returns {boolean} True when the pseudo is allowed.
 */
export function isUsernameFormatValid(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (text === "" || !USERNAME_ALLOWED_PATTERN.test(text)) return false;
  const letters = text.match(/[A-Za-z]/g) ?? [];
  if (letters.length < USERNAME_MIN_LETTERS) return false;
  const distinct = new Set(letters.map((letter) => letter.toLowerCase()));
  return distinct.size >= USERNAME_MIN_DISTINCT_LETTERS;
}

/**
 * Normalizes one word of `bans.json` for a comparison: lowercase, trimmed.
 *
 * @param {unknown} value - Raw word.
 * @returns {string} The comparable word, or an empty string.
 */
function normalizeBannedWord(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Reads one list of `bans.json`, dropping blanks and non-strings.
 *
 * @param {unknown} list - Raw list.
 * @returns {string[]} The normalized words.
 */
function readWordList(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.map(normalizeBannedWord).filter((word) => word !== "");
}

const BANNED_FULL = readWordList(bans.banned_full);
const BANNED_PARTS = readWordList(bans.banned_parts);

/** Pseudos exempted by hand: an exact match, whatever the case, bypasses both ban lists. */
const DEROGATED_USERNAMES = readWordList(bans.derogated_usernames);

/**
 * Applies the pseudo policy of the server: format, then `bans.json`.
 *
 * The ban lists live in `bans.json` (`banned_full` refuses an exact pseudo, `banned_parts`
 * refuses any pseudo that contains the fragment), and are compared case-insensitively. A pseudo
 * listed in `derogated_usernames` is exempted from BOTH lists, but only for that exact pseudo
 * (`Cassandra` passes even when `ass` is banned, `Cassandra2` does not). The format rule still
 * applies to everyone. The check runs on EVERY publication, so an account whose pseudo was
 * already online under an old rule must choose another pseudo before it can republish.
 *
 * @param {unknown} username - Candidate pseudo.
 * @returns {{error: string, code: string}|null} The refusal, or null when the pseudo is accepted.
 */
export function usernamePolicyRefusal(
  username: unknown
): { error: string; code: string } | null {
  if (!isUsernameFormatValid(username)) {
    return { error: INVALID_USERNAME_ERROR, code: INVALID_USERNAME_CODE };
  }
  const normalized = normalizeBannedWord(username);
  if (DEROGATED_USERNAMES.includes(normalized)) {
    return null;
  }
  if (
    BANNED_FULL.includes(normalized) ||
    BANNED_PARTS.some((part) => normalized.includes(part))
  ) {
    return { error: RESERVED_USERNAME_ERROR, code: RESERVED_USERNAME_CODE };
  }
  return null;
}

/**
 * Compares two pseudos the way the database does: case-insensitively.
 *
 * The unique index of the schema is declared COLLATE NOCASE, so Steve and
 * steve are the SAME pseudo. A publication that only changes the case of its
 * own pseudo therefore writes nothing new, and must not be refused.
 *
 * @param {string} a - One pseudo.
 * @param {string} b - The other pseudo.
 * @returns {boolean} True when both designate the same pseudo.
 */
function sameUsername(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Tells whether a D1 failure is the unique index of the pseudo refusing a write.
 *
 * Two publications can pass the read of upsertCard at the same instant and both
 * try to store the same pseudo: the index keeps the rule, and the loser must get
 * the same 409 as the usual case instead of a 500.
 *
 * @param {unknown} error - Error thrown by D1.
 * @returns {boolean} True when the unique constraint of cards.username fired.
 */
function isUsernameConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed: cards\.username/i.test(message);
}

const CARD_COLUMNS = [
  "uuid",
  "username",
  "background_card_id",
  "profile_picture_id",
  "title_id",
  "card_color_id",
  "username_color_id",
  "location_id",
  "card_layout",
  "profile_icon_size",
  "profile_icon_align",
  "profile_icon_shape",
  "card_rarity",
  "title_color_id",
  "frame_background_id",
  "card_effect_id",
  "open_booster",
  "different_cards",
  "date_first_card",
  "level",
  "block_mined",
  "picks",
  "points",
].join(", ");

const CARD_PLACEHOLDERS = CARD_COLUMNS.split(", ")
  .map(() => "?")
  .join(", ");

const CARD_UPDATE_COLUMNS = [
  "username",
  "background_card_id",
  "profile_picture_id",
  "title_id",
  "card_color_id",
  "username_color_id",
  "location_id",
  "card_layout",
  "profile_icon_size",
  "profile_icon_align",
  "profile_icon_shape",
  "card_rarity",
  "title_color_id",
  "open_booster",
  "different_cards",
  "date_first_card",
  "level",
  "block_mined",
  "picks",
  "points",
];

/**
 * Builds the `column = excluded.column` list of the card upsert.
 *
 * The optional presentation columns (`frame_background_id`, `card_effect_id`) are added only
 * when the payload carries them: a publication from an older client that omits them must not
 * overwrite the values already stored in the database.
 *
 * @param {UpsertCardInput} input - Validated publication.
 * @returns {string} Assignments of the `ON CONFLICT` clause.
 */
function buildCardUpdateAssignments(input: UpsertCardInput): string {
  const columns = [...CARD_UPDATE_COLUMNS];
  if (input.frame_background_id !== undefined) columns.push("frame_background_id");
  if (input.card_effect_id !== undefined) columns.push("card_effect_id");
  return columns.map((column) => `${column} = excluded.${column}`).join(", ");
}

/**
 * Crée l'utilisateur + la carte si l'UUID n'existe pas encore,
 * ou met à jour la carte si l'UUID existe et que auth_code correspond.
 * auth_code n'est jamais retourné.
 */
export async function upsertCard(
  db: D1Database,
  input: UpsertCardInput
): Promise<UpsertResult> {
  // The pseudo rules and `bans.json` are checked on every publication, updates included: an
  // account whose pseudo was already online under an old rule must rename before republishing.
  // `bans.json` alone decides what is banned: an entry of `banned_full` (`deleted_user` included)
  // refuses that exact pseudo only, an entry of `banned_parts` refuses every pseudo containing it.
  const policyRefusal = usernamePolicyRefusal(input.username);
  if (policyRefusal) {
    return { status: 409, ...policyRefusal };
  }

  const existingUser = await db
    .prepare("SELECT uuid, auth_code FROM users WHERE uuid = ?")
    .bind(input.uuid)
    .first<ExistingUserRow>();

  let action: "created" | "updated";

  if (!existingUser) {
    // Two devices publishing the same fresh UUID at the same moment must not fail: the second
    // insert is ignored, and the code the winner stored is compared below. Without this, D1 throws
    // on the `users` primary key and the client gets a 500 instead of its 403/200.
    const inserted = await db
      .prepare("INSERT INTO users (uuid, auth_code) VALUES (?, ?) ON CONFLICT(uuid) DO NOTHING")
      .bind(input.uuid, input.auth_code)
      .run();

    if ((inserted.meta?.changes ?? 0) === 0) {
      const winner = await db
        .prepare("SELECT uuid, auth_code FROM users WHERE uuid = ?")
        .bind(input.uuid)
        .first<ExistingUserRow>();
      if (winner?.auth_code !== input.auth_code) {
        return {
          status: 403,
          error: "Authentification invalide pour cet UUID.",
        };
      }
      action = "updated";
    } else {
      action = "created";
    }
  } else {
    if (existingUser.auth_code !== input.auth_code) {
      return {
        status: 403,
        error: "Authentification invalide pour cet UUID.",
      };
    }

    await db
      .prepare("UPDATE users SET updated_at = datetime('now') WHERE uuid = ?")
      .bind(input.uuid)
      .run();
    action = "updated";
  }

  // The pseudo is a PUBLIC identifier now (GET /lookup): it must designate one account only,
  // otherwise a friend request would reach the wrong player. The read below answers the usual
  // case; a publication that keeps its own pseudo skips it entirely, so a rename is the only
  // upload that pays for it.
  const existingCard = await db
    .prepare("SELECT username FROM cards WHERE uuid = ?")
    .bind(input.uuid)
    .first<{ username: string }>();
  if (!existingCard || !sameUsername(existingCard.username, input.username)) {
    const taken = await db
      .prepare("SELECT uuid FROM cards WHERE username = ? COLLATE NOCASE AND uuid <> ?")
      .bind(input.username, input.uuid)
      .first<{ uuid: string }>();
    if (taken) {
      return { status: 409, error: USERNAME_TAKEN_ERROR };
    }
  }

  const updateAssignments = buildCardUpdateAssignments(input);

  try {
    await db
      .prepare(
        `INSERT INTO cards (${CARD_COLUMNS}, updated_at)
        VALUES (${CARD_PLACEHOLDERS}, datetime('now'))
        ON CONFLICT(uuid) DO UPDATE SET
          ${updateAssignments},
          updated_at = datetime('now')`
      )
      .bind(
        input.uuid,
        input.username,
        input.background_card_id,
        input.profile_picture_id,
        input.title_id,
        input.card_color_id,
        input.username_color_id,
        input.location_id,
        input.card_layout,
        input.profile_icon_size,
        input.profile_icon_align,
        input.profile_icon_shape,
        input.card_rarity,
        input.title_color_id,
        input.frame_background_id ?? DEFAULT_FRAME_BACKGROUND_ID,
        input.card_effect_id ?? DEFAULT_CARD_EFFECT_ID,
        input.open_booster,
        input.different_cards,
        input.date_first_card,
        input.level,
        input.block_mined,
        input.picks,
        input.points
      )
      .run();
  } catch (error) {
    if (isUsernameConflict(error)) {
      return { status: 409, error: USERNAME_TAKEN_ERROR };
    }
    throw error;
  }

  // The favourites travel with the card: a followed player gets them in the same batch read, so
  // the Follow List never needs a second route for them. A payload WITHOUT the lists writes
  // nothing: only an explicit field (an empty list included) may change what is stored.
  await writeFavorites(db, input.uuid, {
    trophies: input.favorite_trophies,
    cards: input.favorite_cards,
    binder: input.binder_code,
  });

  // The wishlist travels with the card too, in its own table: it is what a followed player reads
  // to favour the cards the owner hopes to receive, in the friend dialog and in a trade. Same rule
  // as the favourites: a payload WITHOUT the field writes nothing.
  await writeWishlist(db, input.uuid, input.wishlist_cards);

  const card = await getCardByUuid(db, input.uuid);
  if (!card) {
    throw new Error("Impossible de relire la carte après sauvegarde.");
  }

  if (action === "created") {
    return {
      status: 201,
      action: "created",
      card,
    };
  }

  return {
    status: 200,
    action: "updated",
    card,
  };
}

export async function getCardByUuid(
  db: D1Database,
  uuid: string
): Promise<PublicCard | null> {
  const row = await db
    .prepare(
      `SELECT ${CARD_COLUMNS}, updated_at
      FROM cards
      WHERE uuid = ?`
    )
    .bind(uuid)
    .first<PublicCard>();

  return row ?? null;
}

export async function getCardsByUuids(
  db: D1Database,
  uuids: string[]
): Promise<PublicCard[]> {
  const cleaned = Array.from(
    new Set(uuids.map((u: string) => u.trim()).filter((u: string) => u.length > 0))
  ).slice(0, 100);

  if (cleaned.length === 0) {
    return [];
  }

  const placeholders = cleaned.map(() => "?").join(", ");
  const query = `SELECT ${CARD_COLUMNS}, updated_at
    FROM cards
    WHERE uuid IN (${placeholders})`;

  const result = await db.prepare(query).bind(...cleaned).all<PublicCard>();
  return result.results ?? [];
}
