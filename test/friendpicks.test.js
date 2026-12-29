/**
 * Friend picks - regression tests of the two routes of `POST /picks/*`.
 *
 * The rules these tests keep out:
 *   - an opening is stored ONCE per `(uuid, code)` and the account keeps ten;
 *   - a friend pick is a pack of the last ten openings of that friend, at most
 *     72 h old;
 *   - a pack the client already received, and a pack already offered by the same
 *     answer, are never drawn again;
 *   - ten picks at most, each with the pseudo and the avatar of its player;
 *   - `preferred_set` narrows a friend's draw to that extension when the friend
 *     has a fresh pack there, and never empties the answer when it does not;
 *   - a pick is paid the rarity of its PACK, never the one its picker claims.
 *
 * No test framework was added: `node --test` ships with Node and the worker has no
 * dependency. The database is a stand-in that answers the queries of the service,
 * so the assertions are about the SQL it emits and the answers it returns - not
 * about D1 itself (the real database is checked through `wrangler dev`).
 *
 * Run with `npm test`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  FRIEND_PICK_MAX_AGE_HOURS,
  FRIEND_PICKS_MAX,
  OPENINGS_KEPT_PER_ACCOUNT,
  handlePickRequest,
} from "../src/pickService.ts";

const UUID = "6f9619ff-8b86-4111-a42d-00cf4fc964ff";
const FRIEND = "1d7c1c1e-2a7a-4d1e-9a2b-3c4d5e6f7a8b";
const OTHER_FRIEND = "2e8d2d2f-3b8b-4e2f-8b3c-4d5e6f7a8b9c";
const AUTH_CODE = "ABCDEFGH12345678";

/**
 * Builds an ISO timestamp a given number of hours in the past.
 *
 * @param {number} hours - Age, in hours.
 * @returns {string} The timestamp.
 */
function hoursAgo(hours) {
  return new Date(Date.now() - hours * 3_600_000).toISOString();
}

/**
 * Builds one stored opening row.
 *
 * @param {string} code - Share code of the pack.
 * @param {number} ageHours - Age of the opening, in hours.
 * @param {string} [setId="A1"] - Extension of the pack.
 * @returns {object} The row.
 */
function row(code, ageHours, setId = "A1") {
  return {
    code,
    set_id: setId,
    opened_at: hoursAgo(ageHours),
    godpack: 0,
    // The pack carries the rarity of each of its cards: that is what a pick is paid with.
    cards: JSON.stringify([
      { key: "A1_1", rarity: 1 },
      { key: "A1_2", rarity: 2 },
      { key: "A1_3", rarity: 3 },
      { key: "A1_4", rarity: 4 },
      { key: "A1_5", rarity: 5 },
    ]),
  };
}

/**
 * Stand-in of the D1 binding.
 *
 * @param {object} [options] - Answers.
 * @param {string|null} [options.authCode=AUTH_CODE] - Code stored for the account.
 * @param {Record<string, object[]>} [options.openings={}] - Rows per player UUID.
 * @param {object[]} [options.cards=[]] - Published cards (pseudo and avatar).
 * @param {Record<string, string[]>} [options.picked={}] - Codes each picker already took a card from.
 * @returns {{statements: Array<{sql: string, values: unknown[]}>, prepare: Function}} The fake.
 */
function fakeDb({ authCode = AUTH_CODE, openings = {}, cards = [], picked = {} } = {}) {
  const statements = [];
  return {
    statements,
    prepare(sql) {
      const record = { sql, values: [] };
      statements.push(record);
      const statement = {
        async first() {
          if (/FROM users/.test(sql)) return authCode === null ? null : { auth_code: authCode };
          if (/FROM booster_openings/.test(sql)) {
            const [uuid, code] = record.values;
            const found = (openings[uuid] ?? []).find((entry) => entry.code === code);
            return found ? { cards: found.cards } : null;
          }
          return null;
        },
        async all() {
          if (/FROM booster_openings/.test(sql)) {
            if (/FROM booster_picks/.test(sql)) {
              // The friend-picks read: batch UUIDs, then the cutoff and the picker UUID.
              const values = record.values;
              const cutoff = values[values.length - 2];
              const picker = values[values.length - 1];
              const wanted = new Set(values.slice(0, -2));
              const takenByPicker = new Set(picked[picker] ?? []);
              const results = [];
              for (const uuid of wanted) {
                for (const entry of openings[uuid] ?? []) {
                  if (entry.opened_at < cutoff) continue;
                  if (takenByPicker.has(entry.code)) continue;
                  results.push({ ...entry, uuid });
                }
              }
              return { results };
            }
            const [uuid, cutoff] = record.values;
            return {
              results: (openings[uuid] ?? []).filter((entry) => entry.opened_at >= cutoff),
            };
          }
          if (/FROM cards/.test(sql)) {
            const wanted = new Set(record.values);
            return { results: cards.filter((card) => wanted.has(card.uuid)) };
          }
          return { results: [] };
        },
        async run() {
          return { success: true, meta: { changes: 1 } };
        },
      };
      return {
        bind(...values) {
          record.values = values;
          return statement;
        },
      };
    },
  };
}

/**
 * Builds the request object the service reads.
 *
 * @param {string} path - Route path.
 * @param {object} body - JSON body.
 * @param {string} [method="POST"] - HTTP method.
 * @returns {{method: string, url: string, json: Function}} The request.
 */
function request(path, body, method = "POST") {
  return {
    method,
    url: `https://minecard.test${path}`,
    json: async () => body,
  };
}

/**
 * Keeps the statements that write the openings.
 *
 * @param {Array<{sql: string}>} statements - Statements of one call.
 * @returns {Array<{sql: string, values: unknown[]}>} The opening writes.
 */
function openingWrites(statements) {
  return statements.filter((statement) => /INSERT INTO booster_openings/.test(statement.sql));
}

test("the upload stores one row per opening, keyed by the account and the code", async () => {
  const db = fakeDb();
  const firstOpenedAt = hoursAgo(1);
  const result = await handlePickRequest(
    request("/picks/openings", {
      uuid: UUID,
      auth_code: AUTH_CODE,
      openings: [
        {
          code: "code-a",
          set_id: "A1",
          opened_at: firstOpenedAt,
          godpack: false,
          cards: [{ key: "A1_1", rarity: 3 }],
        },
        // The shape older clients send: a plain key is still accepted, with no rarity.
        { code: "code-b", set_id: "A2", opened_at: hoursAgo(2), godpack: true, cards: ["A2_1"] },
      ],
    }),
    db,
    "/picks/openings"
  );

  assert.equal(result.status, 201);
  assert.deepEqual(result.body, { stored: 2, kept: OPENINGS_KEPT_PER_ACCOUNT });

  const writes = openingWrites(db.statements);
  assert.equal(writes.length, 2);
  // The conflict clause is what makes the client's repeated uploads harmless, and what tells a
  // really new opening (counted in `booster_opened_stats`) from a repeated one.
  assert.match(writes[0].sql, /ON CONFLICT\(uuid, code\) DO NOTHING/);
  assert.deepEqual(writes[0].values, [
    UUID,
    "code-a",
    "A1",
    firstOpenedAt,
    0,
    // The rarity travels WITH the key: this is what a pick from that pack is paid with.
    JSON.stringify([{ key: "A1_1", rarity: 3 }]),
  ]);
  // A legacy upload keeps its card, with no rarity to trust later.
  assert.deepEqual(writes[1].values[5], JSON.stringify([{ key: "A2_1", rarity: null }]));

  // Every new opening increments the yearly row of its extension, godpack included.
  const counters = db.statements.filter((statement) =>
    /INSERT INTO booster_opened_stats/.test(statement.sql)
  );
  assert.equal(counters.length, 2);
  const firstYear = new Date(firstOpenedAt).getUTCFullYear();
  const secondYear = new Date(hoursAgo(2)).getUTCFullYear();
  assert.deepEqual(counters[0].values, [firstYear, "A1", 0]);
  assert.deepEqual(counters[1].values, [secondYear, "A2", 1]);
  assert.match(counters[0].sql, /ON CONFLICT\(year, set_id\) DO UPDATE/);

  const trim = db.statements.find((statement) => /DELETE FROM booster_openings/.test(statement.sql));
  assert.ok(trim, "the account must be trimmed to its newest openings");
  assert.match(trim.sql, new RegExp(`LIMIT ${OPENINGS_KEPT_PER_ACCOUNT}`));
});

test("the upload refuses a malformed body and a wrong secret code", async () => {
  const badUuid = await handlePickRequest(
    request("/picks/openings", { uuid: "nope", auth_code: AUTH_CODE, openings: [] }),
    fakeDb(),
    "/picks/openings"
  );
  assert.equal(badUuid.status, 400);

  const noOpening = await handlePickRequest(
    request("/picks/openings", { uuid: UUID, auth_code: AUTH_CODE, openings: [] }),
    fakeDb(),
    "/picks/openings"
  );
  assert.equal(noOpening.status, 400);

  const wrongCode = await handlePickRequest(
    request("/picks/openings", {
      uuid: UUID,
      auth_code: "ZZZZZZZZZZZZZZZZ",
      openings: [
        { code: "code-a", set_id: "A1", opened_at: hoursAgo(1), godpack: false, cards: ["A1_1"] },
      ],
    }),
    fakeDb(),
    "/picks/openings"
  );
  assert.equal(wrongCode.status, 403);
});

test("a pick must name a card that pack really held", async () => {
  const takenBody = (key, rarity) => ({
    uuid: UUID,
    auth_code: AUTH_CODE,
    owner: FRIEND,
    code: "pack-a",
    card: { key, name: "Carte", rarity },
  });

  // The pack holds A1_1 to A1_5: a rare key from somewhere else would pay a better XP for a pack
  // that never contained it, on BOTH sides of the friendship.
  const strangerDb = fakeDb({ openings: { [FRIEND]: [row("pack-a", 2)] } });
  const stranger = await handlePickRequest(
    request("/picks/selected", takenBody("A2_9", 6)),
    strangerDb,
    "/picks/selected"
  );
  assert.equal(stranger.status, 409);
  assert.equal(
    strangerDb.statements.filter((statement) => /INSERT INTO booster_picks/.test(statement.sql)).length,
    0
  );

  const member = await handlePickRequest(
    request("/picks/selected", takenBody("A1_3", 3)),
    fakeDb({ openings: { [FRIEND]: [row("pack-a", 2)] } }),
    "/picks/selected"
  );
  assert.equal(member.status, 201);
  assert.deepEqual(member.body, { stored: true, xp: 4 });
});

test("a card key with spaces is accepted when its pack really holds it", async () => {
  // The keys the game builds look like this one: a strict token reader refused EVERY real pick.
  const cards = JSON.stringify([
    { key: "SERIE-A1 _ P003_classic", rarity: 3 },
    { key: "SERIE-A1 _ D007_classic", rarity: 1 },
  ]);
  const db = fakeDb({
    openings: {
      [FRIEND]: [{ code: "pack-real", set_id: "A1", opened_at: hoursAgo(2), godpack: 0, cards }],
    },
  });

  const result = await handlePickRequest(
    request("/picks/selected", {
      uuid: UUID,
      auth_code: AUTH_CODE,
      owner: FRIEND,
      code: "pack-real",
      card: { key: "SERIE-A1 _ P003_classic", name: "Pomme", rarity: 3 },
    }),
    db,
    "/picks/selected"
  );

  assert.equal(result.status, 201);
  assert.deepEqual(result.body, { stored: true, xp: 4 });
  const insert = db.statements.find((statement) => /INSERT INTO booster_picks/.test(statement.sql));
  assert.equal(insert.values[3], "SERIE-A1 _ P003_classic");
});

test("the XP of a pick comes from the pack, never from the rarity the picker claims", async () => {
  const cards = JSON.stringify([
    { key: "A1_1", rarity: 1 },
    { key: "A1_2", rarity: 4 },
  ]);

  /**
   * Takes one card from that pack.
   *
   * @param {string} key - Card being taken.
   * @param {unknown} rarity - Rarity the picker claims in its own payload.
   * @returns {Promise<{status: number, body: object, stored: object|null}>} The answer.
   */
  const take = async (key, rarity) => {
    const db = fakeDb({
      openings: {
        [FRIEND]: [
          { code: "pack-a", set_id: "A1", opened_at: hoursAgo(2), godpack: 0, cards },
        ],
      },
    });
    const result = await handlePickRequest(
      request("/picks/selected", {
        uuid: UUID,
        auth_code: AUTH_CODE,
        owner: FRIEND,
        code: "pack-a",
        card: { key, name: "Carte", rarity },
      }),
      db,
      "/picks/selected"
    );
    const insert = db.statements.find((statement) =>
      /INSERT INTO booster_picks/.test(statement.sql)
    );
    return {
      status: result.status,
      body: result.body,
      stored: insert ? { rarity: insert.values[5], xp: insert.values[6] } : null,
    };
  };

  // A common card claimed as a legendary: the pack is what pays, so both sides get 2, not 7.
  const forged = await take("A1_1", 6);
  assert.equal(forged.status, 201);
  assert.deepEqual(forged.body, { stored: true, xp: 2 });
  assert.deepEqual(forged.stored, { rarity: 1, xp: 2 });

  // The claim is ignored the other way round too: a legendary is worth what its pack says.
  const honest = await take("A1_2", 1);
  assert.deepEqual(honest.body, { stored: true, xp: 5 });
  assert.deepEqual(honest.stored, { rarity: 4, xp: 5 });

  // A body without any rarity is priced the same: the field cannot change the amount at all.
  const silent = await take("A1_2", undefined);
  assert.equal(silent.status, 201);
  assert.deepEqual(silent.body, { stored: true, xp: 5 });
});

test("a pack stored without rarities pays the floor, not what the picker claims", async () => {
  // The shape older uploads hold: keys only. Nothing in the row says how rare the card is, so the
  // pick is paid the smallest amount instead of trusting the client that took it.
  const db = fakeDb({
    openings: {
      [FRIEND]: [
        {
          code: "pack-old",
          set_id: "A1",
          opened_at: hoursAgo(2),
          godpack: 0,
          cards: JSON.stringify(["A1_1", "A1_2"]),
        },
      ],
    },
  });

  const result = await handlePickRequest(
    request("/picks/selected", {
      uuid: UUID,
      auth_code: AUTH_CODE,
      owner: FRIEND,
      code: "pack-old",
      card: { key: "A1_2", name: "Carte", rarity: 6 },
    }),
    db,
    "/picks/selected"
  );

  assert.equal(result.status, 201);
  assert.deepEqual(result.body, { stored: true, xp: 2 });
});

test("an opening dated in the future is refused instead of stored", async () => {
  const db = fakeDb();
  const future = new Date(Date.now() + 60 * 60_000).toISOString();

  const result = await handlePickRequest(
    request("/picks/openings", {
      uuid: UUID,
      auth_code: AUTH_CODE,
      openings: [
        { code: "code-future", set_id: "A1", opened_at: future, godpack: false, cards: ["A1_1"] },
      ],
    }),
    db,
    "/picks/openings"
  );

  // Nothing usable is left, and the route refuses an empty upload instead of answering 201.
  assert.equal(result.status, 400);
  assert.equal(openingWrites(db.statements).length, 0);
});

test("an opening from a clock a few minutes fast is still stored", async () => {
  const soon = new Date(Date.now() + 60_000).toISOString();

  const result = await handlePickRequest(
    request("/picks/openings", {
      uuid: UUID,
      auth_code: AUTH_CODE,
      openings: [
        { code: "code-skewed", set_id: "A1", opened_at: soon, godpack: false, cards: ["A1_1"] },
      ],
    }),
    fakeDb(),
    "/picks/openings"
  );

  assert.equal(result.status, 201);
  assert.equal(result.body.stored, 1);
});

test("a friend pick reads the ten newest openings younger than 72 hours", async () => {
  const db = fakeDb({ openings: { [FRIEND]: [row("fresh", 2), row("old", 100)] } });

  const result = await handlePickRequest(
    request("/picks/friends", { uuid: UUID, auth_code: AUTH_CODE, friends: [FRIEND], seen: [] }),
    db,
    "/picks/friends"
  );

  assert.equal(result.status, 200);
  assert.equal(result.body.picks.length, 1);
  assert.equal(result.body.picks[0].code, "fresh");
  assert.equal(result.body.picks[0].uuid, FRIEND);
  assert.deepEqual(result.body.picks[0].cards, ["A1_1", "A1_2", "A1_3", "A1_4", "A1_5"]);
  assert.equal(result.body.max_age_hours, FRIEND_PICK_MAX_AGE_HOURS);

  const read = db.statements.find((statement) => /FROM booster_openings/.test(statement.sql));
  assert.match(read.sql, /o\.opened_at >= \?/);
  const cutoff = read.values[read.values.length - 2];
  const age = (Date.now() - Date.parse(cutoff)) / 3_600_000;
  assert.ok(
    Math.abs(age - FRIEND_PICK_MAX_AGE_HOURS) < 0.1,
    `the query must cut at ${FRIEND_PICK_MAX_AGE_HOURS} h, not ${age} h`
  );
});

test("the same pack is never drawn twice, and a received one is skipped", async () => {
  const db = fakeDb({ openings: { [FRIEND]: [row("only-one", 1)] } });

  // The same friend twice: one pack only, the second row has nothing left.
  const twice = await handlePickRequest(
    request("/picks/friends", {
      uuid: UUID,
      auth_code: AUTH_CODE,
      friends: [FRIEND, FRIEND],
      seen: [],
    }),
    db,
    "/picks/friends"
  );
  assert.equal(twice.body.picks.length, 1);

  // Already received in the last five days: the server never offers it again.
  const seen = await handlePickRequest(
    request("/picks/friends", {
      uuid: UUID,
      auth_code: AUTH_CODE,
      friends: [FRIEND],
      seen: [`${FRIEND}|only-one`],
    }),
    fakeDb({ openings: { [FRIEND]: [row("only-one", 1)] } }),
    "/picks/friends"
  );
  assert.equal(seen.body.picks.length, 0);
});

test("a pick carries the pseudo and the avatar of its player", async () => {
  const db = fakeDb({
    openings: { [FRIEND]: [row("code-a", 1)] },
    cards: [
      { uuid: FRIEND, username: "Steve", profile_picture_id: "assets/img/profile/a.png" },
    ],
  });

  const result = await handlePickRequest(
    request("/picks/friends", { uuid: UUID, auth_code: AUTH_CODE, friends: [FRIEND], seen: [] }),
    db,
    "/picks/friends"
  );

  assert.equal(result.body.picks[0].username, "Steve");
  assert.equal(result.body.picks[0].avatar, "assets/img/profile/a.png");
});

test("ten packs are selected among the whole list of friends", async () => {
  const openings = {};
  const friends = [];
  for (let index = 0; index < FRIEND_PICKS_MAX + 2; index += 1) {
    const uuid = `0000000${index}-0000-4000-8000-00000000000${index}`;
    friends.push(uuid);
    openings[uuid] = [row(`code-${index}`, 1)];
  }
  const db = fakeDb({ openings });

  const result = await handlePickRequest(
    request("/picks/friends", { uuid: UUID, auth_code: AUTH_CODE, friends, seen: [] }),
    db,
    "/picks/friends"
  );

  assert.equal(FRIEND_PICKS_MAX, 10, "the Mine Pick board holds ten rows");
  assert.equal(result.status, 200);
  assert.equal(result.body.picks.length, FRIEND_PICKS_MAX);
  // Every row comes from a different friend, and the whole list was read in one batch query.
  assert.equal(new Set(result.body.picks.map((pick) => pick.uuid)).size, FRIEND_PICKS_MAX);
  const reads = db.statements.filter((statement) => /FROM booster_openings/.test(statement.sql));
  assert.equal(reads.length, 1);
});

test("a friend pick needs the secret code, and only POST reaches the routes", async () => {
  const refused = await handlePickRequest(
    request("/picks/friends", { uuid: UUID, auth_code: AUTH_CODE, friends: [OTHER_FRIEND] }),
    fakeDb({ authCode: null }),
    "/picks/friends"
  );
  assert.equal(refused.status, 403);

  const wrongMethod = await handlePickRequest(
    request("/picks/friends", {}, "GET"),
    fakeDb(),
    "/picks/friends"
  );
  assert.equal(wrongMethod.status, 405);

  const unknown = await handlePickRequest(
    request("/picks/unknown", {}, "POST"),
    fakeDb(),
    "/picks/unknown"
  );
  assert.equal(unknown.status, 404);

  const other = await handlePickRequest(
    request("/cards", {}, "POST"),
    fakeDb(),
    "/cards"
  );
  assert.equal(other, null);
});

test("one friend with enough packs fills the board with different packs", async () => {
  // Round after round, the same friend fills the rows nobody else could fill, never twice with
  // the same pack.
  const openings = {
    [FRIEND]: Array.from({ length: FRIEND_PICKS_MAX }, (_value, index) => row(`code-${index}`, 1)),
  };
  const db = fakeDb({ openings });

  const result = await handlePickRequest(
    request("/picks/friends", {
      uuid: UUID,
      auth_code: AUTH_CODE,
      friends: [FRIEND],
      seen: [],
    }),
    db,
    "/picks/friends"
  );

  assert.equal(result.status, 200);
  assert.equal(result.body.picks.length, FRIEND_PICKS_MAX);
  assert.ok(result.body.picks.every((pick) => pick.uuid === FRIEND));
  assert.equal(
    new Set(result.body.picks.map((pick) => pick.code)).size,
    FRIEND_PICKS_MAX,
    "two rows may not show the same pack"
  );
});

test("a fresh god pack comes before every normal pack", async () => {
  const godpack = { ...row("god-pack", 3), godpack: 1 };
  const db = fakeDb({
    openings: {
      [FRIEND]: [row("normal-a", 1), row("normal-b", 1)],
      [OTHER_FRIEND]: [godpack],
    },
  });

  const result = await handlePickRequest(
    request("/picks/friends", {
      uuid: UUID,
      auth_code: AUTH_CODE,
      friends: [FRIEND, OTHER_FRIEND],
      seen: [],
    }),
    db,
    "/picks/friends"
  );

  assert.equal(result.status, 200);
  assert.equal(result.body.picks.length, 3);
  assert.equal(result.body.picks[0].code, "god-pack");
  assert.equal(result.body.picks[0].godpack, true);
  assert.ok(result.body.picks.slice(1).every((pick) => pick.godpack === false));
});

test("a pack the client already picked a card from is never offered again", async () => {
  const db = fakeDb({
    openings: { [FRIEND]: [row("already-picked", 1), row("still-fresh", 1)] },
    picked: { [UUID]: ["already-picked"] },
  });

  const result = await handlePickRequest(
    request("/picks/friends", { uuid: UUID, auth_code: AUTH_CODE, friends: [FRIEND], seen: [] }),
    db,
    "/picks/friends"
  );

  assert.equal(result.status, 200);
  assert.equal(result.body.picks.length, 1);
  assert.equal(result.body.picks[0].code, "still-fresh");
  const read = db.statements.find((statement) => /FROM booster_openings/.test(statement.sql));
  assert.match(read.sql, /NOT EXISTS/);
  assert.match(read.sql, /FROM booster_picks/);
  assert.equal(read.values[read.values.length - 1], UUID);
});

test("a preferred extension is drawn first for a friend who opened one", async () => {
  // Both packs are fresh: the preferred one is drawn first, then the other fills a remaining row.
  const db = fakeDb({ openings: { [FRIEND]: [row("a1-pack", 5, "A1"), row("a2-pack", 1, "A2")] } });

  const result = await handlePickRequest(
    request("/picks/friends", {
      uuid: UUID,
      auth_code: AUTH_CODE,
      friends: [FRIEND],
      seen: [],
      preferred_set: "A2",
    }),
    db,
    "/picks/friends"
  );

  assert.equal(result.status, 200);
  assert.equal(result.body.picks.length, 2);
  assert.equal(result.body.picks[0].code, "a2-pack");
  assert.equal(result.body.picks[0].set_id, "A2");
  assert.equal(result.body.picks[1].code, "a1-pack");
});

test("a friend without the preferred extension still gives a pack", async () => {
  const db = fakeDb({ openings: { [FRIEND]: [row("only-a1", 2, "A1")] } });

  const result = await handlePickRequest(
    request("/picks/friends", {
      uuid: UUID,
      auth_code: AUTH_CODE,
      friends: [FRIEND],
      seen: [],
      preferred_set: "A2",
    }),
    db,
    "/picks/friends"
  );

  // The preference is a hint: no A2 pack means the friend's A1 pack, never nothing.
  assert.equal(result.status, 200);
  assert.equal(result.body.picks.length, 1);
  assert.equal(result.body.picks[0].set_id, "A1");
});

test("an unusable preferred_set is ignored instead of refusing the answer", async () => {
  for (const preferred of [42, "", "bad value!", "A".repeat(64)]) {
    const result = await handlePickRequest(
      request("/picks/friends", {
        uuid: UUID,
        auth_code: AUTH_CODE,
        friends: [FRIEND],
        seen: [],
        preferred_set: preferred,
      }),
      fakeDb({ openings: { [FRIEND]: [row("a1-pack", 1, "A1")] } }),
      "/picks/friends"
    );

    assert.equal(result.status, 200, `"${preferred}" must not refuse the request`);
    assert.equal(result.body.picks.length, 1);
  }
});
