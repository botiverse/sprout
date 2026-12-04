import {
  MAX_DECLARED_STRING_LENGTH,
  MAX_ENUM_VALUES,
  MAX_OBJECT_FIELDS,
  IDENTIFIER_PATTERN,
  STRING_SHORTHAND_PATTERN,
} from "./constants.js";
import type {
  JsonPrimitive,
  ObjectValueSpec,
  ScalarValueSpec,
  SchemaDiagnostic,
} from "./types.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isSafeRecordKey(key: string): boolean {
  return !FORBIDDEN_KEYS.has(key);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

  if ("enum" in raw) {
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
    return { kind: "boolean", optional };
  }

  if (raw.type === "string") {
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
    const min = raw.min === undefined ? null : raw.min;
    const max = raw.max === undefined ? null : raw.max;
    const integer = raw.integer === true;
    if (min !== null && (typeof min !== "number" || !Number.isFinite(min))) {
      diagnostics.push({
        path: `${path}.min`,
        code: "INVALID_NUMBER_LIMIT",
        message: "`min` must be a finite number.",
      });
      return null;
    }
    if (max !== null && (typeof max !== "number" || !Number.isFinite(max))) {
      diagnostics.push({
        path: `${path}.max`,
        code: "INVALID_NUMBER_LIMIT",
        message: "`max` must be a finite number.",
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
    if (raw.integer !== undefined && typeof raw.integer !== "boolean") {
      diagnostics.push({
        path: `${path}.integer`,
        code: "INVALID_VALUE_SPEC",
        message: "`integer` must be a boolean.",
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
): Record<string, NormalizedScalarSpec> | null {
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

  const normalized: Record<string, NormalizedScalarSpec> = Object.create(null);
  let valid = true;
  for (const key of keys) {
    if (!isSafeRecordKey(key) || !IDENTIFIER_PATTERN.test(key)) {
      diagnostics.push({
        path: `${path}.${key}`,
        code: "INVALID_FIELD_KEY",
        message: `Invalid object field name "${key}".`,
      });
      valid = false;
      continue;
    }
    const spec = normalizeScalarSpec(raw[key], `${path}.${key}`, diagnostics);
    if (!spec) {
      valid = false;
    } else {
      normalized[key] = spec;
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
      if (norm.integer && !Number.isInteger(value)) return false;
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
    if (!isSafeRecordKey(key) || !Object.hasOwn(normalized, key)) {
      return null;
    }
  }

  const out: Record<string, JsonPrimitive> = {};
  for (const [key, fieldSpec] of Object.entries(normalized)) {
    const rawField = Object.hasOwn(value, key) ? value[key] : undefined;
    if (rawField === undefined) {
      if (fieldSpec.optional) continue;
      return null;
    }
    if (!isValidNormalizedScalar(fieldSpec, rawField)) {
      return null;
    }
    out[key] = rawField;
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
