#!/usr/bin/env node
/**
 * Live check of the friend picks (`POST /picks/openings`, `POST /picks/friends`) against a RUNNING
 * MineCards worker.
 *
 * WHAT IT CHECKS
 *   - an opening is stored once per `(uuid, code)`, and the account keeps its ten newest;
 *   - a friend pick is a pack of a requested player, younger than 72 h, with its five cards and the
 *     pseudo and avatar of its owner;
 *   - the packs the client already received are never offered again — this is exactly what the
 *     client sends at UTC midnight, with the packs of the day it just lived, and what makes the new
 *     day different from the old one;
 *   - a friend with nothing fresh simply contributes nothing, and a pack too old is invisible;
 *   - at most ten packs, never the player's own UUID, never the same pack twice;
 *   - a wrong secret code, a malformed body and a wrong method are refused.
 *
 * USAGE
 *   node test/live/friendpicks.live.mjs                  # test database of http://127.0.0.1:8787
 *   node test/live/friendpicks.live.mjs --url=https://minecard-backend.jordanmorindev.workers.dev
 *   npm run test:live:picks
 *
 * OPTIONS (or the matching environment variable)
 *   --url=<base>        Worker origin to test.     WORKER_URL (default http://127.0.0.1:8787)
 *   --prefix=<text>     Username prefix of the accounts created. LIVE_PREFIX (default
 *                       "TESTUSERBDD", so the cleanup script below always finds them)
 *   --prod              Target the PRODUCTION database instead of the disposable one. The script
 *                       never deletes anything, but it does create accounts, openings and their
 *                       published cards, so the test database is the default on purpose.
 *
 * WHAT IT LEAVES BEHIND
 *   `<prefix> <run> …` accounts (their `users` row, their published `cards` row) and the openings
 *   they uploaded. Nothing is deleted: the default `TESTUSERBDD` prefix marks them for the
 *   targeted cleanup `sql/schema/admin/clean_testuserbdd_accounts.sql` (see the reminder printed
 *   at the end).
 *
 * EXIT CODE
 *   0 when every check passed, 1 otherwise (each failure is printed with its status).
 */
import { randomUUID, randomBytes } from "node:crypto";

/**
 * Parses `--key=value` and `--flag`, keeping environment fallbacks.
 *
 * @param {string[]} argv - Arguments, without the node and script names.
 * @returns {{url: string, prefix: string, testDb: boolean}} The options.
 */
function readOptions(argv) {
  const flags = new Map();
  for (const entry of argv) {
    if (!entry.startsWith("--")) continue;
    const [key, ...rest] = entry.slice(2).split("=");
    flags.set(key, rest.length > 0 ? rest.join("=") : true);
  }
  const read = (name, env, fallback) => {
    const value = flags.get(name);
    if (typeof value === "string") return value;
    return process.env[env] ?? fallback;
  };
  return {
    url: read("url", "WORKER_URL", "http://127.0.0.1:8787").replace(/\/+$/, ""),
    prefix: read("prefix", "LIVE_PREFIX", "TESTUSERBDD"),
    testDb: !flags.has("prod"),
  };
}

const OPTIONS = readOptions(process.argv.slice(2));
const RUN = randomBytes(3).toString("hex");
const RESULTS = [];

/**
 * Records and prints one check.
 *
 * @param {string} name - What is checked, in French (the language of the product).
 * @param {boolean} ok - Outcome.
 * @param {unknown} [detail] - Value worth printing on failure.
 * @returns {void}
 */
function check(name, ok, detail = "") {
  RESULTS.push({ name, ok: Boolean(ok) });
  const suffix = detail === "" || detail === undefined ? "" : ` | ${String(detail)}`;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${suffix}`);
}

/**
 * Sends one JSON request and decodes the answer.
 *
 * @param {string} method - HTTP verb.
 * @param {string} path - Path, starting with `/`.
 * @param {object|undefined} body - JSON body.
 * @returns {Promise<{status: number, body: any}>} The answer.
 */
async function call(method, path, body) {
  const init = { method, headers: { "user-agent": "minecards-friend-picks-check" } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers["content-type"] = "application/json";
  }
  if (OPTIONS.testDb) init.headers["x-minecard-env"] = "test";
  const response = await fetch(OPTIONS.url + path, { ...init, signal: AbortSignal.timeout(30000) });
  const text = await response.text();
  let parsed;
  try {
    parsed = text === "" ? {} : JSON.parse(text);
  } catch {
    parsed = { raw: text.slice(0, 200) };
  }
  return { status: response.status, body: parsed };
}

/** @returns {string} A 16-character code, shaped like the one the game generates. */
function authCode() {
  return randomBytes(8).toString("hex").toUpperCase();
}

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
 * Builds one opening as the client sends it.
 *
 * @param {string} code - Share code of the pack.
 * @param {number} ageHours - Age of the opening, in hours.
 * @param {string} [setId="A1"] - Extension of the pack.
 * @returns {object} The opening.
 */
function opening(code, ageHours, setId = "A1") {
  return {
    code,
    set_id: setId,
    opened_at: hoursAgo(ageHours),
    godpack: false,
    // The real shape of a collection key (`SERIE-A1 _ P003_classic`), spaces included: a check
    // that only used `A1_1` would pass while every pick of a real pack was refused.
    cards: Array.from({ length: 5 }, (_, index) => `SERIE-${setId} _ C${index + 1}_classic`),
  };
}

/**
 * Publishes a fresh trainer card, which is also what gives the account its secret code.
 *
 * @param {string} label - Suffix of the username.
 * @returns {Promise<{uuid: string, code: string, username: string, avatar: string,
 *   status: number}>} The account.
 */
async function newPlayer(label) {
  const uuid = randomUUID();
  const code = authCode();
  const username = `${OPTIONS.prefix} ${RUN} ${label}`;
  const avatar = `assets/img/profile/${RUN}-${label}.png`;
  const { status } = await call("POST", "/cards", {
    uuid,
    auth_code: code,
    username,
    background_card_id: "default",
    profile_picture_id: avatar,
    title_id: "none",
    card_color_id: "auto",
    username_color_id: "auto",
    location_id: "assets/img/card_back.png",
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
    points: 10,
  });
  return { uuid, code, username, avatar, status };
}

/**
 * Uploads openings for one account.
 *
 * @param {{uuid: string, code: string}} account - The account.
 * @param {object[]} openings - Openings to send.
 * @returns {Promise<{status: number, body: any}>} The answer.
 */
function upload(account, openings) {
  return call("POST", "/picks/openings", {
    uuid: account.uuid,
    auth_code: account.code,
    openings,
  });
}

/**
 * Asks for friend packs.
 *
 * @param {{uuid: string, code: string}} account - The player asking.
 * @param {string[]} friends - UUIDs to draw from.
 * @param {string[]} [seen] - `uuid|code` identifiers already received.
 * @returns {Promise<{status: number, body: any}>} The answer.
 */
function askPicks(account, friends, seen = []) {
  return call("POST", "/picks/friends", {
    uuid: account.uuid,
    auth_code: account.code,
    friends,
    seen,
  });
}

/**
 * Runs the whole check.
 *
 * @returns {Promise<void>} Resolves once every check was recorded.
 */
async function run() {
  console.log(`Worker: ${OPTIONS.url} — base: ${OPTIONS.testDb ? "TEST" : "PRODUCTION"}`);

  // --- Accounts ------------------------------------------------------------------------------
  const alice = await newPlayer("alice");
  const bob = await newPlayer("bob");
  const carol = await newPlayer("carol");
  const dave = await newPlayer("dave");
  check(
    "les cartes des joueurs sont publiées (POST /cards)",
    [alice, bob, carol, dave].every((player) => player.status === 201),
    [alice.status, bob.status, carol.status, dave.status]
  );

  // --- POST /picks/openings ------------------------------------------------------------------
  const aliceOpenings = [
    opening("alice-pack-1", 1),
    opening("alice-pack-2", 6),
    opening("alice-pack-3", 30),
  ];
  let answer = await upload(alice, aliceOpenings);
  check(
    "Alice envoie 3 ouvertures (201, 3 stockées)",
    answer.status === 201 && answer.body.stored === 3 && answer.body.kept === 10,
    `${answer.status} ${JSON.stringify(answer.body)}`
  );

  answer = await upload(alice, aliceOpenings);
  check(
    "renvoyer les mêmes ouvertures ne les duplique pas (201)",
    answer.status === 201,
    answer.status
  );

  answer = await upload(bob, [opening("bob-stale", 80), opening("bob-fresh", 2, "A2")]);
  check(
    "Bob envoie une ouverture fraîche et une de plus de 72 h (201)",
    answer.status === 201 && answer.body.stored === 2,
    `${answer.status} ${JSON.stringify(answer.body)}`
  );

  answer = await call("POST", "/picks/openings", {
    uuid: dave.uuid,
    auth_code: dave.code,
    openings: Array.from({ length: 12 }, (_, index) => opening(`dave-pack-${index + 1}`, index)),
  });
  check(
    "un envoi est plafonné à 10 ouvertures",
    answer.status === 201 && answer.body.stored === 10,
    `${answer.status} ${JSON.stringify(answer.body)}`
  );

  answer = await upload(alice, []);
  check("une liste d'ouvertures vide est refusée (400)", answer.status === 400, answer.status);

  answer = await call("POST", "/picks/openings", {
    uuid: alice.uuid,
    auth_code: "ZZZZZZZZZZZZZZZZ",
    openings: [opening("alice-intruder", 1)],
  });
  check("un mauvais code secret est refusé (403)", answer.status === 403, answer.status);

  // --- POST /picks/friends: the feature ------------------------------------------------------
  const firstDay = await askPicks(carol, [alice.uuid]);
  const firstPick = firstDay.body?.picks?.[0];
  check(
    "Carol reçoit un pack d'Alice (200, 1 pack)",
    firstDay.status === 200 && firstDay.body.picks.length === 1,
    `${firstDay.status} ${JSON.stringify(firstDay.body)}`
  );
  check(
    "le pack porte l'identité de son propriétaire",
    firstPick?.uuid === alice.uuid
      && firstPick?.username === alice.username
      && firstPick?.avatar === alice.avatar,
    JSON.stringify(firstPick)
  );
  check(
    "le pack porte ses cinq cartes et son extension",
    firstPick?.cards?.length === 5 && firstPick?.set_id === "A1",
    JSON.stringify(firstPick)
  );
  check(
    "le pack porte un code partageable",
    typeof firstPick?.code === "string" && firstPick.code.length > 0,
    firstPick?.code
  );

  const staleOnly = await askPicks(carol, [bob.uuid]);
  check(
    "une ouverture de plus de 72 h n'est jamais proposée",
    staleOnly.status === 200
      && staleOnly.body.picks.length === 1
      && staleOnly.body.picks[0].code === "bob-fresh",
    JSON.stringify(staleOnly.body.picks)
  );

  // --- Le lendemain, 00:00 UTC : le client renvoie les packs qu'il a déjà reçus ---------------
  const seen = [`${alice.uuid}|${firstPick.code}`];
  const secondDay = await askPicks(carol, [alice.uuid], seen);
  check(
    "le lendemain, le même ami donne un AUTRE pack",
    secondDay.status === 200
      && secondDay.body.picks.length === 1
      && secondDay.body.picks[0].code !== firstPick.code,
    JSON.stringify(secondDay.body.picks)
  );

  const thirdDay = await askPicks(carol, [alice.uuid], [...seen, `${alice.uuid}|${secondDay.body.picks[0].code}`]);
  check(
    "le surlendemain, le dernier pack frais est proposé",
    thirdDay.status === 200 && thirdDay.body.picks.length === 1,
    JSON.stringify(thirdDay.body.picks)
  );

  const exhausted = await askPicks(carol, [alice.uuid], [
    ...seen,
    `${alice.uuid}|${secondDay.body.picks[0].code}`,
    `${alice.uuid}|${thirdDay.body.picks[0].code}`,
  ]);
  check(
    "quand tout a été reçu, plus rien n'est proposé (200, 0 pack)",
    exhausted.status === 200 && exhausted.body.picks.length === 0,
    JSON.stringify(exhausted.body)
  );

  const twice = await askPicks(carol, [alice.uuid, alice.uuid]);
  const twiceCodes = (twice.body?.picks ?? []).map((pick) => pick.code);
  check(
    "le même ami tiré deux fois donne deux packs différents",
    twice.status === 200 && twiceCodes.length === 2 && new Set(twiceCodes).size === 2,
    JSON.stringify(twiceCodes)
  );

  const own = await askPicks(carol, [carol.uuid]);
  check(
    "son propre UUID n'est jamais une source",
    own.status === 200 && own.body.picks.length === 0,
    JSON.stringify(own.body)
  );

  // --- Le plafond : dix lignes, deux amis, plus de dix packs disponibles ---------------------
  // Dave opened ten fresh packs and Alice three: thirteen packs for ten rows. The answer must hold
  // exactly ten of them, drawn from those two friends, and never the same pack twice.
  const capFriends = [
    ...Array.from({ length: 7 }, () => dave.uuid),
    ...Array.from({ length: 3 }, () => alice.uuid),
  ];
  const capped = await askPicks(carol, capFriends);
  const cappedPicks = capped.body?.picks ?? [];
  const cappedCodes = cappedPicks.map((pick) => `${pick.uuid}|${pick.code}`);
  check(
    "dix lignes, deux amis, treize packs disponibles : exactement dix packs",
    capped.status === 200 && cappedPicks.length === 10,
    `${capped.status} ${cappedPicks.length} pack(s)`
  );
  check(
    "les dix lignes sont dix packs différents, sept de Dave et trois d'Alice",
    new Set(cappedCodes).size === cappedPicks.length
      && cappedPicks.filter((pick) => pick.uuid === dave.uuid).length === 7
      && cappedPicks.filter((pick) => pick.uuid === alice.uuid).length === 3,
    JSON.stringify(cappedCodes)
  );

  // --- POST /picks/selected : la carte prise chez Alice, et ce qu'Alice en reçoit ------------
  const beforePick = await call(
    "GET",
    `/picks/selected?uuid=${alice.uuid}&auth_code=${alice.code}`
  );
  check(
    "le propriétaire ne voit rien avant que l'on pioche chez lui",
    beforePick.status === 200 && beforePick.body.picks.length === 0,
    `${beforePick.status} ${JSON.stringify(beforePick.body)}`
  );

  // `rarity: 3` is on purpose: the worker must NOT trust the rarity a client sends (the "block XP
  // cheat" fix). These cards are stored as plain keys, with no rarity, so the pick pays the floor.
  const takenCard = { key: firstPick.cards[0], name: "Carte prise", rarity: 3 };
  const reported = await call("POST", "/picks/selected", {
    uuid: carol.uuid,
    auth_code: carol.code,
    owner: alice.uuid,
    code: firstPick.code,
    card: takenCard,
  });
  check(
    "Carol rapporte la carte prise (201, 2 XP : la rareté envoyée par le client est ignorée)",
    reported.status === 201 && reported.body.stored === true && reported.body.xp === 2,
    `${reported.status} ${JSON.stringify(reported.body)}`
  );

  const reportedAgain = await call("POST", "/picks/selected", {
    uuid: carol.uuid,
    auth_code: carol.code,
    owner: alice.uuid,
    code: firstPick.code,
    card: takenCard,
  });
  check(
    "la même pioche n'est comptée qu'une fois (stored: false)",
    reportedAgain.status === 201 && reportedAgain.body.stored === false,
    JSON.stringify(reportedAgain.body)
  );

  const invented = await call("POST", "/picks/selected", {
    uuid: carol.uuid,
    auth_code: carol.code,
    owner: alice.uuid,
    code: "pack-qui-nexiste-pas",
    card: { key: "A1_1", name: "Inventée", rarity: 6 },
  });
  check(
    "une pioche sur un pack inexistant est refusée (409)",
    invented.status === 409,
    invented.status
  );

  const stolen = await call("POST", "/picks/selected", {
    uuid: carol.uuid,
    auth_code: carol.code,
    owner: carol.uuid,
    code: firstPick.code,
    card: takenCard,
  });
  check(
    "on ne pioche pas dans ses propres packs (400)",
    stolen.status === 400,
    stolen.status
  );

  const strangeCard = await call("POST", "/picks/selected", {
    uuid: carol.uuid,
    auth_code: carol.code,
    owner: alice.uuid,
    code: firstPick.code,
    card: { key: "A2_99", name: "Carte sortie de nulle part", rarity: 6 },
  });
  check(
    "une carte qui n'est pas dans ce pack est refusée (409)",
    strangeCard.status === 409,
    strangeCard.status
  );

  const ownerRead = await call(
    "GET",
    `/picks/selected?uuid=${alice.uuid}&auth_code=${alice.code}`
  );
  const told = ownerRead.body?.picks ?? [];
  check(
    "le propriétaire reçoit la carte prise, sa rareté réelle et qui l'a prise",
    ownerRead.status === 200
      && told.length === 1
      && told[0].picker.username === carol.username
      && told[0].card_rarity === 1
      && told[0].xp === 2
      && told[0].card_key === takenCard.key,
    JSON.stringify(told)
  );

  const outsider = await call(
    "GET",
    `/picks/selected?uuid=${bob.uuid}&auth_code=${bob.code}`
  );
  check(
    "un autre joueur ne voit pas les pioches d'Alice",
    outsider.status === 200 && outsider.body.picks.length === 0,
    JSON.stringify(outsider.body)
  );

  const wrongCode = await call(
    "GET",
    `/picks/selected?uuid=${alice.uuid}&auth_code=ZZZZZZZZZZZZZZZZ`
  );
  check("un mauvais code ne lit pas les pioches (403)", wrongCode.status === 403, wrongCode.status);

  const acked = await call("POST", "/picks/selected/read", {
    uuid: alice.uuid,
    auth_code: alice.code,
    ids: told.map((pick) => pick.id),
  });
  check(
    "la pioche marquée comme vue est retirée de la lecture",
    acked.status === 200 && acked.body.read === 1,
    `${acked.status} ${JSON.stringify(acked.body)}`
  );

  const afterAck = await call(
    "GET",
    `/picks/selected?uuid=${alice.uuid}&auth_code=${alice.code}`
  );
  check(
    "après l'accusé, plus rien à lire",
    afterAck.status === 200 && afterAck.body.picks.length === 0,
    JSON.stringify(afterAck.body)
  );

  // --- Refus ---------------------------------------------------------------------------------
  answer = await call("POST", "/picks/friends", { uuid: carol.uuid, auth_code: carol.code, friends: "alice" });
  check("une liste d'amis invalide est refusée (400)", answer.status === 400, answer.status);

  answer = await call("POST", "/picks/friends", {
    uuid: randomUUID(),
    auth_code: authCode(),
    friends: [alice.uuid],
  });
  check("un compte inconnu ne peut pas lire de pack (403)", answer.status === 403, answer.status);

  const method = await call("GET", "/picks/friends");
  check("GET /picks/friends est refusé (405)", method.status === 405, method.status);
}

const started = Date.now();
try {
  await run();
} catch (error) {
  check("le scénario s'est déroulé sans exception", false, error?.message ?? error);
}

const failed = RESULTS.filter((result) => !result.ok).length;
console.log(
  `\n${RESULTS.length - failed}/${RESULTS.length} vérifications réussies en ${Date.now() - started} ms.`
);
if (failed > 0) {
  console.log(`${failed} échec(s).`);
}
console.log(
      `Comptes créés : "${OPTIONS.prefix} ${RUN} …". Nettoyage ciblé : ` +
    "sql/schema/admin/clean_testuserbdd_accounts.sql " +
    "(il supprime les pseudos qui contiennent TESTUSERBDD)"
);
process.exit(failed === 0 ? 0 : 1);
