import {
  SAFE_LOCAL_HASH_RE,
  SIMPLE_HASH_RE,
  SIMPLE_IDENT_RE,
  isUnsafeCssNonAsciiChar,
} from "./constants.js";
import { consumeEscape, isDigit, tokenizeCss } from './tokenizer.js';
import type { CssToken } from './tokenizer.js';

function escapeCharHex(cp: number): string {
  return `\\${cp.toString(16)} `;
}

export function serializeIdentBody(v: string): string {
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

export function serializeIdent(v: string): string {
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

export function serializeString(v: string): string {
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

export function serializeUrl(v: string): string {
  if (SAFE_LOCAL_HASH_RE.test(v)) return `url(${v})`;
  return `url(${serializeString(v)})`;
}

export function serializeSingleToken(tok: CssToken): string {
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

export function serializeTokens(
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
