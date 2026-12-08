import {
  FORBIDDEN_IDENTIFIER_NAMES,
  IDENTIFIER_PATTERN,
  MAX_DECLARED_STRING_LENGTH,
  MAX_ENUM_VALUES,
  MAX_OBJECT_FIELDS,
  MAX_SAFE_INT,
  MIN_SAFE_INT,
  STRING_SHORTHAND_PATTERN,
} from "./constants.js";
import type {
  JsonPrimitive,
  ObjectValueSpec,
  ScalarValueSpec,
  SchemaDiagnostic,
} from "./types.js";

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

export type NormalizedScalarSpec =
  | {
      readonly kind: "string";
      readonly minLength: number;
      readonly maxLength: number;
      readonly optional: boolean;
    }
  | {
      readonly kind: "number";
      readonly min: number | null;
      readonly max: number | null;
      readonly optional: boolean;
    }
  | {
      readonly kind: "boolean";
      readonly optional: boolean;
    }
  | {
      readonly kind: "enum";
      readonly values: readonly string[];
      readonly optional: boolean;
    };

const ENUM_SPEC_KEYS = new Set(["enum", "optional"]);
const BOOL_SPEC_KEYS = new Set(["type", "optional"]);
const STRING_SPEC_KEYS = new Set(["type", "maxLength", "minLength", "optional"]);
const NUMBER_SPEC_KEYS = new Set(["type", "min", "max", "integer", "optional"]);

export function normalizeScalarSpec(
  raw: unknown,
  path: string,
  diagnostics: SchemaDiagnostic[],
): NormalizedScalarSpec | null {
  if (raw === "boolean") {
    return { kind: "boolean", optional: false };
  }
  if (raw === "number") {
    return { kind: "number", min: null, max: null, optional: false };
  }
  if (typeof raw === "string") {
    const match = STRING_SHORTHAND_PATTERN.exec(raw);
    if (!match) {
      diagnostics.push({
        path,
        code: "INVALID_VALUE_SPEC",
        message: `Unsupported scalar shorthand "${raw}". Expected "boolean", "number", or "string<=N".`,
      });
      return null;
    }
    const maxLength = Number(match[1]);
    if (!Number.isInteger(maxLength) || maxLength < 1 || maxLength > MAX_DECLARED_STRING_LENGTH) {
      diagnostics.push({
        path,
        code: "INVALID_STRING_LIMIT",
        message: `String maxLength must be between 1 and ${MAX_DECLARED_STRING_LENGTH} (got ${maxLength}).`,
      });
      return null;
    }
    return { kind: "string", minLength: 0, maxLength, optional: false };
  }

  if (!isPlainObject(raw)) {
    diagnostics.push({
      path,
      code: "INVALID_VALUE_SPEC",
      message: "Scalar value spec must be a shorthand string or plain object.",
    });
    return null;
  }

  const optional = raw.optional === true;
  if (raw.optional !== undefined && typeof raw.optional !== "boolean") {
    diagnostics.push({
      path: `${path}.optional`,
      code: "INVALID_VALUE_SPEC",
      message: "`optional` must be a boolean.",
    });
    return null;
  }

  if (Object.hasOwn(raw, "enum")) {
    if (!checkAllowedKeys(raw, ENUM_SPEC_KEYS, path, diagnostics)) return null;
    if (!Array.isArray(raw.enum) || raw.enum.length === 0 || raw.enum.length > MAX_ENUM_VALUES) {
      diagnostics.push({
        path: `${path}.enum`,
        code: "INVALID_ENUM_SPEC",
        message: `Enum must be a non-empty array of at most ${MAX_ENUM_VALUES} unique strings.`,
      });
      return null;
    }
    const seen = new Set<string>();
    const values: string[] = [];
    for (let i = 0; i < raw.enum.length; i++) {
      const entry = raw.enum[i];
      if (
        typeof entry !== "string" ||
        entry.length === 0 ||
        hasForbiddenUnicode(entry) ||
        countCodePoints(entry) > 128
      ) {
        diagnostics.push({
          path: `${path}.enum[${i}]`,
          code: "INVALID_ENUM_VALUE",
          message: "Enum values must be valid Unicode non-empty strings of at most 128 code points.",
        });
        return null;
      }
      if (!isSafeRecordKey(entry)) {
        diagnostics.push({
          path: `${path}.enum[${i}]`,
          code: "FORBIDDEN_IDENTIFIER",
          message: `Enum value "${entry}" is a reserved prototype name and is forbidden.`,
        });
        return null;
      }
      if (seen.has(entry)) {
        diagnostics.push({
          path: `${path}.enum[${i}]`,
          code: "DUPLICATE_ENUM_VALUE",
          message: `Duplicate enum value "${entry}".`,
        });
        return null;
      }
      seen.add(entry);
      values.push(entry);
    }
    return { kind: "enum", values, optional };
  }

  if (raw.type === "boolean") {
    if (!checkAllowedKeys(raw, BOOL_SPEC_KEYS, path, diagnostics)) return null;
    return { kind: "boolean", optional };
  }

  if (raw.type === "string") {
    if (!checkAllowedKeys(raw, STRING_SPEC_KEYS, path, diagnostics)) return null;
    const maxLength = raw.maxLength;
    const minLength = raw.minLength ?? 0;
    if (
      typeof maxLength !== "number" ||
      !Number.isInteger(maxLength) ||
      maxLength < 1 ||
      maxLength > MAX_DECLARED_STRING_LENGTH
    ) {
      diagnostics.push({
        path: `${path}.maxLength`,
        code: "INVALID_STRING_LIMIT",
        message: `String maxLength must be an integer between 1 and ${MAX_DECLARED_STRING_LENGTH}.`,
      });
      return null;
    }
    if (
      typeof minLength !== "number" ||
      !Number.isInteger(minLength) ||
      minLength < 0 ||
      minLength > maxLength
    ) {
      diagnostics.push({
        path: `${path}.minLength`,
        code: "INVALID_STRING_LIMIT",
        message: `String minLength must be an integer between 0 and maxLength (${maxLength}).`,
      });
      return null;
    }
    return { kind: "string", minLength, maxLength, optional };
  }

  if (raw.type === "number") {
    if (!checkAllowedKeys(raw, NUMBER_SPEC_KEYS, path, diagnostics)) return null;
    // V1 numbers are always lossless safe integers; `integer: false` is disallowed.
    if (raw.integer !== undefined && raw.integer !== true) {
      diagnostics.push({
        path: `${path}.integer`,
        code: "INVALID_VALUE_SPEC",
        message: "V1 shared-state numbers are safe integers only (`integer` may be omitted or `true`).",
      });
      return null;
    }
    const min = raw.min === undefined ? null : raw.min;
    const max = raw.max === undefined ? null : raw.max;
    if (min !== null && !isSafeInt(min)) {
      diagnostics.push({
        path: `${path}.min`,
        code: "INVALID_NUMBER_LIMIT",
        message: "`min` must be a safe integer.",
      });
      return null;
    }
    if (max !== null && !isSafeInt(max)) {
      diagnostics.push({
        path: `${path}.max`,
        code: "INVALID_NUMBER_LIMIT",
        message: "`max` must be a safe integer.",
      });
      return null;
    }
    if (min !== null && max !== null && min > max) {
      diagnostics.push({
        path,
        code: "INVALID_NUMBER_LIMIT",
        message: `Number min (${min}) cannot exceed max (${max}).`,
      });
      return null;
    }
    return { kind: "number", min, max, optional };
  }

  diagnostics.push({
    path,
    code: "INVALID_VALUE_SPEC",
    message: "Unknown scalar value spec object.",
  });
  return null;
}

export function normalizeObjectSpec(
  raw: unknown,
  path: string,
  diagnostics: SchemaDiagnostic[],
): Map<string, NormalizedScalarSpec> | null {
  if (!isPlainObject(raw)) {
    diagnostics.push({
      path,
      code: "INVALID_ITEM_SPEC",
      message: "List item spec must be a plain object mapping field names to scalar specs.",
    });
    return null;
  }

  const keys = Object.keys(raw);
  if (keys.length === 0 || keys.length > MAX_OBJECT_FIELDS) {
    diagnostics.push({
      path,
      code: "INVALID_ITEM_SPEC",
      message: `List item spec must declare between 1 and ${MAX_OBJECT_FIELDS} fields.`,
    });
    return null;
  }

  const normalized = new Map<string, NormalizedScalarSpec>();
  let valid = true;
  for (const key of keys) {
    if (!isSafeRecordKey(key) || !IDENTIFIER_PATTERN.test(key)) {
      diagnostics.push({
        path: `${path}.${key}`,
        code: !isSafeRecordKey(key) ? "FORBIDDEN_IDENTIFIER" : "INVALID_FIELD_KEY",
        message: `Invalid object field name "${key}".`,
      });
      valid = false;
      continue;
    }
    const spec = normalizeScalarSpec(raw[key], `${path}.${key}`, diagnostics);
    if (!spec) {
      valid = false;
    } else {
      normalized.set(key, spec);
    }
  }
  return valid ? normalized : null;
}

export function isValidScalarValue(spec: ScalarValueSpec, value: unknown): value is JsonPrimitive {
  const diagnostics: SchemaDiagnostic[] = [];
  const norm = normalizeScalarSpec(spec, "$", diagnostics);
  if (!norm) return false;
  return isValidNormalizedScalar(norm, value);
}

export function isValidNormalizedScalar(
  norm: NormalizedScalarSpec,
  value: unknown,
): value is JsonPrimitive {
  switch (norm.kind) {
    case "boolean":
      return typeof value === "boolean";
    case "string": {
      if (typeof value !== "string" || hasForbiddenUnicode(value)) return false;
      const len = countCodePoints(value);
      return len >= norm.minLength && len <= norm.maxLength;
    }
    case "number": {
      if (!isSafeInt(value)) return false;
      if (norm.min !== null && value < norm.min) return false;
      if (norm.max !== null && value > norm.max) return false;
      return true;
    }
    case "enum":
      return (
        typeof value === "string" &&
        !hasForbiddenUnicode(value) &&
        norm.values.includes(value)
      );
  }
}

export function validateObjectValue(
  spec: ObjectValueSpec,
  value: unknown,
): Readonly<Record<string, JsonPrimitive>> | null {
  if (!isPlainObject(value)) return null;
  const diagnostics: SchemaDiagnostic[] = [];
  const normalized = normalizeObjectSpec(spec, "$", diagnostics);
  if (!normalized) return null;

  for (const key of Object.keys(value)) {
    if (!isSafeRecordKey(key) || !normalized.has(key)) {
      return null;
    }
  }

  const out: Record<string, JsonPrimitive> = {};
  for (const [key, fieldSpec] of normalized.entries()) {
    const rawField = Object.hasOwn(value, key) ? value[key] : undefined;
    if (rawField === undefined) {
      if (fieldSpec.optional) continue;
      return null;
    }
    if (!isValidNormalizedScalar(fieldSpec, rawField)) {
      return null;
    }
    const cleanVal = typeof rawField === "number" && Object.is(rawField, -0) ? 0 : rawField;
    setOwnProp(out, key, cleanVal);
  }
  return out;
}

/**
 * Checks whether every value accepted by `prev` is still accepted by `next`.
 */
export function isScalarSpecCompatibleUpgrade(
  prev: NormalizedScalarSpec,
  next: NormalizedScalarSpec,
): boolean {
  if (prev.kind !== next.kind) return false;
  if (prev.optional && !next.optional) return false;

  switch (prev.kind) {
    case "boolean":
      return true;
    case "string":
      return (
        next.kind === "string" &&
        next.maxLength >= prev.maxLength &&
        next.minLength <= prev.minLength
      );
    case "number": {
      if (next.kind !== "number") return false;
      if (next.min !== null && (prev.min === null || next.min > prev.min)) return false;
      if (next.max !== null && (prev.max === null || next.max < prev.max)) return false;
      return true;
    }
    case "enum":
      return next.kind === "enum" && prev.values.every((v) => next.values.includes(v));
  }
}
