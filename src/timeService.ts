/**
 * UTC clock of the worker - `GET /time`.
 *
 * The game reads this route during its boot (`DateSyncManager`), before the daily quota and the
 * released extensions are decided, because the player's own clock cannot be trusted. It used to
 * ask a third-party provider and only fell back on our worker; asking the worker directly is one
 * round trip to a host the page already talks to, with no CORS surprise and no dependency on
 * somebody else's availability.
 *
 * The answer never touches the database: it is served whatever `env.DB` says, so a clock is still
 * returned by a worker deployed without its D1 binding.
 */

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Minecard-Env",
};

/**
 * Answers `/time` with the current UTC time.
 *
 * @param request - Incoming request (only its method is read).
 * @param path - Normalized pathname (a trailing slash already removed).
 * @returns The ready `Response`, or null for any other path (the router continues).
 */
export function handleTimeRequest(request: Request, path: string): Response | null {
  if (path !== "/time") return null;
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(JSON.stringify({ error: "Seule la méthode GET est acceptée." }), {
      status: 405,
      headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
    });
  }

  const now = Date.now();
  return new Response(
    JSON.stringify({
      // Milliseconds, the unit `DateSyncManager.convertToUtcMs()` reads for `unit: "milliseconds"`.
      now,
      // The two usual companions, for a client (or a `curl`) that prefers another unit.
      unixtime: Math.floor(now / 1000),
      iso: new Date(now).toISOString(),
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        // A cached answer would hand the game a clock of the past.
        "Cache-Control": "no-store",
        ...CORS_HEADERS,
      },
    }
  );
}
