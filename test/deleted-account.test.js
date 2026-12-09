/**
 * Deleted accounts are not players - regression tests of the guards.
 *
 * After `POST /account/delete` the account keeps its UUID but its card carries the reserved
 * pseudonym `deleted_user`. Every route that needs a player must refuse it: it cannot like, be
 * liked, send or answer a trade, upload a pack or be looked up. Publishing a card again
 * (`POST /cards`) is the only way back, and it is deliberately NOT blocked.
 *
 * No framework: `node --test` and a D1 stand-in that answers the handful of reads the guards make
 * (see `account.test.js` for the same approach).
 *
 * Run with `npm test`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  DELETED_ACCOUNT_CODE,
  DELETED_ACCOUNT_ERROR,
  DELETED_OWN_ACCOUNT_CODE,
  DELETED_OWN_ACCOUNT_ERROR,
  DELETED_USERNAME,
  deletedAccountsAmong,
  isDeletedAccount,
} from "../src/accountService.ts";
import { handleLookupRequest } from "../src/lookupService.ts";
import { handleLikesRequest } from "../src/likeService.ts";
import { handleTradeRequest } from "../src/tradeService.ts";
import { handlePickRequest } from "../src/pickService.ts";
import { handleSaveRequest } from "../src/saveService.ts";
import { upsertCard } from "../src/cardService.ts";

const ACTIVE = "6f9619ff-8b86-4d11-b42d-00cf4fc964ff";
const GONE = "7a8b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const AUTH_CODE = "ABCDEFGH12345678";

/** A complete publication payload, as the game sends it. */
const PUBLICATION = {
  uuid: ACTIVE,
  auth_code: AUTH_CODE,
  username: "Myth",
  background_card_id: "default",
  profile_picture_id: "default",
  title_id: "default",
  card_color_id: "default",
  username_color_id: "default",
  location_id: "default",
  card_layout: "classic",
  profile_icon_size: "normal",
  profile_icon_align: "center",
  profile_icon_shape: "normal",
  card_rarity: 1,
  title_color_id: "auto",
  open_booster: 0,
  different_cards: 0,
  date_first_card: "2026-01-01",
  level: 1,
  block_mined: 0,
  picks: 0,
  points: 0,
};

/**
 * D1 stand-in for one publication, with the card already in the given state.
 *
 * @param {{currentUsername: string}} options - Pseudo currently stored for the account.
 * @returns {object} The fake binding.
 */
function publishDb({ currentUsername }) {
  return {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async first() {
              if (/FROM users/.test(sql)) return { uuid: ACTIVE, auth_code: AUTH_CODE };
              if (/SELECT username FROM cards WHERE uuid = \?/.test(sql)) {
                return { username: currentUsername };
              }
              if (/SELECT uuid FROM cards WHERE username/.test(sql)) return null;
              // `getCardByUuid`, read once the card was written.
              return { uuid: values[0], username: PUBLICATION.username };
            },
            async run() {
              return { success: true, meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };
}

/**
 * D1 stand-in holding a pseudo per UUID.
 *
 * @param {Record<string, string>} cards - `uuid -> username` of the published cards.
 * @returns {object} The fake binding.
 */
function cardsDb(cards) {
  const known = (uuid) => (Object.hasOwn(cards, uuid) ? { auth_code: AUTH_CODE } : null);
  return {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            sql,
            values,
            async first() {
              if (/SELECT auth_code FROM users WHERE uuid = \?/.test(sql)) return known(values[0]);
              if (/SELECT (uuid, )?username FROM cards WHERE uuid = \?/.test(sql)) {
                if (!Object.hasOwn(cards, values[0])) return null;
                return /SELECT uuid, username/.test(sql)
                  ? { uuid: values[0], username: cards[values[0]] }
                  : { username: cards[values[0]] };
              }
              if (/SELECT uuid, username FROM cards WHERE username = \? COLLATE NOCASE/.test(sql)) {
                const match = Object.entries(cards).find(
                  ([, username]) => username.toLowerCase() === String(values[0]).toLowerCase()
                );
                return match ? { uuid: match[0], username: match[1] } : null;
              }
              return null;
            },
            async all() {
              if (/SELECT uuid, username FROM cards WHERE uuid IN/.test(sql)) {
                const results = values
                  .filter((uuid) => Object.hasOwn(cards, uuid))
                  .map((uuid) => ({ uuid, username: cards[uuid] }));
                return { results };
              }
              return { results: [] };
            },
            async run() {
              return { success: true, meta: { changes: 1 } };
            },
          };
        },
      };
    },
    async batch(statements) {
      return statements.map(() => ({ success: true, meta: { changes: 0 } }));
    },
  };
}

/** @param {string} path - Route. @param {unknown} body - JSON body. */
function post(path, body) {
  return new Request(`https://worker.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("the deletion state is read from the card, and every deleted account is listed", async () => {
  const db = cardsDb({ [ACTIVE]: "Myth", [GONE]: DELETED_USERNAME });

  assert.equal(await isDeletedAccount(db, GONE), true);
  assert.equal(await isDeletedAccount(db, ACTIVE), false);
  assert.equal(await isDeletedAccount(db, "nobody"), false);
  assert.deepEqual([...(await deletedAccountsAmong(db, [ACTIVE, GONE]))], [GONE]);
  assert.deepEqual([...(await deletedAccountsAmong(db, []))], []);
});

test("a deleted account is refused by the lookup, by UUID as by pseudo", async () => {
  const db = cardsDb({ [ACTIVE]: "Myth", [GONE]: DELETED_USERNAME });
  const refusal = { error: DELETED_ACCOUNT_ERROR, code: DELETED_ACCOUNT_CODE };

  // Answering "nobody uses this name" would be a lie: the card is still there, unavailable.
  const byUuid = await handleLookupRequest(
    new Request(`https://worker.test/lookup?query=${GONE}`),
    db,
    "/lookup"
  );
  assert.equal(byUuid.status, 403);
  assert.deepEqual(byUuid.body, refusal);

  const byPseudo = await handleLookupRequest(
    new Request("https://worker.test/lookup?query=deleted_user"),
    db,
    "/lookup"
  );
  assert.deepEqual(byPseudo.body, refusal);

  const active = await handleLookupRequest(
    new Request(`https://worker.test/lookup?query=${ACTIVE}`),
    db,
    "/lookup"
  );
  assert.deepEqual(active.body, { found: true, uuid: ACTIVE, username: "Myth" });
});

test("a deleted account cannot give a like", async () => {
  const db = cardsDb({ [ACTIVE]: "Myth", [GONE]: DELETED_USERNAME });
  const result = await handleLikesRequest(
    post("/likes/friend", { uuid: GONE, auth_code: AUTH_CODE, target_uuid: ACTIVE }),
    db,
    "/likes/friend"
  );
  assert.equal(result.status, 403);
  assert.deepEqual(result.body, {
    error: DELETED_OWN_ACCOUNT_ERROR,
    code: DELETED_OWN_ACCOUNT_CODE,
  });
});

test("a deleted account cannot be liked", async () => {
  const db = cardsDb({ [ACTIVE]: "Myth", [GONE]: DELETED_USERNAME });
  const result = await handleLikesRequest(
    post("/likes/friend", { uuid: ACTIVE, auth_code: AUTH_CODE, target_uuid: GONE }),
    db,
    "/likes/friend"
  );
  assert.equal(result.status, 403);
  assert.deepEqual(result.body, {
    error: DELETED_ACCOUNT_ERROR,
    code: DELETED_ACCOUNT_CODE,
  });
});

test("a deleted account cannot send a trade, and cannot receive one", async () => {
  const db = cardsDb({ [ACTIVE]: "Myth", [GONE]: DELETED_USERNAME });

  const sent = await handleTradeRequest(
    post("/trades", {
      uuid: GONE,
      auth_code: AUTH_CODE,
      responder_uuid: ACTIVE,
      rarity: 1,
      card: { key: "SERIE-A1 _ C001_classic", card_id: "SERIE-A1 / C001", style: "classic" },
    }),
    db,
    "/trades"
  );
  assert.equal(sent.status, 403);
  assert.deepEqual(sent.body, {
    error: DELETED_OWN_ACCOUNT_ERROR,
    code: DELETED_OWN_ACCOUNT_CODE,
  });

  const received = await handleTradeRequest(
    post("/trades", {
      uuid: ACTIVE,
      auth_code: AUTH_CODE,
      responder_uuid: GONE,
      rarity: 1,
      card: { key: "SERIE-A1 _ C001_classic", card_id: "SERIE-A1 / C001", style: "classic" },
    }),
    db,
    "/trades"
  );
  // The responder exists but rendered itself unavailable: that is not "no card", it is explained.
  assert.equal(received.status, 403);
  assert.deepEqual(received.body, {
    error: DELETED_ACCOUNT_ERROR,
    code: DELETED_ACCOUNT_CODE,
  });
});

test("nothing forbids a deleted account from publishing its card again", async () => {
  const db = publishDb({ currentUsername: DELETED_USERNAME });
  const result = await upsertCard(db, PUBLICATION);

  // The way back must never be a guard: the publication overwrites the anonymous card with the
  // real pseudo, and every row the account kept becomes reachable again.
  assert.equal(result.status, 200);
  assert.equal(result.action, "updated");
  assert.equal(result.card.username, "Myth");
});

test("a deleted account cannot upload an online save", async () => {
  const db = cardsDb({ [ACTIVE]: "Myth", [GONE]: DELETED_USERNAME });
  const result = await handleSaveRequest(
    post("/saves", { uuid: GONE, auth_code: AUTH_CODE, save: "H4sIAAAA" }),
    db,
    "/saves"
  );
  assert.equal(result.status, 403);
  assert.deepEqual(result.body, {
    error: DELETED_OWN_ACCOUNT_ERROR,
    code: DELETED_OWN_ACCOUNT_CODE,
  });
});

test("a deleted account cannot upload a pack, and its packs are not dealt", async () => {
  const db = cardsDb({ [ACTIVE]: "Myth", [GONE]: DELETED_USERNAME });
  const upload = await handlePickRequest(
    post("/picks/openings", {
      uuid: GONE,
      auth_code: AUTH_CODE,
      openings: [
        {
          code: "PACK123",
          set_id: "A1",
          opened_at: new Date().toISOString(),
          cards: [{ key: "SERIE-A1 _ C001_classic", rarity: 1 }],
        },
      ],
    }),
    db,
    "/picks/openings"
  );
  assert.equal(upload.status, 403);
  assert.deepEqual(upload.body, {
    error: DELETED_OWN_ACCOUNT_ERROR,
    code: DELETED_OWN_ACCOUNT_CODE,
  });

  const dealt = await handlePickRequest(
    post("/picks/friends", {
      uuid: ACTIVE,
      auth_code: AUTH_CODE,
      friends: [GONE],
    }),
    db,
    "/picks/friends"
  );
  assert.equal(dealt.status, 200);
  assert.deepEqual(dealt.body.picks, [], "a deleted friend has no pack to offer");
});
