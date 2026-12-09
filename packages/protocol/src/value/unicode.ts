import { FORBIDDEN_IDENTIFIER_NAMES, MAX_SAFE_INT, MIN_SAFE_INT } from "../constants.js";
import type { JsonPrimitive, SchemaDiagnostic } from "../types.js";

/**
 * Returns true if `str` contains any unpaired UTF-16 surrogate code unit (`0xD800..0xDFFF`).
 * Unpaired surrogates are invalid Unicode scalar sequences (UTF-8) and diverge across JS,
 * Go (`U+FFFD` replacement), and Swift (decode rejection); all protocol validators reject them.
 */
export function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if `str` contains any unpaired UTF-16 surrogate (`0xD800..0xDFFF`)
 * or `U+0000` (NUL), which PostgreSQL `jsonb` strictly rejects with SQLSTATE `22P05`.
 */
export function hasForbiddenUnicode(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x0000) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function isSafeRecordKey(key: string): boolean {
  return !FORBIDDEN_IDENTIFIER_NAMES.has(key);
}

/** Checks that `value` is a lossless cross-language safe integer (`[-2^53+1, 2^53-1]`). */
export function isSafeInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_SAFE_INT &&
    value <= MAX_SAFE_INT
  );
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Defines a data property safely without triggering prototype setters. */
export function setOwnProp<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/** Checks that an object contains only keys in `allowed`; records `UNKNOWN_SCHEMA_KEY` otherwise. */
export function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  diagnostics: SchemaDiagnostic[],
): boolean {
  let ok = true;
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      diagnostics.push({
        path: `${path}.${key}`,
        code: "UNKNOWN_SCHEMA_KEY",
        message: `Unknown schema property "${key}".`,
      });
      ok = false;
    }
  }
  return ok;
}

/**
 * Deterministic Unicode code-point (scalar value) comparison.
 * Identical to UTF-8 lexicographical byte order (Go `<`, Rust, Python, Swift unicodeScalars).
 * Unlike JS UTF-16 `<`, `U+E000` sorts BEFORE `U+1F680` (🚀) identically across all languages.
 */
export function compareCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(j)!;
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  if (i < a.length) return 1;
  if (j < b.length) return -1;
  return 0;
}

/**
 * Counts Unicode code points (scalar values), matching Go `utf8.RuneCountInString`,
 * Kotlin `codePointCount`, and Swift `unicodeScalars.count`.
 */
export function countCodePoints(str: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      }
    }
    count++;
  }
  return count;
}

/**
 * Truncates `str` to at most `maxCodePoints` Unicode code points (including the trailing `…`),
 * never splitting UTF-16 surrogate pairs (e.g. emoji).
 */
export function truncateByCodePoints(str: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return "";
  if (countCodePoints(str) <= maxCodePoints) return str;
  if (maxCodePoints === 1) return "…";

  const keep = maxCodePoints - 1;
  let seen = 0;
  let utf16End = 0;
  for (let i = 0; i < str.length && seen < keep; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      }
    }
    seen++;
    utf16End = i + 1;
  }
  return `${str.slice(0, utf16End)}…`;
}

/**
 * Canonical cross-language formatting for V1 safe integers (`-0` -> `"0"`, plain base-10 digits).
 */
export function formatCanonicalNumber(n: number): string {
  if (Object.is(n, -0) || n === 0) return "0";
  return n.toFixed(0);
}

/** Canonical cross-language string representation of a JsonPrimitive. */
export function formatCanonicalPrimitive(v: JsonPrimitive): string {
  if (typeof v === "number") return formatCanonicalNumber(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  return v;
}

function isBidiOrSpecialLineControl(code: number): boolean {
  return (
    (code >= 0x007f && code <= 0x009f) || // DEL + C1 controls (including U+0085 NEL)
    code === 0x061c || // Arabic Letter Mark
    code === 0x200e || // LRM
    code === 0x200f || // RLM
    (code >= 0x2028 && code <= 0x202e) || // LS, PS, LRE, RLE, PDF, LRO, RLO
    (code >= 0x2066 && code <= 0x2069) // LRI, RLI, FSI, PDI
  );
}

/**
 * Escapes characters according to the Sprout V2 canonical single-line escape table:
 * - `\` -> `\\` (and `"` -> `\"` when `escapeQuotes` is true)
 * - `\b` (0x08), `\f` (0x0C), `\n` (0x0A), `\r` (0x0D), `\t` (0x09)
 * - Other C0 controls (0x00..0x1F) -> `\u00xx` (lowercase hex)
 * - DEL + C1 controls (0x7F..0x9F, including NEL 0x85) -> `\u00xx` (lowercase hex)
 * - LS (0x2028), PS (0x2029) -> `\u2028`, `\u2029`
 * - Bidi controls (0x061C, 0x200E, 0x200F, 0x202A..0x202E, 0x2066..0x2069) -> `\uxxxx`
 * - Lone UTF-16 surrogates (0xD800..0xDFFF without valid pair) -> `\uxxxx`
 * - All other valid Unicode scalar values emitted verbatim as UTF-8.
 */
export function escapeCanonicalChars(str: string, escapeQuotes: boolean): string {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (escapeQuotes && code === 0x22) {
      out += '\\"';
    } else if (code === 0x5c) {
      out += "\\\\";
    } else if (code === 0x08) {
      out += "\\b";
    } else if (code === 0x0c) {
      out += "\\f";
    } else if (code === 0x0a) {
      out += "\\n";
    } else if (code === 0x0d) {
      out += "\\r";
    } else if (code === 0x09) {
      out += "\\t";
    } else if (code < 0x20 || isBidiOrSpecialLineControl(code)) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        // Escape Unicode Tag characters (U+E0000..U+E007F) to block invisible LLM prompt smuggling.
        if (cp >= 0xe0000 && cp <= 0xe007f) {
          out += `\\u${code.toString(16).padStart(4, "0")}\\u${next.toString(16).padStart(4, "0")}`;
        } else {
          out += str[i]! + str[i + 1]!;
        }
        i++;
      } else {
        out += `\\u${code.toString(16).padStart(4, "0")}`;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += str[i]!;
    }
  }
  return out;
}

/**
 * Encodes a string into a strict single-line canonical JSON string literal (`"..."`).
 */
export function encodeCanonicalJsonString(str: string): string {
  return `"${escapeCanonicalChars(str, true)}"`;
}

/**
 * Computes exact UTF-8 byte length without relying on Node `Buffer` or `TextEncoder`,
 * ensuring identical behavior in Node, Browser, and bare QuickJS sandboxes.
 */
export function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Deterministic single-line canonical JSON serializer:
 * - Object keys recursively sorted in Unicode code-point order (`compareCodePoints`, = UTF-8 byte order).
 * - Compact RFC 8259 with no whitespace.
 * - Safe integers formatted via `formatCanonicalNumber` (`-0` -> `0`).
 * - Strings encoded via `encodeCanonicalJsonString` (escapes U+0085, U+2028, U+2029, bidi, lone surrogates).
 */
export function canonicalJsonStringify(value: unknown, depth = 0): string {
  if (depth > 64) return "null";
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return isSafeInt(value) ? formatCanonicalNumber(value) : String(value);
  }
  if (typeof value === "string") return encodeCanonicalJsonString(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      parts.push(
        item === undefined || typeof item === "function" || typeof item === "symbol"
          ? "null"
          : canonicalJsonStringify(item, depth + 1),
      );
    }
    return `[${parts.join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort(compareCodePoints);
    const parts: string[] = [];
    for (const k of keys) {
      const v = obj[k];
      if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
      parts.push(`${encodeCanonicalJsonString(k)}:${canonicalJsonStringify(v, depth + 1)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return "null";
}
