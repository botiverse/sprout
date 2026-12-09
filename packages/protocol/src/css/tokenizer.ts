import {
  MAX_CSS_TOKENS,
  MAX_PAREN_DEPTH,
} from "./constants.js";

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
export const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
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
export function consumeEscape(s: string, i: number): [string, number] {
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

export function findMatchingClose(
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

export function splitTopLevelTokens(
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
