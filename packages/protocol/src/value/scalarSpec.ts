import {
  IDENTIFIER_PATTERN,
  MAX_DECLARED_STRING_LENGTH,
  MAX_ENUM_VALUES,
  MAX_OBJECT_FIELDS,
  STRING_SHORTHAND_PATTERN,
} from "../constants.js";
import type { JsonPrimitive, ObjectValueSpec, ScalarValueSpec, SchemaDiagnostic } from "../types.js";
import {
  checkAllowedKeys,
  countCodePoints,
  hasForbiddenUnicode,
  isPlainObject,
  isSafeInt,
  isSafeRecordKey,
  setOwnProp,
} from "./unicode.js";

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

