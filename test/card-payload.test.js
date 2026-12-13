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
