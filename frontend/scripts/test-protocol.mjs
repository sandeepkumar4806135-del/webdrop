// Run with: node scripts/test-protocol.mjs
// Checks message validation and the receive guard (the rules that decide
// whether incoming file data is accepted).
import assert from "node:assert/strict";
import {
  parseControlMessage,
  createReceiveGuard,
  MAX_CHUNK_BYTES,
  MAX_CHAT_CHARS,
  MAX_FILES_PER_OFFER,
  PROTOCOL_VERSION,
} from "../app/lib/protocol.ts";

let passed = 0;
function check(label, fn) {
  fn();
  passed += 1;
  console.log("  ok  " + label);
}
const j = (o) => JSON.stringify(o);

console.log("parseControlMessage");
check("valid chat", () => {
  assert.deepEqual(parseControlMessage(j({ type: "chat", text: "hi" })), {
    type: "chat",
    text: "hi",
  });
});
check("chat that is too long is rejected", () => {
  const text = "x".repeat(MAX_CHAT_CHARS + 1);
  assert.equal(parseControlMessage(j({ type: "chat", text })), null);
});
check("chat of exactly the limit is accepted", () => {
  const text = "x".repeat(MAX_CHAT_CHARS);
  assert.notEqual(parseControlMessage(j({ type: "chat", text })), null);
});
check("non-JSON text, empty text and non-strings are rejected", () => {
  assert.equal(parseControlMessage("hello there"), null);
  assert.equal(parseControlMessage(""), null);
  assert.equal(parseControlMessage(undefined), null);
  assert.equal(parseControlMessage(j([1, 2])), null);
  assert.equal(parseControlMessage(j("x")), null);
});
check("unknown message types are rejected", () => {
  assert.equal(parseControlMessage(j({ type: "format-disk" })), null);
});
check("chat without text is rejected", () => {
  assert.equal(parseControlMessage(j({ type: "chat" })), null);
  assert.equal(parseControlMessage(j({ type: "chat", text: 5 })), null);
});
check("ping, hello and close messages parse", () => {
  assert.deepEqual(parseControlMessage(j({ type: "ping" })), { type: "ping" });
  assert.deepEqual(parseControlMessage(j({ type: "hello", v: 2 })), {
    type: "hello",
    v: 2,
  });
  assert.equal(parseControlMessage(j({ type: "hello", v: "2" })), null);
  assert.deepEqual(parseControlMessage(j({ type: "close-request" })), {
    type: "close-request",
  });
});
check("verify-failed parses, and the protocol version is 3", () => {
  assert.deepEqual(parseControlMessage(j({ type: "verify-failed" })), {
    type: "verify-failed",
  });
  assert.equal(PROTOCOL_VERSION, 3);
});
check("extra fields are dropped", () => {
  const m = parseControlMessage(j({ type: "ping", evil: "x", __proto__: {} }));
  assert.deepEqual(m, { type: "ping" });
});
const goodOffer = {
  type: "offer",
  id: "abc123",
  files: [
    { name: "a.jpg", size: 10, mime: "image/jpeg" },
    { name: "b.pdf", size: 0, mime: "application/pdf" },
  ],
};
check("valid offer parses", () => {
  assert.deepEqual(parseControlMessage(j(goodOffer)), goodOffer);
});
check("offer with bad id, no files, or too many files is rejected", () => {
  assert.equal(parseControlMessage(j({ ...goodOffer, id: "bad id!" })), null);
  assert.equal(parseControlMessage(j({ ...goodOffer, id: "" })), null);
  assert.equal(parseControlMessage(j({ ...goodOffer, files: [] })), null);
  const many = Array.from({ length: MAX_FILES_PER_OFFER + 1 }, () => ({
    name: "x",
    size: 1,
    mime: "a/b",
  }));
  assert.equal(parseControlMessage(j({ ...goodOffer, files: many })), null);
});
check("offer with bad sizes or names is rejected", () => {
  const bad = (f) => parseControlMessage(j({ ...goodOffer, files: [f] }));
  assert.equal(bad({ name: "a", size: -1, mime: "x/y" }), null);
  assert.equal(bad({ name: "a", size: 1.5, mime: "x/y" }), null);
  assert.equal(bad({ name: "a", size: "9", mime: "x/y" }), null);
  assert.equal(bad({ name: "", size: 1, mime: "x/y" }), null);
  assert.equal(bad({ name: "n".repeat(1001), size: 1, mime: "x/y" }), null);
  assert.equal(bad({ name: "a", size: Number.MAX_SAFE_INTEGER + 2, mime: "x/y" }), null);
});
check("a missing mime falls back to a safe default", () => {
  const m = parseControlMessage(
    j({ ...goodOffer, files: [{ name: "a", size: 1 }] }),
  );
  assert.equal(m.files[0].mime, "application/octet-stream");
});
check("file-meta and file-end validate their fields", () => {
  const meta = { type: "file-meta", id: "o1", fileIndex: 0, name: "a", size: 3, mime: "x/y" };
  assert.deepEqual(parseControlMessage(j(meta)), meta);
  assert.equal(parseControlMessage(j({ ...meta, fileIndex: -1 })), null);
  assert.equal(parseControlMessage(j({ ...meta, fileIndex: 1000 })), null);
  assert.equal(parseControlMessage(j({ ...meta, size: -5 })), null);
  assert.deepEqual(parseControlMessage(j({ type: "file-end", id: "o1", fileIndex: 2 })), {
    type: "file-end",
    id: "o1",
    fileIndex: 2,
  });
  assert.equal(parseControlMessage(j({ type: "file-end", id: "o1" })), null);
});

console.log("createReceiveGuard");
const files = [
  { name: "a.jpg", size: 10, mime: "image/jpeg" },
  { name: "b.txt", size: 5, mime: "text/plain" },
];
const meta = (i, over = {}) => ({
  id: "o1",
  fileIndex: i,
  name: files[i].name,
  size: files[i].size,
  ...over,
});
check("nothing is accepted before the user accepts an offer", () => {
  const g = createReceiveGuard();
  assert.equal(g.onFileMeta(meta(0)).ok, false);
  assert.equal(g.onChunk(1).ok, false);
  assert.equal(g.onFileEnd({ id: "o1", fileIndex: 0 }).ok, false);
});
check("a full two-file transfer is accepted in order", () => {
  const g = createReceiveGuard();
  g.accept("o1", files);
  assert.equal(g.onFileMeta(meta(0)).ok, true);
  assert.equal(g.onChunk(6).ok, true);
  assert.equal(g.onChunk(4).ok, true);
  assert.deepEqual(g.onFileEnd({ id: "o1", fileIndex: 0 }), { ok: true, finished: false });
  assert.equal(g.onFileMeta(meta(1)).ok, true);
  assert.equal(g.onChunk(5).ok, true);
  assert.deepEqual(g.onFileEnd({ id: "o1", fileIndex: 1 }), { ok: true, finished: true });
  assert.equal(g.hasOffer(), false, "offer should be consumed when finished");
});
check("file-meta for another offer, wrong index, or wrong name/size is refused", () => {
  const g = createReceiveGuard();
  g.accept("o1", files);
  assert.equal(g.onFileMeta(meta(0, { id: "other" })).ok, false);
  assert.equal(g.onFileMeta(meta(1)).ok, false, "skipping ahead");
  assert.equal(g.onFileMeta(meta(0, { name: "evil.exe" })).ok, false);
  assert.equal(g.onFileMeta(meta(0, { size: 999 })).ok, false);
  assert.equal(g.onFileMeta(meta(0)).ok, true, "the real one still works");
});
check("a second file-meta before the first file ends is refused", () => {
  const g = createReceiveGuard();
  g.accept("o1", files);
  g.onFileMeta(meta(0));
  assert.equal(g.onFileMeta(meta(1)).ok, false);
});
check("oversized chunks are refused", () => {
  const g = createReceiveGuard();
  g.accept("o1", [{ name: "big", size: MAX_CHUNK_BYTES * 3, mime: "a/b" }]);
  g.onFileMeta({ id: "o1", fileIndex: 0, name: "big", size: MAX_CHUNK_BYTES * 3 });
  assert.equal(g.onChunk(MAX_CHUNK_BYTES + 1).ok, false);
  assert.equal(g.onChunk(MAX_CHUNK_BYTES).ok, true);
});
check("sending more bytes than declared is refused", () => {
  const g = createReceiveGuard();
  g.accept("o1", files);
  g.onFileMeta(meta(0));
  assert.equal(g.onChunk(10).ok, true);
  assert.equal(g.onChunk(1).ok, false);
});
check("ending a file early is refused as incomplete", () => {
  const g = createReceiveGuard();
  g.accept("o1", files);
  g.onFileMeta(meta(0));
  g.onChunk(4);
  const r = g.onFileEnd({ id: "o1", fileIndex: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "incomplete");
});
check("file-end with the wrong index or offer is refused", () => {
  const g = createReceiveGuard();
  g.accept("o1", files);
  g.onFileMeta(meta(0));
  g.onChunk(10);
  assert.equal(g.onFileEnd({ id: "o1", fileIndex: 1 }).ok, false);
  assert.equal(g.onFileEnd({ id: "zzz", fileIndex: 0 }).ok, false);
  assert.equal(g.onFileEnd({ id: "o1", fileIndex: 0 }).ok, true);
});
check("reset forgets the offer", () => {
  const g = createReceiveGuard();
  g.accept("o1", files);
  g.reset();
  assert.equal(g.hasOffer(), false);
  assert.equal(g.onFileMeta(meta(0)).ok, false);
});
check("empty files (size 0) can be received", () => {
  const g = createReceiveGuard();
  g.accept("o9", [{ name: "empty.txt", size: 0, mime: "text/plain" }]);
  assert.equal(
    g.onFileMeta({ id: "o9", fileIndex: 0, name: "empty.txt", size: 0 }).ok,
    true,
  );
  assert.deepEqual(g.onFileEnd({ id: "o9", fileIndex: 0 }), { ok: true, finished: true });
});

console.log(`\nAll ${passed} protocol checks passed.`);
