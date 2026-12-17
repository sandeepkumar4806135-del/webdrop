// Daily "still here" ping to the database.
//
// Upstash deletes free databases that receive no requests for about 30 days.
// Vercel calls this route once a day (see vercel.json). It writes one tiny
// value, which counts as activity, so the database is never treated as unused.
//
// Only Vercel's scheduler can use it: the request must carry the secret from
// the CRON_SECRET setting, otherwise it is refused.
import { timingSafeEqual } from "node:crypto";
import { Redis } from "@upstash/redis";

export const dynamic = "force-dynamic";

const redis = Redis.fromEnv();

function secretMatches(header: string | null, secret: string): boolean {
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(header ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (
    !secret ||
    secret.length < 16 ||
    !secretMatches(request.headers.get("authorization"), secret)
  ) {
    return new Response("Unauthorized", { status: 401 });
  }
  try {
    await redis.set("keepalive:last", new Date().toISOString(), {
      ex: 60 * 60 * 24 * 3,
    });
    return Response.json({ ok: true });
  } catch (err) {
    // Log only the error's name, never its contents.
    console.error("keepalive failed:", err instanceof Error ? err.name : "unknown");
    return Response.json({ ok: false }, { status: 500 });
  }
}
