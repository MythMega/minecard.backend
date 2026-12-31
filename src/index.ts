import { handleAccountRequest } from "./accountService.ts";
import { handleAdminRequest } from "./adminService.ts";
import { getCardsByUuids, upsertCard } from "./cardService.ts";
import type { UpsertCardInput } from "./cardService.ts";
import {
  normalizeBinderCode,
  normalizeFavoriteList,
  readFavoritesByUuids,
} from "./favoriteService.ts";
import { handleLikesRequest } from "./likeService.ts";
import { handleLookupRequest } from "./lookupService.ts";
import { handleSaveRequest } from "./saveService.ts";
import { handlePickRequest } from "./pickService.ts";
import { handleReportRequest } from "./reportService.ts";
import { handleTimeRequest } from "./timeService.ts";
import { handleTradeRequest } from "./tradeService.ts";
import { handleYearlyRecapRequest } from "./yearlyRecapService.ts";
import { normalizeWishlist, readWishlistsByUuids } from "./wishlistService.ts";

export interface Env {
  DB: D1Database;
  /** Disposable test database, selected with the `X-Minecard-Env: test` header. */
  DB_TEST?: D1Database;
  /** Administration key of `/admin/*` (see `doc/admin-backup.md`). */
  adminkey?: string;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  // `x-admin-key` is allowed for the report routes only: the admin page of the game reads them
  // from the operator's browser (`src/reportService.ts`), and a preflight that hides the header
  // would make every call fail before the key is even read. The backup dump keeps its own
  // no-CORS answer, so this never exposes a dump.
  "Access-Control-Allow-Headers": "Content-Type, X-Minecard-Env, x-admin-key",
};

/** Header the tests send to use the disposable `DB_TEST` database instead of production. */
const TEST_DB_HEADER = "X-Minecard-Env";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

const CARD_LAYOUTS = new Set(["classic", "fullart"]);
const PROFILE_ICON_SIZES = new Set([
  "tiny",
  "verySmall",
  "small",
  "normal",
  "large",
  "veryLarge",
  "huge",
]);
const PROFILE_ICON_ALIGNS = new Set([
  "top",
  "left",
  "center",
  "right",
  "bottom",
  "topLeft",
  "topRight",
  "bottomLeft",
  "bottomRight",
]);
const PROFILE_ICON_SHAPES = new Set(["normal", "round", "hexagon", "heart"]);
const FRAME_BACKGROUND_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const CARD_EFFECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const MAX_PRESENTATION_ID_LENGTH = 64;
const MIN_CARD_RARITY = 1;
const MAX_CARD_RARITY = 6;

export function validateUpsertCardPayload(
  body: unknown
): { ok: true; data: UpsertCardInput } | { ok: false; error: string } {
  if (!body || typeof body !== "object") {
    return { ok: false, error: "Corps de requête JSON invalide." };
  }

  const b = body as Record<string, unknown>;

  const requiredStrings: Array<keyof UpsertCardInput> = [
    "uuid",
    "auth_code",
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
    "title_color_id",
    "date_first_card",
  ];

  for (const key of requiredStrings) {
    if (!isNonEmptyString(b[key])) {
      return { ok: false, error: `Le champ '${key}' doit être une chaîne non vide.` };
    }
  }

  const enumFields: Array<[keyof UpsertCardInput, Set<string>]> = [
    ["card_layout", CARD_LAYOUTS],
    ["profile_icon_size", PROFILE_ICON_SIZES],
    ["profile_icon_align", PROFILE_ICON_ALIGNS],
    ["profile_icon_shape", PROFILE_ICON_SHAPES],
  ];

  for (const [key, allowed] of enumFields) {
    if (!allowed.has((b[key] as string).trim())) {
      return { ok: false, error: `La valeur du champ '${key}' est invalide.` };
    }
  }

  const requiredInts: Array<keyof UpsertCardInput> = [
    "open_booster",
    "different_cards",
    "card_rarity",
    "level",
    "block_mined",
    "picks",
    "points",
  ];

  for (const key of requiredInts) {
    if (!isNonNegativeInt(b[key])) {
      return { ok: false, error: `Le champ '${key}' doit être un entier positif ou nul.` };
    }
  }

  const cardRarity = b.card_rarity as number;
  if (cardRarity < MIN_CARD_RARITY || cardRarity > MAX_CARD_RARITY) {
    return {
      ok: false,
      error: `Le champ 'card_rarity' doit être compris entre ${MIN_CARD_RARITY} et ${MAX_CARD_RARITY}.`,
    };
  }

  const favoriteCards = normalizeFavoriteList(b.favorite_cards);
  if (favoriteCards === null) {
    return {
      ok: false,
      error: "Le champ 'favorite_cards' doit être une liste d'au plus 7 clés de carte.",
    };
  }

  const favoriteTrophies = normalizeFavoriteList(b.favorite_trophies);
  if (favoriteTrophies === null) {
    return {
      ok: false,
      error: "Le champ 'favorite_trophies' doit être une liste d'au plus 7 identifiants de trophée.",
    };
  }

  // The wishlist is optional (an older client never sends it) and always cleared by an explicit
  // empty list: the game publishes it with every card, so a removal online is immediate.
  const wishlistCards = normalizeWishlist(b.wishlist_cards);
  if (wishlistCards === null) {
    return {
      ok: false,
      error: "Le champ 'wishlist_cards' doit être une liste d'au plus 10 clés de carte.",
    };
  }

  // The binder code is opaque to the worker: only its shape (URL-safe Base64) and its length are
  // checked, the game is the one that reads it back.
  const binderCode = normalizeBinderCode(b.binder_code);
  if (binderCode === null) {
    return {
      ok: false,
      error: "Le champ 'binder_code' doit être un code de binder valide.",
    };
  }

  // The frame background and the card effect are optional presentation fields added after the
  // first public clients: an older client omits them and still publishes. When absent they stay
  // `undefined` instead of a default, so `upsertCard` leaves the stored columns untouched. Only
  // their syntax is checked here: the client resolves the ids against its own catalogues.
  const rawFrameBackground = b.frame_background_id;
  let frameBackgroundId: string | undefined;
  if (rawFrameBackground !== undefined) {
    if (typeof rawFrameBackground !== "string") {
      return {
        ok: false,
        error: "Le champ 'frame_background_id' doit être une chaîne de caractères.",
      };
    }
    const trimmed = rawFrameBackground.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_PRESENTATION_ID_LENGTH ||
      !FRAME_BACKGROUND_PATTERN.test(trimmed)
    ) {
      return {
        ok: false,
        error: "La valeur du champ 'frame_background_id' est invalide.",
      };
    }
    frameBackgroundId = trimmed;
  }

  const rawCardEffect = b.card_effect_id;
  let cardEffectId: string | undefined;
  if (rawCardEffect !== undefined) {
    if (typeof rawCardEffect !== "string") {
      return {
        ok: false,
        error: "Le champ 'card_effect_id' doit être une chaîne de caractères.",
      };
    }
    const trimmed = rawCardEffect.trim();
    if (
      trimmed.length > MAX_PRESENTATION_ID_LENGTH ||
      (trimmed !== "" && !CARD_EFFECT_PATTERN.test(trimmed))
    ) {
      return {
        ok: false,
        error: "La valeur du champ 'card_effect_id' est invalide.",
      };
    }
    cardEffectId = trimmed;
  }

  return {
    ok: true,
    data: {
      uuid: (b.uuid as string).trim(),
      auth_code: b.auth_code as string,
      username: (b.username as string).trim(),
      background_card_id: (b.background_card_id as string).trim(),
      profile_picture_id: (b.profile_picture_id as string).trim(),
      title_id: (b.title_id as string).trim(),
      card_color_id: (b.card_color_id as string).trim(),
      username_color_id: (b.username_color_id as string).trim(),
      location_id: (b.location_id as string).trim(),
      card_layout: (b.card_layout as string).trim(),
      profile_icon_size: (b.profile_icon_size as string).trim(),
      profile_icon_align: (b.profile_icon_align as string).trim(),
      profile_icon_shape: (b.profile_icon_shape as string).trim(),
      card_rarity: cardRarity,
      title_color_id: (b.title_color_id as string).trim(),
      ...(frameBackgroundId !== undefined ? { frame_background_id: frameBackgroundId } : {}),
      ...(cardEffectId !== undefined ? { card_effect_id: cardEffectId } : {}),
      open_booster: b.open_booster as number,
      different_cards: b.different_cards as number,
      date_first_card: (b.date_first_card as string).trim(),
      level: b.level as number,
      block_mined: b.block_mined as number,
      picks: b.picks as number,
      points: b.points as number,
      favorite_cards: favoriteCards,
      favorite_trophies: favoriteTrophies,
      binder_code: binderCode,
      wishlist_cards: wishlistCards,
    },
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // The test database holds disposable data, so the switch needs no secret on this side: only
    // the binding has to exist. Production requests never send this header.
    const wantsTestDb = request.headers.get(TEST_DB_HEADER) === "test";
    if (wantsTestDb && !env.DB_TEST) {
      return jsonResponse(
        { code: "no_test_db", error: "La base de données de test n'est pas configurée." },
        503
      );
    }
    const db = wantsTestDb ? env.DB_TEST! : env.DB;

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    // The game's clock: `/time` answers the UTC time of the edge, in milliseconds. The page reads
    // it during its boot, before the daily quota and the released extensions are decided, so the
    // route is answered here, before any binding is used: a worker deployed without its database
    // still gives the game a clock.
    const timeResponse = handleTimeRequest(request, path);
    if (timeResponse) {
      return timeResponse;
    }

    try {
      // Yearly recap: the public read (`/yearlyrecap`) and the admin computation
      // (`/admin/yearlyrecap`). It is answered here, BEFORE the `/admin` subtree, so its own admin
      // route is not swallowed by the backup/restore handler.
      const recapResponse = await handleYearlyRecapRequest(
        request,
        { db, adminKey: env.adminkey },
        path
      );
      if (recapResponse) {
        return recapResponse;
      }

      // User reports own `/reports` (the game sends one) and `/admin/reports*` (the admin page
      // lists, opens and closes them). Answered before `/admin`, like the recap, so their own
      // administration routes are not swallowed by the backup handler.
      const reportResponse = await handleReportRequest(
        request,
        { db, adminKey: env.adminkey },
        path
      );
      if (reportResponse) {
        return reportResponse;
      }

      // Administration owns `/admin` (`/admin/backup`, `/admin/restore`): it answers a
      // ready Response, or null for any other path.
      const adminResponse = await handleAdminRequest(
        request,
        { db, adminKey: env.adminkey },
        path
      );
      if (adminResponse) {
        return adminResponse;
      }

      // Account deletion owns `/account/delete`: it wipes the trainer card and the rows that
      // belong to it, keeping the account itself (and its likes, trades and picks) in place.
      const accountResult = await handleAccountRequest(request, db, path);
      if (accountResult) {
        return jsonResponse(accountResult.body, accountResult.status);
      }

      // Trades own their whole subtree (`/trades`, `/trades/respond`, ...): the
      // service answers null for any other path, so the card routes below are
      // untouched.
      const tradeResult = await handleTradeRequest(request, db, path);
      if (tradeResult) {
        return jsonResponse(tradeResult.body, tradeResult.status);
      }

      // Online backups own `/saves` (`/saves`, `/saves/last`, `/saves/last/file`): same
      // contract, the service answers null for any other path.
      const saveResult = await handleSaveRequest(request, db, path);
      if (saveResult) {
        return jsonResponse(saveResult.body, saveResult.status);
      }

      // Friend picks own `/picks` (`/picks/openings`, `/picks/friends`): the openings a player
      // uploads, and the up-to-five fresh packs drawn from the friends of another one.
      const pickResult = await handlePickRequest(request, db, path);
      if (pickResult) {
        return jsonResponse(pickResult.body, pickResult.status);
      }

      // Likes own `/likes` (`/likes`, `/likes/friend`): the counts and the bonus are server-side,
      // the Sparks they pay stay in the player's save.
      const likeResult = await handleLikesRequest(request, db, path);
      if (likeResult) {
        return jsonResponse(likeResult.body, likeResult.status);
      }

      // `favorites` rides along with the cards: the Follow List gets the pinned cards and trophies
      // of every followed player in the very batch read it already makes.
      // A pseudo is unique in the database, so a player can be asked for by name: this route
      // translates it into the UUID every other route is keyed by. It answers { found: false }
      // rather than a 404, a free pseudo being a normal answer to a lookup.
      const lookupResult = await handleLookupRequest(request, db, path);
      if (lookupResult) {
        return jsonResponse(lookupResult.body, lookupResult.status);
      }

      if (request.method === "GET" && path === "/cards") {
        const rawUuids = url.searchParams.get("uuids") ?? "";
        const uuidList = rawUuids.split(",");
        const [cards, favorites, wishlists] = await Promise.all([
          getCardsByUuids(db, uuidList),
          readFavoritesByUuids(db, uuidList),
          readWishlistsByUuids(db, uuidList),
        ]);
        return jsonResponse({ cards, favorites, wishlists });
      }

      if (request.method === "POST" && path === "/cards/batch") {
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ error: "JSON invalide." }, 400);
        }

        const uuids =
          body && typeof body === "object" && Array.isArray((body as { uuids?: unknown }).uuids)
            ? (body as { uuids: unknown[] }).uuids.filter(
                (u): u is string => typeof u === "string"
              )
            : null;

        if (!uuids) {
          return jsonResponse(
            { error: "Le champ 'uuids' (tableau de string) est requis." },
            400
          );
        }

        const [cards, favorites, wishlists] = await Promise.all([
          getCardsByUuids(db, uuids),
          readFavoritesByUuids(db, uuids),
          readWishlistsByUuids(db, uuids),
        ]);
        return jsonResponse({ cards, favorites, wishlists });
      }

      if ((request.method === "POST" || request.method === "PUT") && path === "/cards") {
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ error: "JSON invalide." }, 400);
        }

        const validation = validateUpsertCardPayload(body);
        if (!validation.ok) {
          return jsonResponse({ error: validation.error }, 400);
        }

        const result = await upsertCard(db, validation.data);

        if (result.status === 403) {
          return jsonResponse({ error: result.error }, 403);
        }
        if (result.status === 409) {
          // The game reads `code` to tell a policy refusal (`reservedUsername`, `invalidUsername`)
          // from a pseudo already taken by another account.
          return jsonResponse(
            { error: result.error, ...(result.code ? { code: result.code } : {}) },
            409
          );
        }

        return jsonResponse(
          {
            action: result.action,
            card: result.card,
          },
          result.status
        );
      }

      return jsonResponse({ error: "Route introuvable." }, 404);
    } catch (err) {
      console.error("Erreur Worker:", err);
      return jsonResponse({ error: "Erreur interne du serveur." }, 500);
    }
  },
};