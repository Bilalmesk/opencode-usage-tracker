/* Display-only sanitizer for untrusted labels (session titles, branch names,
   model ids, directory names). Strips terminal escape sequences, C0/C1
   controls and bidi overrides, normalizes line endings and caps output so one
   record cannot freeze the layout. The raw data is never modified.

   Works as a classic browser script (attaches to globalThis.ocSanitize) and as
   an ESM side-effect import from the server/tests. */
(function (root) {
  "use strict";

  const ESC = 0x1b;
  const CR = 0x0d;
  const LF = 0x0a;
  const TAB = 0x09;

  function isBidiControl(code) {
    return (
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    );
  }

  function isControl(code) {
    return (
      code === ESC ||
      code === CR ||
      code === LF ||
      code === TAB ||
      code < 0x20 ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      isBidiControl(code)
    );
  }

  function fromSafeRange(code) {
    return !isControl(code) && !(code >= 0xd800 && code <= 0xdbff);
  }

  /** Skip one escape sequence and return the position after it. */
  function skipEscape(input, start) {
    const next = input[start + 1];
    if (next === undefined) return start + 1;

    // CSI: ESC [ ... final byte in 0x40-0x7e.
    if (next === "[") {
      let i = start + 2;
      while (i < input.length) {
        const code = input.charCodeAt(i);
        i += 1;
        if (code >= 0x40 && code <= 0x7e) break;
      }
      return i;
    }

    // OSC: ESC ] ... BEL or ST. DCS/SOS/PM/APC: ESC P/X/^/_ ... ST.
    if (next === "]" || next === "P" || next === "X" || next === "^" || next === "_") {
      let i = start + 2;
      while (i < input.length) {
        const code = input.charCodeAt(i);
        if (code === 0x07) return i + 1;
        if (code === ESC && input[i + 1] === "\\") return i + 2;
        i += 1;
      }
      return i;
    }

    // Two-byte escape such as ESC 7, ESC 8, ESC =, ESC >.
    return start + 2;
  }

  function sanitizeTerminalInfo(input, limit = 64_000) {
    const source = typeof input === "string" ? input : input == null ? "" : String(input);
    const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 64_000;
    const parts = [];
    let length = 0;
    let truncated = false;
    let i = 0;

    const append = (value) => {
      if (value === "") return;
      parts.push(value);
      length += value.length;
    };

    while (i < source.length) {
      if (length >= cap) {
        truncated = true;
        break;
      }

      const code = source.charCodeAt(i);

      if (code === ESC) {
        i = skipEscape(source, i);
        continue;
      }
      if (code === CR) {
        append("\n");
        i += source.charCodeAt(i + 1) === LF ? 2 : 1;
        continue;
      }
      if (code === LF || code === TAB) {
        append(source[i]);
        i += 1;
        continue;
      }
      if (code < 0x20 || code === 0x7f) {
        i += 1;
        continue;
      }
      if (code >= 0x80 && code <= 0x9f) {
        i += 1;
        continue;
      }
      if (isBidiControl(code)) {
        i += 1;
        continue;
      }

      // Keep surrogate pairs together: a lone half would render as a
      // replacement character and corrupt emoji.
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < source.length) {
        if (length + 2 > cap) {
          truncated = true;
          break;
        }
        append(source.slice(i, i + 2));
        i += 2;
        continue;
      }

      // Copy a whole run of ordinary characters at once instead of walking
      // them one by one.
      const remaining = cap - length;
      let end = i + 1;
      while (end < source.length && end - i < remaining && fromSafeRange(source.charCodeAt(end))) end += 1;
      const take = Math.min(end - i, remaining);
      if (take <= 0) {
        truncated = true;
        break;
      }
      append(source.slice(i, i + take));
      i += take;
      if (i < end) {
        truncated = true;
        break;
      }
    }

    if (i < source.length) truncated = true;
    const text = parts.join("");
    if (truncated) return { text: `${text.slice(0, cap)}\n… [truncated]`, truncated: true };
    return { text, truncated: false };
  }

  function sanitizeTerminal(input, limit = 64_000) {
    return sanitizeTerminalInfo(input, limit).text;
  }

  /** Single-line variant for badges, chips, table cells and titles. */
  function sanitizeLine(input, limit = 240) {
    return sanitizeTerminal(input, limit)
      .replace(/[\r\n\t]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
  }

  root.ocSanitize = {
    sanitizeTerminal,
    sanitizeTerminalInfo,
    sanitizeLine,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
