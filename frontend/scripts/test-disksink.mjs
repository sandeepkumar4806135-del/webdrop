// Run with: node scripts/test-disksink.mjs
// Checks the "save straight to a folder" helper using a pretend folder.
import assert from "node:assert/strict";
import {
  supportsFolderSave,
  pickSaveFolder,
  uniqueFileName,
  createFileSink,
  createFolderReceiver,
} from "../app/lib/diskSink.ts";

let passed = 0;
async function check(label, fn) {
  await fn();
  passed += 1;
  console.log("  ok  " + label);
}

// A pretend folder that behaves like the real one: files only appear with their
// final content when the writer is closed, and aborting discards everything.
function fakeFolder({ failOnWrite = 0, delays = false, failCreate = false } = {}) {
  const files = new Map();
  return {
    files,
    async getFileHandle(name, opts) {
      if (!files.has(name)) {
        if (!opts?.create) throw new Error("NotFoundError");
        if (failCreate) throw new Error("not allowed");
        files.set(name, Buffer.alloc(0));
      }
      return {
        async createWritable() {
          const parts = [];
          let writes = 0;
          let done = false;
          return {
            async write(data) {
              writes += 1;
              if (failOnWrite && writes === failOnWrite) throw new Error("disk full");
              if (delays) await new Promise((r) => setTimeout(r, Math.random() * 15));
              parts.push(Buffer.from(data));
            },
            async close() {
              if (done) throw new Error("already closed");
              done = true;
              files.set(name, Buffer.concat(parts));
            },
            async abort() {
              done = true;
            },
          };
        },
      };
    },
    async removeEntry(name) {
      files.delete(name);
    },
  };
}
const buf = (...bytes) => new Uint8Array(bytes).buffer;

console.log("uniqueFileName");
await check("a free name is kept as it is", async () => {
  assert.equal(await uniqueFileName(fakeFolder(), "a.txt"), "a.txt");
});
await check("a taken name gets (1), then (2), and keeps its extension", async () => {
  const f = fakeFolder();
  await f.getFileHandle("a.txt", { create: true });
  assert.equal(await uniqueFileName(f, "a.txt"), "a (1).txt");
  await f.getFileHandle("a (1).txt", { create: true });
  assert.equal(await uniqueFileName(f, "a.txt"), "a (2).txt");
});
await check("names without an extension are handled", async () => {
  const f = fakeFolder();
  await f.getFileHandle("readme", { create: true });
  await f.getFileHandle(".env", { create: true });
  assert.equal(await uniqueFileName(f, "readme"), "readme (1)");
  assert.equal(await uniqueFileName(f, ".env"), ".env (1)");
});

console.log("createFileSink");
await check("chunks are saved complete and in order, even when writes are slow and uneven", async () => {
  const f = fakeFolder({ delays: true });
  const sink = await createFileSink(f, "big.bin");
  const expected = [];
  for (let i = 0; i < 40; i++) {
    sink.write(buf(i, i + 1, i + 2));
    expected.push(Buffer.from([i, i + 1, i + 2]));
  }
  await sink.close();
  assert.deepEqual(f.files.get("big.bin"), Buffer.concat(expected));
});
await check("close waits for everything that was queued", async () => {
  const f = fakeFolder({ delays: true });
  const sink = await createFileSink(f, "x.bin");
  for (let i = 0; i < 10; i++) sink.write(buf(7));
  await sink.close();
  assert.equal(f.files.get("x.bin").length, 10);
});
await check("an existing file is never overwritten", async () => {
  const f = fakeFolder();
  f.files.set("doc.pdf", Buffer.from("ORIGINAL"));
  const sink = await createFileSink(f, "doc.pdf");
  assert.equal(sink.name, "doc (1).pdf");
  sink.write(buf(1, 2));
  await sink.close();
  assert.equal(f.files.get("doc.pdf").toString(), "ORIGINAL");
  assert.deepEqual(f.files.get("doc (1).pdf"), Buffer.from([1, 2]));
});
await check("abort removes the half-written file", async () => {
  const f = fakeFolder();
  const sink = await createFileSink(f, "half.bin");
  sink.write(buf(1));
  sink.write(buf(2));
  await sink.abort();
  assert.equal(f.files.has("half.bin"), false);
});
await check("a failed write (disk full) makes close() fail and removes the partial file", async () => {
  const f = fakeFolder({ failOnWrite: 2 });
  const sink = await createFileSink(f, "full.bin");
  sink.write(buf(1));
  sink.write(buf(2)); // this one fails
  sink.write(buf(3)); // ignored after a failure
  await assert.rejects(() => sink.close(), /disk full/);
  assert.equal(sink.failed(), true);
  assert.equal(f.files.has("full.bin"), false);
});
await check("writes after close are ignored", async () => {
  const f = fakeFolder();
  const sink = await createFileSink(f, "late.bin");
  sink.write(buf(1));
  await sink.close();
  sink.write(buf(9));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(f.files.get("late.bin"), Buffer.from([1]));
});
await check("an empty file (no chunks) can be saved", async () => {
  const f = fakeFolder();
  const sink = await createFileSink(f, "empty.txt");
  await sink.close();
  assert.equal(f.files.get("empty.txt").length, 0);
});

console.log("browser support helpers");
await check("without the browser feature: not supported, and picking returns null", async () => {
  assert.equal(supportsFolderSave(), false);
  assert.equal(await pickSaveFolder(), null);
});
await check("with the browser feature: supported, and the chosen folder is returned", async () => {
  const folder = fakeFolder();
  globalThis.showDirectoryPicker = async () => folder;
  assert.equal(supportsFolderSave(), true);
  assert.equal(await pickSaveFolder(), folder);
  delete globalThis.showDirectoryPicker;
});
await check("cancelling the folder window returns null instead of crashing", async () => {
  globalThis.showDirectoryPicker = async () => {
    throw new Error("AbortError");
  };
  assert.equal(await pickSaveFolder(), null);
  delete globalThis.showDirectoryPicker;
});

console.log("createFolderReceiver (what the screen code uses)");
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
await check("two files arriving back to back are both saved correctly", async () => {
  const f = fakeFolder({ delays: true });
  let failed = 0;
  const rx = createFolderReceiver(f, () => failed++);
  rx.startFile("a.txt");
  rx.write(buf(1, 2));
  rx.write(buf(3));
  const p1 = rx.endFile(); // not awaited: the next file starts immediately
  rx.startFile("b.txt");
  rx.write(buf(9));
  const p2 = rx.endFile();
  assert.equal(await p1, "a.txt");
  assert.equal(await p2, "b.txt");
  assert.deepEqual(f.files.get("a.txt"), Buffer.from([1, 2, 3]));
  assert.deepEqual(f.files.get("b.txt"), Buffer.from([9]));
  assert.equal(failed, 0);
});
await check("a taken name is saved under a new name and reported", async () => {
  const f = fakeFolder();
  f.files.set("a.txt", Buffer.from("OLD"));
  const rx = createFolderReceiver(f, () => {});
  rx.startFile("a.txt");
  rx.write(buf(5));
  assert.equal(await rx.endFile(), "a (1).txt");
  assert.equal(f.files.get("a.txt").toString(), "OLD");
});
await check("a failing disk reports the failure ONCE, removes the partial file, and endFile gives null", async () => {
  const f = fakeFolder({ failOnWrite: 2 });
  let failed = 0;
  const rx = createFolderReceiver(f, () => failed++);
  rx.startFile("big.bin");
  for (let i = 0; i < 20; i++) rx.write(buf(i));
  const saved = await rx.endFile();
  await tick();
  assert.equal(saved, null);
  assert.equal(failed, 1);
  assert.equal(f.files.has("big.bin"), false);
});
await check("a folder that refuses new files reports the failure once", async () => {
  const f = fakeFolder({ failCreate: true });
  let failed = 0;
  const rx = createFolderReceiver(f, () => failed++);
  rx.startFile("x.bin");
  rx.write(buf(1));
  rx.write(buf(2));
  assert.equal(await rx.endFile(), null);
  await tick();
  assert.equal(failed, 1);
});
await check("abort deletes the half-written file and does not count as a failure", async () => {
  const f = fakeFolder();
  let failed = 0;
  const rx = createFolderReceiver(f, () => failed++);
  rx.startFile("half.bin");
  rx.write(buf(1));
  rx.write(buf(2));
  rx.abort();
  rx.write(buf(3)); // late chunk after the abort
  await tick();
  assert.equal(f.files.has("half.bin"), false);
  assert.equal(failed, 0);
});
await check("chunks with no file started, and a second endFile, are harmless", async () => {
  const f = fakeFolder();
  const rx = createFolderReceiver(f, () => {});
  rx.write(buf(1));
  assert.equal(await rx.endFile(), null);
  rx.startFile("ok.bin");
  rx.write(buf(4));
  assert.equal(await rx.endFile(), "ok.bin");
  assert.equal(await rx.endFile(), null);
});

console.log(`\nAll ${passed} disk-saving checks passed.`);
