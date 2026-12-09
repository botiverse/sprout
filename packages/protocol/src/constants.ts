/**
 * Sprout V2 Protocol Constants & Hard Limits.
 *
 * Single source of truth shared across Web, Server, Android, and iOS.
 */

export const PROTOCOL_VERSION = 2 as const;

/** Default Raft component catalog version for Tier 1 rendering. */
export const CATALOG_VERSION = {
  RAFT_UI_V1: "raft-ui@1",
  PIKA_V1: "pika@1",
  OPEN_V1: "open@1",
} as const;

export const DEFAULT_CATALOG_VERSION = CATALOG_VERSION.RAFT_UI_V1;

/** Closed set of shared-state schema kinds. */
export const SHARED_STATE_KIND = {
  FIELD: "field",
  PER_USER: "perUser",
  SET: "set",
  LIST: "list",
  COUNTER: "counter",
  STAGE: "stage",
} as const;

export type SharedStateKind = (typeof SHARED_STATE_KIND)[keyof typeof SHARED_STATE_KIND];

/** Closed set of shared-state wire operation discriminants. */
export const SHARED_OP_TYPE = {
  SET: "set",
  CLEAR: "clear",
  ADD: "add",
  REMOVE: "remove",
  APPEND: "append",
  UPDATE: "update",
  MOVE: "move",
  ADVANCE: "advance",
} as const;

export type SharedOpType = (typeof SHARED_OP_TYPE)[keyof typeof SHARED_OP_TYPE];

/** Scalar primitive type names in shared-state value schemas. */
export const SCALAR_TYPE = {
  STRING: "string",
  NUMBER: "number",
  BOOLEAN: "boolean",
} as const;

/** Access-control write rule string literals. */
export const WRITE_RULE = {
  AUTHOR: "author",
  CHANNEL_MEMBERS: "channelMembers",
  AGENT: "agent",
} as const;

/** Visibility read rule literals. */
export const READ_RULE = {
  ALL: "all",
  OWN: "own",
  AUTHOR: "author",
  AFTER_CLOSE: "afterClose",
} as const;

/** Anonymous deduplication key lifecycle modes. */
export const ANONYMITY_MODE = {
  HMAC_UNTIL_LOCK: "hmac_until_lock",
  HMAC_PERSISTENT: "hmac_persistent",
  ONE_WAY: "one_way",
} as const;

/** Agent wake rule trigger discriminants. */
export const WAKE_TRIGGER = {
  ADVANCE: "advance",
  OP: "op",
} as const;

/** Field conflict resolution modes. */
export const CONFLICT_MODE = {
  IF_SEQ: "ifSeq",
  LWW: "lww",
} as const;

/** Per-user aggregation & entry visibility modes. */
export const PER_USER_AGGREGATE = {
  COUNT: "count",
  NONE: "none",
} as const;

export const PER_USER_ENTRIES = {
  NONE: "none",
  RECENT: "recent",
  ALL: "all",
} as const;

/** List item edit/delete write scope modes. */
export const LIST_ITEM_WRITE = {
  OWNER_OR_AUTHOR: "ownerOrAuthor",
  WRITERS: "writers",
} as const;

/** Per-recipient projected broadcast event discriminants. */
export const VIEWER_EVENT_KIND = {
  OP: "op",
  SELF_CONFIRMED: "self_confirmed",
  SUMMARY: "summary",
  REDACTED: "redacted",
} as const;

/** Catalog version comparison outcomes. */
export const CATALOG_VERSION_RELATION = {
  MATCH: "match",
  NEWER: "newer",
  OLDER: "older",
  INCOMPATIBLE: "incompatible",
} as const;

/** Special structural VNode tags and policy markers. */
export const VNODE_SPECIAL_TAG = {
  ROOT: "Root",
  FRAGMENT: "Fragment",
  STYLE: "style",
  SVG: "svg",
  FORM: "form",
  INPUT: "input",
  ANCHOR: "a",
  IMAGE: "img",
  SVG_USE: "use",
  TEXT_CHILD_MARKER: "$text",
} as const;

/** Bounded JSON prop scalar schema names. */
export const VNODE_PROP_SCHEMA_KIND = {
  STRING: "string",
  NUMBER: "number",
  BOOLEAN: "boolean",
  URL: "url",
  JSON: "json",
} as const;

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

/**
 * Maximum nesting depth, total nested nodes, and serialized char size for bounded JSON
 * object/array component props (sized to safely carry rich host visual payloads like
 * `<Canvas draw={ops}>` and `<ECharts option={...}>` while remaining DoS-bounded).
 */
export const MAX_JSON_PROP_DEPTH = 8;
export const MAX_JSON_PROP_NODES = 8_192;
export const MAX_JSON_PROP_CHARS = 131_072;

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
export const SPROUT_OP_REJECT_CODE = {
  STAGE_LOCKED: "stage_locked",
  NOT_WRITER: "not_writer",
  OVER_MAX: "over_max",
  UNDER_MIN: "under_min",
  CONFLICT: "conflict",
  NOT_FOUND: "not_found",
  VALIDATION_FAILED: "validation_failed",
  RATE_LIMITED: "rate_limited",
  SNAPSHOT_TOO_LARGE: "snapshot_too_large",
} as const;

export const SPROUT_OP_REJECT_CODES = [
  SPROUT_OP_REJECT_CODE.STAGE_LOCKED,
  SPROUT_OP_REJECT_CODE.NOT_WRITER,
  SPROUT_OP_REJECT_CODE.OVER_MAX,
  SPROUT_OP_REJECT_CODE.UNDER_MIN,
  SPROUT_OP_REJECT_CODE.CONFLICT,
  SPROUT_OP_REJECT_CODE.NOT_FOUND,
  SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
  SPROUT_OP_REJECT_CODE.RATE_LIMITED,
  SPROUT_OP_REJECT_CODE.SNAPSHOT_TOO_LARGE,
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
