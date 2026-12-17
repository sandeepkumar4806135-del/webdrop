// WebDrop peer-to-peer message protocol (version 3).
//
// Everything the two devices say to each other over the WebRTC data channel
// is validated here BEFORE the app acts on it. The other device is never
// trusted: unknown or malformed messages are ignored, and the receive guard
// refuses any file data that was not part of an offer the user accepted.
//
// No imports, so this file can be tested with plain Node
// (see scripts/test-protocol.mjs).

export const PROTOCOL_VERSION = 3;
export const MAX_CHAT_CHARS = 4000;
export const MAX_FILES_PER_OFFER = 100;
export const MAX_CHUNK_BYTES = 1024 * 1024; // 1 MiB
export const MAX_NAME_CHARS = 1000;
export const OFFER_TIMEOUT_MS = 60_000;

const MAX_RAW_MESSAGE_CHARS = 300_000;
const DEFAULT_MIME = "application/octet-stream";

export type OfferFile = { name: string; size: number; mime: string };

export type ControlMessage =
  | { type: "ping" }
  | { type: "hello"; v: number }
  | { type: "chat"; text: string }
  | { type: "offer"; id: string; files: OfferFile[] }
  | { type: "offer-accept"; id: string }
  | { type: "offer-decline"; id: string }
  | { type: "offer-cancel"; id: string }
  | { type: "abort"; id: string; reason: string }
  | {
      type: "file-meta";
      id: string;
      fileIndex: number;
      name: string;
      size: number;
      mime: string;
    }
  | { type: "file-end"; id: string; fileIndex: number }
  // Sent when a person reports that the verification codes did not match.
  | { type: "verify-failed" }
  | { type: "close-request" }
  | { type: "close-accept" }
  | { type: "close-decline" };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function isSafeId(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);
}

export function isSafeSize(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function isFileIndex(v: unknown): v is number {
  return (
    typeof v === "number" &&
    Number.isInteger(v) &&
    v >= 0 &&
    v < MAX_FILES_PER_OFFER
  );
}

function isName(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= MAX_NAME_CHARS;
}

function cleanMime(v: unknown): string {
  return typeof v === "string" && v.length > 0 && v.length <= 255
    ? v
    : DEFAULT_MIME;
}

function parseOfferFiles(v: unknown): OfferFile[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_FILES_PER_OFFER) {
    return null;
  }
  const files: OfferFile[] = [];
  let total = 0;
  for (const item of v) {
    if (!isObject(item) || !isName(item.name) || !isSafeSize(item.size)) {
      return null;
    }
    total += item.size;
    if (!Number.isSafeInteger(total)) return null;
    files.push({ name: item.name, size: item.size, mime: cleanMime(item.mime) });
  }
  return files;
}

// Turns one raw text message from the other device into a validated, freshly
// built message object, or null if it is malformed. Extra fields are dropped.
export function parseControlMessage(raw: unknown): ControlMessage | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (raw.length > MAX_RAW_MESSAGE_CHARS) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(v) || typeof v.type !== "string") return null;

  switch (v.type) {
    case "ping":
      return { type: "ping" };
    case "hello":
      return typeof v.v === "number" && Number.isFinite(v.v)
        ? { type: "hello", v: v.v }
        : null;
    case "chat":
      return typeof v.text === "string" &&
        v.text.length > 0 &&
        v.text.length <= MAX_CHAT_CHARS
        ? { type: "chat", text: v.text }
        : null;
    case "offer": {
      if (!isSafeId(v.id)) return null;
      const files = parseOfferFiles(v.files);
      return files ? { type: "offer", id: v.id, files } : null;
    }
    case "offer-accept":
    case "offer-decline":
    case "offer-cancel":
      return isSafeId(v.id) ? { type: v.type, id: v.id } : null;
    case "abort":
      return isSafeId(v.id)
        ? {
            type: "abort",
            id: v.id,
            reason:
              typeof v.reason === "string" ? v.reason.slice(0, 100) : "unknown",
          }
        : null;
    case "file-meta":
      return isSafeId(v.id) &&
        isFileIndex(v.fileIndex) &&
        isName(v.name) &&
        isSafeSize(v.size)
        ? {
            type: "file-meta",
            id: v.id,
            fileIndex: v.fileIndex,
            name: v.name,
            size: v.size,
            mime: cleanMime(v.mime),
          }
        : null;
    case "file-end":
      return isSafeId(v.id) && isFileIndex(v.fileIndex)
        ? { type: "file-end", id: v.id, fileIndex: v.fileIndex }
        : null;
    case "verify-failed":
    case "close-request":
    case "close-accept":
    case "close-decline":
      return { type: v.type };
    default:
      return null;
  }
}

export type GuardResult =
  | { ok: true; finished?: boolean }
  | { ok: false; reason: string };

const fail = (reason: string): GuardResult => ({ ok: false, reason });

// The receiving side's gatekeeper. It only lets file data through for an offer
// the user explicitly accepted, in the exact order and with the exact names
// and sizes that were offered, and it counts every byte.
export function createReceiveGuard() {
  let offerId: string | null = null;
  let expected: OfferFile[] = [];
  let nextIndex = 0;
  let current: { index: number; size: number; bytes: number } | null = null;

  const reset = () => {
    offerId = null;
    expected = [];
    nextIndex = 0;
    current = null;
  };

  return {
    reset,
    hasOffer: () => offerId !== null,
    offerId: () => offerId,
    accept(id: string, files: OfferFile[]) {
      offerId = id;
      expected = files;
      nextIndex = 0;
      current = null;
    },
    onFileMeta(m: {
      id: string;
      fileIndex: number;
      name: string;
      size: number;
    }): GuardResult {
      if (offerId === null) return fail("no-accepted-offer");
      if (m.id !== offerId) return fail("wrong-offer");
      if (current !== null) return fail("previous-file-unfinished");
      if (m.fileIndex !== nextIndex) return fail("wrong-index");
      const exp = expected[m.fileIndex];
      if (!exp) return fail("unknown-file");
      if (exp.name !== m.name || exp.size !== m.size) {
        return fail("meta-mismatch");
      }
      current = { index: m.fileIndex, size: m.size, bytes: 0 };
      return { ok: true };
    },
    onChunk(byteLength: number): GuardResult {
      if (current === null) return fail("unexpected-data");
      if (byteLength > MAX_CHUNK_BYTES) return fail("chunk-too-large");
      if (current.bytes + byteLength > current.size) {
        return fail("too-much-data");
      }
      current.bytes += byteLength;
      return { ok: true };
    },
    onFileEnd(m: { id: string; fileIndex: number }): GuardResult {
      if (offerId === null || current === null) return fail("unexpected-end");
      if (m.id !== offerId) return fail("wrong-offer");
      if (m.fileIndex !== current.index) return fail("wrong-index");
      if (current.bytes !== current.size) return fail("incomplete");
      nextIndex = current.index + 1;
      current = null;
      const finished = nextIndex >= expected.length;
      if (finished) reset();
      return { ok: true, finished };
    },
  };
}
