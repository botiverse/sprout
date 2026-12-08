/**
 * Shared CSS Syntax Level 3 tokenizer, token-only validator/scoper, canonical token
 * re-serializer, and bounded inline raster image validator for Sprout V2.
 *
 * Security invariant: raw author CSS text is NEVER forwarded to output. Every `<style>`
 * stylesheet and inline `style` string value is tokenized once per CSS Syntax Level 3
 * (comments discarded, unquoted `url(...)` tokenized strictly per §4.3.6, escapes decoded
 * per §4.3.7), validated and rewritten exclusively on tokens, and canonically re-serialized
 * from typed tokens (escaping `<` in strings/idents and preventing `/*` or `</` token merges).
 * Zero external runtime dependencies — safe for both `@sprout/core` and `@sprout/react/static`.
 */

export const MAX_STYLE_TEXT = 20_000;
export const MAX_STYLE_VALUE_CHARS = 4_096;
export const MAX_STYLE_PROPS = 256;
export const MAX_CSS_SHAPE_CHARS = 256;
export const MAX_CSS_SHAPE_TOTAL_CHARS = 1_024;
export const MAX_DATA_IMAGE_CHARS = 8_000;
export const MAX_INLINE_IMAGE_SIDE = 2_048;
export const MAX_INLINE_IMAGE_PIXELS = 1_048_576;

const MAX_AT_RULE_DEPTH = 8;
const MAX_CSS_TOKENS = 24_000;
const MAX_PAREN_DEPTH = 32;

const SAFE_ELEMENT_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const SAFE_LOCAL_HASH_RE = /^#([A-Za-z_][A-Za-z0-9_-]{0,63})$/;
const SIMPLE_IDENT_RE = /^(?:-?[A-Za-z_][A-Za-z0-9_-]*|--[A-Za-z0-9_-]*)$/;
const SIMPLE_HASH_RE = /^[A-Za-z0-9_-]+$/;
const CLASS_TOKEN_RE = /^[A-Za-z_-][A-Za-z0-9_-]{0,63}$/;
// Rejects mixed hyphen + uppercase keys (`view-transitionName`, `-webkit-textSecurity`) that React SSR
// hyphenates differently from lowercase-only lookup; allows custom properties `--*`, pure camelCase, or pure lowercase kebab-case.
const INLINE_PROP_KEY_RE = /^(?:--[A-Za-z0-9_-]{1,64}|[A-Za-z][A-Za-z0-9]{0,63}|-?[a-z][a-z0-9-]{0,63})$/;
const STYLE_PROP_NAME_RE = /^(?:--[A-Za-z0-9_-]{1,64}|-?[a-z][a-z0-9-]{0,63})$/;
const KEYFRAME_KEYWORDS = new Set(["none", "initial", "inherit", "unset", "revert", "revert-layer"]);
// Non-ASCII chars stripped by ECMAScript `String.prototype.trim()` or Unicode whitespace/format/control chars
// (U+00A0, U+FEFF, U+3000, U+2028, U+2029, U+200B, etc.) that CSS treats as ident code points.
const UNSAFE_CSS_NON_ASCII_RE = /[\s\p{White_Space}\p{Z}\p{Cf}\p{Cc}\uFEFF\u180E]/u;

function isUnsafeCssNonAsciiChar(ch: string): boolean {
  return ch.trim() === "" || UNSAFE_CSS_NON_ASCII_RE.test(ch);
}

function hasUnsafeIdentChar(v: string): boolean {
  for (let i = 0; i < v.length; ) {
    const cp = v.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    if (cp >= 0x80) {
      const ch = step === 2 ? v.slice(i, i + 2) : v[i]!;
      if (isUnsafeCssNonAsciiChar(ch)) return true;
    }
    i += step;
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Shared Element ID Validation & Injective Prefixing (Zero Hashing)          */
/* -------------------------------------------------------------------------- */

const MAX_SCOPED_ELEMENT_ID_CHARS = 128;

function isValidElementId(raw: string): boolean {
  return SAFE_ELEMENT_ID_RE.test(raw) && !raw.startsWith("ctl_");
}

function defaultScopeId(prefix: string, rawId: string): string | null {
  if (!isValidElementId(rawId)) return null;
  if (!prefix) return rawId;
  const scoped = `${prefix}${rawId}`;
  return scoped.length <= MAX_SCOPED_ELEMENT_ID_CHARS ? scoped : null;
}

/* -------------------------------------------------------------------------- */
/* CSS Syntax Level 3 Single-Pass Tokenizer (§4)                              */
/* -------------------------------------------------------------------------- */

export type CssToken =
  | { readonly t: "ident"; readonly v: string }
  | { readonly t: "function"; readonly v: string }
  | { readonly t: "at-keyword"; readonly v: string }
  | { readonly t: "hash"; readonly v: string; readonly id: boolean }
  | { readonly t: "string"; readonly v: string }
  | { readonly t: "url"; readonly v: string }
  | { readonly t: "bad-string" }
  | { readonly t: "bad-url" }
  | { readonly t: "delim"; readonly v: string }
  | { readonly t: "number"; readonly v: string }
  | { readonly t: "percentage"; readonly v: string }
  | { readonly t: "dimension"; readonly v: string; readonly unit: string }
  | { readonly t: "ws" }
  | { readonly t: "colon" }
  | { readonly t: "semicolon" }
  | { readonly t: "comma" }
  | { readonly t: "[" }
  | { readonly t: "]" }
  | { readonly t: "(" }
  | { readonly t: ")" }
  | { readonly t: "{" }
  | { readonly t: "}" };

export interface TokenizeCssResult {
  readonly tokens: CssToken[];
  readonly ok: boolean;
  readonly unterminated: boolean;
  readonly overflow: boolean;
}

const isWs = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a;
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isHex = (c: number): boolean =>
  (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
const isIdentStartCode = (c: number): boolean =>
  (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f || c >= 0x80;
const isIdentCode = (c: number): boolean =>
  isIdentStartCode(c) || isDigit(c) || c === 0x2d;
const isNonPrintable = (c: number): boolean =>
  c <= 0x08 || c === 0x0b || (c >= 0x0e && c <= 0x1f) || c === 0x7f;

function preprocessCss(raw: string): { readonly text: string; readonly hasBadChar: boolean } {
  let hasBadChar = false;
  let needsNorm = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 0x00) {
      hasBadChar = true;
      break;
    }
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      } else {
        hasBadChar = true;
        break;
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      hasBadChar = true;
      break;
    } else if (c === 0x0d || c === 0x0c) {
      needsNorm = true;
    }
  }
  if (hasBadChar) return { text: "", hasBadChar: true };
  if (!needsNorm) return { text: raw, hasBadChar: false };
  return { text: raw.replace(/\r\n|\r|\f/g, "\n"), hasBadChar: false };
}

function isValidEscapeAt(s: string, i: number): boolean {
  return s.charCodeAt(i) === 0x5c && i + 1 < s.length && s.charCodeAt(i + 1) !== 0x0a;
}

function wouldStartIdentAt(s: string, i: number): boolean {
  if (i >= s.length) return false;
  const c0 = s.charCodeAt(i);
  if (c0 === 0x2d) {
    if (i + 1 >= s.length) return false;
    const c1 = s.charCodeAt(i + 1);
    return isIdentStartCode(c1) || c1 === 0x2d || isValidEscapeAt(s, i + 1);
  }
  return isIdentStartCode(c0) || isValidEscapeAt(s, i);
}

function wouldStartNumberAt(s: string, i: number): boolean {
  if (i >= s.length) return false;
  const c0 = s.charCodeAt(i);
  if (isDigit(c0)) return true;
  if (c0 === 0x2e) return i + 1 < s.length && isDigit(s.charCodeAt(i + 1));
  if (c0 === 0x2b || c0 === 0x2d) {
    if (i + 1 >= s.length) return false;
    const c1 = s.charCodeAt(i + 1);
    return isDigit(c1) || (c1 === 0x2e && i + 2 < s.length && isDigit(s.charCodeAt(i + 2)));
  }
  return false;
}

/** Consumes a CSS escape starting at the char AFTER `\`. Returns `[decodedChar, nextIndex]`. */
function consumeEscape(s: string, i: number): [string, number] {
  if (i >= s.length) return ["\uFFFD", i];
  const c = s.charCodeAt(i);
  if (isHex(c)) {
    let end = i;
    while (end < s.length && end - i < 6 && isHex(s.charCodeAt(end))) end++;
    const cp = Number.parseInt(s.slice(i, end), 16);
    if (end < s.length && isWs(s.charCodeAt(end))) end++;
    if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      return ["\uFFFD", end];
    }
    return [String.fromCodePoint(cp), end];
  }
  if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
    return [s.slice(i, i + 2), i + 2];
  }
  return [s[i]!, i + 1];
}

function consumeIdentSeq(s: string, i: number): [string, number] {
  let out = "";
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (isIdentCode(c)) {
      out += s[i]!;
      i++;
    } else if (isValidEscapeAt(s, i)) {
      const [ch, next] = consumeEscape(s, i + 1);
      out += ch;
      i = next;
    } else {
      break;
    }
  }
  return [out, i];
}

function consumeNumberSeq(s: string, i: number): [string, number] {
  const start = i;
  if (s.charCodeAt(i) === 0x2b || s.charCodeAt(i) === 0x2d) i++;
  while (i < s.length && isDigit(s.charCodeAt(i))) i++;
  if (i + 1 < s.length && s.charCodeAt(i) === 0x2e && isDigit(s.charCodeAt(i + 1))) {
    i += 2;
    while (i < s.length && isDigit(s.charCodeAt(i))) i++;
  }
  if (i < s.length && (s.charCodeAt(i) === 0x65 || s.charCodeAt(i) === 0x45)) {
    let j = i + 1;
    if (j < s.length && (s.charCodeAt(j) === 0x2b || s.charCodeAt(j) === 0x2d)) j++;
    if (j < s.length && isDigit(s.charCodeAt(j))) {
      i = j + 1;
      while (i < s.length && isDigit(s.charCodeAt(i))) i++;
    }
  }
  return [s.slice(start, i), i];
}

function consumeBadUrlRemnants(s: string, i: number): number {
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 0x29) return i + 1;
    if (isValidEscapeAt(s, i)) {
      const [, next] = consumeEscape(s, i + 1);
      i = next;
    } else {
      i++;
    }
  }
  return i;
}

/**
 * Single-pass CSS Syntax Level 3 tokenizer.
 * Discards comments (`/*...*\/`), rejects unterminated comments/strings and `bad-url` / `bad-string`,
 * decodes CSS escapes per §4.3.7, and tokenizes unquoted `url(...)` strictly per §4.3.6.
 */
export function tokenizeCss(raw: string, maxTokens = MAX_CSS_TOKENS): TokenizeCssResult {
  const { text: s, hasBadChar } = preprocessCss(raw);
  if (hasBadChar) return { tokens: [], ok: false, unterminated: false, overflow: false };

  const tokens: CssToken[] = [];
  let i = 0;
  const len = s.length;
  let ok = true;
  let unterminated = false;

  while (i < len) {
    if (tokens.length >= maxTokens) {
      return { tokens, ok: false, unterminated, overflow: true };
    }
    const c = s.charCodeAt(i);

    // Comments (discarded; unterminated comment is an error)
    if (c === 0x2f && i + 1 < len && s.charCodeAt(i + 1) === 0x2a) {
      const close = s.indexOf("*/", i + 2);
      if (close === -1) {
        ok = false;
        unterminated = true;
        break;
      }
      i = close + 2;
      continue;
    }

    // Whitespace (collapsed)
    if (isWs(c)) {
      while (i < len && isWs(s.charCodeAt(i))) i++;
      if (tokens.length === 0 || tokens[tokens.length - 1]!.t !== "ws") {
        tokens.push({ t: "ws" });
      }
      continue;
    }

    // Strings ("..." or '...')
    if (c === 0x22 || c === 0x27) {
      const quote = c;
      i++;
      let out = "";
      let closed = false;
      while (i < len) {
        const ch = s.charCodeAt(i);
        if (ch === quote) {
          i++;
          closed = true;
          break;
        }
        if (ch === 0x0a) {
          // Unescaped newline inside string -> bad-string (do not consume newline)
          break;
        }
        if (ch === 0x5c) {
          if (i + 1 >= len) break; // EOF after backslash -> unterminated
          if (s.charCodeAt(i + 1) === 0x0a) {
            i += 2; // Line continuation
            continue;
          }
          const [dec, next] = consumeEscape(s, i + 1);
          out += dec;
          i = next;
          continue;
        }
        out += s[i]!;
        i++;
      }
      if (closed) {
        tokens.push({ t: "string", v: out });
      } else {
        tokens.push({ t: "bad-string" });
        ok = false;
        if (i >= len) unterminated = true;
      }
      continue;
    }

    // Hash (#...)
    if (c === 0x23) {
      if (i + 1 < len && (isIdentCode(s.charCodeAt(i + 1)) || isValidEscapeAt(s, i + 1))) {
        const isId = wouldStartIdentAt(s, i + 1);
        const [v, next] = consumeIdentSeq(s, i + 1);
        tokens.push({ t: "hash", v, id: isId });
        i = next;
      } else {
        tokens.push({ t: "delim", v: "#" });
        i++;
      }
      continue;
    }

    // At-keyword (@ident)
    if (c === 0x40) {
      if (wouldStartIdentAt(s, i + 1)) {
        const [v, next] = consumeIdentSeq(s, i + 1);
        tokens.push({ t: "at-keyword", v });
        i = next;
      } else {
        tokens.push({ t: "delim", v: "@" });
        i++;
      }
      continue;
    }

    // Single-char structural punctuation
    if (c === 0x3a) {
      tokens.push({ t: "colon" });
      i++;
      continue;
    }
    if (c === 0x3b) {
      tokens.push({ t: "semicolon" });
      i++;
      continue;
    }
    if (c === 0x2c) {
      tokens.push({ t: "comma" });
      i++;
      continue;
    }
    if (c === 0x5b) {
      tokens.push({ t: "[" });
      i++;
      continue;
    }
    if (c === 0x5d) {
      tokens.push({ t: "]" });
      i++;
      continue;
    }
    if (c === 0x28) {
      tokens.push({ t: "(" });
      i++;
      continue;
    }
    if (c === 0x29) {
      tokens.push({ t: ")" });
      i++;
      continue;
    }
    if (c === 0x7b) {
      tokens.push({ t: "{" });
      i++;
      continue;
    }
    if (c === 0x7d) {
      tokens.push({ t: "}" });
      i++;
      continue;
    }

    // Numbers, dimensions, percentages
    if (wouldStartNumberAt(s, i)) {
      const [numStr, next] = consumeNumberSeq(s, i);
      i = next;
      if (wouldStartIdentAt(s, i)) {
        const [unit, end] = consumeIdentSeq(s, i);
        tokens.push({ t: "dimension", v: numStr, unit });
        i = end;
      } else if (i < len && s.charCodeAt(i) === 0x25) {
        tokens.push({ t: "percentage", v: numStr });
        i++;
      } else {
        tokens.push({ t: "number", v: numStr });
      }
      continue;
    }

    // Idents, functions, and unquoted url(...) per §4.3.6
    if (wouldStartIdentAt(s, i)) {
      const [ident, next] = consumeIdentSeq(s, i);
      i = next;
      if (i < len && s.charCodeAt(i) === 0x28) {
        i++; // consume '('
        if (ident.toLowerCase() === "url") {
          let j = i;
          while (j < len && isWs(s.charCodeAt(j))) j++;
          if (j < len && (s.charCodeAt(j) === 0x22 || s.charCodeAt(j) === 0x27)) {
            // Quoted `url("...")` -> standard function token
            tokens.push({ t: "function", v: ident });
            continue;
          }
          // Unquoted `url(...)` per CSS Syntax Level 3 §4.3.6 — NO comments allowed inside!
          i = j;
          let urlVal = "";
          let badUrl = false;
          let closed = false;
          while (i < len) {
            const uc = s.charCodeAt(i);
            if (uc === 0x29) {
              i++;
              closed = true;
              break;
            }
            if (isWs(uc)) {
              while (i < len && isWs(s.charCodeAt(i))) i++;
              if (i < len && s.charCodeAt(i) === 0x29) {
                i++;
                closed = true;
                break;
              }
              badUrl = true;
              i = consumeBadUrlRemnants(s, i);
              break;
            }
            if (uc === 0x22 || uc === 0x27 || uc === 0x28 || isNonPrintable(uc)) {
              badUrl = true;
              i = consumeBadUrlRemnants(s, i);
              break;
            }
            if (uc === 0x5c) {
              if (!isValidEscapeAt(s, i)) {
                badUrl = true;
                i = consumeBadUrlRemnants(s, i);
                break;
              }
              const [dec, afterEsc] = consumeEscape(s, i + 1);
              urlVal += dec;
              i = afterEsc;
              continue;
            }
            urlVal += s[i]!;
            i++;
          }
          if (badUrl || !closed) {
            tokens.push({ t: "bad-url" });
            ok = false;
            if (!closed && !badUrl) unterminated = true;
          } else {
            tokens.push({ t: "url", v: urlVal });
          }
        } else {
          tokens.push({ t: "function", v: ident });
        }
      } else {
        tokens.push({ t: "ident", v: ident });
      }
      continue;
    }

    // Backslash that did not start a valid escape -> bad token
    if (c === 0x5c) {
      ok = false;
      tokens.push({ t: "delim", v: "\\" });
      i++;
      continue;
    }

    // Delim char (handle surrogate pairs safely)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      tokens.push({ t: "delim", v: s.slice(i, i + 2) });
      i += 2;
    } else {
      tokens.push({ t: "delim", v: s[i]! });
      i++;
    }
  }

  return { tokens, ok, unterminated, overflow: false };
}

/* -------------------------------------------------------------------------- */
/* Canonical Token Serializer (NO raw author CSS text is ever emitted)        */
/* -------------------------------------------------------------------------- */

function escapeCharHex(cp: number): string {
  return `\\${cp.toString(16)} `;
}

function serializeIdentBody(v: string): string {
  let out = "";
  for (let i = 0; i < v.length; ) {
    const cp = v.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    if (cp === 0x00 || cp <= 0x1f || cp === 0x7f) {
      out += escapeCharHex(cp || 0xfffd);
    } else if (
      (cp >= 0x41 && cp <= 0x5a) ||
      (cp >= 0x61 && cp <= 0x7a) ||
      (cp >= 0x30 && cp <= 0x39) ||
      cp === 0x5f ||
      cp === 0x2d
    ) {
      out += v[i]!;
    } else if (cp >= 0x80) {
      const ch = step === 2 ? v.slice(i, i + 2) : v[i]!;
      out += isUnsafeCssNonAsciiChar(ch) ? escapeCharHex(cp) : ch;
    } else {
      // Escape `<`, `>`, `"`, `'`, `\`, `/`, `*`, `;`, `{`, `}`, `:`, etc. as hex so neither
      // HTML `<style>` end-tags nor CSS comment/block tokens can ever be synthesized.
      out += escapeCharHex(cp);
    }
    i += step;
  }
  return out;
}

function serializeIdent(v: string): string {
  if (SIMPLE_IDENT_RE.test(v)) return v;
  if (v === "-") return "\\-";
  if (v.length === 0) return "";
  const c0 = v.charCodeAt(0);
  if (isDigit(c0)) {
    return `${escapeCharHex(c0)}${serializeIdentBody(v.slice(1))}`;
  }
  if (c0 === 0x2d && v.length >= 2 && isDigit(v.charCodeAt(1))) {
    return `-${escapeCharHex(v.charCodeAt(1))}${serializeIdentBody(v.slice(2))}`;
  }
  return serializeIdentBody(v);
}

function serializeHashValue(v: string): string {
  if (SIMPLE_HASH_RE.test(v)) return `#${v}`;
  return `#${serializeIdentBody(v)}`;
}

function serializeString(v: string): string {
  let out = '"';
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c === 0x22) {
      out += '\\"';
    } else if (c === 0x5c) {
      out += "\\\\";
    } else if (c === 0x3c) {
      // Always hex-escape `<` so `</style` can NEVER appear inside `<style>` output.
      out += "\\3c ";
    } else if (c <= 0x1f || c === 0x7f) {
      out += escapeCharHex(c || 0xfffd);
    } else {
      out += v[i]!;
    }
  }
  out += '"';
  return out;
}

function serializeUrl(v: string): string {
  if (SAFE_LOCAL_HASH_RE.test(v)) return `url(${v})`;
  return `url(${serializeString(v)})`;
}

function serializeSingleToken(tok: CssToken): string {
  switch (tok.t) {
    case "ident":
      return serializeIdent(tok.v);
    case "function":
      return `${serializeIdent(tok.v)}(`;
    case "at-keyword":
      return `@${serializeIdent(tok.v)}`;
    case "hash":
      return serializeHashValue(tok.v);
    case "string":
      return serializeString(tok.v);
    case "url":
      return serializeUrl(tok.v);
    case "number":
      return tok.v;
    case "percentage":
      return `${tok.v}%`;
    case "dimension": {
      // Prevent `1` + unit `e3` / `e-2` / `E+4` from re-tokenizing as a scientific-notation number.
      const unit = /^[eE][+-]?[0-9]/.test(tok.unit)
        ? `${escapeCharHex(tok.unit.charCodeAt(0))}${serializeIdentBody(tok.unit.slice(1))}`
        : serializeIdent(tok.unit);
      return `${tok.v}${unit}`;
    }
    case "delim":
      return tok.v;
    case "ws":
      return " ";
    case "colon":
      return ":";
    case "semicolon":
      return ";";
    case "comma":
      return ",";
    case "[":
    case "]":
    case "(":
    case ")":
    case "{":
    case "}":
      return tok.t;
    default:
      return "";
  }
}

function endsIdentOrNum(t: CssToken["t"]): boolean {
  return (
    t === "ident" ||
    t === "at-keyword" ||
    t === "hash" ||
    t === "dimension" ||
    t === "number"
  );
}

function startsIdentOrNum(t: CssToken["t"]): boolean {
  return (
    t === "ident" ||
    t === "function" ||
    t === "url" ||
    t === "number" ||
    t === "percentage" ||
    t === "dimension"
  );
}

/**
 * Guarantees that adjacent emitted tokens can NEVER merge into a different CSS token
 * or synthesize `/*` / `</` / `<!--` / `-->` when re-parsed by the browser (CSS Syntax L3 §9).
 */
function needsSpaceBetween(prev: CssToken, next: CssToken): boolean {
  // Never synthesize `/*`, `</`, `<!`, `-->`
  if (prev.t === "delim" && prev.v === "/" && next.t === "delim" && next.v === "*") return true;
  if (prev.t === "delim" && prev.v === "<" && next.t === "delim" && (next.v === "/" || next.v === "!")) {
    return true;
  }
  if (
    (prev.t === "delim" && prev.v === "-" || (prev.t === "ident" && prev.v.endsWith("-"))) &&
    next.t === "delim" &&
    next.v === ">"
  ) {
    return true;
  }
  // Never turn `ident` + `(` (e.g. `and (min-width: 1px)`) into a `function` token `and(`
  if (prev.t === "ident" && next.t === "(") return true;
  // Never fuse an ident/hash/at-keyword/dimension/number with a following ident/function/url/number/`-`
  // (Note: `ident` + `hash` like `div#foo` and `function` + `number` like `rgb(1,2,3)` do NOT merge!)
  if (endsIdentOrNum(prev.t) && (startsIdentOrNum(next.t) || (next.t === "delim" && next.v === "-"))) {
    return true;
  }
  if (prev.t === "number" && next.t === "delim" && (next.v === "%" || next.v === ".")) {
    return true;
  }
  if (prev.t === "delim" && prev.v === "-") {
    if (startsIdentOrNum(next.t) || (next.t === "delim" && (next.v === "-" || next.v === "."))) {
      return true;
    }
  }
  if (prev.t === "delim" && prev.v === "+") {
    if (next.t === "number" || next.t === "dimension" || next.t === "percentage" || (next.t === "delim" && next.v === ".")) {
      return true;
    }
  }
  if (prev.t === "delim" && prev.v === ".") {
    if (next.t === "number" || next.t === "dimension" || next.t === "percentage") {
      return true;
    }
  }
  if (prev.t === "delim" && (prev.v === "#" || prev.v === "@")) {
    if (startsIdentOrNum(next.t) || (next.t === "delim" && next.v === "-")) {
      return true;
    }
  }
  return false;
}

function serializeTokens(
  tokens: readonly CssToken[],
  opts: { readonly keepSpaceAfterColon?: boolean } = {},
): string {
  let start = 0;
  let end = tokens.length;
  while (start < end && tokens[start]!.t === "ws") start++;
  while (end > start && tokens[end - 1]!.t === "ws") end--;

  let out = "";
  let prevNonWs: CssToken | null = null;
  let pendingWs = false;

  for (let i = start; i < end; i++) {
    const tok = tokens[i]!;
    if (tok.t === "ws") {
      pendingWs = true;
      continue;
    }
    const prev = prevNonWs;
    let emitSpace = false;
    if (prev !== null) {
      if (needsSpaceBetween(prev, tok)) {
        emitSpace = true;
      } else if (pendingWs) {
        // Drop redundant spaces next to structural punctuation while preserving spaces
        // before `(`, around `+`/`-` in `calc()`, and between descendant selectors.
        const suppressAfterPrev =
          prev.t === "(" ||
          prev.t === "function" ||
          prev.t === "[" ||
          prev.t === "comma" ||
          prev.t === "semicolon" ||
          (prev.t === "colon" && !opts.keepSpaceAfterColon);
        const suppressBeforeNext =
          tok.t === ")" ||
          tok.t === "]" ||
          tok.t === "comma" ||
          tok.t === "semicolon";
        if (!suppressAfterPrev && !suppressBeforeNext) {
          emitSpace = true;
        }
      }
    }
    if (emitSpace) out += " ";
    out += serializeSingleToken(tok);
    prevNonWs = tok;
    pendingWs = false;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Legacy Compatibility Helpers (backed strictly by CSS Syntax L3 tokenizer)  */
/* -------------------------------------------------------------------------- */

/** Decodes CSS backslash escapes per CSS Syntax Level 3 §4.3.7. */
export function decodeCssEscapes(text: string): string {
  if (!text.includes("\\")) return text;
  let out = "";
  for (let i = 0; i < text.length; ) {
    if (text.charCodeAt(i) === 0x5c && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next === 0x0a) {
        i += 2;
        continue;
      }
      if (next === 0x0d) {
        i += i + 2 < text.length && text.charCodeAt(i + 2) === 0x0a ? 3 : 2;
        continue;
      }
      const [ch, after] = consumeEscape(text, i + 1);
      out += ch;
      i = after;
      continue;
    }
    out += text[i]!;
    i++;
  }
  return out;
}

/** Strips CSS comments outside quoted strings using the CSS Syntax Level 3 tokenizer. */
export function stripCssCommentsOutsideStrings(text: string): string {
  const { tokens } = tokenizeCss(text);
  return serializeTokens(tokens, { keepSpaceAfterColon: true });
}

export interface CssShape {
  readonly unbalanced: boolean;
  readonly unterminated: boolean;
  readonly escapeOutsideString: boolean;
}

/** Checks CSS token validity and balanced `()`/`[]`/`{}` on the token stream. */
export function cssShape(text: string): CssShape {
  const tokRes = tokenizeCss(text);
  if (!tokRes.ok) {
    return { unbalanced: tokRes.overflow, unterminated: tokRes.unterminated || !tokRes.overflow, escapeOutsideString: false };
  }
  const stack: Array<"(" | "[" | "{"> = [];
  for (const tok of tokRes.tokens) {
    if (tok.t === "bad-string" || tok.t === "bad-url") {
      return { unbalanced: false, unterminated: true, escapeOutsideString: false };
    }
    if (tok.t === "(" || tok.t === "function") stack.push("(");
    else if (tok.t === "[") stack.push("[");
    else if (tok.t === "{") stack.push("{");
    else if (tok.t === ")") {
      if (stack.pop() !== "(") return { unbalanced: true, unterminated: false, escapeOutsideString: false };
    } else if (tok.t === "]") {
      if (stack.pop() !== "[") return { unbalanced: true, unterminated: false, escapeOutsideString: false };
    } else if (tok.t === "}") {
      if (stack.pop() !== "{") return { unbalanced: true, unterminated: false, escapeOutsideString: false };
    }
  }
  return { unbalanced: stack.length > 0, unterminated: false, escapeOutsideString: false };
}

export function cssPlain(text: string): string {
  return stripCssCommentsOutsideStrings(text).toLowerCase();
}

/* -------------------------------------------------------------------------- */
/* Forbidden Functions, Properties, Values & Pseudo-Elements                  */
/* -------------------------------------------------------------------------- */

/** Strips any CSS vendor prefix (`-webkit-`, `-moz-`, `-ms-`, `-o-`, etc.) from a lowercased name. */
function stripVendorPrefix(lowerName: string): string {
  if (lowerName.startsWith("--")) return lowerName;
  return lowerName.replace(/^-[a-z0-9]+-/, "");
}

/** CSS resource/layout-escape base function names blocked in all styles (matched after vendor-prefix stripping). */
export const CSS_RESOURCE_FUNCTIONS: readonly string[] = [
  "image-set",
  "image",
  "cross-fade",
  "element",
  "paint",
  "src",
  "image-rect",
  "expression",
  "anchor",
  "anchor-size",
  "ident",
];

const FORBIDDEN_CSS_FUNCTION_SET: ReadonlySet<string> = new Set(CSS_RESOURCE_FUNCTIONS);

const FORBIDDEN_CSS_IDENT_VALUES: ReadonlySet<string> = new Set(["base-select"]);

const SAFE_ATTR_TYPES: ReadonlySet<string> = new Set([
  "string",
  "raw-string",
  "number",
  "integer",
  "length",
  "percentage",
  "angle",
  "time",
  "color",
]);

const CSS_SHAPE_FUNCTIONS: ReadonlySet<string> = new Set(["path", "polygon", "shape"]);

const ALLOWED_VENDOR_PROP_RE = /^-(?:webkit|moz|ms|o|epub)-/;
const MISSING_DASH_VENDOR_PROP_RE = /^(?:webkit|moz|ms|o|epub|khtml|apple|internal)-/;

/** Non-CSS `CSSStyleDeclaration` / `Object.prototype` properties rejected as inline style keys. */
const FORBIDDEN_INLINE_DOM_KEYS: ReadonlySet<string> = new Set([
  "length",
  "parentRule",
  "cssText",
  "cssRules",
  "ownerNode",
  "cssPriority",
  "item",
  "getPropertyValue",
  "getPropertyPriority",
  "setProperty",
  "removeProperty",
  "constructor",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "__proto__",
  "prototype",
]);

/**
 * CSS properties forbidden in both inline `style` and `<style>` blocks (checked case-insensitively
 * AND after stripping any vendor prefix so `-webkit-app-region`, `webkitAppRegion`, `webkit-app-region`,
 * `-webkit-text-security`, `webkit-text-security`, `-webkit-user-modify`, `View-Transition-Name`, `d`, etc.
 * are all blocked).
 */
export const FORBIDDEN_CSS_PROPERTIES: ReadonlySet<string> = new Set([
  "view-transition-name",
  "view-transition-class",
  "view-transition-group",
  "anchor-name",
  "anchor-scope",
  "position-anchor",
  "position-area",
  "inset-area",
  "position-try",
  "position-try-fallbacks",
  "position-try-order",
  "position-visibility",
  "timeline-scope",
  "app-region",
  "-webkit-app-region",
  "text-security",
  "-webkit-text-security",
  "user-modify",
  "-webkit-user-modify",
  "-moz-user-modify",
  "behavior",
  "-moz-binding",
  "binding",
  "css-text",
  "d",
  "stroke-dasharray",
  "stroke-dashoffset",
  "zoom",
  "backdrop-filter",
]);

/**
 * Properties forbidden when a selector targets `.sp_<id>_root` directly (`:root`, `html`, `body`),
 * preventing author CSS from breaking containment/overflow/positioning on the card/popover root (P0-2).
 */
const ROOT_FORBIDDEN_CSS_PROPERTIES: ReadonlySet<string> = new Set([
  "all",
  "contain",
  "container",
  "container-type",
  "container-name",
  "overflow",
  "overflow-x",
  "overflow-y",
  "overflow-inline",
  "overflow-block",
  "isolation",
  "position",
  "inset",
  "inset-block",
  "inset-block-start",
  "inset-block-end",
  "inset-inline",
  "inset-inline-start",
  "inset-inline-end",
  "top",
  "right",
  "bottom",
  "left",
  "z-index",
  "content-visibility",
  "display",
  "transform",
  "translate",
  "scale",
  "rotate",
  "clip-path",
  "clip",
  "pointer-events",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "margin-block",
  "margin-inline",
]);

function isReservedHostCustomProperty(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith("--sprout-") || lower.startsWith("--raft-");
}

function countVarFunctions(tokens: readonly CssToken[]): number {
  let count = 0;
  for (const tk of tokens) {
    if (tk.t === "function" && tk.v.toLowerCase() === "var") {
      count++;
    }
  }
  return count;
}

function isSafeShadowOrFilterValue(baseProp: string, tokens: readonly CssToken[]): boolean {
  if (baseProp === "box-shadow" || baseProp === "text-shadow") {
    let commas = 0;
    for (const tk of tokens) {
      if (tk.t === "comma") commas++;
    }
    return commas < 6;
  }
  if (baseProp === "filter") {
    let fnCount = 0;
    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i]!;
      if (tk.t !== "function") continue;
      fnCount++;
      if (fnCount > 4) return false;
      const fnName = tk.v.toLowerCase();
      if (fnName === "blur" || fnName === "drop-shadow") {
        // Bound blur/drop-shadow radii to <= 32px to prevent off-main-thread GPU raster stalls.
        const close = findMatchingClose(tokens, i, "(");
        if (close === -1) return false;
        for (let k = i + 1; k < close; k++) {
          const arg = tokens[k]!;
          if (arg.t === "dimension") {
            const num = Number(arg.v);
            if (!Number.isFinite(num)) return false;
            const unit = arg.unit.toLowerCase();
            const px =
              unit === "px"
                ? Math.abs(num)
                : unit === "rem" || unit === "em"
                  ? Math.abs(num) * 16
                  : Math.abs(num) * 96;
            if (px > 32) return false;
          }
        }
      }
    }
  }
  return true;
}

const CSS_SUBSTITUTION_FUNCTIONS: ReadonlySet<string> = new Set(["var", "attr", "env", "if"]);
const CSS_SHAPE_PROPERTIES: ReadonlySet<string> = new Set([
  "clip-path",
  "offset-path",
  "offset",
  "shape-outside",
]);

function hasSubstitutionFunction(tokens: readonly CssToken[]): boolean {
  for (const tk of tokens) {
    if (tk.t === "function") {
      const lower = tk.v.toLowerCase();
      if (
        CSS_SUBSTITUTION_FUNCTIONS.has(lower) ||
        CSS_SUBSTITUTION_FUNCTIONS.has(stripVendorPrefix(lower))
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Strict pseudo-element allowlist (`::picker(select)`, `::view-transition*`, `::backdrop`, etc. are all rejected). */
export const ALLOWED_PSEUDO_ELEMENTS: ReadonlySet<string> = new Set([
  "before",
  "after",
  "placeholder",
  "marker",
  "selection",
  "first-line",
  "first-letter",
]);

const FORBIDDEN_AT_RULES: ReadonlySet<string> = new Set([
  "import",
  "font-face",
  "namespace",
  "charset",
  "page",
  "property",
  "layer",
  "view-transition",
  "position-try",
  "scope",
  "starting-style",
  "counter-style",
  "font-feature-values",
  "font-palette-values",
]);

const ALLOWED_AT_RULES: ReadonlySet<string> = new Set([
  "media",
  "supports",
  "container",
  "keyframes",
]);

function normalizeCssPropName(prop: string, allowCamelCase: boolean): string {
  if (prop.startsWith("--")) return prop;
  let kebab: string;
  if (!allowCamelCase || prop.includes("-")) {
    kebab = prop.toLowerCase();
  } else {
    kebab = prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`).replace(/^-/, "");
  }
  if (MISSING_DASH_VENDOR_PROP_RE.test(kebab)) kebab = `-${kebab}`;
  return kebab;
}

/**
 * Canonicalizes an inline React `style` key into its unique CSS kebab name (for all security &
 * rewrite checks) and its unique canonical React style key (for output), rejecting non-CSS DOM
 * properties (`length`, `parentRule`, `cssText`, etc.), mixed hyphen+uppercase keys, missing-dash
 * vendor bypasses (`webkit-text-security`), and unknown leading-dash prefixes.
 */
export function canonicalizeInlineStyleKey(
  rawKey: string,
): { readonly kebab: string; readonly outKey: string } | null {
  if (rawKey.startsWith("--")) {
    if (isReservedHostCustomProperty(rawKey)) return null;
    return /^--[A-Za-z0-9_-]{1,64}$/.test(rawKey) ? { kebab: rawKey, outKey: rawKey } : null;
  }
  if (rawKey === "cssFloat") return { kebab: "float", outKey: "float" };
  if (
    FORBIDDEN_INLINE_DOM_KEYS.has(rawKey) ||
    /^(?:css|pixel|pos)[A-Z]/.test(rawKey) ||
    rawKey.startsWith("css-")
  ) {
    return null;
  }
  if (!INLINE_PROP_KEY_RE.test(rawKey)) return null;
  if (rawKey.includes("-") && /[A-Z]/.test(rawKey)) return null;
  if (rawKey.endsWith("-") || rawKey.includes("--")) return null;

  const kebab = normalizeCssPropName(rawKey, true);
  if (kebab.endsWith("-") || kebab.includes("--") || !STYLE_PROP_NAME_RE.test(kebab)) return null;
  if (kebab.startsWith("-") && !ALLOWED_VENDOR_PROP_RE.test(kebab)) return null;
  if (isForbiddenCssProperty(kebab, false)) return null;

  let outKey: string;
  if (kebab.startsWith("-ms-")) {
    outKey = `ms${kebab.slice(4).replace(/(^|-)([a-z0-9])/g, (_, _d: string, c: string) => c.toUpperCase())}`;
  } else if (kebab.startsWith("-")) {
    outKey = kebab.slice(1).replace(/(^|-)([a-z0-9])/g, (_, _d: string, c: string) => c.toUpperCase());
  } else {
    outKey = kebab.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
  }
  if (
    FORBIDDEN_INLINE_DOM_KEYS.has(outKey) ||
    /^(?:css|pixel|pos)[A-Z]/.test(outKey) ||
    kebab.startsWith("css-")
  ) {
    return null;
  }
  return { kebab, outKey };
}

export function isForbiddenCssProperty(prop: string, allowCamelCase = true): boolean {
  if (allowCamelCase && !prop.startsWith("--") && prop.includes("-") && /[A-Z]/.test(prop)) {
    return true;
  }
  const lower = normalizeCssPropName(prop, allowCamelCase);
  if (lower.startsWith("--")) return isReservedHostCustomProperty(lower);
  if (lower.startsWith("-") && !ALLOWED_VENDOR_PROP_RE.test(lower)) return true;
  const base = stripVendorPrefix(lower);
  if (FORBIDDEN_CSS_PROPERTIES.has(lower) || FORBIDDEN_CSS_PROPERTIES.has(base)) return true;
  if (base.startsWith("view-transition-") || base.startsWith("position-try-")) return true;
  return false;
}

function isForbiddenCssFunction(name: string): boolean {
  const lower = name.toLowerCase();
  return FORBIDDEN_CSS_FUNCTION_SET.has(lower) || FORBIDDEN_CSS_FUNCTION_SET.has(stripVendorPrefix(lower));
}

/* -------------------------------------------------------------------------- */
/* Bounded Static Inline Raster Images (PNG / JPEG / WebP only — NO SVG/GIF)  */
/* -------------------------------------------------------------------------- */

const INLINE_DATA_IMAGE_RE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function decodeBase64Bytes(base64: string): Uint8Array | null {
  if (base64.length === 0 || base64.length % 4 !== 0) return null;
  const pad = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const outLen = (base64.length / 4) * 3 - pad;
  const out = new Uint8Array(outLen);
  let oi = 0;
  for (let i = 0; i < base64.length; i += 4) {
    const a = B64_ALPHABET.indexOf(base64[i]!);
    const b = B64_ALPHABET.indexOf(base64[i + 1]!);
    const cChar = base64[i + 2]!;
    const dChar = base64[i + 3]!;
    const c = cChar === "=" ? 0 : B64_ALPHABET.indexOf(cChar);
    const d = dChar === "=" ? 0 : B64_ALPHABET.indexOf(dChar);
    if (a < 0 || b < 0 || c < 0 || d < 0) return null;
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    if (oi < outLen) out[oi++] = (triple >>> 16) & 0xff;
    if (oi < outLen) out[oi++] = (triple >>> 8) & 0xff;
    if (oi < outLen) out[oi++] = triple & 0xff;
  }
  return out;
}

const asciiAt = (bytes: Uint8Array, at: number, text: string): boolean => {
  for (let i = 0; i < text.length; i++) {
    if (bytes[at + i] !== text.charCodeAt(i)) return false;
  }
  return true;
};

const findAscii = (bytes: Uint8Array, text: string, from: number): number => {
  for (let i = from; i + text.length <= bytes.length; i++) {
    if (asciiAt(bytes, i, text)) return i;
  }
  return -1;
};

const be32 = (b: Uint8Array, at: number): number =>
  ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;

function readStaticImageSize(
  type: string,
  b: Uint8Array,
): { width: number; height: number } | null {
  if (type === "png") {
    if (
      b.length < 33 ||
      be32(b, 0) !== 0x89504e47 ||
      be32(b, 4) !== 0x0d0a1a0a ||
      !asciiAt(b, 12, "IHDR")
    ) {
      return null;
    }
    if (findAscii(b, "acTL", 8) >= 0) return null;
    return { width: be32(b, 16), height: be32(b, 20) };
  }
  if (type === "jpeg") {
    if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
    let at = 2;
    while (at + 9 < b.length) {
      if (b[at] !== 0xff) return null;
      const marker = b[at + 1]!;
      if (marker === 0xff) {
        at++;
        continue;
      }
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        return {
          height: (b[at + 5]! << 8) | b[at + 6]!,
          width: (b[at + 7]! << 8) | b[at + 8]!,
        };
      }
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        at += 2;
        continue;
      }
      const segLen = (b[at + 2]! << 8) | b[at + 3]!;
      if (segLen < 2) return null;
      at += 2 + segLen;
    }
    return null;
  }
  if (b.length < 30 || !asciiAt(b, 0, "RIFF") || !asciiAt(b, 8, "WEBP")) return null;
  if (findAscii(b, "ANIM", 12) >= 0 || findAscii(b, "ANMF", 12) >= 0) return null;
  if (asciiAt(b, 12, "VP8X")) {
    if ((b[20]! & 0x02) !== 0) return null;
    return {
      width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)),
      height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)),
    };
  }
  if (asciiAt(b, 12, "VP8 ")) {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return {
      width: (b[26]! | (b[27]! << 8)) & 0x3fff,
      height: (b[28]! | (b[29]! << 8)) & 0x3fff,
    };
  }
  if (asciiAt(b, 12, "VP8L")) {
    if (b[20] !== 0x2f) return null;
    const bits = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
  }
  return null;
}

/**
 * Validates a bounded static inline PNG / JPEG / WebP `data:` URL (<= 8,000 chars,
 * non-animated, <= 2048px side, <= 1M total pixels). Returns the URL if valid, else `undefined`.
 */
export function inlineImage(value: string): string | undefined {
  if (typeof value !== "string" || value.length > MAX_DATA_IMAGE_CHARS) return undefined;
  const match = INLINE_DATA_IMAGE_RE.exec(value);
  if (!match) return undefined;
  const bytes = decodeBase64Bytes(match[2]!);
  const size = bytes ? readStaticImageSize(match[1]!, bytes) : null;
  if (
    !size ||
    size.width < 1 ||
    size.height < 1 ||
    size.width > MAX_INLINE_IMAGE_SIDE ||
    size.height > MAX_INLINE_IMAGE_SIDE ||
    size.width * size.height > MAX_INLINE_IMAGE_PIXELS
  ) {
    return undefined;
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Token-Level Value Validation, Resource Extraction & Rewriting              */
/* -------------------------------------------------------------------------- */

export interface CssResources {
  readonly urls: readonly string[];
  readonly resourceFunction: boolean;
  readonly atRule: boolean;
  readonly script: boolean;
  readonly forbiddenValue: boolean;
}

function findMatchingParen(tokens: readonly CssToken[], openIdx: number): number {
  const stack: Array<"(" | "[" | "{"> = ["("];
  for (let i = openIdx + 1; i < tokens.length; i++) {
    const t = tokens[i]!.t;
    if (t === "(" || t === "function") {
      if (stack.length >= MAX_PAREN_DEPTH) return -1;
      stack.push("(");
    } else if (t === "[" || t === "{") {
      if (stack.length >= MAX_PAREN_DEPTH) return -1;
      stack.push(t);
    } else if (t === ")" || t === "]" || t === "}") {
      const expected = t === ")" ? "(" : t === "]" ? "[" : "{";
      if (stack.pop() !== expected) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

interface RewriteValueOptions {
  readonly allowLocalHash: boolean;
  readonly allowImportant: boolean;
  readonly idScope?: (rawId: string) => string | null;
  readonly urlIdFilter?: (rawId: string) => boolean;
  readonly animationKeyframes?: ReadonlySet<string>;
  readonly keyframePrefix?: string;
  readonly shapeBudget?: { used: number; readonly limit: number };
  readonly disallowSubstitution?: boolean;
}

interface RewriteValueResult {
  readonly ok: boolean;
  readonly tokens: CssToken[];
  readonly localIds: string[];
}

/** Validates `attr(...)` tokens strictly: only classic string `attr(name)` or safe scalar `type(<...>)` allowlist. */
function isValidAttrArgs(innerTokens: readonly CssToken[]): boolean {
  // Split at top-level comma (fallback value validated separately by caller's normal token loop)
  const commaIdx = innerTokens.findIndex((t) => t.t === "comma");
  const head = (commaIdx === -1 ? innerTokens : innerTokens.slice(0, commaIdx)).filter(
    (t) => t.t !== "ws",
  );
  if (head.length === 0 || head[0]!.t !== "ident" || hasUnsafeIdentChar(head[0]!.v)) return false;
  if (head.length === 1) return true; // classic CSS2 `attr(name)` (always <string>)
  // Optional bare type keyword: `attr(name string)` / `attr(name raw-string)` / `attr(name number)` etc.
  if (head.length === 2 && head[1]!.t === "ident") {
    return SAFE_ATTR_TYPES.has(head[1]!.v.toLowerCase());
  }
  // CSS Values 5 `attr(name type(<scalar>))` — strict scalar type allowlist only (no <custom-ident>, <url>, <image>, *, unions)
  if (
    head.length === 6 &&
    head[1]!.t === "function" &&
    head[1]!.v.toLowerCase() === "type" &&
    head[2]!.t === "delim" &&
    head[2]!.v === "<" &&
    head[3]!.t === "ident" &&
    SAFE_ATTR_TYPES.has(head[3]!.v.toLowerCase()) &&
    head[4]!.t === "delim" &&
    head[4]!.v === ">" &&
    head[5]!.t === ")"
  ) {
    return true;
  }
  return false;
}

function validateAndRewriteValueTokens(
  tokens: readonly CssToken[],
  opts: RewriteValueOptions,
): RewriteValueResult {
  const out: CssToken[] = [];
  const localIds: string[] = [];
  const stack: Array<"(" | "[" | "attr"> = [];
  let attrDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (
      tok.t === "bad-string" ||
      tok.t === "bad-url" ||
      tok.t === "{" ||
      tok.t === "}" ||
      tok.t === "semicolon" ||
      tok.t === "at-keyword"
    ) {
      return { ok: false, tokens: [], localIds: [] };
    }
    if (tok.t === "delim") {
      if (tok.v === "\\") return { ok: false, tokens: [], localIds: [] };
      if (attrDepth > 0 && tok.v === "*") return { ok: false, tokens: [], localIds: [] };
      if (tok.v === "!") {
        if (!opts.allowImportant || stack.length > 0) return { ok: false, tokens: [], localIds: [] };
        // Only trailing `!important` is permitted in `<style>` declarations
        let j = i + 1;
        while (j < tokens.length && tokens[j]!.t === "ws") j++;
        const next = tokens[j];
        if (!next || next.t !== "ident" || next.v.toLowerCase() !== "important") {
          return { ok: false, tokens: [], localIds: [] };
        }
        let k = j + 1;
        while (k < tokens.length && tokens[k]!.t === "ws") k++;
        if (k !== tokens.length) return { ok: false, tokens: [], localIds: [] };
        out.push(tok, { t: "ident", v: "important" });
        return { ok: stack.length === 0, tokens: out, localIds };
      }
      if (tok.v === "<") {
        // Reject `</` or `<!` anywhere in CSS values
        let j = i + 1;
        while (j < tokens.length && tokens[j]!.t === "ws") j++;
        const next = tokens[j];
        if (next && next.t === "delim" && (next.v === "/" || next.v === "!")) {
          return { ok: false, tokens: [], localIds: [] };
        }
      }
      out.push(tok);
      continue;
    }

    // Track balanced () and []
    if (tok.t === "(") {
      if (stack.length >= MAX_PAREN_DEPTH) return { ok: false, tokens: [], localIds: [] };
      stack.push("(");
      out.push(tok);
      continue;
    }
    if (tok.t === ")") {
      const top = stack.pop();
      if (top !== "(" && top !== "attr") return { ok: false, tokens: [], localIds: [] };
      if (top === "attr") attrDepth--;
      out.push(tok);
      continue;
    }
    if (tok.t === "[") {
      if (stack.length >= MAX_PAREN_DEPTH) return { ok: false, tokens: [], localIds: [] };
      stack.push("[");
      out.push(tok);
      continue;
    }
    if (tok.t === "]") {
      if (stack.pop() !== "[") return { ok: false, tokens: [], localIds: [] };
      out.push(tok);
      continue;
    }

    // Unquoted `url(...)` token (CSS Syntax L3 §4.3.6)
    if (tok.t === "url") {
      const rawUrl = tok.v;
      const localMatch = SAFE_LOCAL_HASH_RE.exec(rawUrl);
      if (localMatch && isValidElementId(localMatch[1]!)) {
        if (!opts.allowLocalHash) return { ok: false, tokens: [], localIds: [] };
        const rawId = localMatch[1]!;
        if (opts.urlIdFilter && !opts.urlIdFilter(rawId)) return { ok: false, tokens: [], localIds: [] };
        localIds.push(rawId);
        const scoped = opts.idScope ? opts.idScope(rawId) : rawId;
        if (!scoped) return { ok: false, tokens: [], localIds: [] };
        out.push({ t: "url", v: `#${scoped}` });
        continue;
      }
      const img = inlineImage(rawUrl);
      if (img) {
        out.push({ t: "url", v: img });
        continue;
      }
      return { ok: false, tokens: [], localIds: [] };
    }

    // Function token `<name>(`
    if (tok.t === "function") {
      if (hasUnsafeIdentChar(tok.v)) return { ok: false, tokens: [], localIds: [] };
      const fnLower = tok.v.toLowerCase();
      if (isForbiddenCssFunction(fnLower) || (fnLower !== "url" && stripVendorPrefix(fnLower) === "url")) {
        return { ok: false, tokens: [], localIds: [] };
      }
      // Quoted `url("...")` function: MUST contain ONLY a single string token + optional whitespace
      if (fnLower === "url") {
        const closeIdx = findMatchingParen(tokens, i);
        if (closeIdx === -1) return { ok: false, tokens: [], localIds: [] };
        let strTok: { readonly t: "string"; readonly v: string } | null = null;
        for (let k = i + 1; k < closeIdx; k++) {
          const arg = tokens[k]!;
          if (arg.t === "ws") continue;
          if (arg.t === "string" && strTok === null) {
            strTok = arg;
          } else {
            return { ok: false, tokens: [], localIds: [] };
          }
        }
        if (!strTok) return { ok: false, tokens: [], localIds: [] };
        const rawUrl = strTok.v.trim();
        const localMatch = SAFE_LOCAL_HASH_RE.exec(rawUrl);
        if (localMatch && isValidElementId(localMatch[1]!)) {
          if (!opts.allowLocalHash) return { ok: false, tokens: [], localIds: [] };
          const rawId = localMatch[1]!;
          if (opts.urlIdFilter && !opts.urlIdFilter(rawId)) return { ok: false, tokens: [], localIds: [] };
          localIds.push(rawId);
          const scoped = opts.idScope ? opts.idScope(rawId) : rawId;
          if (!scoped) return { ok: false, tokens: [], localIds: [] };
          out.push({ t: "url", v: `#${scoped}` });
          i = closeIdx;
          continue;
        }
        const img = inlineImage(rawUrl);
        if (img) {
          out.push({ t: "url", v: img });
          i = closeIdx;
          continue;
        }
        return { ok: false, tokens: [], localIds: [] };
      }
      // `attr(...)`: strict scalar type allowlist (blocks `type(<custom-ident>)`, `type(<url>)`, `type(*)`, keyword unions)
      if (stack.length >= MAX_PAREN_DEPTH) return { ok: false, tokens: [], localIds: [] };
      const baseFn = stripVendorPrefix(fnLower);
      if (
        opts.disallowSubstitution &&
        (CSS_SUBSTITUTION_FUNCTIONS.has(fnLower) || CSS_SUBSTITUTION_FUNCTIONS.has(baseFn))
      ) {
        return { ok: false, tokens: [], localIds: [] };
      }
      if (fnLower === "attr" || baseFn === "attr") {
        const closeIdx = findMatchingParen(tokens, i);
        if (closeIdx === -1 || !isValidAttrArgs(tokens.slice(i + 1, closeIdx))) {
          return { ok: false, tokens: [], localIds: [] };
        }
        stack.push("attr");
        attrDepth++;
      } else if (CSS_SHAPE_FUNCTIONS.has(baseFn)) {
        // Cap CSS geometry functions (`path()`, `polygon()`, `shape()`) per-call and per-sheet/style budget,
        // and block `var()` / `attr()` / `env()` / `if()` inside them to prevent custom-property expansion bombs.
        const closeIdx = findMatchingParen(tokens, i);
        if (closeIdx === -1) return { ok: false, tokens: [], localIds: [] };
        const inner = tokens.slice(i + 1, closeIdx);
        if (hasSubstitutionFunction(inner)) return { ok: false, tokens: [], localIds: [] };
        const innerLen = serializeTokens(inner).length;
        if (innerLen > MAX_CSS_SHAPE_CHARS) return { ok: false, tokens: [], localIds: [] };
        if (opts.shapeBudget) {
          opts.shapeBudget.used += innerLen;
          if (opts.shapeBudget.used > opts.shapeBudget.limit) {
            return { ok: false, tokens: [], localIds: [] };
          }
        }
        stack.push("(");
      } else {
        stack.push("(");
      }
      out.push(tok);
      continue;
    }

    // Ident token checks
    if (tok.t === "ident") {
      if (hasUnsafeIdentChar(tok.v)) return { ok: false, tokens: [], localIds: [] };
      const lower = tok.v.toLowerCase();
      if (attrDepth > 0 && (lower === "url" || lower === "image")) {
        return { ok: false, tokens: [], localIds: [] };
      }
      if (FORBIDDEN_CSS_IDENT_VALUES.has(lower)) {
        return { ok: false, tokens: [], localIds: [] };
      }
      // Reject bare `javascript:` / `vbscript:` / `data:` scheme tokens outside strings
      if (lower === "javascript" || lower === "vbscript" || lower === "data") {
        let j = i + 1;
        while (j < tokens.length && tokens[j]!.t === "ws") j++;
        if (j < tokens.length && tokens[j]!.t === "colon") {
          return { ok: false, tokens: [], localIds: [] };
        }
      }
      // Rename `@keyframes` references in `animation` / `animation-name`
      if (opts.animationKeyframes && opts.keyframePrefix && opts.animationKeyframes.has(tok.v)) {
        out.push({ t: "ident", v: `${opts.keyframePrefix}${tok.v}` });
        continue;
      }
      out.push(tok);
      continue;
    }

    if (tok.t === "dimension" && hasUnsafeIdentChar(tok.unit)) {
      return { ok: false, tokens: [], localIds: [] };
    }
    if (tok.t === "hash" && hasUnsafeIdentChar(tok.v)) {
      return { ok: false, tokens: [], localIds: [] };
    }

    out.push(tok);
  }

  return { ok: stack.length === 0, tokens: out, localIds };
}

/**
 * Inspects a CSS value or stylesheet via the CSS Syntax Level 3 tokenizer and reports any
 * `url(...)` arguments, blocked resource functions, disallowed at-rules, script schemes,
 * or forbidden values (`base-select`).
 */
export function cssResources(text: string): CssResources {
  const tokRes = tokenizeCss(text);
  const urls: string[] = [];
  let resourceFunction = !tokRes.ok;
  let atRule = false;
  let script = false;
  let forbiddenValue = false;

  const toks = tokRes.tokens;
  const pStack: Array<"(" | "attr"> = [];
  let attrDepth = 0;
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i]!;
    if (tok.t === "bad-url" || tok.t === "bad-string") {
      resourceFunction = true;
      continue;
    }
    if (tok.t === "(") {
      if (pStack.length >= MAX_PAREN_DEPTH) resourceFunction = true;
      else pStack.push("(");
      continue;
    }
    if (tok.t === ")") {
      const top = pStack.pop();
      if (top === "attr") attrDepth--;
      continue;
    }
    if (tok.t === "url") {
      urls.push(tok.v);
      continue;
    }
    if (tok.t === "at-keyword") {
      const lower = tok.v.toLowerCase();
      if (FORBIDDEN_AT_RULES.has(lower) || FORBIDDEN_AT_RULES.has(stripVendorPrefix(lower))) {
        atRule = true;
      }
      continue;
    }
    if (tok.t === "function") {
      if (hasUnsafeIdentChar(tok.v)) {
        resourceFunction = true;
        if (pStack.length < MAX_PAREN_DEPTH) pStack.push("(");
        continue;
      }
      const lower = tok.v.toLowerCase();
      if (isForbiddenCssFunction(lower) || (lower !== "url" && stripVendorPrefix(lower) === "url")) {
        resourceFunction = true;
        if (pStack.length < MAX_PAREN_DEPTH) pStack.push("(");
        continue;
      }
      if (lower === "url") {
        const closeIdx = findMatchingParen(toks, i);
        if (closeIdx === -1) {
          resourceFunction = true;
          continue;
        }
        let strVal: string | null = null;
        let extra = false;
        for (let k = i + 1; k < closeIdx; k++) {
          const arg = toks[k]!;
          if (arg.t === "ws") continue;
          if (arg.t === "string" && strVal === null) strVal = arg.v;
          else extra = true;
        }
        if (strVal !== null && !extra) urls.push(strVal);
        else resourceFunction = true;
        i = closeIdx;
        continue;
      }
      if (pStack.length >= MAX_PAREN_DEPTH) {
        resourceFunction = true;
        continue;
      }
      const baseFn = stripVendorPrefix(lower);
      if (lower === "attr" || baseFn === "attr") {
        const closeIdx = findMatchingParen(toks, i);
        if (closeIdx === -1 || !isValidAttrArgs(toks.slice(i + 1, closeIdx))) {
          resourceFunction = true;
        }
        pStack.push("attr");
        attrDepth++;
      } else if (CSS_SHAPE_FUNCTIONS.has(baseFn)) {
        const closeIdx = findMatchingParen(toks, i);
        const inner = closeIdx === -1 ? null : toks.slice(i + 1, closeIdx);
        if (!inner || hasSubstitutionFunction(inner) || serializeTokens(inner).length > MAX_CSS_SHAPE_CHARS) {
          forbiddenValue = true;
        }
        pStack.push("(");
      } else {
        pStack.push("(");
      }
      continue;
    }
    if (tok.t === "delim" && tok.v === "*" && attrDepth > 0) {
      resourceFunction = true;
      continue;
    }
    if (tok.t === "ident") {
      if (hasUnsafeIdentChar(tok.v)) forbiddenValue = true;
      const lower = tok.v.toLowerCase();
      if (attrDepth > 0 && (lower === "url" || lower === "image")) resourceFunction = true;
      if (FORBIDDEN_CSS_IDENT_VALUES.has(lower)) forbiddenValue = true;
      if (lower === "javascript" || lower === "vbscript" || lower === "data") {
        let j = i + 1;
        while (j < toks.length && toks[j]!.t === "ws") j++;
        if (j < toks.length && toks[j]!.t === "colon") script = true;
      }
    }
  }

  return { urls, resourceFunction, atRule, script, forbiddenValue };
}

/**
 * Extracts all validated local SVG fragment IDs referenced via `url(#id)` inside a CSS
 * value or stylesheet (tokenized per CSS Syntax Level 3). Used by the unified SVG reference graph.
 */
export function extractLocalCssUrlIds(text: string): string[] {
  const tokRes = tokenizeCss(text);
  const ids: string[] = [];
  const seen = new Set<string>();
  const record = (rawUrl: string) => {
    const m = SAFE_LOCAL_HASH_RE.exec(rawUrl.trim());
    if (m && isValidElementId(m[1]!) && !seen.has(m[1]!)) {
      seen.add(m[1]!);
      ids.push(m[1]!);
    }
  };
  const toks = tokRes.tokens;
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i]!;
    if (tok.t === "url") {
      record(tok.v);
    } else if (tok.t === "function" && tok.v.toLowerCase() === "url") {
      const closeIdx = findMatchingParen(toks, i);
      if (closeIdx === -1) continue;
      let strVal: string | null = null;
      let extra = false;
      for (let k = i + 1; k < closeIdx; k++) {
        const arg = toks[k]!;
        if (arg.t === "ws") continue;
        if (arg.t === "string" && strVal === null) strVal = arg.v;
        else extra = true;
      }
      if (strVal !== null && !extra) record(strVal);
      i = closeIdx;
    }
  }
  return ids;
}

export function hasUnsafeCssValue(value: string, allowLocalHash = true): boolean {
  if (value.length > MAX_STYLE_VALUE_CHARS) return true;
  const tokRes = tokenizeCss(value);
  if (!tokRes.ok) return true;
  const res = validateAndRewriteValueTokens(tokRes.tokens, {
    allowLocalHash,
    allowImportant: false,
  });
  return !res.ok;
}

export function renameAnimations(
  value: string,
  names: ReadonlySet<string>,
  prefix: string,
): string {
  if (!prefix || names.size === 0) return value;
  const tokRes = tokenizeCss(value);
  if (!tokRes.ok) return value;
  const out = tokRes.tokens.map((tok) =>
    tok.t === "ident" && names.has(tok.v) ? { t: "ident" as const, v: `${prefix}${tok.v}` } : tok,
  );
  return serializeTokens(out);
}

/* -------------------------------------------------------------------------- */
/* Inline `style={{ ... }}` Sanitizer (Token-Validated + Re-Serialized)       */
/* -------------------------------------------------------------------------- */

export interface CssShapeBudget {
  used: number;
  readonly limit: number;
}

export interface SanitizeStyleOptions {
  readonly scopePrefix?: string;
  readonly idScope?: (rawId: string) => string | null;
  readonly urlIdFilter?: (rawId: string) => boolean;
  readonly keyframes?: readonly string[];
  readonly maxProps?: number;
  readonly allowLocalHash?: boolean;
  /** Optional shared card-wide budget for CSS `path()` / `polygon()` / `shape()` geometry chars. */
  readonly shapeBudget?: CssShapeBudget;
}

export interface SanitizeStyleResult {
  readonly style: Record<string, string | number>;
  readonly dropped: string[];
  readonly truncated: boolean;
}

export function sanitizeStyleObject(
  rawStyle: unknown,
  options: SanitizeStyleOptions = {},
): SanitizeStyleResult | null {
  if (typeof rawStyle !== "object" || rawStyle === null || Array.isArray(rawStyle)) return null;
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(rawStyle);
  } catch {
    return null;
  }
  if (proto !== Object.prototype && proto !== null) return null;

  const maxProps = options.maxProps ?? MAX_STYLE_PROPS;
  const scopePrefix = options.scopePrefix ?? "";
  const idScope = options.idScope ?? ((id: string) => defaultScopeId(scopePrefix, id));
  const kfSet =
    options.keyframes && options.keyframes.length > 0 ? new Set(options.keyframes) : undefined;
  const allowLocalHash = options.allowLocalHash !== false;

  const out: Record<string, string | number> = {};
  const dropped: string[] = [];
  let truncated = false;
  let kept = 0;
  const shapeBudget = options.shapeBudget ?? { used: 0, limit: MAX_CSS_SHAPE_TOTAL_CHARS };

  let keys: string[];
  try {
    keys = Object.keys(rawStyle);
  } catch {
    return null;
  }

  for (const key of keys) {
    if (kept >= maxProps) {
      truncated = true;
      break;
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(rawStyle, key);
    } catch {
      dropped.push(key);
      continue;
    }
    if (!desc || !("value" in desc)) {
      dropped.push(key);
      continue;
    }
    const rawVal = desc.value;
    if (rawVal === undefined || rawVal === null) continue;
    const canon = canonicalizeInlineStyleKey(key);
    if (!canon) {
      dropped.push(key);
      continue;
    }
    const { kebab: normProp, outKey } = canon;
    const baseProp = stripVendorPrefix(normProp);

    if (typeof rawVal === "number") {
      if (Number.isFinite(rawVal)) {
        out[outKey] = rawVal;
        kept++;
      } else {
        dropped.push(key);
      }
      continue;
    }
    if (typeof rawVal !== "string") {
      dropped.push(key);
      continue;
    }
    if (rawVal.length > MAX_STYLE_VALUE_CHARS) {
      dropped.push(key);
      continue;
    }

    const tokRes = tokenizeCss(rawVal);
    if (!tokRes.ok) {
      dropped.push(key);
      continue;
    }
    const isAnim = baseProp === "animation" || baseProp === "animation-name";
    const rewritten = validateAndRewriteValueTokens(tokRes.tokens, {
      allowLocalHash,
      allowImportant: false,
      idScope,
      urlIdFilter: options.urlIdFilter,
      animationKeyframes: isAnim ? kfSet : undefined,
      keyframePrefix: scopePrefix,
      shapeBudget,
      disallowSubstitution: CSS_SHAPE_PROPERTIES.has(baseProp),
    });
    if (!rewritten.ok) {
      dropped.push(key);
      continue;
    }
    // Always emit canonically re-serialized token output under canonical `outKey` — never raw author input.
    // Assert `valStr === valStr.trim()` so React's inline `.trim()` is strictly a no-op.
    const valStr = serializeTokens(rewritten.tokens);
    if (outKey.startsWith("--")) {
      if (valStr === "") {
        out[outKey] = " ";
        kept++;
        continue;
      }
      if (valStr !== valStr.trim()) {
        dropped.push(key);
        continue;
      }
      out[outKey] = valStr;
      kept++;
      continue;
    }
    if (!valStr || valStr !== valStr.trim()) {
      dropped.push(key);
      continue;
    }
    out[outKey] = valStr;
    kept++;
  }

  return { style: out, dropped, truncated };
}

/* -------------------------------------------------------------------------- */
/* `<style>` Token-Only Parser, Selector Scoper & Canonical Emitter           */
/* -------------------------------------------------------------------------- */

export interface ScopedCss {
  readonly css: string;
  readonly keyframes: readonly string[];
  readonly droppedCount: number;
}

const COMBINATORS = new Set([">", "+", "~"]);
const FORBIDDEN_PSEUDO_CLASSES = new Set(["host", "host-context", "backdrop", "picker"]);

function findMatchingClose(
  tokens: readonly CssToken[],
  openIdx: number,
  openKind: "{" | "(" | "[",
): number {
  const stack: Array<"{" | "(" | "["> = [openKind];
  for (let i = openIdx + 1; i < tokens.length; i++) {
    const t = tokens[i]!.t;
    if (t === "{" || t === "(" || t === "[") {
      if (stack.length >= MAX_PAREN_DEPTH) return -1;
      stack.push(t);
    } else if (t === "function") {
      if (stack.length >= MAX_PAREN_DEPTH) return -1;
      stack.push("(");
    } else if (t === "}" || t === ")" || t === "]") {
      const expected = t === "}" ? "{" : t === ")" ? "(" : "[";
      if (stack.pop() !== expected) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelTokens(
  tokens: readonly CssToken[],
  sep: "comma" | "semicolon",
): CssToken[][] {
  const parts: CssToken[][] = [];
  let cur: CssToken[] = [];
  const stack: Array<"(" | "[" | "{"> = [];
  for (const tok of tokens) {
    if (tok.t === "(" || tok.t === "function") stack.push("(");
    else if (tok.t === "[" || tok.t === "{") stack.push(tok.t);
    else if (tok.t === ")" || tok.t === "]" || tok.t === "}") {
      const expected = tok.t === ")" ? "(" : tok.t === "]" ? "[" : "{";
      if (stack.length > 0 && stack[stack.length - 1] === expected) stack.pop();
    } else if (tok.t === sep && stack.length === 0) {
      parts.push(cur);
      cur = [];
      continue;
    }
    cur.push(tok);
  }
  parts.push(cur);
  return parts;
}

/**
 * Validates and rewrites a single selector token sequence (recursively inside `:not(...)` /
 * `:is(...)` / `:where(...)` / `:has(...)`), scoping `.class`, `#id`, and `[name=]` / `[id=]` /
 * `[for=]` / `[href="#..."]` attribute selectors on tokens.
 */
function rewriteSelectorFragment(
  tokens: readonly CssToken[],
  idPrefix: string,
  rewriteIds: boolean,
  idScope: (rawId: string) => string | null,
  classMapper: (rawClass: string) => string,
  allowNestedPseudo: boolean,
  depth = 0,
): CssToken[] | null {
  if (depth > MAX_PAREN_DEPTH) return null;
  const out: CssToken[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (
      tok.t === "bad-string" ||
      tok.t === "bad-url" ||
      tok.t === "{" ||
      tok.t === "}" ||
      tok.t === "semicolon" ||
      tok.t === "at-keyword" ||
      tok.t === "url"
    ) {
      return null;
    }
    if (tok.t === "delim" && (tok.v === "&" || tok.v === "\\")) return null;
    if (tok.t === "delim" && tok.v === "<") return null;
    if (
      (tok.t === "ident" && hasUnsafeIdentChar(tok.v)) ||
      (tok.t === "hash" && hasUnsafeIdentChar(tok.v)) ||
      (tok.t === "dimension" && hasUnsafeIdentChar(tok.unit))
    ) {
      return null;
    }

    // Attribute selector `[...]` — rewrite exact `=` matches on `name`, `id`, `for`, `href="#..."`
    if (tok.t === "[") {
      const closeIdx = findMatchingClose(tokens, i, "[");
      if (closeIdx === -1) return null;
      const inner = tokens.slice(i + 1, closeIdx);
      const rewrittenAttr = rewriteAttrSelectorTokens(inner, rewriteIds, idScope);
      if (!rewrittenAttr) return null;
      out.push({ t: "[" }, ...rewrittenAttr, { t: "]" });
      i = closeIdx;
      continue;
    }
    if (tok.t === "]" || tok.t === ")") return null;

    // Pseudo-element `::name` (strict allowlist!) or pseudo-class `:name` / `:fn(...)`
    if (tok.t === "colon") {
      const next = tokens[i + 1];
      if (!next) return null;
      if (next.t === "colon") {
        // Pseudo-element `::...` — MUST be a bare ident in `ALLOWED_PSEUDO_ELEMENTS` (no functional `::picker(...)`)
        const pe = tokens[i + 2];
        if (!pe || pe.t !== "ident" || !ALLOWED_PSEUDO_ELEMENTS.has(pe.v.toLowerCase())) {
          return null;
        }
        out.push({ t: "colon" }, { t: "colon" }, { t: "ident", v: pe.v.toLowerCase() });
        i += 2;
        continue;
      }
      if (next.t === "ident") {
        if (hasUnsafeIdentChar(next.v)) return null;
        const lower = next.v.toLowerCase();
        if (FORBIDDEN_PSEUDO_CLASSES.has(lower) || lower.startsWith("view-transition")) {
          return null;
        }
        out.push({ t: "colon" }, next);
        i++;
        continue;
      }
      if (next.t === "function") {
        if (hasUnsafeIdentChar(next.v)) return null;
        const fnLower = next.v.toLowerCase();
        if (FORBIDDEN_PSEUDO_CLASSES.has(fnLower) || isForbiddenCssFunction(fnLower)) return null;
        const closeIdx = findMatchingClose(tokens, i + 1, "(");
        if (closeIdx === -1) return null;
        const inner = tokens.slice(i + 2, closeIdx);
        if (
          allowNestedPseudo &&
          (fnLower === "not" || fnLower === "is" || fnLower === "where" || fnLower === "has")
        ) {
          const branches = splitTopLevelTokens(inner, "comma");
          const outInner: CssToken[] = [];
          for (let b = 0; b < branches.length; b++) {
            const rawBranch = branches[b]!;
            // P1-4: Reject leading sibling combinators (`+` / `~`) inside `:has(...)` so `:root:has(~ ...)` cannot probe sibling host chrome.
            if (fnLower === "has") {
              let k = 0;
              while (k < rawBranch.length && rawBranch[k]!.t === "ws") k++;
              const firstTok = rawBranch[k];
              if (firstTok && firstTok.t === "delim" && (firstTok.v === "+" || firstTok.v === "~")) {
                return null;
              }
            }
            const sub = rewriteSelectorFragment(
              rawBranch,
              idPrefix,
              rewriteIds,
              idScope,
              classMapper,
              true,
              depth + 1,
            );
            if (!sub || sub.length === 0) return null;
            if (b > 0) outInner.push({ t: "comma" });
            outInner.push(...sub);
          }
          out.push({ t: "colon" }, { t: "function", v: fnLower }, ...outInner, { t: ")" });
        } else if (fnLower === "nth-child" || fnLower === "nth-last-child") {
          // P1-1: Validate `An+B` prefix and recursively scope any `of <selector-list>` tail.
          let ofIdx = -1;
          let pD = 0;
          let bD = 0;
          for (let k = 0; k < inner.length; k++) {
            const it = inner[k]!;
            if (it.t === "(" || it.t === "function") pD++;
            else if (it.t === ")") pD = Math.max(0, pD - 1);
            else if (it.t === "[") bD++;
            else if (it.t === "]") bD = Math.max(0, bD - 1);
            else if (pD === 0 && bD === 0 && it.t === "ident" && it.v.toLowerCase() === "of") {
              ofIdx = k;
              break;
            }
          }
          const anbTokens = ofIdx === -1 ? inner : inner.slice(0, ofIdx);
          for (const it of anbTokens) {
            const okAnb =
              it.t === "ws" ||
              it.t === "number" ||
              it.t === "dimension" ||
              (it.t === "delim" && (it.v === "+" || it.v === "-")) ||
              (it.t === "ident" && /^(?:odd|even|[+-]?n(?:[+-]\d+)?)$/i.test(it.v));
            if (!okAnb) return null;
          }
          const outInner: CssToken[] = [...anbTokens];
          if (ofIdx !== -1) {
            if (!allowNestedPseudo) return null;
            const ofTail = inner.slice(ofIdx + 1);
            const branches = splitTopLevelTokens(ofTail, "comma");
            if (branches.length === 0) return null;
            outInner.push({ t: "ident", v: "of" }, { t: "ws" });
            for (let b = 0; b < branches.length; b++) {
              const sub = rewriteSelectorFragment(
                branches[b]!,
                idPrefix,
                rewriteIds,
                idScope,
                classMapper,
                true,
                depth + 1,
              );
              if (!sub || sub.length === 0) return null;
              if (b > 0) outInner.push({ t: "comma" });
              outInner.push(...sub);
            }
          }
          out.push({ t: "colon" }, { t: "function", v: fnLower }, ...outInner, { t: ")" });
        } else if (fnLower === "nth-of-type" || fnLower === "nth-last-of-type") {
          for (const it of inner) {
            const okAnb =
              it.t === "ws" ||
              it.t === "number" ||
              it.t === "dimension" ||
              (it.t === "delim" && (it.v === "+" || it.v === "-")) ||
              (it.t === "ident" && /^(?:odd|even|[+-]?n(?:[+-]\d+)?)$/i.test(it.v));
            if (!okAnb) return null;
          }
          out.push({ t: "colon" }, { t: "function", v: fnLower }, ...inner, { t: ")" });
        } else if (fnLower === "lang" || fnLower === "dir") {
          for (const it of inner) {
            const okArg =
              it.t === "ws" ||
              it.t === "comma" ||
              (it.t === "ident" && /^[A-Za-z0-9-]{1,32}$/.test(it.v)) ||
              (it.t === "string" && /^[A-Za-z0-9*-]{1,32}$/.test(it.v));
            if (!okArg) return null;
          }
          out.push({ t: "colon" }, { t: "function", v: fnLower }, ...inner, { t: ")" });
        } else {
          // Fail closed on unknown functional pseudo-classes (`:-webkit-any`, `:-moz-any`, `:matches`, etc.).
          return null;
        }
        i = closeIdx;
        continue;
      }
      return null;
    }

    // Class selector `.foo`
    if (tok.t === "delim" && tok.v === ".") {
      const next = tokens[i + 1];
      if (!next || next.t !== "ident") return null;
      if (idPrefix && !CLASS_TOKEN_RE.test(next.v)) return null;
      const mapped = idPrefix ? classMapper(next.v) : next.v;
      out.push({ t: "delim", v: "." }, { t: "ident", v: mapped });
      i++;
      continue;
    }

    // ID selector `#foo`
    if (tok.t === "hash") {
      if (!tok.id) return null;
      if (rewriteIds) {
        const scoped = idScope(tok.v);
        if (!scoped) return null;
        out.push({ t: "hash", v: scoped, id: true });
      } else {
        if (!isValidElementId(tok.v)) return null;
        out.push(tok);
      }
      continue;
    }

    // Standalone `(` or `function` is invalid in selector outside `:fn(...)`
    if (tok.t === "(" || tok.t === "function") return null;

    out.push(tok);
  }

  return out;
}

function rewriteAttrSelectorTokens(
  inner: readonly CssToken[],
  rewriteIds: boolean,
  idScope: (rawId: string) => string | null,
): CssToken[] | null {
  // Reject dangerous tokens inside `[...]`
  for (const tok of inner) {
    if (
      tok.t === "bad-string" ||
      tok.t === "bad-url" ||
      tok.t === "url" ||
      tok.t === "{" ||
      tok.t === "}" ||
      tok.t === "semicolon" ||
      tok.t === "at-keyword" ||
      (tok.t === "delim" && (tok.v === "<" || tok.v === "\\")) ||
      (tok.t === "ident" && hasUnsafeIdentChar(tok.v)) ||
      (tok.t === "function" && hasUnsafeIdentChar(tok.v)) ||
      (tok.t === "hash" && hasUnsafeIdentChar(tok.v)) ||
      (tok.t === "dimension" && hasUnsafeIdentChar(tok.unit))
    ) {
      return null;
    }
  }
  const nonWs: CssToken[] = inner.filter((t) => t.t !== "ws");
  if (nonWs.length === 0 || nonWs[0]!.t !== "ident") return null;
  const attrLower = nonWs[0]!.v.toLowerCase();

  // P1-3: Block attribute selectors probing host markers (`[data-sprout-*]`) or raw `[class*=/~=/...]`.
  if (attrLower.startsWith("data-sprout") || attrLower.startsWith("data-raft")) return null;
  const isScopedAttr = attrLower === "name" || attrLower === "id" || attrLower === "for";
  if (attrLower === "class") return null;
  if (isScopedAttr && nonWs.length > 1) {
    // Only exact `=` matching on valid scoped element IDs is allowed (blocks `[id="ctl_0"]` & `[id^="sp_"]`).
    if (
      nonWs.length < 3 ||
      nonWs[1]!.t !== "delim" ||
      nonWs[1]!.v !== "=" ||
      (nonWs[2]!.t !== "string" && nonWs[2]!.t !== "ident")
    ) {
      return null;
    }
    const valTok = nonWs[2]!;
    if (!isValidElementId(valTok.v)) return null;
    const scoped = rewriteIds ? idScope(valTok.v) : valTok.v;
    if (!scoped) return null;
    const rebuilt: CssToken[] = [nonWs[0]!, nonWs[1]!, { t: valTok.t, v: scoped }];
    if (nonWs.length > 3) {
      if (
        nonWs.length === 4 &&
        nonWs[3]!.t === "ident" &&
        (nonWs[3]!.v === "i" || nonWs[3]!.v === "I" || nonWs[3]!.v === "s" || nonWs[3]!.v === "S")
      ) {
        rebuilt.push({ t: "ws" }, nonWs[3]!);
      } else {
        return null;
      }
    }
    return rebuilt;
  }

  // Rewrite exact `=` matches on `href="#..."`
  if (
    rewriteIds &&
    attrLower === "href" &&
    nonWs.length >= 3 &&
    nonWs[1]!.t === "delim" &&
    nonWs[1]!.v === "=" &&
    nonWs[2]!.t === "string"
  ) {
    const valTok = nonWs[2]!;
    let nextValTok: CssToken = valTok;
    const m = SAFE_LOCAL_HASH_RE.exec(valTok.v);
    if (m && isValidElementId(m[1]!)) {
      const scoped = idScope(m[1]!);
      if (scoped) nextValTok = { t: "string", v: `#${scoped}` };
    }
    const rebuilt: CssToken[] = [nonWs[0]!, nonWs[1]!, nextValTok];
    if (nonWs.length > 3) {
      if (
        nonWs.length === 4 &&
        nonWs[3]!.t === "ident" &&
        (nonWs[3]!.v === "i" || nonWs[3]!.v === "I" || nonWs[3]!.v === "s" || nonWs[3]!.v === "S")
      ) {
        rebuilt.push({ t: "ws" }, nonWs[3]!);
      } else {
        return null;
      }
    }
    return rebuilt;
  }

  return [...inner];
}

function isRootTargetAt(tokens: readonly CssToken[], idx: number): number {
  const t0 = tokens[idx];
  if (!t0) return 0;
  if (t0.t === "ident") {
    const lower = t0.v.toLowerCase();
    if (lower === "html" || lower === "body") return 1;
  }
  if (t0.t === "colon") {
    const t1 = tokens[idx + 1];
    if (t1 && t1.t === "ident" && t1.v.toLowerCase() === "root") return 2;
  }
  return 0;
}

function scopeSingleSelector(
  rawTokens: readonly CssToken[],
  scopeClass: string,
  idPrefix: string,
  rewriteIds: boolean,
  idScope: (rawId: string) => string | null,
  classMapper: (rawClass: string) => string,
): { readonly selector: string; readonly targetsRootDirectly: boolean } | null {
  let start = 0;
  let end = rawTokens.length;
  while (start < end && rawTokens[start]!.t === "ws") start++;
  while (end > start && rawTokens[end - 1]!.t === "ws") end--;
  if (start >= end) return null;

  const trimmed = rawTokens.slice(start, end);

  // Reject leading combinators (`~ *`, `+ *`, `> div`) so they can never attach as siblings to `.scopeClass`
  const first = trimmed[0]!;
  if (first.t === "delim" && COMBINATORS.has(first.v)) return null;
  // Reject trailing combinators (`div >`)
  const last = trimmed[trimmed.length - 1]!;
  if (last.t === "delim" && COMBINATORS.has(last.v)) return null;

  // Validate & rewrite class / ID / attribute / pseudo tokens
  const rewritten = rewriteSelectorFragment(trimmed, idPrefix, rewriteIds, idScope, classMapper, true);
  if (!rewritten || rewritten.length === 0) return null;

  // Check top-level `:root`, `html`, `body` positions
  const rootLen = isRootTargetAt(rewritten, 0);
  if (rootLen > 0) {
    // Reject `:root ~ *`, `html + div`, `body ~ *` (any sibling combinator after leading root compound)
    let j = rootLen;
    let pDepth = 0;
    let bDepth = 0;
    let hasDescendantCombinator = false;
    while (j < rewritten.length) {
      const tk = rewritten[j]!;
      if (tk.t === "(" || tk.t === "function") pDepth++;
      else if (tk.t === ")") pDepth = Math.max(0, pDepth - 1);
      else if (tk.t === "[") bDepth++;
      else if (tk.t === "]") bDepth = Math.max(0, bDepth - 1);
      else if (pDepth === 0 && bDepth === 0) {
        if (tk.t === "ws") {
          let k = j + 1;
          while (k < rewritten.length && rewritten[k]!.t === "ws") k++;
          const next = rewritten[k];
          if (next && next.t === "delim" && (next.v === "+" || next.v === "~")) return null;
          hasDescendantCombinator = true;
          break; // reached descendant / child combinator safely inside root
        }
        if (tk.t === "delim" && (tk.v === "+" || tk.v === "~")) return null;
        if (tk.t === "delim" && tk.v === ">") {
          hasDescendantCombinator = true;
          break;
        }
      }
      j++;
    }

    // Reject nested `:root`/`html`/`body` after a combinator (e.g. `html body` or `:root > html`)
    if (hasDescendantCombinator) {
      let np = 0;
      let nb = 0;
      for (let i = j; i < rewritten.length; i++) {
        const tk = rewritten[i]!;
        if (tk.t === "(" || tk.t === "function") np++;
        else if (tk.t === ")") np = Math.max(0, np - 1);
        else if (tk.t === "[") nb++;
        else if (tk.t === "]") nb = Math.max(0, nb - 1);
        else if (np === 0 && nb === 0 && i > 0) {
          const prev = rewritten[i - 1]!;
          const afterSep = prev.t === "ws" || (prev.t === "delim" && COMBINATORS.has(prev.v));
          if (afterSep && isRootTargetAt(rewritten, i) > 0) return null;
        }
      }
    }

    const rest = rewritten.slice(rootLen);
    const selector = !scopeClass
      ? serializeTokens(rewritten)
      : serializeTokens([{ t: "delim", v: "." }, { t: "ident", v: scopeClass }, ...rest]);
    return { selector, targetsRootDirectly: !hasDescendantCombinator };
  }

  // Reject `:root`/`html`/`body` appearing after a combinator (e.g. `:not(.q) > html`)
  {
    let pDepth = 0;
    let bDepth = 0;
    for (let i = 0; i < rewritten.length; i++) {
      const tk = rewritten[i]!;
      if (tk.t === "(" || tk.t === "function") pDepth++;
      else if (tk.t === ")") pDepth = Math.max(0, pDepth - 1);
      else if (tk.t === "[") bDepth++;
      else if (tk.t === "]") bDepth = Math.max(0, bDepth - 1);
      else if (pDepth === 0 && bDepth === 0 && i > 0) {
        const prev = rewritten[i - 1]!;
        const afterSep = prev.t === "ws" || (prev.t === "delim" && COMBINATORS.has(prev.v));
        if (afterSep && isRootTargetAt(rewritten, i) > 0) return null;
      }
    }
  }

  if (!scopeClass) return { selector: serializeTokens(rewritten), targetsRootDirectly: false };
  const prefixed: CssToken[] = [
    { t: "delim", v: "." },
    { t: "ident", v: scopeClass },
    { t: "ws" },
    ...rewritten,
  ];
  return { selector: serializeTokens(prefixed), targetsRootDirectly: false };
}

function parseAndEmitDeclarations(
  blockTokens: readonly CssToken[],
  idScope: (rawId: string) => string | null,
  urlIdFilter: ((rawId: string) => boolean) | undefined,
  kfSet: ReadonlySet<string>,
  idPrefix: string,
  counters: { dropped: number; shapeBudget: { used: number; readonly limit: number } },
  targetsRootDirectly = false,
): string {
  const decls = splitTopLevelTokens(blockTokens, "semicolon");
  const emitted: string[] = [];

  for (const decl of decls) {
    let s = 0;
    let e = decl.length;
    while (s < e && decl[s]!.t === "ws") s++;
    while (e > s && decl[e - 1]!.t === "ws") e--;
    if (s >= e) continue;

    // Reject nested blocks (`{` / `}`) anywhere inside a declaration list
    let hasBrace = false;
    for (let k = s; k < e; k++) {
      if (decl[k]!.t === "{" || decl[k]!.t === "}") {
        hasBrace = true;
        break;
      }
    }
    if (hasBrace) {
      counters.dropped++;
      continue;
    }

    const nameTok = decl[s]!;
    if (nameTok.t !== "ident") {
      counters.dropped++;
      continue;
    }
    const rawProp = nameTok.v;
    const normProp = rawProp.startsWith("--") ? rawProp : rawProp.toLowerCase();
    if (!STYLE_PROP_NAME_RE.test(normProp) || isForbiddenCssProperty(normProp, false)) {
      counters.dropped++;
      continue;
    }

    const isCustom = normProp.startsWith("--");
    const baseProp = stripVendorPrefix(normProp);
    // P0-2: Block containment/layout breakout properties on direct `:root`/`html`/`body` rules.
    if (targetsRootDirectly && !isCustom && ROOT_FORBIDDEN_CSS_PROPERTIES.has(baseProp)) {
      counters.dropped++;
      continue;
    }

    let cIdx = s + 1;
    while (cIdx < e && decl[cIdx]!.t === "ws") cIdx++;
    if (cIdx >= e || decl[cIdx]!.t !== "colon") {
      counters.dropped++;
      continue;
    }

    const valTokens = decl.slice(cIdx + 1, e);
    // P1-6: Prevent exponential CSS `var()` doubling bombs and off-main-thread raster stalls.
    if (isCustom && countVarFunctions(valTokens) > 1) {
      counters.dropped++;
      continue;
    }
    if (!isCustom && !isSafeShadowOrFilterValue(baseProp, valTokens)) {
      counters.dropped++;
      continue;
    }
    const isAnim = baseProp === "animation" || baseProp === "animation-name";
    const rewritten = validateAndRewriteValueTokens(valTokens, {
      allowLocalHash: true,
      allowImportant: true,
      idScope,
      urlIdFilter,
      animationKeyframes: isAnim ? kfSet : undefined,
      keyframePrefix: idPrefix,
      shapeBudget: counters.shapeBudget,
      disallowSubstitution: CSS_SHAPE_PROPERTIES.has(baseProp),
    });
    if (!rewritten.ok || (!isCustom && rewritten.tokens.length === 0)) {
      counters.dropped++;
      continue;
    }

    const valStr = serializeTokens(rewritten.tokens);
    if (!valStr) {
      if (isCustom) {
        emitted.push(`${serializeIdent(normProp)}: `);
        continue;
      }
      counters.dropped++;
      continue;
    }
    emitted.push(`${serializeIdent(normProp)}:${valStr}`);
  }

  return emitted.join(";");
}

function collectKeyframesFromTokens(tokens: readonly CssToken[], depth = 0): string[] {
  if (depth > MAX_AT_RULE_DEPTH) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.t === "ws" || tok.t === "semicolon") {
      i++;
      continue;
    }
    if (tok.t === "at-keyword") {
      const atName = tok.v.toLowerCase();
      let j = i + 1;
      let pDepth = 0;
      let bDepth = 0;
      while (j < tokens.length) {
        const tk = tokens[j]!;
        if (tk.t === "(" || tk.t === "function") pDepth++;
        else if (tk.t === ")") pDepth = Math.max(0, pDepth - 1);
        else if (tk.t === "[") bDepth++;
        else if (tk.t === "]") bDepth = Math.max(0, bDepth - 1);
        else if (pDepth === 0 && bDepth === 0 && (tk.t === "{" || tk.t === "semicolon")) break;
        j++;
      }
      if (j >= tokens.length) break;
      if (tokens[j]!.t === "semicolon") {
        i = j + 1;
        continue;
      }
      const closeIdx = findMatchingClose(tokens, j, "{");
      if (closeIdx === -1) break;
      if (atName === "keyframes") {
        const prelude = tokens.slice(i + 1, j).filter((t) => t.t !== "ws");
        if (
          prelude.length === 1 &&
          prelude[0]!.t === "ident" &&
          !KEYFRAME_KEYWORDS.has(prelude[0]!.v.toLowerCase()) &&
          !seen.has(prelude[0]!.v)
        ) {
          seen.add(prelude[0]!.v);
          names.push(prelude[0]!.v);
        }
      } else if (ALLOWED_AT_RULES.has(atName)) {
        for (const n of collectKeyframesFromTokens(tokens.slice(j + 1, closeIdx), depth + 1)) {
          if (!seen.has(n)) {
            seen.add(n);
            names.push(n);
          }
        }
      }
      i = closeIdx + 1;
      continue;
    }
    // Skip qualified rule block
    let j = i;
    while (j < tokens.length && tokens[j]!.t !== "{" && tokens[j]!.t !== "semicolon") j++;
    if (j >= tokens.length) break;
    if (tokens[j]!.t === "semicolon") {
      i = j + 1;
    } else {
      const closeIdx = findMatchingClose(tokens, j, "{");
      if (closeIdx === -1) break;
      i = closeIdx + 1;
    }
  }
  return names;
}

function isValidKeyframeSelector(tokens: readonly CssToken[]): string | null {
  const branches = splitTopLevelTokens(tokens, "comma");
  const out: string[] = [];
  for (const b of branches) {
    const nonWs = b.filter((t) => t.t !== "ws");
    if (nonWs.length !== 1) return null;
    const tk = nonWs[0]!;
    if (tk.t === "percentage") {
      out.push(`${tk.v}%`);
    } else if (tk.t === "ident" && (tk.v.toLowerCase() === "from" || tk.v.toLowerCase() === "to")) {
      out.push(tk.v.toLowerCase());
    } else {
      return null;
    }
  }
  return out.length > 0 ? out.join(",") : null;
}

function scopeRuleListTokens(
  tokens: readonly CssToken[],
  scopeClass: string,
  idPrefix: string,
  rewriteIds: boolean,
  idScope: (rawId: string) => string | null,
  urlIdFilter: ((rawId: string) => boolean) | undefined,
  classMapper: (rawClass: string) => string,
  kfSet: ReadonlySet<string>,
  depth: number,
  counters: { dropped: number; shapeBudget: { used: number; readonly limit: number } },
): string[] {
  if (depth > MAX_AT_RULE_DEPTH) {
    counters.dropped++;
    return [];
  }
  const out: string[] = [];
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.t === "ws" || tok.t === "semicolon") {
      i++;
      continue;
    }
    if (tok.t === "{" || tok.t === "}") {
      counters.dropped++;
      i++;
      continue;
    }

    // At-rule
    if (tok.t === "at-keyword") {
      const atName = tok.v.toLowerCase();
      let j = i + 1;
      let pDepth = 0;
      let bDepth = 0;
      while (j < tokens.length) {
        const tk = tokens[j]!;
        if (tk.t === "(" || tk.t === "function") pDepth++;
        else if (tk.t === ")") pDepth = Math.max(0, pDepth - 1);
        else if (tk.t === "[") bDepth++;
        else if (tk.t === "]") bDepth = Math.max(0, bDepth - 1);
        else if (pDepth === 0 && bDepth === 0 && (tk.t === "{" || tk.t === "semicolon")) break;
        j++;
      }
      if (j >= tokens.length) {
        counters.dropped++;
        break;
      }
      if (tokens[j]!.t === "semicolon") {
        counters.dropped++;
        i = j + 1;
        continue;
      }
      const closeIdx = findMatchingClose(tokens, j, "{");
      if (closeIdx === -1) {
        counters.dropped++;
        break;
      }

      const preludeTokens = tokens.slice(i + 1, j);
      const bodyTokens = tokens.slice(j + 1, closeIdx);
      i = closeIdx + 1;

      if (!ALLOWED_AT_RULES.has(atName)) {
        counters.dropped++;
        continue;
      }

      if (atName === "keyframes") {
        const nonWs = preludeTokens.filter((t) => t.t !== "ws");
        if (
          nonWs.length !== 1 ||
          nonWs[0]!.t !== "ident" ||
          KEYFRAME_KEYWORDS.has(nonWs[0]!.v.toLowerCase())
        ) {
          counters.dropped++;
          continue;
        }
        const kfName = nonWs[0]!.v;
        const stops: string[] = [];
        let k = 0;
        while (k < bodyTokens.length) {
          if (bodyTokens[k]!.t === "ws" || bodyTokens[k]!.t === "semicolon") {
            k++;
            continue;
          }
          let open = k;
          while (open < bodyTokens.length && bodyTokens[open]!.t !== "{") open++;
          if (open >= bodyTokens.length) {
            counters.dropped++;
            break;
          }
          const stopClose = findMatchingClose(bodyTokens, open, "{");
          if (stopClose === -1) {
            counters.dropped++;
            break;
          }
          const stopSel = isValidKeyframeSelector(bodyTokens.slice(k, open));
          const stopBody = parseAndEmitDeclarations(
            bodyTokens.slice(open + 1, stopClose),
            idScope,
            urlIdFilter,
            kfSet,
            idPrefix,
            counters,
          );
          if (stopSel && stopBody) stops.push(`${stopSel}{${stopBody}}`);
          else counters.dropped++;
          k = stopClose + 1;
        }
        if (stops.length > 0) {
          out.push(`@keyframes ${serializeIdent(`${idPrefix}${kfName}`)}{${stops.join("")}}`);
        }
        continue;
      }

      // `@media`, `@supports`, `@container` — validate prelude on tokens & recurse
      const preludeCheck = validateAndRewriteValueTokens(preludeTokens, {
        allowLocalHash: false,
        allowImportant: false,
      });
      if (!preludeCheck.ok || preludeCheck.tokens.length === 0) {
        counters.dropped++;
        continue;
      }
      const preludeStr = serializeTokens(preludeCheck.tokens, { keepSpaceAfterColon: true });
      if (!preludeStr) {
        counters.dropped++;
        continue;
      }
      const innerRules = scopeRuleListTokens(
        bodyTokens,
        scopeClass,
        idPrefix,
        rewriteIds,
        idScope,
        urlIdFilter,
        classMapper,
        kfSet,
        depth + 1,
        counters,
      );
      if (innerRules.length > 0) {
        out.push(`@${atName} ${preludeStr}{${innerRules.join("")}}`);
      }
      continue;
    }

    // Qualified rule: `<selectors> { <declarations> }`
    let open = i;
    let pDepth = 0;
    let bDepth = 0;
    while (open < tokens.length) {
      const tk = tokens[open]!;
      if (tk.t === "(" || tk.t === "function") pDepth++;
      else if (tk.t === ")") pDepth = Math.max(0, pDepth - 1);
      else if (tk.t === "[") bDepth++;
      else if (tk.t === "]") bDepth = Math.max(0, bDepth - 1);
      else if (pDepth === 0 && bDepth === 0 && (tk.t === "{" || tk.t === "semicolon" || tk.t === "}")) {
        break;
      }
      open++;
    }
    if (open >= tokens.length || tokens[open]!.t !== "{") {
      counters.dropped++;
      i = open + 1;
      continue;
    }
    const closeIdx = findMatchingClose(tokens, open, "{");
    if (closeIdx === -1) {
      counters.dropped++;
      break;
    }

    const selListTokens = tokens.slice(i, open);
    const declTokens = tokens.slice(open + 1, closeIdx);
    i = closeIdx + 1;

    const rawSelectors = splitTopLevelTokens(selListTokens, "comma");
    const scopedSelectors: string[] = [];
    let targetsRootDirectly = false;
    for (const selToks of rawSelectors) {
      const scoped = scopeSingleSelector(selToks, scopeClass, idPrefix, rewriteIds, idScope, classMapper);
      if (scoped) {
        scopedSelectors.push(scoped.selector);
        if (scoped.targetsRootDirectly) targetsRootDirectly = true;
      } else {
        counters.dropped++;
      }
    }
    if (scopedSelectors.length === 0) continue;

    const declStr = parseAndEmitDeclarations(
      declTokens,
      idScope,
      urlIdFilter,
      kfSet,
      idPrefix,
      counters,
      targetsRootDirectly,
    );
    if (!declStr) continue;

    out.push(`${scopedSelectors.join(",")}{${declStr}}`);
  }

  return out;
}

/** Extracts `@keyframes` names declared in a stylesheet without executing any regex over strings. */
export function extractStyleKeyframes(text: string): string[] {
  if (typeof text !== "string" || text.length === 0 || text.length > MAX_STYLE_TEXT) return [];
  const input = text.replace(/^\uFEFF+/, "");
  const tokRes = tokenizeCss(input);
  if (!tokRes.ok) return [];
  return collectKeyframesFromTokens(tokRes.tokens);
}

/**
 * Tokenizes, validates, scopes, and canonically re-serializes a `<style>` stylesheet strictly
 * from CSS Syntax Level 3 tokens (never forwarding raw author input).
 *
 * - Strips comments once in the tokenizer (unterminated comments/strings/urls rejected).
 * - Scopes all selectors under `.${scopeClass}`, rewrites `:root`/`html`/`body` to `.${scopeClass}`,
 *   rejects root sibling combinators (`:root ~ *`, `html + *`) and leading combinators (`~ *`, `+ *`).
 * - Rewrites `.class`, `#id`, and `[name=]`/`[id=]`/`[for=]`/`[href="#..."]` attribute selectors.
 * - Enforces `ALLOWED_PSEUDO_ELEMENTS` allowlist, vendor-prefix-stripped forbidden properties & functions,
 *   and strict local `#id` / bounded inline raster `url(...)` rules.
 * - Joins rules compactly without extraneous newlines so canonical output of valid <=20 KB CSS stays <=20 KB.
 */
export function scopeCss(
  text: string,
  scopeClass: string,
  idPrefix: string,
  classMapper: (rawClass: string) => string = (c) => (idPrefix ? `${idPrefix}c-${c}` : c),
  idScope?: (rawId: string) => string | null,
  urlIdFilter?: (rawId: string) => boolean,
  shapeBudget?: CssShapeBudget,
  extraKeyframes?: readonly string[],
): ScopedCss {
  if (typeof text !== "string" || text.length === 0) {
    return { css: "", keyframes: [], droppedCount: 0 };
  }
  if (text.length > MAX_STYLE_TEXT) {
    return { css: "", keyframes: [], droppedCount: 1 };
  }

  // Strip leading UTF-8 BOMs (U+FEFF) per CSS Syntax L3 §3.3 (stylesheets only; never inline values).
  const input = text.replace(/^\uFEFF+/, "");
  const tokRes = tokenizeCss(input);
  if (!tokRes.ok) {
    return { css: "", keyframes: [], droppedCount: 1 };
  }

  const rewriteIds = Boolean(idPrefix || idScope);
  const effectiveIdScope = idScope ?? ((rawId: string) => defaultScopeId(idPrefix, rawId));
  const keyframes = collectKeyframesFromTokens(tokRes.tokens);
  const kfSet = new Set(keyframes);
  if (extraKeyframes) {
    for (const kf of extraKeyframes) kfSet.add(kf);
  }
  const counters = { dropped: 0, shapeBudget: shapeBudget ?? { used: 0, limit: MAX_CSS_SHAPE_TOTAL_CHARS } };

  const rules = scopeRuleListTokens(
    tokRes.tokens,
    scopeClass,
    idPrefix,
    rewriteIds,
    effectiveIdScope,
    urlIdFilter,
    classMapper,
    kfSet,
    0,
    counters,
  );

  // Enforce MAX_STYLE_TEXT on canonical unprefixed output (when `scopeClass === ""` and `idPrefix === ""`)
  // and generous bounded cap on scoped output so canonical sanitization always passes `validateVNodeTree`.
  const maxOut = scopeClass || idPrefix ? MAX_STYLE_TEXT * 3 : MAX_STYLE_TEXT;
  let css = "";
  for (const rule of rules) {
    if (css.length + rule.length > maxOut) {
      counters.dropped++;
      continue;
    }
    css += rule;
  }

  return { css, keyframes, droppedCount: counters.dropped };
}
