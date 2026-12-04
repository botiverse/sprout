import type { SproutOpRejectCode } from "./constants.js";

export type JsonPrimitive = string | number | boolean;

/* -------------------------------------------------------------------------- */
/* Value Schemas                                                              */
/* -------------------------------------------------------------------------- */

export type StringShorthand = `string<=${number}`;

export interface StringValueSpec {
  readonly type: "string";
  readonly maxLength: number;
  readonly minLength?: number;
  readonly optional?: boolean;
}

export interface NumberValueSpec {
  readonly type: "number";
  readonly min?: number;
  readonly max?: number;
  readonly integer?: boolean;
  readonly optional?: boolean;
}

export interface BooleanValueSpec {
  readonly type: "boolean";
  readonly optional?: boolean;
}

export interface EnumValueSpec {
  readonly enum: readonly string[];
  readonly optional?: boolean;
}

export type ScalarValueSpec =
  | "boolean"
  | "number"
  | StringShorthand
  | StringValueSpec
  | NumberValueSpec
  | BooleanValueSpec
  | EnumValueSpec;

export type ObjectValueSpec = Readonly<Record<string, ScalarValueSpec>>;

/* -------------------------------------------------------------------------- */
/* Access, Visibility, Anonymity & Agent Wake Rules                           */
/* -------------------------------------------------------------------------- */

export type WriteRule =
  | "author"
  | "channelMembers"
  | "agent"
  | { readonly users: readonly string[] };

export type ReadRule = "all" | "own" | "author" | "afterClose";

/**
 * Server anonymity mode for `anonymous: true` `perUser` states:
 * - `hmac_until_lock`: per-Sprout HMAC allows editing while open; secret destroyed on stage lock (recommended default)
 * - `hmac_persistent`: per-Sprout HMAC retained (UI MUST say "voters not shown", never "anonymous")
 * - `one_way`: key discarded immediately after deduplication token computed (no editing / no cross-device `mine`)
 */
export type AnonymityMode = "hmac_until_lock" | "hmac_persistent" | "one_way";

export type WakeRule =
  | {
      readonly on: "advance";
      /** Optional when the schema declares exactly one `stage` state. */
      readonly state?: string;
      readonly to: string | readonly string[];
    }
  | {
      readonly on: "op";
      readonly state: string;
      readonly op?: string;
    };

/* -------------------------------------------------------------------------- */
/* Six Declarative Shared State Schemas                                       */
/* -------------------------------------------------------------------------- */

export interface FieldStateSpec {
  readonly kind: "field";
  readonly value: ScalarValueSpec;
  readonly initial?: JsonPrimitive | null;
  readonly write: WriteRule;
  readonly read?: ReadRule;
  /** Default `ifSeq` for forms, `lww` for toggles. */
  readonly conflictMode?: "ifSeq" | "lww";
}

export interface PerUserStateSpec {
  readonly kind: "perUser";
  readonly value: ScalarValueSpec;
  readonly aggregate?: "count" | "none";
  readonly entries?: "none" | "recent" | "all";
  readonly write: WriteRule;
  readonly read?: ReadRule;
  readonly anonymous?: boolean;
}

export interface SetStateSpec {
  readonly kind: "set";
  readonly value: ScalarValueSpec;
  readonly max?: number;
  readonly initial?: readonly JsonPrimitive[];
  readonly write: WriteRule;
  readonly read?: ReadRule;
}

export interface ListStateSpec {
  readonly kind: "list";
  readonly item: ObjectValueSpec;
  readonly max?: number;
  readonly order?: boolean;
  /** Controls who may `append` and (when `order: true`) `move` items in the shared list. */
  readonly write: WriteRule;
  /** Controls who may `update` / `remove` an item. Default `"ownerOrAuthor"` (creator or message author). */
  readonly itemWrite?: "ownerOrAuthor" | "writers";
  readonly read?: ReadRule;
}

export interface CounterStateSpec {
  readonly kind: "counter";
  readonly min?: number;
  readonly max?: number;
  readonly initial?: number;
  readonly write: WriteRule;
  readonly read?: ReadRule;
}

export interface StageStateSpec {
  readonly kind: "stage";
  readonly stages: readonly string[];
  readonly initial?: string;
  /** Map of `"fromStage->toStage"` to who may perform that transition. */
  readonly advance: Readonly<Record<string, WriteRule>>;
  /** Map of stage name to list of shared state keys locked while in that stage. */
  readonly locks?: Readonly<Record<string, readonly string[]>>;
  /** Optional explicit positive terminal stage names for host header status tone. */
  readonly successStages?: readonly string[];
}

export type SharedStateSpec =
  | FieldStateSpec
  | PerUserStateSpec
  | SetStateSpec
  | ListStateSpec
  | CounterStateSpec
  | StageStateSpec;

export type SharedSchema = Readonly<Record<string, SharedStateSpec>>;

export interface SproutDeclaration {
  readonly shared: SharedSchema;
  readonly catalogVersion?: string;
  readonly wake?: readonly WakeRule[];
  readonly fallbackTemplate?: string;
}

/* -------------------------------------------------------------------------- */
/* Authoritative Stored Snapshot (Server-Side Full State)                     */
/* -------------------------------------------------------------------------- */

export interface StoredFieldState {
  readonly kind: "field";
  readonly value: JsonPrimitive | null;
  readonly seq: number;
  readonly updatedBy: string | null;
}

export interface StoredPerUserEntry {
  readonly value: JsonPrimitive;
  readonly seq: number;
  readonly updatedAt: number;
}

export interface StoredPerUserState {
  readonly kind: "perUser";
  /** Keyed by `userId` when non-anonymous, or opaque `anonToken` when `anonymous: true`. */
  readonly entries: Readonly<Record<string, StoredPerUserEntry>>;
  readonly seq: number;
}

export interface StoredSetState {
  readonly kind: "set";
  readonly items: readonly JsonPrimitive[];
  readonly seq: number;
}

export interface StoredListItem {
  readonly id: string;
  readonly value: Readonly<Record<string, JsonPrimitive>>;
  readonly owner: string;
  readonly seq: number;
  readonly updatedBy: string;
  readonly orderKey?: string;
}

export interface StoredListState {
  readonly kind: "list";
  readonly items: readonly StoredListItem[];
  readonly seq: number;
}

export interface StoredCounterState {
  readonly kind: "counter";
  readonly value: number;
  readonly seq: number;
}

export interface StoredStageState {
  readonly kind: "stage";
  readonly current: string;
  readonly seq: number;
  readonly updatedBy: string | null;
}

export type StoredStateValue =
  | StoredFieldState
  | StoredPerUserState
  | StoredSetState
  | StoredListState
  | StoredCounterState
  | StoredStageState;

export interface SharedSnapshot {
  readonly protocolVersion: 2;
  readonly seq: number;
  readonly states: Readonly<Record<string, StoredStateValue>>;
}

/* -------------------------------------------------------------------------- */
/* Viewer-Projected Snapshot & Events (Server-Filtered Per Recipient)         */
/* -------------------------------------------------------------------------- */

export interface ViewerFieldState {
  readonly kind: "field";
  readonly value: JsonPrimitive | null;
  readonly seq: number;
  readonly updatedBy: string | null;
  readonly redacted?: boolean;
}

export interface ViewerPerUserEntry {
  /** Omitted whenever `anonymous: true`. */
  readonly userId?: string;
  readonly value: JsonPrimitive;
  /** Omitted whenever `anonymous: true` to prevent timeline/event correlation. */
  readonly seq?: number;
  /** Omitted whenever `anonymous: true` to prevent timeline/event correlation. */
  readonly updatedAt?: number;
}

export interface ViewerPerUserState {
  readonly kind: "perUser";
  readonly mine: JsonPrimitive | null;
  readonly counts?: Readonly<Record<string, number>>;
  readonly total: number;
  readonly entries?: readonly ViewerPerUserEntry[];
  readonly seq: number;
}

export interface ViewerSetState {
  readonly kind: "set";
  readonly items: readonly JsonPrimitive[];
  readonly seq: number;
  readonly redacted?: boolean;
}

export interface ViewerListState {
  readonly kind: "list";
  readonly items: readonly StoredListItem[];
  readonly seq: number;
  readonly redacted?: boolean;
}

export interface ViewerCounterState {
  readonly kind: "counter";
  readonly value: number;
  readonly seq: number;
  readonly redacted?: boolean;
}

export interface ViewerStageState {
  readonly kind: "stage";
  readonly current: string;
  readonly seq: number;
  readonly updatedBy: string | null;
}

export type ViewerStateValue =
  | ViewerFieldState
  | ViewerPerUserState
  | ViewerSetState
  | ViewerListState
  | ViewerCounterState
  | ViewerStageState;

export interface ViewerSnapshot {
  readonly protocolVersion: 2;
  readonly seq: number;
  readonly lockedStates: readonly string[];
  readonly states: Readonly<Record<string, ViewerStateValue>>;
}

/**
 * Per-recipient filtered real-time broadcast event produced by `projectEventForViewer`.
 * Ensures hidden or anonymous operation payloads NEVER leak over real-time channels.
 */
export type ViewerOpEvent =
  | {
      readonly kind: "op";
      readonly seq: number;
      readonly state: string;
      readonly actorId: string | null;
      readonly op: SharedOpAction;
      /** Omitted for anonymous states when delivered to non-self viewers. */
      readonly opId?: string;
      /** Omitted for anonymous states to prevent timing correlation. */
      readonly timestamp?: number;
      readonly generatedItemId?: string;
    }
  | {
      readonly kind: "self_confirmed";
      readonly seq: number;
      readonly opId: string;
      readonly state: string;
      readonly op: SharedOpAction;
      readonly total: number;
      readonly counts?: Readonly<Record<string, number>>;
    }
  | {
      readonly kind: "summary";
      readonly seq: number;
      readonly state: string;
      readonly total: number;
      readonly counts?: Readonly<Record<string, number>>;
    }
  | {
      readonly kind: "redacted";
      readonly seq: number;
      readonly state: string;
    };

/* -------------------------------------------------------------------------- */
/* Wire Operations & Local Pending Envelope                                   */
/* -------------------------------------------------------------------------- */

export type FieldOpAction = { readonly type: "set"; readonly value: JsonPrimitive | null };
export type PerUserOpAction =
  | { readonly type: "set"; readonly value: JsonPrimitive }
  | { readonly type: "clear" };
export type SetOpAction =
  | { readonly type: "add"; readonly value: JsonPrimitive }
  | { readonly type: "remove"; readonly value: JsonPrimitive };
export type ListOpAction =
  | {
      readonly type: "append";
      readonly item: Readonly<Record<string, JsonPrimitive>>;
      readonly afterId?: string | null;
      readonly beforeId?: string | null;
    }
  | {
      readonly type: "update";
      readonly id: string;
      readonly item: Readonly<Record<string, JsonPrimitive>>;
    }
  | { readonly type: "remove"; readonly id: string }
  | {
      readonly type: "move";
      readonly id: string;
      readonly afterId?: string | null;
      readonly beforeId?: string | null;
    };
export type CounterOpAction = { readonly type: "add"; readonly delta: number };
export type StageOpAction = { readonly type: "advance"; readonly to: string };

export type SharedOpAction =
  | FieldOpAction
  | PerUserOpAction
  | SetOpAction
  | ListOpAction
  | CounterOpAction
  | StageOpAction;

/**
 * Wire payload sent from client to server.
 * Note: `sourceNodeId` MUST NEVER appear on the wire.
 */
export interface SharedOpRequest {
  readonly messageId: string;
  readonly state: string;
  readonly op: SharedOpAction;
  readonly opId: string;
  readonly ifSeq?: number;
}

/**
 * Client-local operation envelope that associates an operation with the
 * triggering VNode (`sourceNodeId`) for local pending / error UI decoration.
 */
export interface LocalPendingOp extends SharedOpRequest {
  readonly sourceNodeId?: string;
  readonly enqueuedAt: number;
  readonly delayedRemove?: boolean;
  /** Client-local provisional item ID used only for optimistic `list.append`. */
  readonly provisionalItemId?: string;
}

export interface SharedOpContext {
  /** Authoritative authenticated actor ID (used for permissions & non-anonymous states). */
  readonly actorId: string;
  /**
   * Storage key for `perUser` states.
   * For non-anonymous states, equals `actorId`.
   * For `anonymous: true` states, MUST be the server-derived opaque deduplication token
   * (e.g. `anon:<hmac>`), never the raw `actorId`.
   */
  readonly actorKey?: string;
  readonly isAuthor: boolean;
  readonly isChannelMember: boolean;
  readonly isAgent: boolean;
  readonly timestamp: number;
  /** Deterministic item ID provided by the server/caller for `list.append`. */
  readonly generatedItemId?: string;
  /** Already-committed `opId`s for idempotent deduplication. */
  readonly seenOpIds?: ReadonlySet<string>;
  /** Optional wake rules declared on this Sprout message. */
  readonly wakeRules?: readonly WakeRule[];
  /** Server anonymity policy (defaults to `"hmac_until_lock"`). */
  readonly anonymityMode?: AnonymityMode;
}

export interface SharedOpLogEntry {
  readonly seq: number;
  readonly opId: string;
  readonly timestamp: number;
  /** Omitted (`null`) when the target state declares `anonymous: true`. */
  readonly actorId: string | null;
  readonly state: string;
  readonly op: SharedOpAction;
  readonly generatedItemId?: string;
}

export interface OpConflictDetail {
  readonly currentSeq: number;
  readonly currentValue: unknown;
  readonly updatedBy: string | null;
}

export type ApplyOpResult =
  | {
      readonly ok: true;
      readonly snapshot: SharedSnapshot;
      readonly seq: number;
      readonly idempotent: boolean;
      readonly event?: SharedOpLogEntry;
      readonly newlyLockedStates: readonly string[];
      readonly destroyAnonymousKeysFor: readonly string[];
      readonly triggeredWakes: readonly WakeRule[];
    }
  | {
      readonly ok: false;
      readonly code: SproutOpRejectCode;
      readonly message: string;
      readonly conflict?: OpConflictDetail;
    };

export interface ViewerContext {
  readonly viewerId: string;
  /** Map from anonymous `perUser` state name -> viewer's opaque dedup token (absent if key destroyed or one-way). */
  readonly viewerAnonKeys?: Readonly<Record<string, string>>;
  readonly isAuthor: boolean;
  readonly isAgent: boolean;
}

export interface SchemaDiagnostic {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export type SchemaValidationResult =
  | { readonly ok: true; readonly diagnostics: readonly [] }
  | { readonly ok: false; readonly diagnostics: readonly SchemaDiagnostic[] };

/* -------------------------------------------------------------------------- */
/* Tier 1 VNode Wire Protocol (with Named Slots & Click Replay Handlers)      */
/* -------------------------------------------------------------------------- */

export type VPropPrimitive = string | number | boolean | null;
export type VPropValue =
  | VPropPrimitive
  | readonly VPropValue[]
  | { readonly [key: string]: VPropValue };

export type VNode = string | VElement;

export type VSlotMap = Readonly<Record<string, readonly VNode[]>>;

export interface VElement {
  readonly id: string;
  readonly tag: string;
  readonly props?: Readonly<Record<string, VPropValue>>;
  readonly slots?: VSlotMap;
  readonly events?: Readonly<Record<string, string>>;
  readonly children?: readonly VNode[];
}

export interface StaticTreeSnapshot {
  readonly protocolVersion: 2;
  readonly catalogVersion: string;
  readonly stateSeq: number;
  readonly root: VElement;
}
