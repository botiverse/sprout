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

export function isSafeRecordKey(key: string): boolean {
  return !FORBIDDEN_IDENTIFIER_NAMES.has(key);
}

export function isSafeInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_SAFE_INT &&
    value <= MAX_SAFE_INT
  );
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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
 * Canonical cross-language formatting for finite numbers:
 * - Normalizes `-0` to `"0"`
 * - Safe integers emit plain base-10 digits without decimal point (e.g. `"42"`)
 * - Non-integer finite numbers emit shortest base-10 representation
 */
export function formatCanonicalNumber(n: number): string {
  if (Object.is(n, -0) || n === 0) return "0";
  if (Number.isInteger(n) && n >= MIN_SAFE_INT && n <= MAX_SAFE_INT) {
    return n.toFixed(0);
  }
  return String(n);
}

/** Canonical cross-language string representation of a JsonPrimitive. */
export function formatCanonicalPrimitive(v: JsonPrimitive): string {
  if (typeof v === "number") return formatCanonicalNumber(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  return v;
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

function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic canonical JSON serialization (RFC 8259 compact form with
 * recursively ASCII-sorted object keys and normalized `-0` -> `0`).
 * Used for deterministic 64 KiB snapshot byte-budget checks across all languages.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return formatCanonicalNumber(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      parts.push(item === undefined ? "null" : canonicalJsonStringify(item));
    }
    return `[${parts.join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort(asciiCompare);
    const parts: string[] = [];
    for (const k of keys) {
      const v = obj[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalJsonStringify(v)}`);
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
      readonly integer: boolean;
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
    return { kind: "number", min: null, max: null, integer: false, optional: false };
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
      if (typeof entry !== "string" || entry.length === 0 || countCodePoints(entry) > 128) {
        diagnostics.push({
          path: `${path}.enum[${i}]`,
          code: "INVALID_ENUM_VALUE",
          message: "Enum values must be non-empty strings of at most 128 code points.",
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
    const min = raw.min === undefined ? null : raw.min;
    const max = raw.max === undefined ? null : raw.max;
    const integer = raw.integer === true;
    if (raw.integer !== undefined && typeof raw.integer !== "boolean") {
      diagnostics.push({
        path: `${path}.integer`,
        code: "INVALID_VALUE_SPEC",
        message: "`integer` must be a boolean.",
      });
      return null;
    }
    if (min !== null && (typeof min !== "number" || !Number.isFinite(min) || (integer && !isSafeInt(min)))) {
      diagnostics.push({
        path: `${path}.min`,
        code: "INVALID_NUMBER_LIMIT",
        message: integer ? "`min` must be a safe integer." : "`min` must be a finite number.",
      });
      return null;
    }
    if (max !== null && (typeof max !== "number" || !Number.isFinite(max) || (integer && !isSafeInt(max)))) {
      diagnostics.push({
        path: `${path}.max`,
        code: "INVALID_NUMBER_LIMIT",
        message: integer ? "`max` must be a safe integer." : "`max` must be a finite number.",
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
    return { kind: "number", min, max, integer, optional };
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
      if (typeof value !== "string") return false;
      const len = countCodePoints(value);
      return len >= norm.minLength && len <= norm.maxLength;
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return false;
      if (norm.integer && !isSafeInt(value)) return false;
      if (norm.min !== null && value < norm.min) return false;
      if (norm.max !== null && value > norm.max) return false;
      return true;
    }
    case "enum":
      return typeof value === "string" && norm.values.includes(value);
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
      if (!prev.integer && next.integer) return false;
      if (next.min !== null && (prev.min === null || next.min > prev.min)) return false;
      if (next.max !== null && (prev.max === null || next.max < prev.max)) return false;
      return true;
    }
    case "enum":
      return next.kind === "enum" && prev.values.every((v) => next.values.includes(v));
  }
}
