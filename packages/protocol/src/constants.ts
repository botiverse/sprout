/**
 * Sprout V2 Protocol Constants & Hard Limits.
 *
 * Single source of truth shared across Web, Server, Android, and iOS.
 */

export const PROTOCOL_VERSION = 2 as const;

/** Default Raft component catalog version for Tier 1 rendering. */
export const DEFAULT_CATALOG_VERSION = "raft-ui@1" as const;

/** Maximum number of declared shared states per Sprout message. */
export const MAX_SHARED_STATES = 16;

/** Maximum canonical UTF-8 JSON byte size of a stored SharedSnapshot (64 KiB). */
export const MAX_SNAPSHOT_BYTES = 65_536;

/**
 * Reserved byte headroom above `MAX_SNAPSHOT_BYTES` exclusively for `stage.advance`
 * and size-reducing ops (`remove` / `clear` / `set(null)`) so filling a collection
 * near 64 KiB can never deadlock closing/locking a Sprout (Issue #30).
 */
export const SNAPSHOT_STAGE_HEADROOM_BYTES = 2_048;

/** Maximum Unicode code points allowed in a single text VNode and across an entire card frame. */
export const MAX_TEXT_NODE_CHARS = 16_384;
export const MAX_FRAME_TEXT_CHARS = 131_072;

/** Maximum nesting depth and total nested nodes for bounded JSON object/array component props. */
export const MAX_JSON_PROP_DEPTH = 6;
export const MAX_JSON_PROP_NODES = 256;

/** Bounds for author-supplied `fallbackTemplate` strings. */
export const MAX_FALLBACK_TEMPLATE_CHARS = 1_000;
export const MAX_FALLBACK_TEMPLATE_PLACEHOLDERS = 16;

/** Rate-limit ceiling enforced by the server layer (ops / minute / actor / message). */
export const MAX_OPS_PER_MINUTE_PER_ACTOR = 60;

/** Log entries threshold after which the server compacts history into the snapshot. */
export const MAX_LOG_ENTRIES_BEFORE_COMPACT = 10_000;

/**
 * Maximum ASCII length of a fractional-index order key before automatic
 * deterministic list rebalancing compacts all keys back to minimal sequential keys.
 */
export const MAX_ORDER_KEY_LENGTH = 128;

/** Lossless cross-language integer bounds (IEEE-754 safe integer, exact in JS/Go/Kotlin/Swift). */
export const MIN_SAFE_INT = -9_007_199_254_740_991;
export const MAX_SAFE_INT = 9_007_199_254_740_991;

/** Default & maximum string lengths (Unicode code points) allowed in schema declarations. */
export const DEFAULT_MAX_STRING_LENGTH = 2_000;
export const MAX_DECLARED_STRING_LENGTH = 4_000;

/** Default & maximum item limits for `set` and `list` declarations. */
export const DEFAULT_MAX_COLLECTION_ITEMS = 200;
export const MAX_DECLARED_COLLECTION_ITEMS = 500;

/** Maximum enum variants per scalar enum schema. */
export const MAX_ENUM_VALUES = 64;

/** Maximum stages per `stage` state schema. */
export const MAX_STAGES = 16;

/** Maximum fields per structured `list.item` object schema. */
export const MAX_OBJECT_FIELDS = 16;

/** Maximum entries returned when a `perUser` state declares `entries: "recent"`. */
export const MAX_RECENT_ENTRIES = 20;

/** Maximum VNode depth and total nodes accepted in a Tier 1 VNode tree. */
export const MAX_VNODE_DEPTH = 32;
export const MAX_VNODE_COUNT = 2_000;

/** Host UX timing constants aligned with raft-design (cards-in-messages.md). */
export const PENDING_INDICATOR_DELAY_MS = 1_000;
export const LIST_REMOVE_UNDO_DELAY_MS = 5_000;
export const OFFLINE_READONLY_DELAY_MS = 5_000;

/**
 * Closed set of rule/protocol rejection codes returned by the authoritative reducer.
 * Aligned with raft-design (`cards-in-messages.md`).
 */
export const SPROUT_OP_REJECT_CODES = [
  "stage_locked",
  "not_writer",
  "over_max",
  "under_min",
  "conflict",
  "not_found",
  "validation_failed",
  "rate_limited",
  "snapshot_too_large",
] as const;

export type SproutOpRejectCode = (typeof SPROUT_OP_REJECT_CODES)[number];

/** Identifier pattern for state keys, stage names, and object field keys. */
export const IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/;

/** Shorthand string type pattern, e.g. `string<=80` or `string<=200`. */
export const STRING_SHORTHAND_PATTERN = /^string<=(\d+)$/;

/** Reserved Object.prototype / prototype-pollution names forbidden as keys, stages, or enum values. */
export const FORBIDDEN_IDENTIFIER_NAMES: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
]);
