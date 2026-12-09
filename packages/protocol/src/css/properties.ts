import {
  ALLOWED_VENDOR_PROP_RE,
  CSS_LIMITS,
  CSS_RESERVED_VAR_PREFIXES,
  CSS_SUBSTITUTION_FUNCTIONS,
  FORBIDDEN_CSS_FUNCTION_SET,
  FORBIDDEN_CSS_PROPERTIES,
  FORBIDDEN_INLINE_DOM_KEYS,
  INLINE_PROP_KEY_RE,
  MAX_DATA_IMAGE_CHARS,
  MAX_INLINE_IMAGE_PIXELS,
  MAX_INLINE_IMAGE_SIDE,
  MISSING_DASH_VENDOR_PROP_RE,
  STYLE_PROP_NAME_RE,
  stripVendorPrefix,
} from "./constants.js";
import { findMatchingClose } from './tokenizer.js';
import type { CssToken } from './tokenizer.js';

export function isReservedHostCustomProperty(name: string): boolean {
  const lower = name.toLowerCase();
  return CSS_RESERVED_VAR_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function countVarFunctions(tokens: readonly CssToken[]): number {
  let count = 0;
  for (const tk of tokens) {
    if (tk.t === "function" && tk.v.toLowerCase() === "var") {
      count++;
    }
  }
  return count;
}

export function isSafeShadowOrFilterValue(baseProp: string, tokens: readonly CssToken[]): boolean {
  if (baseProp === "box-shadow" || baseProp === "text-shadow") {
    let commas = 0;
    for (const tk of tokens) {
      if (tk.t === "comma") commas++;
    }
    return commas < CSS_LIMITS.MAX_SHADOW_LAYERS;
  }
  if (baseProp === "filter") {
    let fnCount = 0;
    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i]!;
      if (tk.t !== "function") continue;
      fnCount++;
      if (fnCount > CSS_LIMITS.MAX_FILTER_FUNCTIONS) return false;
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
            if (px > CSS_LIMITS.MAX_BLUR_RADIUS_PX) return false;
          }
        }
      }
    }
  }
  return true;
}

export function hasSubstitutionFunction(tokens: readonly CssToken[]): boolean {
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

export function normalizeCssPropName(prop: string, allowCamelCase: boolean): string {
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

export function isForbiddenCssFunction(name: string): boolean {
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

