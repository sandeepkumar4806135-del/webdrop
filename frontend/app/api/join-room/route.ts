// POST /api/join-room
// A joiner calls this with a 6-digit code. If the room exists and hasn't been
// joined yet, we claim it atomically, drop a "peer-joined" message into the
// creator's queue, and return { success: true, token } with a joiner token.
import { NextResponse, type NextRequest } from "next/server";
import { Redis } from "@upstash/redis";
import { generateToken, hashToken } from "../../lib/auth";
import { checkRateLimit, clientIp, readJsonBody } from "../../lib/rateLimit";

// Queues live for 10 minutes after their last message, just like rooms,
// so empty leftovers get cleaned up by Redis automatically.
const QUEUE_TTL_SECONDS = 600;

export async function POST(request: NextRequest) {
  // Create the Redis client from UPSTASH_REDIS_REST_URL / _TOKEN
  const redis = Redis.fromEnv();

  // Rate-limit join attempts per IP BEFORE doing any work, so an attacker
  // can't brute-force 6-digit codes: max 10 tries per 60 seconds per IP.
  const limited = await checkRateLimit(redis, clientIp(request), "join");
  if (limited) return limited;

  // Read the { code } that the joiner sent in the request body, enforcing a
  // max size so oversized payloads are rejected before any work is done.
  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    return NextResponse.json(
      { error: parsedBody.reason === "too-large" ? "payload-too-large" : "bad-request" },
      { status: parsedBody.reason === "too-large" ? 413 : 400 },
    );
  }
  const body = parsedBody.data as { code?: unknown };
  const code = body.code as string | undefined;

  // Basic check: the code must be a 6-digit string like "482913"
  if (!code || !/^\d{6}$/.test(code)) {
    return NextResponse.json({ error: "bad-request" }, { status: 400 });
  }

  // If the room does not exist (never created, or already expired)
  // tell the joiner it was not found.
  const exists = await redis.exists(`room:${code}`);
  if (!exists) {
    return NextResponse.json({ error: "not-found" }, { status: 404 });
  }

  // Generate a joiner token and claim the joiner slot atomically.
  // redis.set with { nx: true } returns "OK" only if nobody claimed it yet.
  const joinerToken = generateToken();
  const joinerHash = hashToken(joinerToken);
  const claimed = await redis.set(`room:${code}:joiner`, joinerHash, {
    nx: true,
    ex: QUEUE_TTL_SECONDS,
  });
  if (claimed !== "OK") {
    // Someone already joined — this code is taken.
    return NextResponse.json({ error: "room-taken" }, { status: 409 });
  }

  // Push a "peer-joined" message into the creator's queue. The creator is
  // polling that queue every ~1.2 seconds and will pick this up.
  const queue = `queue:${code}:toCreator`;
  await redis
    .pipeline()
    .rpush(queue, JSON.stringify({ type: "peer-joined" }))
    .expire(queue, QUEUE_TTL_SECONDS) // keep Redis tidy
    // Give the connection a full 10 minutes from the moment someone joins, so
    // a slow handshake never loses its room halfway through.
    .expire(`room:${code}`, QUEUE_TTL_SECONDS)
    .exec();

  return NextResponse.json({ success: true, token: joinerToken });
}
