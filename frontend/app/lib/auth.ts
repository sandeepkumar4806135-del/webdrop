// Server-only auth helpers for the WebDrop pairing flow.
// All secrets stay server-side: codes are short-lived (6 digits, 10 min TTL)
// and tokens are single-use-per-role (hashed before storage in Redis).
import { createHash, randomBytes, randomInt, timingSafeEqual } from "crypto";
import type { Redis } from "@upstash/redis";

// 6-digit code, e.g. "482913". Uses crypto.randomInt (never Math.random).
export function generateCode(): string {
  return String(randomInt(100_000, 1_000_000)).padStart(6, "0");
}

// 32-character URL-safe token, e.g. "aB3...".
export function generateToken(): string {
  return randomBytes(24).toString("base64url");
}

// SHA-256 hex digest of a token (what we actually store in Redis).
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// True only for a 32-char base64url token. Checked before any Redis call.
export function isTokenFormat(t: unknown): t is string {
  return typeof t === "string" && /^[A-Za-z0-9_-]{32}$/.test(t);
}

// Constant-time comparison of two hex strings. Returns false if lengths differ.
export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

// True only if the token's SHA-256 hash matches the stored hash for the given
// role inside the room JSON at `room:{code}`.
// For "creator": compare with creatorHash inside the JSON at room:{code}.
// For "joiner": compare with the string stored at room:{code}:joiner.
export async function authenticate(
  redis: Redis,
  code: string,
  role: "creator" | "joiner",
  token: string,
): Promise<boolean> {
  const tokenHash = hashToken(token);

  if (role === "creator") {
    const raw = await redis.get<{ creatorHash: string }>(`room:${code}`);
    if (!raw || !raw.creatorHash) return false;
    return safeEqualHex(raw.creatorHash, tokenHash);
  }

  // role === "joiner"
  const joinerHash = await redis.get<string>(`room:${code}:joiner`);
  if (!joinerHash) return false;
  return safeEqualHex(joinerHash, tokenHash);
}

// Tries creator, then joiner. Returns true if either matches.
export async function authenticateAnyRole(
  redis: Redis,
  code: string,
  token: string,
): Promise<boolean> {
  if (await authenticate(redis, code, "creator", token)) return true;
  return authenticate(redis, code, "joiner", token);
}