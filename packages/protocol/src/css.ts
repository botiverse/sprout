/**
 * Pure zero-dependency CSS escape decoder, resource checker, inline-image validator,
 * inline style sanitizer, and `<style>` scoper shared as the single source of truth
 * across `@sprout/protocol`, `@sprout/core`, and `@sprout/react/static`.
 */
import { FORBIDDEN_IDENTIFIER_NAMES } from "./constants.js";
import { isPlainObject } from "./value.js";

export const MAX_STYLE_TEXT = 20_000;
export const MAX_STYLE_VALUE_CHARS = 4_096;
export const MAX_STYLE_PROPS = 256;
export const MAX_DATA_IMAGE_CHARS = 8_000;
export const MAX_INLINE_IMAGE_SIDE = 2_048;
export const MAX_INLINE_IMAGE_PIXELS = 1_048_576;

const isHex = (ch: string | undefined): boolean =>
  ch !== undefined && /^[0-9a-fA-F]$/.test(ch);
const isSpace = (ch: string | undefined): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
const isNewline = (ch: string | undefined): boolean =>
  ch === "\n" || ch === "\r" || ch === "\f";

/**
 * Decodes CSS escapes per CSS Syntax Level 3 §4.3.7 so resource/script checks inspect
 * the exact text a browser tokenizer produces (defeating `u\72l(...)`, `\75rl(...)`, etc.).
 */
export function decodeCssEscapes(text: string): string {
  if (!text.includes("\\") && !text.includes("\0")) return text;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\0") {
      out += "\ufffd";
      continue;
    }
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = text[i + 1];
    if (next === undefined) {
      out += "\ufffd";
      break;
    }
    if (isHex(next)) {
      let j = i + 1;
      let hex = "";
      while (hex.length < 6 && isHex(text[j])) hex += text[j++];
      const code = Number.parseInt(hex, 16);
      out +=
        code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
          ? "\ufffd"
          : String.fromCodePoint(code);
      if (text[j] === "\r" && text[j + 1] === "\n") j += 2;
      else if (isSpace(text[j])) j++;
      i = j - 1;
      continue;
    }
    if (isNewline(next)) {
      i += next === "\r" && text[i + 2] === "\n" ? 2 : 1;
      continue;
    }
    const point = String.fromCodePoint(text.codePointAt(i + 1)!);
    out += point === "\0" ? "\ufffd" : point;
    i += point.length;
  }
  return out;
}

export interface CssShape {
  readonly escapeOutsideString: boolean;
  readonly unterminated: boolean;
  readonly unbalanced: boolean;
}

export function cssShape(text: string): CssShape {
  let escapeOutsideString = false;
  let unterminated = false;
  let unbalanced = false;
  const open: string[] = [];
  const CLOSER: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") {
        if (text[i + 1] === "\r" && text[i + 2] === "\n") i++;
        i++;
      } else if (isNewline(ch)) {
        unterminated = true;
        quote = "";
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) {
        unterminated = true;
        break;
      }
      i = end + 1;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "\\") {
      escapeOutsideString = true;
      i++;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      open.push(CLOSER[ch]!);
    } else if (ch === ")" || ch === "]" || ch === "}") {
      if (open.pop() !== ch) unbalanced = true;
    }
  }
  if (quote) unterminated = true;
  if (open.length > 0) unbalanced = true;
  return { escapeOutsideString, unterminated, unbalanced };
}

export function cssPlain(text: string): string {
  return decodeCssEscapes(text).replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "");
}

export const CSS_RESOURCE_FUNCTIONS: readonly string[] = [
  "image-set",
  "image",
  "cross-fade",
  "element",
  "paint",
  "src",
  "image-rect",
];

const RESOURCE_FUNCTION_RE = new RegExp(`(?:${CSS_RESOURCE_FUNCTIONS.join("|")})\\s*\\(`);
const URL_FUNCTION_RE = /url\s*\(([^)]*)\)/g;
const DANGEROUS_CSS_SCHEME_RE = /(?:javascript|vbscript)\s*:|data\s*:\s*text\/html/i;

function unquoteCssUrlArg(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const q = trimmed[0];
    if ((q === '"' || q === "'") && trimmed[trimmed.length - 1] === q) {
      const inner = trimmed.slice(1, -1);
      if (!inner.includes(q)) return inner.trim();
    }
  }
  return trimmed;
}

export interface CssResources {
  readonly urls: string[];
  readonly resourceFunction: boolean;
  readonly atRule: boolean;
  readonly script: boolean;
}

export function cssResources(text: string): CssResources {
  const plain = cssPlain(text);
  const lower = plain.toLowerCase();
  const urls: string[] = [];
  const source = lower.length === plain.length ? plain : lower;
  for (const match of lower.matchAll(URL_FUNCTION_RE)) {
    const start = match.index + match[0].indexOf("(") + 1;
    const rawArg = source.slice(start, start + match[1]!.length);
    urls.push(unquoteCssUrlArg(rawArg));
  }
  const compact = lower.replace(/[\s\p{C}]/gu, "");
  return {
    urls,
    resourceFunction: RESOURCE_FUNCTION_RE.test(lower),
    atRule: /@(?:import|font-face|namespace|property|layer|page|charset)/.test(lower),
    script: /expression\s*\(/.test(lower) || DANGEROUS_CSS_SCHEME_RE.test(compact),
  };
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
      at += 2 + ((b[at + 2]! << 8) | b[at + 3]!);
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
/* Forbidden CSS Properties & Inline Style Validation                         */
/* -------------------------------------------------------------------------- */

/**
 * CSS properties forbidden in both inline `style` and `<style>` blocks because they can
 * escape card paint containment or interfere with host document state (View Transitions,
 * CSS Anchor Positioning, legacy script bindings).
 */
export const FORBIDDEN_CSS_PROPERTIES: ReadonlySet<string> = new Set([
  "view-transition-name",
  "view-transition-class",
  "anchor-name",
  "position-anchor",
  "position-area",
  "position-try",
  "position-try-fallbacks",
  "position-try-order",
  "position-visibility",
  "behavior",
  "-moz-binding",
]);

const STYLE_PROP_KEY_RE = /^(?:--[A-Za-z0-9_-]{1,58}|[A-Za-z][A-Za-z0-9-]{0,59})$/;
const LOCAL_HASH_REF_RE = /^#([A-Za-z_][A-Za-z0-9_-]{0,63})$/;
const LOCAL_URL_FUNC_RE = /^url\(\s*['"]?#([A-Za-z_][A-Za-z0-9_-]{0,63})['"]?\s*\)$/i;
const LOCAL_URL_GLOBAL_RE = /url\(\s*['"]?#([A-Za-z_][A-Za-z0-9_-]{0,63})['"]?\s*\)/gi;

function toKebabCssProp(prop: string): string {
  if (prop.startsWith("--")) return prop.toLowerCase();
  return prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).toLowerCase();
}

export function isForbiddenCssProperty(prop: string): boolean {
  const kebab = toKebabCssProp(prop);
  if (FORBIDDEN_CSS_PROPERTIES.has(kebab)) return true;
  if (kebab.startsWith("-webkit-view-transition") || kebab.startsWith("position-try-")) return true;
  return false;
}

/**
 * Returns `true` if a CSS declaration or value is unsafe (escapes outside strings,
 * unterminated/unbalanced tokens, script/at-rule injection, remote resource functions,
 * or non-inline / non-local `url(...)`).
 */
export function hasUnsafeCssValue(value: string, allowLocalHash = true): boolean {
  const shape = cssShape(value);
  if (shape.escapeOutsideString || shape.unterminated || shape.unbalanced) return true;
  const found = cssResources(value);
  if (found.script || found.atRule || found.resourceFunction) return true;
  return found.urls.some((target) => {
    if (allowLocalHash && LOCAL_HASH_REF_RE.test(target)) return false;
    return inlineImage(target) === undefined;
  });
}

export function renameAnimations(
  value: string,
  names: readonly string[],
  prefix: string,
): string {
  if (names.length === 0) return value;
  return value.replace(/[A-Za-z_][\w-]*/g, (word) => (names.includes(word) ? `${prefix}${word}` : word));
}

export interface SanitizeStyleOptions {
  /** Optional keyframe/ID prefix used when `idScope` is omitted. */
  readonly scopePrefix?: string;
  /** Optional custom ID scoping function for local `url(#id)` references. */
  readonly idScope?: (id: string) => string;
  /** Optional keyframe names declared in `<style>` to prefix inside `animation`/`animationName`. */
  readonly keyframes?: readonly string[];
}

export interface SanitizeStyleResult {
  readonly style: Record<string, string | number>;
  readonly dropped: readonly string[];
  readonly truncated: boolean;
}

export function sanitizeStyleObject(
  raw: unknown,
  options: SanitizeStyleOptions = {},
): SanitizeStyleResult | null {
  if (!isPlainObject(raw)) return null;
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(raw);
  } catch {
    return null;
  }
  if (keys.length > MAX_STYLE_PROPS) {
    return { style: {}, dropped: ["__limit__"], truncated: true };
  }
  const style: Record<string, string | number> = {};
  const dropped: string[] = [];
  const prefix = options.scopePrefix ?? "";
  const idScope = options.idScope ?? (prefix ? (id: string) => `${prefix}${id}` : undefined);
  const keyframes = options.keyframes ?? [];

  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (FORBIDDEN_IDENTIFIER_NAMES.has(k)) {
      dropped.push(k);
      continue;
    }
    let val: unknown;
    try {
      const desc = Object.getOwnPropertyDescriptor(raw, k);
      if (!desc || !("value" in desc)) {
        dropped.push(k);
        continue;
      }
      val = desc.value;
    } catch {
      dropped.push(k);
      continue;
    }
    if (!STYLE_PROP_KEY_RE.test(k) || isForbiddenCssProperty(k)) {
      dropped.push(k);
      continue;
    }
    if (typeof val === "number") {
      if (Number.isFinite(val)) style[k] = val;
      else dropped.push(k);
      continue;
    }
    if (typeof val !== "string" || val.length > MAX_STYLE_VALUE_CHARS) {
      dropped.push(k);
      continue;
    }
    if (hasUnsafeCssValue(val, true)) {
      dropped.push(k);
      continue;
    }
    let outVal = val;
    if (idScope) {
      const localHash = LOCAL_URL_FUNC_RE.exec(outVal.trim());
      if (localHash) {
        outVal = `url(#${idScope(localHash[1]!)})`;
      } else if (outVal.includes("url(") || outVal.includes("URL(")) {
        outVal = outVal.replace(LOCAL_URL_GLOBAL_RE, (_m, id: string) => `url(#${idScope(id)})`);
      }
    }
    if (prefix && keyframes.length > 0 && /^(?:webkit)?animation(?:Name)?$/i.test(k)) {
      outVal = renameAnimations(outVal, keyframes, prefix);
    }
    style[k] = outVal;
  }
  return { style, dropped, truncated: false };
}

/* -------------------------------------------------------------------------- */
/* Scoped `<style>` Parser & Rewriter                                         */
/* -------------------------------------------------------------------------- */

export interface ScopedCss {
  readonly css: string;
  readonly keyframes: string[];
  readonly droppedCount: number;
}

const NESTING_AT_RULES_RE = /^@(media|supports|container)\b/i;
const MAX_CSS_NESTING_DEPTH = 8;
const KEYFRAMES_RE = /^@(?:-webkit-)?keyframes\s+([A-Za-z_][\w-]*)\s*$/i;
const FORBIDDEN_PSEUDO_RE = /::(?:view-transition(?:-group|-image-pair|-old|-new)?|backdrop)\b/i;
const LAYER_GUEST_PRELUDE_RE = /^@layer\s+sprout-guest$/i;

interface CssRule {
  readonly prelude: string;
  readonly body: string;
}

/**
 * Quote-aware top-level `prelude { body }` splitter: skips `{` / `}` inside quoted strings
 * (respecting backslash escapes) so `a { content: "}"; } body { ... }` cannot break out.
 */
function topLevelRules(text: string, stats?: { droppedCount: number }): CssRule[] {
  const rules: CssRule[] = [];
  let i = 0;
  while (i < text.length) {
    let open = -1;
    let semicolon = -1;
    let quote = "";
    for (let k = i; k < text.length; k++) {
      const ch = text[k]!;
      if (quote) {
        if (ch === "\\") k++;
        else if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ";" && semicolon < 0) {
        semicolon = k;
        break;
      } else if (ch === "{") {
        open = k;
        break;
      }
    }
    if (semicolon >= 0) {
      if (stats && text.slice(i, semicolon).trim().length > 0) stats.droppedCount++;
      i = semicolon + 1;
      continue;
    }
    if (open < 0) {
      if (stats && text.slice(i).trim().length > 0) stats.droppedCount++;
      break;
    }

    let depth = 1;
    let j = open + 1;
    quote = "";
    for (; j < text.length && depth > 0; j++) {
      const ch = text[j]!;
      if (quote) {
        if (ch === "\\") j++;
        else if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
      }
    }
    if (depth !== 0) {
      if (stats) stats.droppedCount++;
      break;
    }
    rules.push({ prelude: text.slice(i, open).trim(), body: text.slice(open + 1, j - 1) });
    i = j;
  }
  return rules;
}

function splitOutside(text: string, separator: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
    } else if (ch === separator && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out.map((part) => part.trim()).filter(Boolean);
}

function renameSelectorClassesAndIds(
  selector: string,
  classOf?: (name: string) => string,
  idScope?: (id: string) => string,
): string {
  let out = "";
  let quote = "";
  let brackets = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]!;
    if (quote) {
      if (ch === "\\") {
        out += ch + (selector[++i] ?? "");
      } else {
        if (ch === quote) quote = "";
        out += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[") {
      brackets++;
    } else if (ch === "]") {
      brackets = Math.max(0, brackets - 1);
    } else if (ch === "." && brackets === 0 && classOf) {
      const name = /^-?[A-Za-z_][\w-]*/.exec(selector.slice(i + 1));
      if (name) {
        out += `.${classOf(name[0]!).split(/\s+/).filter(Boolean).join(".")}`;
        i += name[0]!.length;
        continue;
      }
    } else if (ch === "#" && brackets === 0 && idScope) {
      const name = /^[A-Za-z_][\w-]*/.exec(selector.slice(i + 1));
      if (name) {
        out += `#${idScope(name[0]!)}`;
        i += name[0]!.length;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function scopeSingleSelector(
  rawSelector: string,
  scopeClass: string,
  classOf?: (name: string) => string,
  idScope?: (id: string) => string,
): string | null {
  if (FORBIDDEN_PSEUDO_RE.test(cssPlain(rawSelector))) return null;
  const selector = renameSelectorClassesAndIds(rawSelector, classOf, idScope);
  if (!scopeClass) return selector;
  const rooted = selector.replace(/^(?::root|html|body)\b/i, "").trim();
  if (rooted !== selector.trim()) {
    return rooted ? `.${scopeClass} ${rooted}` : `.${scopeClass}`;
  }
  return `.${scopeClass} ${selector}`;
}

function selectorIsWhole(prelude: string): boolean {
  const shape = cssShape(prelude);
  return !shape.escapeOutsideString && !shape.unterminated && !shape.unbalanced;
}

function sanitizeDeclarations(
  body: string,
  names: readonly string[],
  prefix: string,
  idScope: ((id: string) => string) | undefined,
  stats: { droppedCount: number },
): string {
  const kept: string[] = [];
  for (const rawDecl of splitOutside(body, ";")) {
    const colon = rawDecl.indexOf(":");
    if (colon <= 0 || rawDecl.includes("{")) {
      stats.droppedCount++;
      continue;
    }
    const property = rawDecl.slice(0, colon).trim();
    const rawValue = rawDecl.slice(colon + 1).trim();
    if (
      !STYLE_PROP_KEY_RE.test(property) ||
      isForbiddenCssProperty(property) ||
      !rawValue ||
      hasUnsafeCssValue(rawValue, true)
    ) {
      stats.droppedCount++;
      continue;
    }
    let val = rawValue;
    if (idScope && (val.includes("url(") || val.includes("URL("))) {
      val = val.replace(LOCAL_URL_GLOBAL_RE, (_m, id: string) => `url(#${idScope(id)})`);
    }
    if (prefix && /^(?:-webkit-)?animation(?:-name)?$/i.test(property)) {
      val = renameAnimations(val, names, prefix);
    }
    kept.push(`${property}: ${val}`);
  }
  return kept.join("; ");
}

function collectKeyframesFromRules(rules: readonly CssRule[], into: string[], depth = 0): void {
  if (depth >= MAX_CSS_NESTING_DEPTH) return;
  for (const rule of rules) {
    const kf = KEYFRAMES_RE.exec(rule.prelude);
    if (kf) into.push(kf[1]!);
    else if (NESTING_AT_RULES_RE.test(rule.prelude)) {
      collectKeyframesFromRules(topLevelRules(rule.body), into, depth + 1);
    }
  }
}

function rewriteRules(
  rules: readonly CssRule[],
  scopeClass: string,
  names: readonly string[],
  prefix: string,
  stats: { droppedCount: number },
  classOf?: (name: string) => string,
  idScope?: (id: string) => string,
  depth = 0,
): string {
  const out: string[] = [];
  for (const rule of rules) {
    const kf = KEYFRAMES_RE.exec(rule.prelude);
    if (kf) {
      const steps: string[] = [];
      for (const step of topLevelRules(rule.body)) {
        if (!/^[\d.%\s,a-z]+$/i.test(step.prelude)) {
          stats.droppedCount++;
          continue;
        }
        const decls = sanitizeDeclarations(step.body, names, prefix, idScope, stats);
        if (decls) steps.push(`${step.prelude} { ${decls} }`);
      }
      if (steps.length > 0) {
        out.push(`@keyframes ${prefix}${kf[1]!} { ${steps.join(" ")} }`);
      }
    } else if (rule.prelude.startsWith("@")) {
      if (
        depth < MAX_CSS_NESTING_DEPTH &&
        NESTING_AT_RULES_RE.test(rule.prelude) &&
        !hasUnsafeCssValue(rule.prelude, false)
      ) {
        const inner = rewriteRules(
          topLevelRules(rule.body, stats),
          scopeClass,
          names,
          prefix,
          stats,
          classOf,
          idScope,
          depth + 1,
        );
        if (inner) out.push(`${rule.prelude} { ${inner} }`);
      } else {
        stats.droppedCount++;
      }
    } else if (rule.prelude && !/[{};@]/.test(rule.prelude) && selectorIsWhole(rule.prelude)) {
      const selectors: string[] = [];
      for (const s of splitOutside(rule.prelude, ",")) {
        const scoped = scopeSingleSelector(s, scopeClass, classOf, idScope);
        if (scoped) selectors.push(scoped);
        else stats.droppedCount++;
      }
      const decls = sanitizeDeclarations(rule.body, names, prefix, idScope, stats);
      if (selectors.length > 0 && decls) {
        out.push(`${selectors.join(", ")} { ${decls} }`);
      }
    } else {
      stats.droppedCount++;
    }
  }
  return out.join("\n");
}

function preprocessStyleText(text: string, stats?: { droppedCount: number }): CssRule[] {
  const truncated = text.length > MAX_STYLE_TEXT;
  if (truncated && stats) stats.droppedCount++;
  const source = text
    .slice(0, MAX_STYLE_TEXT)
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "")
    .replace(/<\/?style/gi, "");
  const rules = topLevelRules(source, stats);
  if (rules.length === 1 && LAYER_GUEST_PRELUDE_RE.test(rules[0]!.prelude)) {
    return topLevelRules(rules[0]!.body, stats);
  }
  return rules;
}

/**
 * Extracts valid `@keyframes` names declared in a `<style>` block without rewriting.
 */
export function extractStyleKeyframes(text: string): string[] {
  const rules = preprocessStyleText(text);
  const keyframes: string[] = [];
  collectKeyframesFromRules(rules, keyframes);
  return keyframes;
}

/**
 * Sanitizes and scopes a guest `<style>` block into `.scopeClass` with prefixed IDs, classes,
 * and `@keyframes`. Passing `scopeClass = ""` and `prefix = ""` sanitizes CSS into canonical
 * logical form (used by `sanitizeV2Frame` so cached snapshots remain portable across mounts).
 */
export function scopeCss(
  text: string,
  scopeClass: string,
  prefix: string,
  classOf?: (name: string) => string,
  idScope?: (id: string) => string,
): ScopedCss {
  const stats = { droppedCount: 0 };
  const rules = preprocessStyleText(text, stats);
  const keyframes: string[] = [];
  collectKeyframesFromRules(rules, keyframes);
  const effectiveIdScope = idScope ?? (prefix ? (id: string) => `${prefix}${id}` : undefined);
  const css = rewriteRules(rules, scopeClass, keyframes, prefix, stats, classOf, effectiveIdScope);
  return { css, keyframes, droppedCount: stats.droppedCount };
}
