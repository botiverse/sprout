/**
 * What a browser's CSS tokenizer makes of a text, as far as the resource rule needs it
 * (CSS Syntax Level 3, sections 4.3.7 "consume an escaped code point" and 4.3.4 / 4.3.6).
 *
 * A check that looks for `url(` in the text AS WRITTEN is not a check: `u\72l(x)`,
 * `\75rl(x)`, `\000075 rl(x)` and `ur\l(x)` are all the function `url` to a browser.
 * So every resource check runs on the DECODED text (decodeCssEscapes), with comments
 * removed, in lower case, and it is quote-blind: a resource function's name anywhere in
 * the decoded text counts, also inside a string. That refuses a little too much
 * (`content: "url(x)"`, which loads nothing) and cannot be fooled about where a string
 * ends.
 *
 * On top of that, a declaration is refused when it has an escape outside a quoted
 * string (cssShape): no property of the things an agent writes needs one, and it removes
 * the question of whether this decoder and the browser's agree about an identifier.
 * Escapes inside a quoted string (`content: "\201C"`) stay legal.
 *
 * This is not a CSS parser. It answers "may this text name something to load", and
 * says yes when in doubt.
 */

const isHex = (ch: string | undefined): boolean => ch !== undefined && /^[0-9a-fA-F]$/.test(ch);
/** CSS white space after preprocessing (CR, FF and CRLF are a newline). */
const isSpace = (ch: string | undefined): boolean => ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
const isNewline = (ch: string | undefined): boolean => ch === "\n" || ch === "\r" || ch === "\f";

/**
 * Every escape replaced by the code point it stands for:
 *  - `\` + 1 to 6 hex digits + at most ONE white space (CRLF counts as one): that code
 *    point; 0, a surrogate or anything above U+10FFFF is U+FFFD;
 *  - `\` + a newline: nothing (a line continuation inside a string; not an escape
 *    outside one, where cssShape refuses it anyway);
 *  - `\` + any other character: that character;
 *  - `\` at the end of the text: U+FFFD.
 * NUL is U+FFFD (the tokenizer's preprocessing).
 */
export function decodeCssEscapes(text: string): string {
  if (!text.includes("\\") && !text.includes("\0")) return text;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\0") {
      out += "�";
      continue;
    }
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = text[i + 1];
    if (next === undefined) {
      out += "�";
      break;
    }
    if (isHex(next)) {
      let j = i + 1;
      let hex = "";
      while (hex.length < 6 && isHex(text[j])) hex += text[j++];
      const code = Number.parseInt(hex, 16);
      out += code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "�" : String.fromCodePoint(code);
      if (text[j] === "\r" && text[j + 1] === "\n") j += 2;
      else if (isSpace(text[j])) j++;
      i = j - 1;
      continue;
    }
    if (isNewline(next)) {
      i += next === "\r" && text[i + 2] === "\n" ? 2 : 1;
      continue;
    }
    // One code point, not one UTF-16 unit.
    const point = String.fromCodePoint(text.codePointAt(i + 1)!);
    out += point === "\0" ? "�" : point;
    i += point.length;
  }
  return out;
}

export interface CssShape {
  /** A `\` outside a quoted string. */
  escapeOutsideString: boolean;
  /** A string that a newline or the end of the text ends, or a comment that is not closed. */
  unterminated: boolean;
  /** `(`, `[`, `{` and their closers do not pair up outside strings and comments. */
  unbalanced: boolean;
}

/** Where the strings and comments of a text are, as the tokenizer sees them. */
export function cssShape(text: string): CssShape {
  const shape: CssShape = { escapeOutsideString: false, unterminated: false, unbalanced: false };
  const open: string[] = [];
  const CLOSER: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") {
        // An escape or a line continuation: the next character is not looked at.
        if (text[i + 1] === "\r" && text[i + 2] === "\n") i++;
        i++;
      } else if (isNewline(ch)) {
        shape.unterminated = true; // a bad string: where the browser goes on from here is not ours to guess
        quote = "";
      } else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) {
        shape.unterminated = true;
        break;
      }
      i = end + 1;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "\\") {
      shape.escapeOutsideString = true;
      i++;
    } else if (ch === "(" || ch === "[" || ch === "{") open.push(CLOSER[ch]!);
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (open.pop() !== ch) shape.unbalanced = true;
    }
  }
  if (quote) shape.unterminated = true;
  if (open.length) shape.unbalanced = true;
  return shape;
}

/** Decoded, comments removed (a comment that is not closed runs to the end). Case kept. */
export function cssPlain(text: string): string {
  return decodeCssEscapes(text).replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "");
}

/**
 * Functions whose arguments name something the browser fetches or reads from elsewhere
 * (`url` is handled by its target; `image-set("x")`, `image("x")` and `src("x")` take a
 * bare string as a URL, so the string rule cannot be "strings are harmless"), and the
 * two that reach outside the element (`element()`, `paint()`). A vendor prefix does not
 * matter: the name is looked for anywhere, so `-webkit-image-set(` is `image-set(`.
 */
export const CSS_RESOURCE_FUNCTIONS: readonly string[] = ["image-set", "image", "cross-fade", "element", "paint", "src", "image-rect"];
const RESOURCE_FUNCTION = new RegExp(`(?:${CSS_RESOURCE_FUNCTIONS.join("|")})\\s*\\(`);
const URL_FUNCTION = /url\s*\(\s*(['"]?)\s*([^)'"]*)/g;

export interface CssResources {
  /** The decoded targets of every `url(`, trimmed, case kept. */
  urls: string[];
  /** A function of CSS_RESOURCE_FUNCTIONS is named. */
  resourceFunction: boolean;
  /** `@import`, `@font-face` or `@namespace`. */
  atRule: boolean;
  /** `expression(` or a `javascript:` URL. */
  script: boolean;
}

/** What the decoded text names. Quote-blind and case-blind on purpose (see the top of the file). */
export function cssResources(text: string): CssResources {
  const plain = cssPlain(text);
  const lower = plain.toLowerCase();
  const urls: string[] = [];
  // Same positions in both: toLowerCase keeps the length for everything but a few
  // letters outside ASCII, and then the text as written is not trusted: lower case is used.
  const source = lower.length === plain.length ? plain : lower;
  for (const match of lower.matchAll(URL_FUNCTION)) {
    const start = match.index + match[0].length - match[2]!.length;
    urls.push(source.slice(start, start + match[2]!.length).trim());
  }
  return {
    urls,
    resourceFunction: RESOURCE_FUNCTION.test(lower),
    atRule: /@(?:import|font-face|namespace)/.test(lower),
    script: /expression\s*\(/.test(lower) || lower.replace(/[\s\p{C}]/gu, "").includes("javascript:"),
  };
}
