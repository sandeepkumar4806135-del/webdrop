// /api/signal - the "post office" of the app.
//
// POST /api/signal  { code, role, data } -> deliver a message to the OTHER peer
// GET  /api/signal?code=...&role=...    -> fetch (and remove) every message
//                                          waiting for THIS peer
//
// Authentication: the token comes ONLY from the "x-webdrop-token" request
// header (never URL or body). The code + token are checked against the stored
// hashes in Redis. A 401 is returned identically whether or not the room
// exists, so attackers can't enumerate codes.
//
// Each role has one inbox in Redis:
//   creator -> queue:{code}:toCreator
//   joiner  -> queue:{code}:toJoiner
// Messages are pushed with RPUSH (added to the end) and read with LPOP
// (taken from the front), so they arrive in the same order they were sent.
import { NextResponse, type NextRequest } from "next/server";
import { Redis } from "@upstash/redis";
import { readJsonBody } from "../../lib/rateLimit";
import { authenticate, isTokenFormat } from "../../lib/auth";

// Queues live for 10 minutes after their last message, just like rooms.
const QUEUE_TTL_SECONDS = 600;

// The queue a role READS from (its own inbox)
function inboxKey(code: string, role: string) {
  return role === "creator"
    ? `queue:${code}:toCreator`
    : `queue:${code}:toJoiner`;
}

// The queue a role WRITES to (the other peer's inbox)
function outboxKey(code: string, role: string) {
  return role === "creator"
    ? `queue:${code}:toJoiner`
    : `queue:${code}:toCreator`;
}

// Read the bearer-style token from the "x-webdrop-token" header.
function getToken(request: NextRequest): string | null {
  return request.headers.get("x-webdrop-token") ?? null;
}

// Deliver one message to the other peer
export async function POST(request: NextRequest) {
  // Create the Redis client from UPSTASH_REDIS_REST_URL / _TOKEN
  const redis = Redis.fromEnv();

  // Read { code, role, data } from the request body FIRST, enforcing a max
  // size so the endpoint can't be used to relay oversized payloads as free
  // bandwidth. We parse before auth so malformed bodies are rejected early.
  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    return NextResponse.json(
      { error: parsedBody.reason === "too-large" ? "payload-too-large" : "bad-request" },
      { status: parsedBody.reason === "too-large" ? 413 : 400 },
    );
  }
  const b = parsedBody.data as { code?: unknown; role?: unknown; data?: unknown };
  const code = b.code;
  const role = b.role;
  const data = b.data;

  // The token comes ONLY from the header — never URL or body.
  const token = getToken(request);

  // Reject bad formats with 400 before touching Redis.
  if (
    !isTokenFormat(token) ||
    (role !== "creator" && role !== "joiner") ||
    typeof code !== "string" ||
    !/^\d{6}$/.test(code)
  ) {
    return NextResponse.json({ error: "bad-request" }, { status: 400 });
  }

  // Token auth: same 401 whether or not the room exists (no code enumeration).
  if (!(await authenticate(redis, code, role, token))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Validate the payload we are about to relay. Only the three WebRTC
  // signaling shapes are allowed.
  const dataObj = data as Record<string, unknown> | undefined;
  const isPlainObject = (v: unknown): v is object =>
    typeof v === "object" && v !== null && !Array.isArray(v);

  let isValidData = false;
  if (isPlainObject(dataObj)) {
    if (dataObj.type === "offer" || dataObj.type === "answer") {
      isValidData = isPlainObject(dataObj.sdp);
    } else if (dataObj.type === "ice-candidate") {
      isValidData = isPlainObject(dataObj.candidate);
    }
  }
  if (!isValidData) {
    return NextResponse.json({ error: "bad-request" }, { status: 400 });
  }

  // Push the message onto the other peer's queue, cap at 100 entries, and
  // refresh the queue's expiry — all in one pipeline.
  const queue = outboxKey(code, role);
  await redis
    .pipeline()
    .rpush(queue, JSON.stringify(data))
    .ltrim(queue, -100, -1)
    .expire(queue, QUEUE_TTL_SECONDS)
    .exec();

  return NextResponse.json({ success: true });
}

// Fetch (and remove) every message waiting for this peer
export async function GET(request: NextRequest) {
  // Read ?code=...&role=... from the URL
  const code = request.nextUrl.searchParams.get("code") ?? "";
  const role = request.nextUrl.searchParams.get("role") ?? "";

  // The token comes ONLY from the header — never URL or body.
  const token = getToken(request);

  // Reject bad formats with 400 before touching Redis.
  if (
    !isTokenFormat(token) ||
    (role !== "creator" && role !== "joiner") ||
    !/^\d{6}$/.test(code)
  ) {
    return NextResponse.json({ error: "bad-request" }, { status: 400 });
  }

  // Create the Redis client from UPSTASH_REDIS_REST_URL / _TOKEN
  const redis = Redis.fromEnv();

  // Token auth: same 401 whether or not the room exists.
  if (!(await authenticate(redis, code, role, token))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Pop up to 100 messages from our inbox in a single call. Because each
  // LPOP removes exactly one message, nothing is ever delivered twice.
  const inbox = inboxKey(code, role);
  const rawMessages = await redis.lpop(inbox, 100);

  // lpop(key, count) returns null when empty, or an array of strings.
  let items: unknown[] = [];
  if (Array.isArray(rawMessages)) {
    items = rawMessages;
  } else if (rawMessages !== null && rawMessages !== undefined) {
    items = [rawMessages];
  }

  // Everything was stored as a JSON string, so turn it back into objects.
  const messages = items
    .map((raw) => {
      if (typeof raw === "string") {
        try {
          return JSON.parse(raw) as unknown;
        } catch {
          return null;
        }
      }
      return raw;
    })
    .filter((msg) => msg !== null);

  // Note: the joiner does not need a "peer-joined" message here - a
  // successful POST /api/join-room response already tells them they are in.
  // Only the creator's inbox ever receives a { type: "peer-joined" } message.
  return NextResponse.json({ messages });
}
