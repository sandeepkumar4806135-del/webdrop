// POST /api/create-room
// Creates a new pairing room: generates a random 6-digit code, claims it
// atomically in Redis, and returns { code, token } to the sender. Only the
// token hash is stored server-side.
import { NextResponse, type NextRequest } from "next/server";
import { Redis } from "@upstash/redis";
import { generateCode, generateToken, hashToken } from "../../lib/auth";
import { checkRateLimit, clientIp, MAX_BODY_BYTES } from "../../lib/rateLimit";

// How long a room stays alive, in seconds (10 minutes).
// After that the key disappears from Redis by itself, so abandoned
// rooms never pile up.
const ROOM_TTL_SECONDS = 600;

export async function POST(request: NextRequest) {
  // Create the Redis client from the environment variables
  // UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.
  // (Next.js loads these from frontend/.env.local automatically.)
  const redis = Redis.fromEnv();

  // Generous limit: creating rooms is normal, occasional use. 20 per IP per
  // minute is plenty, and blocks anyone spamming rooms into existence.
  const limited = await checkRateLimit(
    redis,
    clientIp(request),
    "create-room",
  );
  if (limited) return limited;

  // This endpoint doesn't need a body, but we still reject any request that
  // ships a huge payload (nothing legitimate is this big) to avoid wasting
  // resources on oversized bodies.
  const rawBody = await request.text().catch(() => "");
  if (rawBody && rawBody.length > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "payload-too-large" }, { status: 413 });
  }

  // Try up to 10 times to claim a free 6-digit code atomically.
  let code = "";
  let creatorToken = "";
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = generateCode();
    creatorToken = generateToken();
    const creatorHash = hashToken(creatorToken);

    // redis.set with { nx: true } returns "OK" only if the key did not exist
    // before — this is our atomic claim. If another request already took this
    // code, we get null and try again with a new candidate.
    const claimed = await redis.set(
      `room:${candidate}`,
      JSON.stringify({ createdAt: Date.now(), creatorHash }),
      { nx: true, ex: ROOM_TTL_SECONDS },
    );
    if (claimed === "OK") {
      code = candidate;
      break;
    }
  }

  // Extremely unlikely (needs 10 collisions in a row), but handle it anyway
  if (!code) {
    return NextResponse.json({ error: "could-not-create" }, { status: 500 });
  }

  // Send the new code and the creator's one-time token back to the sender.
  // The token is shown once and never again — the client must keep it in
  // memory (a useRef) and send it on every /api/signal and /api/turn request.
  return NextResponse.json({ code, token: creatorToken });
}
