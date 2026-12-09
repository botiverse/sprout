/**
 * Shared operation key allowlists and envelope helpers used by both the authoritative
 * reducer and client optimistic projection (single source of truth; eliminates duplication).
 */
import { hasForbiddenUnicode } from "../value.js";

export const WIRE_REQUEST_KEYS: ReadonlySet<string> = new Set([
  "messageId",
  "state",
  "op",
  "opId",
  "ifSeq",
]);

export const LOCAL_PENDING_OP_KEYS: ReadonlySet<string> = new Set([
  "messageId",
  "state",
  "op",
  "opId",
  "ifSeq",
  "sourceNodeId",
  "enqueuedAt",
  "delayedRemove",
  "provisionalItemId",
]);

export const OP_KEYS_SET_VALUE: ReadonlySet<string> = new Set(["type", "value"]);
export const OP_KEYS_CLEAR: ReadonlySet<string> = new Set(["type"]);
export const OP_KEYS_LIST_APPEND: ReadonlySet<string> = new Set(["type", "item", "afterId", "beforeId"]);
export const OP_KEYS_LIST_UPDATE: ReadonlySet<string> = new Set(["type", "id", "item"]);
export const OP_KEYS_LIST_REMOVE: ReadonlySet<string> = new Set(["type", "id"]);
export const OP_KEYS_LIST_MOVE: ReadonlySet<string> = new Set(["type", "id", "afterId", "beforeId"]);
export const OP_KEYS_COUNTER_ADD: ReadonlySet<string> = new Set(["type", "delta"]);
export const OP_KEYS_STAGE_ADVANCE: ReadonlySet<string> = new Set(["type", "to"]);

export function hasOnlyAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

export function isNonEmptyId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    !hasForbiddenUnicode(value)
  );
}

export function isValidAnchor(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || isNonEmptyId(value);
}

export function normalizeZero<T>(v: T): T {
  return (typeof v === "number" && Object.is(v, -0) ? 0 : v) as T;
}

export function sortStrings(values: Iterable<string>): string[] {
  return Array.from(values).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function mapToOwnRecord(map: Map<string, number>): Record<string, number> {
  const rec = Object.create(null) as Record<string, number>;
  for (const key of sortStrings(map.keys())) {
    rec[key] = map.get(key)!;
  }
  return rec;
}
