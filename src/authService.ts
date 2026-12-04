/**
 * `uuid` + `auth_code` authentication, shared by the routes that write or read
 * the private data of one account (online saves, friend picks).
 *
 * The pair is the one `POST /cards` issues: the worker stores one code per
 * account in `users`, and every private route compares the code it receives
 * with that one, without exception. A brand new account has no row yet, so the
 * code of its first write becomes its own (that is how a player who never
 * published a trainer card still gets a code).
 *
 * Reference: `src/saveService.ts`, `src/pickService.ts` and `doc/saves.md`.
 */

/** Shape of the `auth_code` generated and checked by the game. */
export const AUTH_CODE_PATTERN = /^[A-Z0-9]{16}$/;

/** Shape of a v4 UUID. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A `users` row reduced to what authentication needs. */
interface AuthRow {
  auth_code: string;
}

/**
 * Checks that an authentication pair is well formed before touching the database.
 *
 * @param {string} uuid - Player UUID.
 * @param {string} authCode - Secret code.
 * @returns {boolean} True when both strings have the expected shape.
 */
export function isWellFormedAuth(uuid: string, authCode: string): boolean {
  return UUID_PATTERN.test(uuid) && AUTH_CODE_PATTERN.test(authCode);
}

/**
 * Reads the secret code stored for one account.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} uuid - Player UUID.
 * @returns {Promise<string|null>} The code, or null when the account has no row yet.
 */
async function readStoredAuthCode(db: D1Database, uuid: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT auth_code FROM users WHERE uuid = ?")
    .bind(uuid)
    .first<AuthRow>();
  return row?.auth_code ?? null;
}

/**
 * Authenticates a write, creating the `users` row of a brand new account.
 *
 * The insert is the ONLY write that happens before the code was proven valid: an
 * account that does not exist yet has no code to compare with, so the code of the
 * first write becomes its own. A concurrent insert is re-read and compared, so two
 * devices racing on the same fresh UUID cannot both impose a code.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} uuid - Player UUID.
 * @param {string} authCode - Secret code presented by the client.
 * @returns {Promise<boolean>} True when the write is allowed.
 */
export async function authenticateForWrite(
  db: D1Database,
  uuid: string,
  authCode: string
): Promise<boolean> {
  const stored = await readStoredAuthCode(db, uuid);
  if (stored !== null) return stored === authCode;

  try {
    await db
      .prepare("INSERT INTO users (uuid, auth_code) VALUES (?, ?)")
      .bind(uuid, authCode)
      .run();
    return true;
  } catch (error) {
    // Another request created the row between the read and the insert.
    console.warn("Account row already existed.", error);
    return (await readStoredAuthCode(db, uuid)) === authCode;
  }
}

/**
 * Authenticates a read against the stored code.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} uuid - Player UUID.
 * @param {string} authCode - Secret code presented by the client.
 * @returns {Promise<boolean>} True when the pair matches.
 */
export async function authenticateForRead(
  db: D1Database,
  uuid: string,
  authCode: string
): Promise<boolean> {
  return (await readStoredAuthCode(db, uuid)) === authCode;
}
