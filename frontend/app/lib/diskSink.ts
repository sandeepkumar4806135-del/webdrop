// Saves received files straight to a folder on the user's computer instead of
// holding the whole file in memory. This is what makes multi-gigabyte
// transfers possible. It uses the browser's File System Access API, which
// exists in Chrome and Edge on desktop. Other browsers keep using the
// in-memory path.
//
// No imports, so it can be tested with plain Node (scripts/test-disksink.mjs).

// The few parts of the browser API we use (described here so the file has no
// dependency on browser type definitions, and so tests can fake them).
export type DiskWritable = {
  write(data: ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
};
export type DiskFileHandle = { createWritable(): Promise<DiskWritable> };
export type DiskFolder = {
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<DiskFileHandle>;
  removeEntry(name: string): Promise<void>;
};

type PickerWindow = {
  showDirectoryPicker?: (options?: { mode?: string }) => Promise<DiskFolder>;
};

// True when this browser can let the user choose a save folder.
export function supportsFolderSave(): boolean {
  return (
    typeof (globalThis as unknown as PickerWindow).showDirectoryPicker ===
    "function"
  );
}

// Opens the browser's "choose a folder" window. MUST be called straight from a
// click (browsers refuse otherwise). Returns null if the person cancels or the
// browser doesn't support it.
export async function pickSaveFolder(): Promise<DiskFolder | null> {
  const w = globalThis as unknown as PickerWindow;
  if (typeof w.showDirectoryPicker !== "function") return null;
  try {
    return await w.showDirectoryPicker({ mode: "readwrite" });
  } catch {
    return null;
  }
}

// "photo.jpg" -> "photo.jpg", or "photo (1).jpg" if that already exists in the
// folder, then "photo (2).jpg", and so on. Never overwrites an existing file.
export async function uniqueFileName(
  folder: DiskFolder,
  name: string,
): Promise<string> {
  const exists = async (n: string): Promise<boolean> => {
    try {
      await folder.getFileHandle(n);
      return true;
    } catch {
      return false;
    }
  };
  if (!(await exists(name))) return name;
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 1; i <= 999; i++) {
    const candidate = `${base} (${i})${ext}`;
    if (!(await exists(candidate))) return candidate;
  }
  return `${base} (${Date.now()})${ext}`;
}

export type FileSink = {
  // The name the file really got (may differ if the name was taken).
  name: string;
  // Queues one chunk. Chunks are written strictly in the order given. The
  // returned promise resolves once THIS chunk has been handled (check
  // failed() afterwards).
  write(chunk: ArrayBuffer): Promise<void>;
  // True if any write failed (disk full, permission removed, ...).
  failed(): boolean;
  // Waits for every queued chunk, then finishes the file. Throws if a write
  // failed (the partial file is removed first).
  close(): Promise<void>;
  // Throws the partial file away.
  abort(): Promise<void>;
};

export async function createFileSink(
  folder: DiskFolder,
  desiredName: string,
): Promise<FileSink> {
  const name = await uniqueFileName(folder, desiredName);
  const handle = await folder.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();

  let chain: Promise<void> = Promise.resolve();
  let error: unknown = null;
  let finished = false;

  const discardPartialFile = async () => {
    try {
      await writable.abort();
    } catch {
      // already closed or aborted
    }
    try {
      await folder.removeEntry(name);
    } catch {
      // already gone
    }
  };

  return {
    name,
    write(chunk) {
      if (finished) return Promise.resolve();
      // Each write waits for the one before it, so chunks never reorder.
      chain = chain.then(async () => {
        if (error !== null) return;
        try {
          await writable.write(chunk);
        } catch (e) {
          error = e;
        }
      });
      return chain;
    },
    failed: () => error !== null,
    async close() {
      finished = true;
      await chain;
      if (error !== null) {
        await discardPartialFile();
        throw error;
      }
      await writable.close();
    },
    async abort() {
      finished = true;
      await chain;
      await discardPartialFile();
    },
  };
}

// ---------------------------------------------------------------------------
// Folder receiver: one of these exists while an accepted offer is being saved
// to a folder. The screen code only calls four simple methods (startFile,
// write, endFile, abort); the ordering and failure handling lives here, where
// it is tested.
// ---------------------------------------------------------------------------
export type FolderReceiver = {
  // A new file starts arriving.
  startFile(name: string): void;
  // One chunk of the current file (call in the order they arrive).
  write(chunk: ArrayBuffer): void;
  // The current file is complete. Resolves with the name it was saved under,
  // or null if saving failed (onFail has been called).
  endFile(): Promise<string | null>;
  // Stop and delete the half-written file. Does NOT call onFail.
  abort(): void;
};

// onFail is called at most once, when the folder can't be written to
// (disk full, folder removed, permission lost...).
export function createFolderReceiver(
  folder: DiskFolder,
  onFail: () => void,
): FolderReceiver {
  let current: Promise<FileSink | null> | null = null;
  let orderTail: Promise<void> = Promise.resolve();
  let failReported = false;
  const reportFail = () => {
    if (failReported) return;
    failReported = true;
    onFail();
  };

  return {
    startFile(name) {
      const p: Promise<FileSink | null> = createFileSink(folder, name).catch(
        () => null,
      );
      current = p;
      void p.then((sink) => {
        if (!sink && current === p) reportFail();
      });
    },
    write(chunk) {
      const p = current;
      if (!p) return;
      void p.then((sink) => {
        if (!sink) return;
        // Check right after THIS chunk is handled, so a full disk is noticed
        // immediately, not one chunk later.
        void sink.write(chunk).then(() => {
          if (sink.failed() && current === p) reportFail();
        });
      });
    },
    endFile() {
      const p = current;
      current = null;
      const work = (async (): Promise<string | null> => {
        if (!p) return null;
        const sink = await p;
        if (!sink) {
          // The file could not even be created. Report it (once) so the
          // person is told, instead of the file silently going missing.
          reportFail();
          return null;
        }
        try {
          await sink.close();
          return sink.name;
        } catch {
          reportFail();
          return null;
        }
      })();
      // Files finish on disk independently, but are REPORTED in the order
      // they were sent, so the list on screen never shows file 2 before file 1.
      const ordered = orderTail.then(() => work);
      orderTail = ordered.then(
        () => undefined,
        () => undefined,
      );
      return ordered;
    },
    abort() {
      const p = current;
      current = null;
      failReported = true; // an abort we asked for is not a failure to report
      if (p) void p.then((sink) => (sink ? sink.abort() : undefined));
    },
  };
}
