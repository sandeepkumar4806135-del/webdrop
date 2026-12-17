// Run with: node scripts/test-verify.mjs
// Checks the connection verification code, including a simulated
// "person in the middle" attack.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  extractFingerprint,
  computeVerificationCode,
  formatVerificationCode,
} from "../app/lib/verify.ts";

let passed = 0;
async function check(label, fn) {
  await fn();
  passed += 1;
  console.log("  ok  " + label);
}

const fp = () =>
  randomBytes(32).toString("hex").toUpperCase().match(/../g).join(":");
const sdp = (fingerprint, alg = "sha-256") =>
  [
    "v=0",
    "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    "a=ice-ufrag:abcd",
    `a=fingerprint:${alg} ${fingerprint}`,
    "a=setup:actpass",
    "a=sctp-port:5000",
    "",
  ].join("\r\n");

console.log("extractFingerprint");
await check("reads a Chrome-style fingerprint line", async () => {
  const f = fp();
  assert.equal(extractFingerprint(sdp(f)), "sha-256:" + f.replace(/:/g, "").toLowerCase());
});
await check("ignores case and colons, and handles LF-only line endings", async () => {
  const f = "AB:CD:EF:01";
  const a = extractFingerprint(sdp(f));
  const b = extractFingerprint(sdp("ab:cd:ef:01").replace(/\r\n/g, "\n"));
  assert.equal(a, b);
});
await check("prefers sha-256 when several fingerprints are present", async () => {
  const text = sdp("11:22") + "a=fingerprint:sha-512 99:88\r\n" + "a=fingerprint:sha-256 AA:BB\r\n";
  // first sha-256 line wins ("11:22" comes first)
  assert.equal(extractFingerprint(text), "sha-256:1122");
});
await check("returns null when there is no fingerprint or the input is junk", async () => {
  assert.equal(extractFingerprint("v=0\r\ns=-\r\n"), null);
  assert.equal(extractFingerprint(""), null);
  assert.equal(extractFingerprint(undefined), null);
  assert.equal(extractFingerprint("a=fingerprint:sha-256 not-hex-at-all"), null);
  assert.equal(extractFingerprint("x".repeat(300000)), null);
});

console.log("computeVerificationCode");
await check("has the shape 1234 5678 9012", async () => {
  const code = await computeVerificationCode(sdp(fp()), sdp(fp()));
  assert.match(code, /^\d{4} \d{4} \d{4}$/);
});
await check("both devices get the SAME code (each sees the pair the other way round)", async () => {
  for (let i = 0; i < 25; i++) {
    const creator = sdp(fp());
    const joiner = sdp(fp());
    const onCreator = await computeVerificationCode(creator, joiner); // local, remote
    const onJoiner = await computeVerificationCode(joiner, creator);
    assert.equal(onCreator, onJoiner);
  }
});
await check("matches an independent SHA-256 calculation", async () => {
  const a = fp(), b = fp();
  const fa = "sha-256:" + a.replace(/:/g, "").toLowerCase();
  const fb = "sha-256:" + b.replace(/:/g, "").toLowerCase();
  const [x, y] = fa <= fb ? [fa, fb] : [fb, fa];
  const digest = createHash("sha256").update(`webdrop-verify-v1|${x}|${y}`).digest();
  const n = Number(digest.readUIntBE(0, 6) % 1_000_000_000_000);
  assert.equal(await computeVerificationCode(sdp(a), sdp(b)), formatVerificationCode(n));
});
await check("upper/lower case and colon style from different browsers still agree", async () => {
  const a = fp(), b = fp();
  const upper = await computeVerificationCode(sdp(a), sdp(b));
  const lower = await computeVerificationCode(sdp(b.toLowerCase()), sdp(a.toLowerCase()));
  assert.equal(upper, lower);
});
await check("a different identity on either side gives a different code", async () => {
  const a = sdp(fp()), b = sdp(fp()), c = sdp(fp());
  assert.notEqual(await computeVerificationCode(a, b), await computeVerificationCode(a, c));
});
await check("PERSON IN THE MIDDLE: the two people see different codes", async () => {
  // Alice <-> Mallory <-> Bob: Alice's connection ends at Mallory (identity M1),
  // Bob's ends at Mallory too (identity M2). Neither sees the other's identity.
  const alice = sdp(fp()), bob = sdp(fp());
  const m1 = sdp(fp()), m2 = sdp(fp());
  const aliceSees = await computeVerificationCode(alice, m1);
  const bobSees = await computeVerificationCode(bob, m2);
  assert.notEqual(aliceSees, bobSees);
});
await check("codes are well spread: 2000 random pairs give no repeats", async () => {
  const seen = new Set();
  for (let i = 0; i < 2000; i++) seen.add(await computeVerificationCode(sdp(fp()), sdp(fp())));
  assert.equal(seen.size, 2000);
});
await check("returns null instead of a fake code when a fingerprint is missing", async () => {
  assert.equal(await computeVerificationCode(sdp(fp()), "v=0\r\n"), null);
  assert.equal(await computeVerificationCode("", sdp(fp())), null);
});

console.log("formatVerificationCode");
await check("pads and groups digits", async () => {
  assert.equal(formatVerificationCode(0), "0000 0000 0000");
  assert.equal(formatVerificationCode(123456789012), "1234 5678 9012");
  assert.equal(formatVerificationCode(42), "0000 0000 0042");
});

console.log(`\nAll ${passed} verification checks passed.`);
