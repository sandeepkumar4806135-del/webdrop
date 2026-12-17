// Pure helpers that make peer-supplied file names safe to show, store and
// download. No imports, so they can be unit-tested with plain Node
// (see scripts/test-safety.mjs).

export type FileRiskLevel = "none" | "warn" | "danger";
export type FileRisk = { level: FileRiskLevel; reasons: string[] };

const MAX_NAME_LENGTH = 120;

// Characters that can hide or disguise a file name: control characters,
// bidirectional overrides (the classic "invoice-exe.pdf" reversal trick) and
// zero-width characters.
function isHiddenCodePoint(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069) ||
    cp === 0x200e ||
    cp === 0x200f ||
    cp === 0x061c ||
    (cp >= 0x200b && cp <= 0x200d) ||
    cp === 0x2060 ||
    cp === 0xfeff
  );
}

function hasHiddenChars(s: string): boolean {
  for (const ch of s) {
    if (isHiddenCodePoint(ch.codePointAt(0) ?? 0)) return true;
  }
  return false;
}

function stripHiddenChars(s: string): string {
  let out = "";
  for (const ch of s) {
    if (!isHiddenCodePoint(ch.codePointAt(0) ?? 0)) out += ch;
  }
  return out;
}

const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function sanitizeFileName(name: string): string {
  let n = typeof name === "string" ? name : "";
  n = n.normalize("NFC");
  n = stripHiddenChars(n);
  // Path separators and characters Windows does not allow in file names.
  n = n.replace(/[\\/:*?"<>|]/g, "_");
  n = n.replace(/\s+/g, " ").trim();
  n = n.replace(/^[. ]+/, "").replace(/[. ]+$/, "");

  // "con.txt", "NUL.png" ... are reserved device names on Windows.
  const firstDot = n.indexOf(".");
  const stem = firstDot === -1 ? n : n.slice(0, firstDot);
  if (stem.length > 0 && RESERVED_WINDOWS_NAME.test(stem.trim())) {
    n = "_" + n;
  }

  // Truncate by code points (never splitting an emoji), keeping the extension.
  const chars = Array.from(n);
  if (chars.length > MAX_NAME_LENGTH) {
    const lastDot = n.lastIndexOf(".");
    const ext =
      lastDot > 0 && Array.from(n.slice(lastDot)).length <= 20
        ? n.slice(lastDot)
        : "";
    const extLen = Array.from(ext).length;
    const base = chars
      .slice(0, MAX_NAME_LENGTH - extLen)
      .join("")
      .replace(/[. ]+$/, "");
    n = (base.length > 0 ? base : "file") + ext;
  }

  return n.length > 0 ? n : "file";
}

const EXECUTABLE_EXTENSIONS = new Set([
  "exe", "msi", "bat", "cmd", "com", "scr", "pif", "lnk", "js", "jse", "vbs",
  "vbe", "wsf", "ps1", "hta", "jar", "apk", "dmg", "pkg", "sh", "reg", "dll",
  "appimage",
]);

// Extensions people expect to be harmless. "report.pdf.exe" abuses this.
const DISGUISE_EXTENSIONS = new Set([
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "rtf", "csv",
  "odt", "ods", "jpg", "jpeg", "png", "gif", "bmp", "webp", "heic", "mp3",
  "wav", "mp4", "mov", "avi", "mkv", "zip", "rar", "7z",
]);

export function fileRisk(originalName: string, safeName: string): FileRisk {
  const reasons: string[] = [];
  let level: FileRiskLevel = "none";

  if (hasHiddenChars(originalName)) {
    level = "danger";
    reasons.push(
      "The file name contained hidden characters that can disguise the real file type.",
    );
  }

  const segments = safeName
    .toLowerCase()
    .split(".")
    .map((s) => s.trim());
  const last = segments.length > 1 ? segments[segments.length - 1] : "";
  const beforeLast = segments.length > 2 ? segments[segments.length - 2] : "";

  if (last && EXECUTABLE_EXTENSIONS.has(last)) {
    if (beforeLast && DISGUISE_EXTENSIONS.has(beforeLast)) {
      level = "danger";
      reasons.push(
        `This looks like a .${beforeLast} file but it is really a program or script (.${last}).`,
      );
    } else {
      if (level === "none") level = "warn";
      reasons.push(
        `This is a program or script file (.${last}). Opening it can run code on your device.`,
      );
    }
  }

  return { level, reasons };
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const num = i === 0 ? String(Math.round(v)) : v.toFixed(v >= 100 ? 0 : 1);
  return `${num} ${units[i]}`;
}
