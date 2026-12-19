import test from "node:test";
import assert from "node:assert/strict";
import "../public/sanitize.js";

const { sanitizeTerminal, sanitizeTerminalInfo, sanitizeLine } = globalThis.ocSanitize;

test("strips colour, cursor and OSC sequences", () => {
  assert.equal(sanitizeTerminal("\x1b[31mred\x1b[0m plain"), "red plain");
  assert.equal(sanitizeTerminal("a\x1b[2Kb\x1b[1;1Hc"), "abc");
  assert.equal(sanitizeTerminal("\x1b]0;owned title\x07visible"), "visible");
  assert.equal(
    sanitizeTerminal("\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\"),
    "link",
  );
});

test("strips DCS, SOS, PM, APC and two-byte escapes", () => {
  for (const introducer of ["P", "X", "^", "_"]) {
    assert.equal(sanitizeTerminal(`a\x1b${introducer}payload\x1b\\b`), "ab");
  }
  assert.equal(sanitizeTerminal("a\x1b7b\x1b8c\x1b=d"), "abcd");
});

test("normalizes line endings and drops controls and bidi overrides", () => {
  assert.equal(sanitizeTerminal("a\r\nb\rc"), "a\nb\nc");
  assert.equal(sanitizeTerminal("a\u0000b\u007fc\u0085d"), "abcd");
  assert.equal(sanitizeTerminal("a\u202eb\u200fc\u2066d\u2069e"), "abcde");
  assert.equal(sanitizeTerminal("a\tb\n😀"), "a\tb\n😀");
});

test("caps output, never splits surrogate pairs, never leaves partial escapes", () => {
  const capped = sanitizeTerminal("x".repeat(100), 10);
  assert.ok(capped.startsWith("x".repeat(10)));
  assert.ok(capped.includes("[truncated]"));
  assert.equal(sanitizeTerminalInfo("short", 10).truncated, false);
  assert.equal(sanitizeTerminal("😀😀", 3), "😀\n… [truncated]");
  assert.equal(sanitizeTerminal("a\x1b[31"), "a");
  assert.equal(sanitizeTerminal("a\x1b]0;title"), "a");
  assert.equal(sanitizeTerminal("a\x1b"), "a");
});

test("is stable when applied twice", () => {
  const input = "\x1b[31mhello\x1b[0m\u202e world\r\n";
  const once = sanitizeTerminal(input);
  assert.equal(sanitizeTerminal(once), once);
});

test("sanitizeLine collapses whitespace and handles missing input", () => {
  assert.equal(sanitizeLine("  feat/\x1b[31mfoo\nbar\u202e  "), "feat/foo bar");
  assert.equal(sanitizeLine(null), "");
  assert.equal(sanitizeLine(undefined), "");
});
