// Run with: node scripts/test-receive-flow.mjs
// Plays a whole transfer through the SAME pieces the screen code uses: the
// receive guard (which checks every message) and the folder receiver (which
// saves to disk), wired together the way WebDropTool.tsx wires them.
import assert from "node:assert/strict";
import { createReceiveGuard } from "../app/lib/protocol.ts";
import { createFolderReceiver } from "../app/lib/diskSink.ts";

let passed = 0;
async function check(label, fn) {
  await fn();
  passed += 1;
  console.log("  ok  " + label);
}
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const buf = (...bytes) => new Uint8Array(bytes).buffer;

function fakeFolder({ failOnWrite = 0 } = {}) {
  const files = new Map();
  return {
    files,
    async getFileHandle(name, opts) {
      if (!files.has(name)) {
        if (!opts?.create) throw new Error("NotFoundError");
        files.set(name, Buffer.alloc(0));
      }
      return {
        async createWritable() {
          const parts = [];
          let writes = 0;
          return {
            async write(d) {
              writes += 1;
              if (failOnWrite && writes === failOnWrite) throw new Error("disk full");
              await new Promise((r) => setTimeout(r, Math.random() * 5));
              parts.push(Buffer.from(d));
            },
            async close() { files.set(name, Buffer.concat(parts)); },
            async abort() {},
          };
        },
      };
    },
    async removeEntry(name) { files.delete(name); },
  };
}

// The receiving side, wired like the screen code.
function makeReceiver(folder) {
  const guard = createReceiveGuard();
  const log = { saved: [], aborts: [] };
  let rx = null;
  const abortIncoming = (reason) => {
    log.aborts.push(reason);
    guard.reset();
    rx?.abort();
    rx = null;
  };
  return {
    log,
    guard,
    accept(id, files) {
      rx = createFolderReceiver(folder, () => abortIncoming("save-failed"));
      guard.accept(id, files);
    },
    meta(m) {
      const r = guard.onFileMeta(m);
      if (!r.ok) return abortIncoming(r.reason);
      rx?.startFile(m.name);
    },
    chunk(c) {
      const r = guard.onChunk(c.byteLength);
      if (!r.ok) return abortIncoming(r.reason);
      rx?.write(c);
    },
    end(m) {
      const r = guard.onFileEnd(m);
      if (!r.ok) return abortIncoming(r.reason);
      const current = rx;
      if (r.finished) rx = null;
      void current.endFile().then((n) => { if (n !== null) log.saved.push(n); });
    },
    hasReceiver: () => rx !== null,
  };
}

const offer = [
  { name: "a.bin", size: 6, mime: "x/y" },
  { name: "b.bin", size: 3, mime: "x/y" },
];

console.log("receiving to a folder, wired like the screen code");
await check("a two-file transfer ends up complete on disk, and the receiver is released", async () => {
  const f = fakeFolder();
  const r = makeReceiver(f);
  r.accept("o1", offer);
  r.meta({ id: "o1", fileIndex: 0, name: "a.bin", size: 6 });
  r.chunk(buf(1, 2, 3));
  r.chunk(buf(4, 5, 6));
  r.end({ id: "o1", fileIndex: 0 });
  r.meta({ id: "o1", fileIndex: 1, name: "b.bin", size: 3 });
  r.chunk(buf(7, 8, 9));
  r.end({ id: "o1", fileIndex: 1 });
  await tick(80);
  assert.deepEqual(r.log.saved, ["a.bin", "b.bin"]);
  assert.deepEqual(f.files.get("a.bin"), Buffer.from([1, 2, 3, 4, 5, 6]));
  assert.deepEqual(f.files.get("b.bin"), Buffer.from([7, 8, 9]));
  assert.equal(r.log.aborts.length, 0);
  assert.equal(r.hasReceiver(), false);
});
await check("a file that was not part of the accepted offer is refused and nothing is written", async () => {
  const f = fakeFolder();
  const r = makeReceiver(f);
  r.accept("o1", offer);
  r.meta({ id: "o1", fileIndex: 0, name: "evil.exe", size: 6 });
  await tick();
  assert.deepEqual(r.log.aborts, ["meta-mismatch"]);
  assert.equal(f.files.size, 0);
});
await check("a transfer cut short is refused and the partial file is deleted", async () => {
  const f = fakeFolder();
  const r = makeReceiver(f);
  r.accept("o1", offer);
  r.meta({ id: "o1", fileIndex: 0, name: "a.bin", size: 6 });
  r.chunk(buf(1, 2, 3));
  r.end({ id: "o1", fileIndex: 0 }); // only 3 of 6 bytes arrived
  await tick();
  assert.deepEqual(r.log.aborts, ["incomplete"]);
  assert.equal(f.files.has("a.bin"), false);
  assert.deepEqual(r.log.saved, []);
});
await check("a full disk stops the transfer once, deletes the partial file, and saves nothing", async () => {
  const f = fakeFolder({ failOnWrite: 2 });
  const r = makeReceiver(f);
  r.accept("o1", [{ name: "big.bin", size: 4, mime: "x/y" }]);
  r.meta({ id: "o1", fileIndex: 0, name: "big.bin", size: 4 });
  r.chunk(buf(1));
  r.chunk(buf(2)); // this write fails
  await tick(80);
  assert.deepEqual(r.log.aborts, ["save-failed"]);
  assert.equal(f.files.has("big.bin"), false);
  assert.deepEqual(r.log.saved, []);
});

console.log(`\nAll ${passed} receive-flow checks passed.`);
