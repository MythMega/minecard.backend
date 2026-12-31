/**
 * Published card payload - regression tests of the validation of `POST /cards`.
 *
 * The game offers nine avatar anchors (the four corners among them) and four silhouettes (the
 * hexagon and the heart among them). The worker listed only the old values, so a player wearing one
 * of the new ones had their WHOLE card refused with "La valeur du champ 'profile_icon_shape' est
 * invalide." This file locks the two lists, in the validator as well as in the schema (see
 * `sql/schema/20-profile-icon-anchors-shapes.sql`).
 *
 * No framework: `node --test` and the real validator of `src/index.ts`.
 *
 * Run with `npm test`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { validateUpsertCardPayload } from "../src/index.ts";
import { upsertCard } from "../src/cardService.ts";

/**
 * Builds a payload the worker accepts as is.
 *
 * @param {Record<string, unknown>} [overrides] - Fields to change.
 * @returns {Record<string, unknown>} The body of `POST /cards`.
 */
function cardBody(overrides = {}) {
  return {
    uuid: "6f9619ff-8b86-4d11-b42d-00cf4fc964ff",
    auth_code: "ABCDEFGH12345678",
    username: "Steve",
    background_card_id: "default",
    profile_picture_id: "steve",
    title_id: "none",
    card_color_id: "auto",
    username_color_id: "auto",
    location_id: "overworld",
    card_layout: "classic",
    profile_icon_size: "normal",
    profile_icon_align: "center",
    profile_icon_shape: "normal",
    card_rarity: 1,
    title_color_id: "auto",
    open_booster: 0,
    different_cards: 0,
    date_first_card: "2026-12-13",
    level: 1,
    block_mined: 0,
    picks: 0,
    points: 0,
    ...overrides,
  };
}

test("the nine anchors and the four silhouettes are accepted", () => {
  for (const align of [
    "top",
    "left",
    "center",
    "right",
    "bottom",
    "topLeft",
    "topRight",
    "bottomLeft",
    "bottomRight",
  ]) {
    const result = validateUpsertCardPayload(cardBody({ profile_icon_align: align }));
    assert.equal(result.ok, true, `anchor ${align} was refused`);
  }
  for (const shape of ["normal", "round", "hexagon", "heart"]) {
    const result = validateUpsertCardPayload(cardBody({ profile_icon_shape: shape }));
    assert.equal(result.ok, true, `shape ${shape} was refused`);
  }
});

test("an unknown anchor or silhouette is still refused", () => {
  assert.deepEqual(validateUpsertCardPayload(cardBody({ profile_icon_align: "middle" })), {
    ok: false,
    error: "La valeur du champ 'profile_icon_align' est invalide.",
  });
  assert.deepEqual(validateUpsertCardPayload(cardBody({ profile_icon_shape: "star" })), {
    ok: false,
    error: "La valeur du champ 'profile_icon_shape' est invalide.",
  });
});

test("the frame background and the card effect are optional and omitted when absent", () => {
  const result = validateUpsertCardPayload(cardBody());
  assert.equal(result.ok, true);
  assert.equal("frame_background_id" in result.data, false);
  assert.equal("card_effect_id" in result.data, false);
});

test("the frame background and the card effect accept their valid ids", () => {
  for (const frame of ["framebackg_default", "framebackg_clearer", "framebackg_gold"]) {
    const result = validateUpsertCardPayload(cardBody({ frame_background_id: frame }));
    assert.equal(result.ok, true, `frame background ${frame} was refused`);
    assert.equal(result.data.frame_background_id, frame);
  }
  for (const effect of ["", "CardEffect_BlinkingStars", "CardEffect_SakuraPetal"]) {
    const result = validateUpsertCardPayload(cardBody({ card_effect_id: effect }));
    assert.equal(result.ok, true, `card effect ${effect} was refused`);
    assert.equal(result.data.card_effect_id, effect);
  }
});

test("a malformed frame background or card effect is refused", () => {
  for (const frame of ["", "Frame Background", "../default", "-bad", "a".repeat(65)]) {
    const result = validateUpsertCardPayload(cardBody({ frame_background_id: frame }));
    assert.equal(result.ok, false, `frame background ${JSON.stringify(frame)} was accepted`);
    assert.equal(result.error, "La valeur du champ 'frame_background_id' est invalide.");
  }
  for (const effect of ["Card Effect", "../evil", "-bad", "a".repeat(65)]) {
    const result = validateUpsertCardPayload(cardBody({ card_effect_id: effect }));
    assert.equal(result.ok, false, `card effect ${JSON.stringify(effect)} was accepted`);
    assert.equal(result.error, "La valeur du champ 'card_effect_id' est invalide.");
  }
  assert.deepEqual(validateUpsertCardPayload(cardBody({ frame_background_id: 12 })), {
    ok: false,
    error: "Le champ 'frame_background_id' doit être une chaîne de caractères.",
  });
  assert.deepEqual(validateUpsertCardPayload(cardBody({ card_effect_id: null })), {
    ok: false,
    error: "Le champ 'card_effect_id' doit être une chaîne de caractères.",
  });
});

/**
 * D1 stand-in for one update publication: records every statement and answers the reads
 * `upsertCard` makes for an account that already has a card with the same pseudo.
 *
 * @returns {{db: object, statements: Array<{sql: string, values: unknown[]}>}} The fake.
 */
function updatePublicationDb() {
  const statements = [];
  const body = cardBody();
  return {
    statements,
    db: {
      prepare(sql) {
        const record = { sql, values: [] };
        statements.push(record);
        return {
          bind(...values) {
            record.values = values;
            return {
              async first() {
                if (/FROM users/.test(sql)) {
                  return { uuid: body.uuid, auth_code: body.auth_code };
                }
                if (/SELECT username FROM cards/.test(sql)) {
                  return { username: body.username };
                }
                if (/FROM cards[\s\S]*WHERE uuid = \?/.test(sql)) {
                  return { uuid: body.uuid };
                }
                return null;
              },
              async run() {
                return { success: true, meta: { changes: 1 } };
              },
            };
          },
        };
      },
    },
  };
}

test("a publication without the new fields does not update them in the database", async () => {
  const validation = validateUpsertCardPayload(cardBody());
  assert.equal(validation.ok, true);
  const { db, statements } = updatePublicationDb();

  const result = await upsertCard(db, validation.data);

  assert.equal(result.status, 200);
  const cardWrite = statements.find(({ sql }) => /INSERT INTO cards/.test(sql));
  assert.ok(cardWrite, "the card must still be published");
  assert.doesNotMatch(cardWrite.sql, /frame_background_id = excluded\.frame_background_id/);
  assert.doesNotMatch(cardWrite.sql, /card_effect_id = excluded\.card_effect_id/);
});

test("a publication with one new field updates only that column", async () => {
  const validation = validateUpsertCardPayload(
    cardBody({ frame_background_id: "framebackg_gold" })
  );
  assert.equal(validation.ok, true);
  const { db, statements } = updatePublicationDb();

  await upsertCard(db, validation.data);

  const cardWrite = statements.find(({ sql }) => /INSERT INTO cards/.test(sql));
  assert.ok(cardWrite);
  assert.match(cardWrite.sql, /frame_background_id = excluded\.frame_background_id/);
  assert.doesNotMatch(cardWrite.sql, /card_effect_id = excluded\.card_effect_id/);
});
