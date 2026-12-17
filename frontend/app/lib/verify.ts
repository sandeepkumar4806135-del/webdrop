// Verification code ("safety number") for a WebDrop connection.
//
// Both devices compute a 12-digit code from the two connection identities
// (the DTLS certificate fingerprints found in each device's SDP). If both
// people see the SAME code, nobody is sitting in the middle of the
// connection. If someone were (for example a person who guessed the pairing
// code first), each device would be talking to the interceptor with a
// different identity, so the two codes would NOT match.
//
// 12 digits is about 40 bits: far too many to fake by trial and error in
// the few seconds a pairing takes.
//
// No imports, so this can be tested with plain Node (scripts/test-verify.mjs).

const MAX_SDP_CHARS = 200_000;

// Pulls the connection identity out of an SDP text, e.g.
//   a=fingerprint:sha-256 AB:CD:...   ->   "sha-256:abcd..."
// Case and colons are normalised, because different browsers write them
// differently. Prefers the sha-256 line if several are present.
export function extractFingerprint(sdp: string): string | null {
  if (typeof sdp !== "string" || sdp.length === 0 || sdp.length > MAX_SDP_CHARS) {
    return null;
  }
  const found: { alg: string; hex: string }[] = [];
  for (const rawLine of sdp.split(/\r\n|\n|\r/)) {
    const m = /^a=fingerprint:(\S+)\s+([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2})*)$/.exec(
      rawLine.trim(),
    );
    if (m) {
      found.push({ alg: m[1].toLowerCase(), hex: m[2].replace(/:/g, "").toLowerCase() });
    }
  }
  if (found.length === 0) return null;
  const pick = found.find((f) => f.alg === "sha-256") ?? found[0];
  return `${pick.alg}:${pick.hex}`;
}

// 123456789012 -> "1234 5678 9012"
export function formatVerificationCode(n: number): string {
  const s = String(n).padStart(12, "0");
  return `${s.slice(0, 4)} ${s.slice(4, 8)} ${s.slice(8)}`;
}

// Returns the same code on both devices, or null if it can't be computed
// (no fingerprint in the SDP, or the browser has no crypto, e.g. plain HTTP).
export async function computeVerificationCode(
  localSdp: string,
  remoteSdp: string,
): Promise<string | null> {
  const a = extractFingerprint(localSdp);
  const b = extractFingerprint(remoteSdp);
  if (!a || !b) return null;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  // Sort so both devices hash the pair in the same order.
  const [first, second] = a <= b ? [a, b] : [b, a];
  const data = new TextEncoder().encode(`webdrop-verify-v1|${first}|${second}`);
  const digest = new Uint8Array(await subtle.digest("SHA-256", data));
  // First 6 bytes = a 48-bit number (exact in a JS number), then 12 digits.
  let n = 0;
  for (let i = 0; i < 6; i++) n = n * 256 + digest[i];
  return formatVerificationCode(n % 1_000_000_000_000);
}
