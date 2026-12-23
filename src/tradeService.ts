/**
 * Trade service ("Échanges") - MineCards backend.
 *
 * Two players exchange one card of the SAME rarity. The trade is initiated by
 * player A, answered by player B, then accepted (or cancelled) by player A.
 * Both sides claim the card they receive, which is what completes the trade.
 *
 * EVERYTHING THE WORKER OWNS
 *   - the status machine of a trade, one status per phase (`pending`,
 *     `proposed`, `accepted`, `completed`, `declined`, `cancelled`, `expired`);
 *   - the sliding 24 h deadline: every interaction pushes the expiry 24 h ahead,
 *     capped at five days after the creation; a list request first expires the
 *     overdue trades, and the client refunds what its local escrow still holds.
 *
 * WHAT THE WORKER DOES NOT OWN
 *   The collection, the Sparks balance and the Ender Eyes stock all live in the
 *   browser (`user_state["collection"]`, `user_state["sparks"]` and
 *   `user_state["trades"].enderEyes`). The worker therefore stores the card
 *   payload as JSON: the receiver adds that exact card to its local collection
 *   when it claims, and a refund returns the same payload. `sparks_cost` and
 *   `ender_eyes_cost` are the amounts the client escrowed locally; the worker
 *   only records them for display and for the trade view.
 *
 *   Keeping the currency local is deliberate: the game already treats the
 *   collection and Sparks as local truth, a trade costs a handful of Ender
 *   Eyes, and every trade route would otherwise pay a `trade_accounts` read
 *   (plus a refill write) for a number the client can compute from the UTC day.
 *
 * AUTHENTICATION
 *   `uuid` + `auth_code`, exactly like `POST /cards`. A player must have
 *   published their trainer card (a row in `users`) to trade, because that row
 *   is the only place the secret code lives.
 *
 * Reference: `sql/schema/trade-table.sql` and `doc/trades.md`.
 */

import {
  deletedPlayerRefusal,
  isDeletedAccount,
  isDeletedUsername,
  ownAccountRefusal,
} from "./accountService.ts";

/** Rarities a trade can involve. Rarity 6 (Unique) opens at four friendship stars. */
export const MIN_TRADE_RARITY = 1;
export const MAX_TRADE_RARITY = 6;

/**
 * Friendship stars a trade of rarity 6 requires.
 *
 * The friendship XP lives in the player's save, not in the worker: each side sends its own star
 * count with the card (`friendship_stars`), and the worker refuses a rarity 6 trade below four.
 * This is the best a worker without the friendship ledger can do, and it keeps a client bug or an
 * old tab from opening the rarity by accident; the real gate remains the player's own dialog.
 */
export const FRIENDSHIP_STARS_FOR_UNIQUE = 4;

/** Hours without an interaction after which an open trade expires. */
export const TRADE_EXPIRY_HOURS = 24;

/** Maximum lifetime of a trade, in days from its creation, whatever the interactions. */
export const TRADE_MAX_LIFETIME_DAYS = 5;

/**
 * SQL expression of the next expiry of a trade, computed from the server clock of the action.
 *
 * An interaction pushes the deadline to 24 h later without ever passing 5 days after the
 * creation. `created_at` is written by the server clock at creation, and every `datetime()`
 * result uses the same `YYYY-MM-DD HH:MM:SS` format, so `min()` compares them chronologically.
 */
const NEXT_EXPIRY_SQL = `min(datetime('now', '+${TRADE_EXPIRY_HOURS} hours'), datetime(created_at, '+${TRADE_MAX_LIFETIME_DAYS} days'))`;

/** Version of the `.save` container the game exports (`SaveFile.SAVE_VERSION`). */
const SAVE_VERSION = 1;

/** Shape of a v4 UUID, used to reject a malformed partner before reading the database. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Longest collection key an exchange may name: far above a real key, so no client stores a blob.
 */
const MAX_WANTED_CARD_KEY_LENGTH = 120;

/** Statuses that still wait for an answer (they expire after 24 h without interaction). */
const OPEN_REQUEST_STATUSES = ["pending", "proposed"] as const;

/**
 * Reads the collection key of the card an initiator asks for.
 *
 * The key stays opaque, exactly like a wishlist key: only its length and its control characters
 * are bounded. An absent field is not an error, it only means "no specific card".
 *
 * @param {unknown} raw - Value of the `wanted_card_key` field.
 * @returns {string | null} The key, or null when it cannot be one.
 */
export function readWantedCardKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim();
  if (key === "" || key.length > MAX_WANTED_CARD_KEY_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/.test(key)) return null;
  return key;
}

/**
 * Reads the collection of a player from their newest online save, with the number of copies.
 *
 * The browser keeps the real collection: the only shared copy is the save uploaded to `/saves`,
 * which is why every check of a duplicate goes through the worker's own storage.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} playerUuid - Player whose save is read.
 * @returns {Promise<Map<string, number> | null>} Key -> copies, or null when the player never
 *   uploaded a save. Throws when the stored save cannot be read.
 */
async function readPlayerCollection(
  db: D1Database,
  playerUuid: string
): Promise<Map<string, number> | null> {
  const row = await db
    .prepare("SELECT save_blob FROM saves WHERE uuid = ? ORDER BY id DESC LIMIT 1")
    .bind(playerUuid)
    .first<{ save_blob: string }>();
  if (!row) return null;
  return readSaveCollection(row.save_blob);
}

/** Every status a trade can carry. */
export type TradeStatus =
  | "pending"
  | "proposed"
  | "accepted"
  | "completed"
  | "declined"
  | "cancelled"
  | "expired";

/**
 * Card payload exchanged between the two players.
 *
 * No illustration path travels: card artwork lives behind remote asset URLs, and the receiver
 * resolves the picture from its own catalogue with `key`.
 */
export interface TradeCardPayload {
  key: string;
  card_id: string;
  style: string;
  set: string;
  rarity: number;
  name: string;
}

interface TradeRow {
  id: string;
  status: TradeStatus;
  rarity: number;
  initiator_uuid: string;
  responder_uuid: string;
  initiator_card_key: string;
  initiator_card_json: string;
  responder_card_key: string | null;
  responder_card_json: string | null;
  /**
   * Card the initiator asked for, or null for a plain request.
   *
   * The collection of a player lives in their browser, so the worker only knows the KEY the
   * requester named. The responder's fast answer is checked against their newest online save: the
   * key must be there with at least two copies, one being the card they give.
   */
  wanted_card_key: string | null;
  /** Set when the responder confirmed the wanted card and the trade was accepted at once. */
  fast_accepted_at: string | null;
  sparks_cost: number;
  ender_eyes_cost: number;
  created_at: string;
  updated_at: string;
  expires_at: string;
  initiator_claimed_at: string | null;
  responder_claimed_at: string | null;
  closed_at: string | null;
}

interface AuthRow {
  auth_code: string;
}

interface UsernameRow {
  uuid: string;
  username: string;
}

/** Result of one trade route, wrapped into a JSON response by `index.ts`. */
export interface TradeRouteResult {
  status: number;
  body: unknown;
}

/** Cost of one side of a trade, for a given rarity (the full price, before friendship discounts). */
export function getTradeCost(rarity: number): { sparks: number; enderEyes: number } {
  // Rarity 6 costs five Ender Eyes, like the `trades.prices` table of the game (`null` below four
  // stars is the client's gate, not a cheaper price). Every other rarity keeps the legacy rule.
  return { sparks: rarity * rarity, enderEyes: rarity === MAX_TRADE_RARITY ? 5 : rarity };
}

/**
 * Tells whether a rarity may be exchanged at a friendship level.
 *
 * @param {number} rarity - Shared rarity of the trade (1-6).
 * @param {number} stars - Friendship stars declared by the player, 0 to 5.
 * @returns {boolean} False only for rarity 6 below four stars.
 */
export function isRarityOpenAtFriendship(rarity: number, stars: number): boolean {
  if (rarity !== MAX_TRADE_RARITY) return true;
  return Number.isInteger(stars) && stars >= FRIENDSHIP_STARS_FOR_UNIQUE;
}

/**
 * Generates a trade identifier.
 *
 * @returns {string} A v4 UUID.
 */
function generateTradeId(): string {
  const runtime = globalThis as unknown as { crypto?: { randomUUID?: () => string } };
  if (!runtime.crypto || typeof runtime.crypto.randomUUID !== "function") {
    throw new Error("The Web Crypto API is unavailable: no trade identifier can be generated.");
  }
  return runtime.crypto.randomUUID();
}



/**
 * Validates the card a player offers.
 *
 * @param {unknown} raw - Value of the `card` field.
 * @param {number} expectedRarity - Rarity imposed by the trade.
 * @returns {{ok: true, card: TradeCardPayload} | {ok: false, error: string}} The result.
 */
function validateTradeCard(
  raw: unknown,
  expectedRarity: number
): { ok: true; card: TradeCardPayload } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Le champ 'card' est requis." };
  }
  const card = raw as Record<string, unknown>;
  const key = typeof card.key === "string" ? card.key.trim() : "";
  if (key === "" || key.length > 200) {
    return { ok: false, error: "Le champ 'card.key' est invalide." };
  }
  const rarity = typeof card.rarity === "number" ? Math.trunc(card.rarity) : Number(card.rarity);
  if (!Number.isInteger(rarity) || rarity < MIN_TRADE_RARITY || rarity > MAX_TRADE_RARITY) {
    return { ok: false, error: "La rareté de la carte doit être comprise entre 1 et 6." };
  }
  if (rarity !== expectedRarity) {
    return { ok: false, error: "Les deux cartes doivent avoir la même rareté." };
  }
  const text = (value: unknown, max: number, fallback = ""): string => {
    if (typeof value !== "string") return fallback;
    const trimmed = value.trim();
    return trimmed === "" ? fallback : trimmed.slice(0, max);
  };

  return {
    ok: true,
    card: {
      key,
      card_id: text(card.card_id, 200, key),
      style: text(card.style, 40, "classic"),
      set: text(card.set, 40, ""),
      rarity,
      name: text(card.name, 120, "?"),
    },
  };
}

/**
 * Reads a body field as a trimmed non-empty string.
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
 * Checks the `uuid` + `auth_code` pair against the published trainer card.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} uuid - Player UUID.
 * @param {string} authCode - Secret code.
 * @returns {Promise<boolean>} True when the pair is valid.
 */
async function authenticate(db: D1Database, uuid: string, authCode: string): Promise<boolean> {
  if (uuid === "" || authCode === "") return false;
  const row = await db
    .prepare("SELECT auth_code FROM users WHERE uuid = ?")
    .bind(uuid)
    .first<AuthRow>();
  return Boolean(row && row.auth_code === authCode);
}

/**
 * Expires every trade that stayed 24 h without interaction, or reached 5 days of lifetime.
 *
 * The deadline itself is maintained by every interaction (`expires_at` is pushed to 24 h later,
 * capped at 5 days after `created_at`); this sweep only closes the rows whose deadline passed.
 * A `pending` or `proposed` trade is always refundable. An `accepted` trade only expires while
 * NEITHER side claimed its card: once a card was taken, closing the trade would let the taker
 * keep it while the other side is refunded, which duplicates that card.
 *
 * Only the status is written: the card, the Sparks and the Ender Eyes stay in
 * the local escrow of each side, and the client refunds them on its next
 * refresh (`TradeManager.reconcile`). The update is guarded so a trade answered
 * at the same moment cannot be expired twice.
 *
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<void>} Resolves once the sweep is done.
 */
async function expireOverdueTrades(db: D1Database): Promise<void> {
  // One statement for the whole sweep: the WHERE clause repeats the guards of the old per-row
  // update (a trade answered at the same moment no longer matches), and nothing else is read.
  await db
    .prepare(
      `UPDATE trades
       SET status = 'expired', closed_at = datetime('now'), updated_at = datetime('now')
       WHERE (
         status IN ('pending', 'proposed')
         OR (
           status = 'accepted'
           AND initiator_claimed_at IS NULL
           AND responder_claimed_at IS NULL
         )
       ) AND expires_at <= datetime('now')`
    )
    .run();
}

/**
 * Parses one stored card payload without ever throwing.
 *
 * @param {string|null} raw - Stored JSON.
 * @returns {TradeCardPayload|null} The card, or null when unusable.
 */
function parseCard(raw: string | null): TradeCardPayload | null {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const parsed = JSON.parse(raw) as TradeCardPayload;
    if (!parsed || typeof parsed !== "object" || typeof parsed.key !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Builds the payload the client consumes for one trade.
 *
 * @param {TradeRow} row - Stored trade.
 * @param {string} viewerUuid - Player asking for the list.
 * @param {Map<string, string>} usernames - Published usernames by UUID.
 * @returns {object} The trade view.
 */
function buildTradeView(row: TradeRow, viewerUuid: string, usernames: Map<string, string>): object {
  return {
    id: row.id,
    status: row.status,
    rarity: row.rarity,
    sparks_cost: row.sparks_cost,
    ender_eyes_cost: row.ender_eyes_cost,
    my_role: row.initiator_uuid === viewerUuid ? "initiator" : "responder",
    // The card the initiator asked for, when there is one: the responder can confirm it instead of
    // choosing a card, which accepts the trade at once (`POST /trades/respond`, action `fast`).
    wanted_card_key: row.wanted_card_key ?? null,
    fast_accepted: row.fast_accepted_at !== null,
    initiator: {
      uuid: row.initiator_uuid,
      username: usernames.get(row.initiator_uuid) ?? "",
      card: parseCard(row.initiator_card_json),
      claimed: row.initiator_claimed_at !== null,
    },
    responder: {
      uuid: row.responder_uuid,
      username: usernames.get(row.responder_uuid) ?? "",
      card: parseCard(row.responder_card_json),
      claimed: row.responder_claimed_at !== null,
    },
    created_at: row.created_at,
  };
}

/**
 * Reads the public usernames of every player involved in a list of trades.
 *
 * @param {D1Database} db - D1 binding.
 * @param {TradeRow[]} rows - Trades.
 * @returns {Promise<Map<string, string>>} Usernames by UUID.
 */
async function loadUsernames(db: D1Database, rows: TradeRow[]): Promise<Map<string, string>> {
  const uuids = Array.from(
    new Set(rows.flatMap((row) => [row.initiator_uuid, row.responder_uuid]))
  );
  if (uuids.length === 0) return new Map();
  const placeholders = uuids.map(() => "?").join(", ");
  const result = await db
    .prepare(`SELECT uuid, username FROM cards WHERE uuid IN (${placeholders})`)
    .bind(...uuids)
    .all<UsernameRow>();
  return new Map((result.results ?? []).map((row) => [row.uuid, row.username]));
}

/**
 * Reads one trade by id.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} id - Trade identifier.
 * @returns {Promise<TradeRow|null>} The trade, or null.
 */
async function getTrade(db: D1Database, id: string): Promise<TradeRow | null> {
  const row = await db.prepare("SELECT * FROM trades WHERE id = ?").bind(id).first<TradeRow>();
  return row ?? null;
}

/**
 * Answers the trade routes.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @param {string} path - Normalized pathname (no trailing slash).
 * @returns {Promise<TradeRouteResult|null>} The result, or null when the path is not a trade route.
 */
export async function handleTradeRequest(
  request: Request,
  db: D1Database,
  path: string
): Promise<TradeRouteResult | null> {
  if (!path.startsWith("/trades")) return null;

  if (request.method === "GET" && path === "/trades") {
    return listTrades(request, db);
  }
  if (request.method !== "POST") {
    return { status: 405, body: { error: "Méthode non autorisée." } };
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json<unknown>();
    body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return { status: 400, body: { error: "JSON invalide." } };
  }

  const uuid = readString(body, "uuid");
  const authCode = readString(body, "auth_code");
  if (!(await authenticate(db, uuid, authCode))) {
    return { status: 403, body: { error: "Authentification invalide pour cet UUID." } };
  }
  // Every POST of `/trades` accepts, refuses, claims or proposes a card: a deleted account has no
  // card and no player identity, so it can read its history (GET) but never move a trade again.
  if (await isDeletedAccount(db, uuid)) {
    return ownAccountRefusal();
  }
  switch (path) {
    case "/trades":
      return createTrade(db, body, uuid);
    case "/trades/missing":
      return readPartnerCards(db, body, uuid);
    case "/trades/respond":
      return respondToTrade(db, body, uuid);
    case "/trades/accept":
      return acceptTrade(db, body, uuid);
    case "/trades/cancel":
      return cancelTrade(db, body, uuid);
    case "/trades/refuse":
      return refuseTrade(db, body, uuid);
    case "/trades/claim":
      return claimTrade(db, body, uuid);
    default:
      return { status: 404, body: { error: "Route introuvable." } };
  }
}

/**
 * Decompresses the text of a `.save` file and returns its collection with the number of copies.
 *
 * The file is Base64 of a `deflate` stream (see the game's `SaveFile` and `Compression.js`).
 * The worker only reads the `collection` store: everything else stays opaque. A malformed or
 * truncated file throws, and the route answers `422` instead of pretending the player owns
 * nothing.
 *
 * @param {string} text - `save_blob` of the newest online save.
 * @returns {Promise<Map<string, number>>} The owned keys, with the number of copies of each.
 */
async function readSaveCollection(text: string): Promise<Map<string, number>> {
  const runtime = globalThis as unknown as {
    DecompressionStream?: new (format: string) => unknown;
    ReadableStream?: new (source: {
      start(controller: { enqueue(chunk: Uint8Array): void; close(): void }): void;
    }) => { pipeThrough(transform: unknown): unknown };
  };
  if (!runtime.DecompressionStream || !runtime.ReadableStream) {
    throw new Error("DecompressionStream is unavailable in this runtime.");
  }

  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  const stream = new runtime.ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }).pipeThrough(new runtime.DecompressionStream("deflate"));
  const buffer = await new Response(stream as unknown as BodyInit).arrayBuffer();
  const payload = JSON.parse(new TextDecoder().decode(buffer)) as {
    version?: unknown;
    stores?: { collection?: unknown };
  };
  const stores = payload?.stores;
  if (payload?.version !== SAVE_VERSION || !stores || !Array.isArray(stores.collection)) {
    throw new Error("The save payload does not carry a v1 collection.");
  }

  // A key may appear on several rows of an older save: the copies are summed, because the whole
  // point of the fast trade is to know whether a player holds a DUPLICATE.
  const quantities = new Map<string, number>();
  for (const row of stores.collection) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    const key = typeof record.key === "string" ? record.key.trim() : "";
    const quantity = Number(record.quantity);
    if (key === "" || !Number.isFinite(quantity) || quantity <= 0) continue;
    quantities.set(key, (quantities.get(key) ?? 0) + Math.trunc(quantity));
  }
  return quantities;
}

/**
 * `POST /trades/missing` - the cards another player owns, read from their newest online save.
 *
 * The trade dialog highlights the cards this player could give that the other one does not own.
 * The collection lives in the other player's browser, so the only shared copy is the save they
 * uploaded to `/saves`. This route therefore reads that blob, decompresses it and keeps the keys
 * of `stores.collection`, never the rest of the save.
 *
 * RARITY: the save stores a card KEY, not its rarity, and the worker has no card catalogue. It
 * cannot filter by the trade rarity, so it returns every owned key and says so with
 * `rarity_known: false`: the client, which owns the catalogue, keeps the cards of the exchange.
 * The received `rarity` is echoed back for that client-side filter and future catalogues.
 *
 * AUTHENTICATION: the caller must prove its own account (`uuid` + `auth_code`, checked by
 * `handleTradeRequest`). The partner is designated by `partner_uuid`; only the collection keys of
 * an ONLINE save are exposed, never its content, and only to an authenticated player.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @param {string} _requesterUuid - Authenticated caller (already checked by the dispatcher).
 * @returns {Promise<TradeRouteResult>} The result.
 */
async function readPartnerCards(
  db: D1Database,
  body: Record<string, unknown>,
  _requesterUuid: string
): Promise<TradeRouteResult> {
  const partnerUuid = readString(body, "partner_uuid").toLowerCase();
  if (!UUID_PATTERN.test(partnerUuid)) {
    return { status: 400, body: { error: "Le champ 'partner_uuid' est invalide." } };
  }

  const rawRarity = body.rarity;
  let rarity: number | null = null;
  if (rawRarity !== undefined && rawRarity !== null) {
    rarity = typeof rawRarity === "number" ? Math.trunc(rawRarity) : Number(rawRarity);
    if (!Number.isInteger(rarity) || rarity < MIN_TRADE_RARITY || rarity > MAX_TRADE_RARITY) {
      return { status: 400, body: { error: "La rareté doit être comprise entre 1 et 6." } };
    }
  }

  const row = await db
    .prepare("SELECT save_blob, created_at FROM saves WHERE uuid = ? ORDER BY id DESC LIMIT 1")
    .bind(partnerUuid)
    .first<{ save_blob: string; created_at: string }>();
  if (!row) {
    return {
      status: 200,
      body: {
        exists: false,
        saved_at: null,
        cards: [],
        quantities: {},
        rarity,
        rarity_known: false,
      },
    };
  }

  try {
    const quantities = await readSaveCollection(row.save_blob);
    return {
      status: 200,
      body: {
        exists: true,
        saved_at: row.created_at,
        // The keys keep the shape the trade dialog already reads, and `quantities` names the
        // copies: a fast-trade suggestion needs the cards the player holds TWICE.
        cards: Array.from(quantities.keys()),
        quantities: Object.fromEntries(quantities),
        rarity,
        rarity_known: false,
      },
    };
  } catch (error) {
    console.warn("Trade: the partner's online save could not be read.", error);
    return {
      status: 422,
      body: {
        code: "invalidSave",
        error: "La sauvegarde en ligne de ce joueur est illisible.",
      },
    };
  }
}

/**
 * `GET /trades` - every trade of one player (no balance: Ender Eyes are local).
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<TradeRouteResult>} The result.
 */
async function listTrades(request: Request, db: D1Database): Promise<TradeRouteResult> {
  const url = new URL(request.url);
  const uuid = (url.searchParams.get("uuid") ?? "").trim();
  const authCode = (url.searchParams.get("auth_code") ?? "").trim();
  if (!(await authenticate(db, uuid, authCode))) {
    return { status: 403, body: { error: "Authentification invalide pour cet UUID." } };
  }

  await expireOverdueTrades(db);

  const active = await db
    .prepare(
      `SELECT * FROM trades
       WHERE (initiator_uuid = ? OR responder_uuid = ?)
         AND status IN ('pending', 'proposed', 'accepted')
       ORDER BY created_at DESC, rowid DESC`
    )
    .bind(uuid, uuid)
    .all<TradeRow>();
  const history = await db
    .prepare(
      `SELECT * FROM trades
       WHERE (initiator_uuid = ? OR responder_uuid = ?)
         AND status IN ('completed', 'declined', 'cancelled', 'expired')
       ORDER BY updated_at DESC, rowid DESC
       LIMIT 20`
    )
    .bind(uuid, uuid)
    .all<TradeRow>();

  const activeRows = active.results ?? [];
  const historyRows = history.results ?? [];
  const usernames = await loadUsernames(db, [...activeRows, ...historyRows]);
  const incoming = activeRows.filter((row) => row.responder_uuid === uuid);
  const outgoing = activeRows.filter((row) => row.initiator_uuid === uuid);
  return {
    status: 200,
    body: {
      incoming: incoming.map((row) => buildTradeView(row, uuid, usernames)),
      outgoing: outgoing.map((row) => buildTradeView(row, uuid, usernames)),
      history: historyRows.map((row) => buildTradeView(row, uuid, usernames)),
    },
  };
}

/**
 * `POST /trades` - player A proposes one of their cards to a friend.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @param {string} uuid - Authenticated player.
 * @returns {Promise<TradeRouteResult>} The result.
 */
async function createTrade(
  db: D1Database,
  body: Record<string, unknown>,
  uuid: string
): Promise<TradeRouteResult> {
  const responderUuid = readString(body, "responder_uuid");
  if (responderUuid === "" || responderUuid === uuid) {
    return { status: 400, body: { error: "Le destinataire de l'échange est invalide." } };
  }
  const target = await db
    .prepare("SELECT username FROM cards WHERE uuid = ?")
    .bind(responderUuid)
    .first<{ username: string }>();
  if (!target) {
    return { status: 404, body: { error: "Ce joueur n'a pas publié sa carte de dresseur." } };
  }
  // A deleted account is not a player any more: nobody can send it a trade, and it says why.
  if (isDeletedUsername(target.username)) {
    return deletedPlayerRefusal();
  }

  const rawRarity = Number(body.rarity);
  if (!Number.isInteger(rawRarity) || rawRarity < MIN_TRADE_RARITY || rawRarity > MAX_TRADE_RARITY) {
    return { status: 400, body: { error: "Cette rareté ne peut pas être échangée." } };
  }
  if (!isRarityOpenAtFriendship(rawRarity, Number(body.friendship_stars))) {
    return {
      status: 400,
      body: { error: "La rareté 6 ne s'échange qu'à partir de 4 étoiles d'amitié." },
    };
  }
  const validation = validateTradeCard(body.card, rawRarity);
  if (!validation.ok) {
    return { status: 400, body: { error: validation.error } };
  }

  // Optional: the initiator names the card they want. The worker reads no catalogue, so the key is
  // only bounded here; the responder's side is checked against their own online save when they
  // answer with it (see `acceptWantedCard`).
  let wantedCardKey: string | null = null;
  const rawWanted = body.wanted_card_key;
  if (rawWanted !== undefined && rawWanted !== null && rawWanted !== "") {
    wantedCardKey = readWantedCardKey(rawWanted);
    if (wantedCardKey === null) {
      return {
        status: 400,
        body: { code: "invalidWantedCard", error: "La carte demandée est invalide." },
      };
    }
    if (wantedCardKey === validation.card.key) {
      return {
        status: 400,
        body: {
          code: "invalidWantedCard",
          error: "Un échange ne peut pas demander la carte déjà proposée.",
        },
      };
    }
  }

  const open = await db
    .prepare(
      `SELECT id FROM trades WHERE initiator_uuid = ? AND status IN ('pending', 'proposed') LIMIT 1`
    )
    .bind(uuid)
    .first<{ id: string }>();
  if (open) {
    return { status: 409, body: { error: "Vous avez déjà une demande d'échange en cours." } };
  }

  const cost = getTradeCost(rawRarity);

  const id = generateTradeId();
  try {
    await db
      .prepare(
        `INSERT INTO trades
          (id, status, rarity, initiator_uuid, responder_uuid,
           initiator_card_key, initiator_card_json, wanted_card_key,
           sparks_cost, ender_eyes_cost, expires_at)
         VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', '+${TRADE_EXPIRY_HOURS} hours'))`
      )
      .bind(
        id,
        rawRarity,
        uuid,
        responderUuid,
        validation.card.key,
        JSON.stringify(validation.card),
        wantedCardKey,
        cost.sparks,
        cost.enderEyes
      )
      .run();
  } catch (error) {
    // A concurrent request won the "one open trade" index.
    console.warn("Trade creation rejected:", error);
    return { status: 409, body: { error: "Vous avez déjà une demande d'échange en cours." } };
  }

  const trade = await getTrade(db, id);
  if (!trade) {
    return { status: 500, body: { error: "L'échange n'a pas pu être relu." } };
  }
  const usernames = await loadUsernames(db, [trade]);
  return { status: 201, body: { trade: buildTradeView(trade, uuid, usernames) } };
}

/**
 * Checks that a player really holds a duplicate of a card, from their newest online save.
 *
 * The worker has no access to a browser collection: the only shared copy is the save uploaded to
 * `/saves`. The check is deliberately strict - no save, an unreadable one, or a single copy all
 * refuse the confirmation - because accepting a card the player cannot give would freeze the trade
 * on a card that never leaves their collection.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} playerUuid - Player confirming the card.
 * @param {string} cardKey - Collection key they claim to hold twice.
 * @returns {Promise<"ok" | "noSave" | "notDuplicate" | "invalidSave">} The verdict.
 */
async function checkWantedDuplicate(
  db: D1Database,
  playerUuid: string,
  cardKey: string
): Promise<"ok" | "noSave" | "notDuplicate" | "invalidSave"> {
  let quantities: Map<string, number> | null;
  try {
    quantities = await readPlayerCollection(db, playerUuid);
  } catch (error) {
    console.warn("Trade: the responder's online save could not be read.", error);
    return "invalidSave";
  }
  if (!quantities) return "noSave";
  return (quantities.get(cardKey) ?? 0) >= 2 ? "ok" : "notDuplicate";
}

/**
 * `POST /trades/respond` with `action: "fast"` - B confirms the card A asked for.
 *
 * The confirmation skips the counter-proposal: the trade becomes `accepted` at once, so both
 * players only have to claim the card they receive. That is allowed only when
 *
 *   1. the request named a card (`wanted_card_key`),
 *   2. the responder sends exactly that card,
 *   3. their newest online save holds it at least twice,
 *
 * and the update is guarded by the current status, like every other transition. A responder who
 * prefers another card answers with the plain `propose` action and keeps the slow workflow.
 *
 * @param {D1Database} db - D1 binding.
 * @param {TradeRow} trade - Trade being answered.
 * @param {Record<string, unknown>} body - Request body.
 * @param {string} uuid - Authenticated responder.
 * @returns {Promise<TradeRouteResult>} The result.
 */
async function acceptWantedCard(
  db: D1Database,
  trade: TradeRow,
  body: Record<string, unknown>,
  uuid: string
): Promise<TradeRouteResult> {
  if (!trade.wanted_card_key) {
    return {
      status: 400,
      body: { code: "noWantedCard", error: "Cet échange ne demande aucune carte précise." },
    };
  }
  if (!isRarityOpenAtFriendship(trade.rarity, Number(body.friendship_stars))) {
    return {
      status: 400,
      body: { error: "La rareté 6 ne s'échange qu'à partir de 4 étoiles d'amitié." },
    };
  }
  const validation = validateTradeCard(body.card, trade.rarity);
  if (!validation.ok) {
    return { status: 400, body: { error: validation.error } };
  }
  if (validation.card.key !== trade.wanted_card_key) {
    return {
      status: 400,
      body: {
        code: "wantedMismatch",
        error: "Cette carte n'est pas celle qui a été demandée.",
      },
    };
  }
  if (validation.card.key === trade.initiator_card_key) {
    return { status: 400, body: { error: "Vous ne pouvez pas proposer la carte déjà proposée." } };
  }

  const verdict = await checkWantedDuplicate(db, uuid, validation.card.key);
  if (verdict === "invalidSave") {
    return {
      status: 422,
      body: { code: "invalidSave", error: "Votre sauvegarde en ligne est illisible." },
    };
  }
  if (verdict !== "ok") {
    return {
      status: 409,
      body: {
        code: "wantedUnavailable",
        error:
          verdict === "noSave"
            ? "Envoyez une sauvegarde en ligne pour confirmer cette carte."
            : "Vous n'avez plus deux exemplaires de cette carte.",
      },
    };
  }

  const updated = await db
    .prepare(
      `UPDATE trades
       SET status = 'accepted', responder_card_key = ?, responder_card_json = ?,
           fast_accepted_at = datetime('now'), updated_at = datetime('now'),
           expires_at = ${NEXT_EXPIRY_SQL}
       WHERE id = ? AND status IN ('pending', 'proposed')`
    )
    .bind(validation.card.key, JSON.stringify(validation.card), trade.id)
    .run();
  if ((updated.meta?.changes ?? 0) === 0) {
    return { status: 409, body: { error: "Cet échange a déjà été clos." } };
  }
  return { status: 200, body: { trade_id: trade.id, status: "accepted", fast: true } };
}

/**
 * `POST /trades/respond` - player B denies the request, or proposes a card.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @param {string} uuid - Authenticated player.
 * @returns {Promise<TradeRouteResult>} The result.
 */
async function respondToTrade(
  db: D1Database,
  body: Record<string, unknown>,
  uuid: string
): Promise<TradeRouteResult> {
  const trade = await getTrade(db, readString(body, "trade_id"));
  if (!trade) return { status: 404, body: { error: "Échange introuvable." } };
  if (trade.responder_uuid !== uuid) {
    return { status: 403, body: { error: "Cet échange ne vous est pas destiné." } };
  }
  if (!OPEN_REQUEST_STATUSES.includes(trade.status as "pending" | "proposed")) {
    return { status: 409, body: { error: "Cet échange n'attend plus de réponse." } };
  }

  const action = readString(body, "action");
  if (action === "deny") {
    const closed = await db
      .prepare(
        `UPDATE trades SET status = 'declined', closed_at = datetime('now'), updated_at = datetime('now')
         WHERE id = ? AND status IN ('pending', 'proposed')`
      )
      .bind(trade.id)
      .run();
    if ((closed.meta?.changes ?? 0) === 0) {
      return { status: 409, body: { error: "Cet échange a déjà été clos." } };
    }
    return { status: 200, body: { trade_id: trade.id, status: "declined" } };
  }

  if (action === "fast") {
    return acceptWantedCard(db, trade, body, uuid);
  }

  if (action !== "propose") {
    return { status: 400, body: { error: "Action inconnue." } };
  }

  if (!isRarityOpenAtFriendship(trade.rarity, Number(body.friendship_stars))) {
    return {
      status: 400,
      body: { error: "La rareté 6 ne s'échange qu'à partir de 4 étoiles d'amitié." },
    };
  }
  const validation = validateTradeCard(body.card, trade.rarity);
  if (!validation.ok) {
    return { status: 400, body: { error: validation.error } };
  }
  if (validation.card.key === trade.initiator_card_key) {
    return { status: 400, body: { error: "Vous ne pouvez pas proposer la carte déjà proposée." } };
  }

  // Replacing a proposal: the previous card and its cost are dropped by the
  // local escrow (the worker only keeps the newest proposal).
  const updated = await db
    .prepare(
      `UPDATE trades
       SET status = 'proposed', responder_card_key = ?, responder_card_json = ?,
           updated_at = datetime('now'), expires_at = ${NEXT_EXPIRY_SQL}
       WHERE id = ? AND status IN ('pending', 'proposed')`
    )
    .bind(validation.card.key, JSON.stringify(validation.card), trade.id)
    .run();
  if ((updated.meta?.changes ?? 0) === 0) {
    return { status: 409, body: { error: "Cet échange a déjà été clos." } };
  }

  return { status: 200, body: { trade_id: trade.id, status: "proposed" } };
}

/**
 * `POST /trades/accept` - player A accepts B's proposal.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @param {string} uuid - Authenticated player.
 * @returns {Promise<TradeRouteResult>} The result.
 */
async function acceptTrade(
  db: D1Database,
  body: Record<string, unknown>,
  uuid: string
): Promise<TradeRouteResult> {
  const trade = await getTrade(db, readString(body, "trade_id"));
  if (!trade) return { status: 404, body: { error: "Échange introuvable." } };
  if (trade.initiator_uuid !== uuid) {
    return { status: 403, body: { error: "Seul l'initiateur peut accepter cet échange." } };
  }
  if (trade.status !== "proposed") {
    return { status: 409, body: { error: "Cet échange n'a pas de contre-proposition à accepter." } };
  }

  const updated = await db
    .prepare(
      `UPDATE trades
       SET status = 'accepted', updated_at = datetime('now'), expires_at = ${NEXT_EXPIRY_SQL}
       WHERE id = ? AND status = 'proposed'`
    )
    .bind(trade.id)
    .run();
  if ((updated.meta?.changes ?? 0) === 0) {
    return { status: 409, body: { error: "Cet échange a déjà été clos." } };
  }
  return { status: 200, body: { trade_id: trade.id, status: "accepted" } };
}

/**
 * `POST /trades/cancel` - A cancels the whole trade, or B withdraws a proposal.
 *
 * A withdrawal does not destroy A's request: the trade goes back to `pending`
 * and B's card leaves it, which lets the client refund B's local escrow.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @param {string} uuid - Authenticated player.
 * @returns {Promise<TradeRouteResult>} The result.
 */
async function cancelTrade(
  db: D1Database,
  body: Record<string, unknown>,
  uuid: string
): Promise<TradeRouteResult> {
  const trade = await getTrade(db, readString(body, "trade_id"));
  if (!trade) return { status: 404, body: { error: "Échange introuvable." } };
  if (trade.status !== "pending" && trade.status !== "proposed") {
    return { status: 409, body: { error: "Cet échange ne peut plus être annulé." } };
  }

  if (trade.responder_uuid === uuid && trade.status === "proposed") {
    const withdrawn = await db
      .prepare(
        `UPDATE trades
         SET status = 'pending', responder_card_key = NULL, responder_card_json = NULL,
             updated_at = datetime('now'), expires_at = ${NEXT_EXPIRY_SQL}
         WHERE id = ? AND status = 'proposed'`
      )
      .bind(trade.id)
      .run();
    if ((withdrawn.meta?.changes ?? 0) === 0) {
      return { status: 409, body: { error: "Cet échange a déjà été clos." } };
    }
    return { status: 200, body: { trade_id: trade.id, status: "pending" } };
  }

  if (trade.initiator_uuid !== uuid) {
    return { status: 403, body: { error: "Cet échange ne vous appartient pas." } };
  }

  const closed = await db
    .prepare(
      `UPDATE trades SET status = 'cancelled', closed_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND status IN ('pending', 'proposed')`
    )
    .bind(trade.id)
    .run();
  if ((closed.meta?.changes ?? 0) === 0) {
    return { status: 409, body: { error: "Cet échange a déjà été clos." } };
  }
  return { status: 200, body: { trade_id: trade.id, status: "cancelled" } };
}

/**
 * `POST /trades/refuse` - one side refuses the card it received and closes the trade for both.
 *
 * The worker cannot judge a card (promos and closed extensions only exist in the game
 * configuration), so the client that finds the received card unexchangeable is trusted to say so.
 * The trade is closed as `cancelled`, a status every client already refunds on its next refresh:
 * the player who refused AND the other one get their card, Sparks and Ender Eyes back. Without
 * this route an accepted trade could not be cancelled, and the other player's escrow would stay
 * locked until its card was claimed - a claim the game refuses on the refusing side.
 *
 * Only allowed while NEITHER side claimed: once a card was taken, closing the trade would let the
 * taker keep it while the other side is refunded, which duplicates that card.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @param {string} uuid - Authenticated player.
 * @returns {Promise<TradeRouteResult>} The result.
 */
async function refuseTrade(
  db: D1Database,
  body: Record<string, unknown>,
  uuid: string
): Promise<TradeRouteResult> {
  const trade = await getTrade(db, readString(body, "trade_id"));
  if (!trade) return { status: 404, body: { error: "Échange introuvable." } };
  if (trade.initiator_uuid !== uuid && trade.responder_uuid !== uuid) {
    return { status: 403, body: { error: "Cet échange ne vous concerne pas." } };
  }
  if (trade.status !== "accepted") {
    return { status: 409, body: { error: "Cet échange n'attend pas de récupération." } };
  }
  if (trade.initiator_claimed_at || trade.responder_claimed_at) {
    return {
      status: 409,
      body: { error: "Une carte a déjà été récupérée : l'échange ne peut plus être annulé." },
    };
  }

  const closed = await db
    .prepare(
      `UPDATE trades SET status = 'cancelled', closed_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND status = 'accepted'
         AND initiator_claimed_at IS NULL AND responder_claimed_at IS NULL`
    )
    .bind(trade.id)
    .run();
  if ((closed.meta?.changes ?? 0) === 0) {
    return { status: 409, body: { error: "Cet échange a déjà été clos." } };
  }
  return { status: 200, body: { trade_id: trade.id, status: "cancelled" } };
}

/**
 * `POST /trades/claim` - a player takes the card they receive.
 *
 * The trade becomes `completed` once BOTH sides claimed, which is when the
 * client counts the exchange in its local statistics: a card taken by one side
 * only is not a finished exchange yet, but nothing is refunded either.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @param {string} uuid - Authenticated player.
 * @returns {Promise<TradeRouteResult>} The result.
 */
async function claimTrade(
  db: D1Database,
  body: Record<string, unknown>,
  uuid: string
): Promise<TradeRouteResult> {
  const trade = await getTrade(db, readString(body, "trade_id"));
  if (!trade) return { status: 404, body: { error: "Échange introuvable." } };
  const isInitiator = trade.initiator_uuid === uuid;
  const isResponder = trade.responder_uuid === uuid;
  if (!isInitiator && !isResponder) {
    return { status: 403, body: { error: "Cet échange ne vous concerne pas." } };
  }
  if (trade.status === "completed") {
    return { status: 200, body: { trade_id: trade.id, status: "completed" } };
  }
  if (trade.status !== "accepted") {
    // A closed trade never becomes claimable, and saying "not accepted yet" for a declined or
    // expired one would send the player back to a list that no longer offers anything.
    const closed = ["declined", "cancelled", "expired"].includes(trade.status);
    return {
      status: 409,
      body: {
        error: closed
          ? "Cet échange est clos : il n'y a plus de carte à récupérer."
          : "Cet échange n'a pas encore été accepté.",
      },
    };
  }

  const column = isInitiator ? "initiator_claimed_at" : "responder_claimed_at";
  await db
    .prepare(
      `UPDATE trades SET ${column} = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND status = 'accepted' AND ${column} IS NULL`
    )
    .bind(trade.id)
    .run();

  const refreshed = await getTrade(db, trade.id);
  if (!refreshed) return { status: 500, body: { error: "L'échange n'a pas pu être relu." } };

  if (refreshed.initiator_claimed_at && refreshed.responder_claimed_at) {
    // No counter is written here: the trade statistics live in the player's save (see
    // `TradeManager`), so the worker only seals the status.
    await db
      .prepare(
        `UPDATE trades SET status = 'completed', closed_at = datetime('now'), updated_at = datetime('now')
         WHERE id = ? AND status = 'accepted'`
      )
      .bind(trade.id)
      .run();
  }

  const final = await getTrade(db, trade.id);
  return {
    status: 200,
    body: {
      trade_id: trade.id,
      status: final?.status ?? "accepted",
      claimed: true,
    },
  };
}
