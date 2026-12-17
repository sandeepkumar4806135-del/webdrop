// GET /api/turn
// Returns short-lived, rotating TURN credentials for WebRTC relay.
// Credentials are fetched server-side from Metered and cached in Redis so the
// browser never sees a long-lived username/password. Rotation keeps a
// "next" credential staged for 5 minutes before promoting it, so a brand-new
// Metered credential (which can take up to 2 minutes to activate) is never
// served instantly.
//
// Server-only env vars: METERED_APP_NAME, METERED_SECRET_KEY (never NEXT_PUBLIC).
import { NextResponse, type NextRequest } from "next/server";
import { Redis } from "@upstash/redis";
import { checkRateLimit, clientIp } from "../../lib/rateLimit";
import { authenticateAnyRole, isTokenFormat } from "../../lib/auth";

// Redis keys
const TURN_CURRENT_KEY = "turn:current";
const TURN_NEXT_KEY = "turn:next";
const TURN_LOCK_KEY = "turn:lock";

// Lock TTL (seconds) — short lock so a crashed request can't block forever.
const LOCK_TTL_SECONDS = 30;

// How long a credential stays valid at Metered (seconds) = 48 hours.
const CREDENTIAL_TTL_SECONDS = 172800;

// How long we keep it in OUR cache: a little less than 48 hours, so we never
// hand out a credential that Metered has already expired.
const CACHE_TTL_SECONDS = 47 * 60 * 60;

// A credential older than 24h is considered stale and triggers rotation.
const STALE_AGE_MS = 24 * 60 * 60 * 1000;

// "turn:next" must be at least this old before it can be promoted.
const NEXT_PROMOTE_AGE_MS = 5 * 60 * 1000;

interface MeteredCredentialResponse {
  username: string;
  password: string;
  apiKey: string;
}

interface TurnCredentialEntry {
  createdAt: number;
  iceServers: RTCIceServer[];
}

// Fetch a fresh credential + ICE server list from Metered.
// Returns null on any failure (missing env, network error, bad response).
async function createMeteredCredential(): Promise<TurnCredentialEntry | null> {
  const appName = process.env.METERED_APP_NAME;
  const secretKey = process.env.METERED_SECRET_KEY;

  if (!appName || !secretKey) {
    console.error(
      "TURN: METERED_APP_NAME / METERED_SECRET_KEY not configured — falling back to STUN-only",
    );
    return null;
  }

  let apiKey: string;
  try {
    // Step 1: create a short-lived credential.
    const createRes = await fetch(
      `https://${appName}.metered.live/api/v1/turn/credential?secretKey=${encodeURIComponent(
        secretKey,
      )}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expiryInSeconds: CREDENTIAL_TTL_SECONDS,
          label: "webdrop-rotating",
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!createRes.ok) {
      console.error(
        `TURN: Metered credential creation failed (HTTP ${createRes.status})`,
      );
      return null;
    }
    const createJson = (await createRes.json()) as MeteredCredentialResponse;
    apiKey = createJson.apiKey;
  } catch (err) {
    console.error(
      "TURN: Metered credential creation error:",
      err instanceof Error ? err.name : "unknown",
    );
    return null;
  }

  let iceServers: RTCIceServer[];
  try {
    // Step 2: fetch the ICE server list using the apiKey.
    const listRes = await fetch(
      `https://${appName}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(
        apiKey,
      )}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!listRes.ok) {
      console.error(
        `TURN: Metered credential list failed (HTTP ${listRes.status})`,
      );
      return null;
    }
    const rawList = (await listRes.json()) as unknown;
    if (!Array.isArray(rawList)) {
      console.error("TURN: Metered credential list was not an array");
      return null;
    }
    iceServers = rawList as RTCIceServer[];
  } catch (err) {
    console.error(
      "TURN: Metered credential list error:",
      err instanceof Error ? err.name : "unknown",
    );
    return null;
  }

  return {
    createdAt: Date.now(),
    iceServers,
  };
}

// Acquire a short Redis lock (SET NX EX 30). Returns true if we got it.
async function acquireLock(redis: Redis): Promise<boolean> {
  const result = await redis.set(TURN_LOCK_KEY, "1", {
    nx: true,
    ex: LOCK_TTL_SECONDS,
  });
  return result === "OK";
}

export async function GET(request: NextRequest) {
  // Rate-limit per IP (30 / 60s). Unknown actions fail open, so "turn" must
  // be registered in RATE_LIMITS — which it now is.
  const redis = Redis.fromEnv();
  const limited = await checkRateLimit(redis, clientIp(request), "turn");
  if (limited) return limited;

  // Require valid credentials before returning TURN servers.
  // Token comes ONLY from headers — never URL or body.
  const code = request.headers.get("x-webdrop-code") ?? "";
  const token = request.headers.get("x-webdrop-token") ?? "";

  if (!isTokenFormat(token) || !/^\d{6}$/.test(code)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!(await authenticateAnyRole(redis, code, token))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    // --- Read current credential from Redis ---
    const currentRaw = await redis.get<TurnCredentialEntry>(TURN_CURRENT_KEY);
    const current = currentRaw ?? null;

    let serve: TurnCredentialEntry | null = current;

    // Case 1: no current credential at all — create one and serve it.
    if (!current) {
      if (await acquireLock(redis)) {
        try {
          const fresh = await createMeteredCredential();
          if (fresh) {
            await redis.set(TURN_CURRENT_KEY, fresh, {
              ex: CACHE_TTL_SECONDS,
            });
            serve = fresh;
          }
        } finally {
          await redis.del(TURN_LOCK_KEY);
        }
      }
      // If we couldn't get the lock or creation failed, serve stays null
      // and we fall back to STUN-only below.
    } else {
      // Case 2: current exists. Check if it's stale (older than 24h).
      const isStale = Date.now() - current.createdAt > STALE_AGE_MS;

      if (isStale) {
        // Create a "next" credential if one isn't already staged.
        const nextRaw = await redis.get<TurnCredentialEntry>(TURN_NEXT_KEY);
        const next = nextRaw ?? null;

        if (!next) {
          if (await acquireLock(redis)) {
            try {
              // Double-check after acquiring lock (another request may have
              // created it while we waited).
              const nextAfterLock = await redis.get<TurnCredentialEntry>(
                TURN_NEXT_KEY,
              );
              if (!nextAfterLock) {
                const fresh = await createMeteredCredential();
                if (fresh) {
                  await redis.set(TURN_NEXT_KEY, fresh, {
                    ex: CACHE_TTL_SECONDS,
                  });
                }
              }
            } finally {
              await redis.del(TURN_LOCK_KEY);
            }
          }
        }

        // Re-read turn:next (may have just been created above, or by another
        // request while we were waiting for the lock).
        const nextRaw2 = await redis.get<TurnCredentialEntry>(TURN_NEXT_KEY);
        const next2 = nextRaw2 ?? null;

        // Case 3: turn:next is at least 5 minutes old — promote it.
        if (next2 && Date.now() - next2.createdAt >= NEXT_PROMOTE_AGE_MS) {
          await redis.set(TURN_CURRENT_KEY, next2, {
            ex: CACHE_TTL_SECONDS,
          });
          await redis.del(TURN_NEXT_KEY);
          serve = next2;
        } else {
          // Keep serving the (stale but still functional) current credential.
          serve = current;
        }
      }
    }

    const iceServers = serve?.iceServers ?? [];
    return NextResponse.json({ iceServers }, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    // Any unexpected error: fall back to STUN-only, never expose secrets.
    console.error(
      "TURN: unexpected error:",
      err instanceof Error ? err.name : "unknown",
    );
    return NextResponse.json({ iceServers: [] }, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  }
}