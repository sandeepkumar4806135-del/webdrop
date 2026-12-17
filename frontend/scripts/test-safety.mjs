// Run with: node scripts/test-safety.mjs
// Checks the file-name safety helpers. Node 22.18+ / 24 can import .ts directly.
import assert from "node:assert/strict";
import { sanitizeFileName, fileRisk, formatBytes } from "../app/lib/safety.ts";

let passed = 0;
function check(label, fn) {
  fn();
  passed += 1;
  console.log("  ok  " + label);
}

console.log("sanitizeFileName");
check("normal name is unchanged", () => {
  assert.equal(sanitizeFileName("photo.jpg"), "photo.jpg");
});
check("path traversal is neutralised", () => {
  const out = sanitizeFileName("..\\..\\evil.dll");
  assert.ok(!out.includes("\\") && !out.includes("/"), out);
  assert.ok(!out.startsWith("."), out);
  assert.ok(out.endsWith("evil.dll"), out);
});
check("forward-slash paths are neutralised", () => {
  const out = sanitizeFileName("../../etc/passwd");
  assert.ok(!out.includes("/"), out);
});
check("Windows illegal characters become underscores", () => {
  assert.equal(sanitizeFileName('a:b*c?.pdf'), "a_b_c_.pdf");
});
check("bidirectional override is removed", () => {
  const out = sanitizeFileName("invoice\u202Egpj.exe");
  assert.ok(!out.includes("\u202E"), "override char still present");
  assert.equal(out, "invoicegpj.exe");
});
check("zero-width characters are removed", () => {
  assert.equal(sanitizeFileName("re\u200Bport.pdf"), "report.pdf");
});
check("control characters are removed", () => {
  assert.equal(sanitizeFileName("a\u0000b\u001Fc.txt"), "abc.txt");
});
check("reserved Windows names get a prefix", () => {
  assert.equal(sanitizeFileName("con.txt"), "_con.txt");
  assert.equal(sanitizeFileName("NUL.png"), "_NUL.png");
  assert.equal(sanitizeFileName("com1"), "_com1");
});
check("names that merely start with a reserved word are fine", () => {
  assert.equal(sanitizeFileName("console.log"), "console.log");
});
check("leading and trailing dots and spaces are stripped", () => {
  assert.equal(sanitizeFileName("  ..hidden.txt.. "), "hidden.txt");
});
check("whitespace is collapsed", () => {
  assert.equal(sanitizeFileName("my    big   file.pdf"), "my big file.pdf");
});
check("very long names are cut to 120 characters and keep the extension", () => {
  const out = sanitizeFileName("a".repeat(500) + ".pdf");
  assert.equal(Array.from(out).length, 120);
  assert.ok(out.endsWith(".pdf"));
});
check("long names with emoji are not cut in half", () => {
  const out = sanitizeFileName("😀".repeat(200) + ".png");
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out), "broken surrogate");
  assert.ok(out.endsWith(".png"));
});
check("empty and junk names fall back to 'file'", () => {
  assert.equal(sanitizeFileName(""), "file");
  assert.equal(sanitizeFileName("..."), "file");
  assert.equal(sanitizeFileName("\u202E\u200B"), "file");
});
check("non-string input does not crash", () => {
  assert.equal(sanitizeFileName(undefined), "file");
  assert.equal(sanitizeFileName(42), "file");
});

console.log("fileRisk");
check("photo.jpg is fine", () => {
  assert.equal(fileRisk("photo.jpg", "photo.jpg").level, "none");
});
check("report.pdf.exe is danger", () => {
  const r = fileRisk("report.pdf.exe", "report.pdf.exe");
  assert.equal(r.level, "danger");
  assert.ok(r.reasons.length >= 1);
});
check("setup.exe is a warning, not danger", () => {
  assert.equal(fileRisk("setup.exe", "setup.exe").level, "warn");
});
check("hidden characters in the original name are danger", () => {
  const original = "invoice\u202Egpj.exe";
  assert.equal(fileRisk(original, sanitizeFileName(original)).level, "danger");
});
check("scripts and installers are flagged", () => {
  for (const n of ["run.ps1", "a.bat", "x.apk", "tool.jar", "mac.dmg", "go.sh"]) {
    assert.notEqual(fileRisk(n, n).level, "none", n);
  }
});
check("archives and documents are not flagged", () => {
  for (const n of ["a.zip", "b.pdf", "c.docx", "d.mp4", "e.txt"]) {
    assert.equal(fileRisk(n, n).level, "none", n);
  }
});
check("double extension with a harmless second part is only a warning", () => {
  assert.equal(fileRisk("my.photo.exe", "my.photo.exe").level, "warn");
});

console.log("formatBytes");
check("formats sizes", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
  assert.equal(formatBytes(-1), "0 B");
});

console.log(`\nAll ${passed} safety checks passed.`);
