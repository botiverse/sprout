import type { SproutOpRejectCode } from "./constants.js";

export type JsonPrimitive = string | number | boolean;

/* -------------------------------------------------------------------------- */
/* Value Schemas (V1 numbers are lossless safe integers ±(2^53 - 1))          */
/* -------------------------------------------------------------------------- */

export type StringShorthand = `string<=${number}`;

export interface StringValueSpec {
  readonly type: "string";
  readonly maxLength: number;
  readonly minLength?: number;
  readonly optional?: boolean;
}

/** V1 shared-state numbers are strictly lossless safe integers (`[-2^53+1, 2^53-1]`). */
export interface NumberValueSpec {
  readonly type: "number";
  readonly min?: number;
  readonly max?: number;
  readonly integer?: true;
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
  /** Controls who may `update` / `remove` an item. Default `"ownerOrAuthor"`. */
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
  readonly advance: Readonly<Record<string, WriteRule>>;
  readonly locks?: Readonly<Record<string, readonly string[]>>;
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
 * Anonymous states NEVER broadcast individual `op` events to other viewers (only `summary`).
 */
export type ViewerOpEvent =
  | {
      readonly kind: "op";
      readonly seq: number;
      readonly opId: string;
      readonly timestamp: number;
      readonly state: string;
      readonly actorId: string | null;
      readonly op: SharedOpAction;
      readonly generatedItemId?: string;
      readonly rebalanced?: boolean;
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

export interface SharedOpRequest {
  readonly messageId: string;
  readonly state: string;
  readonly op: SharedOpAction;
  readonly opId: string;
  readonly ifSeq?: number;
}

export interface LocalPendingOp extends SharedOpRequest {
  readonly sourceNodeId?: string;
  readonly enqueuedAt: number;
  readonly delayedRemove?: boolean;
  readonly provisionalItemId?: string;
}

export interface ActorIdentity {
  readonly actorId: string;
  readonly isAuthor: boolean;
  readonly isChannelMember: boolean;
  readonly isAgent: boolean;
}

export interface SharedOpContext extends ActorIdentity {
  /**
   * Storage key for `perUser` states.
   * For non-anonymous states, equals `actorId`.
   * For `anonymous: true` states, MUST be the server-derived opaque deduplication token.
   */
  readonly actorKey?: string;
  readonly timestamp: number;
  readonly generatedItemId?: string;
  readonly seenOpIds?: ReadonlySet<string>;
  readonly wakeRules?: readonly WakeRule[];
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
  /** True when list fractional order keys were deterministically compacted during this op. */
  readonly rebalanced?: boolean;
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
      readonly rebalanced?: boolean;
    }
  | {
      readonly ok: false;
      readonly code: SproutOpRejectCode;
      readonly message: string;
      readonly conflict?: OpConflictDetail;
    };

export interface ViewerContext {
  readonly viewerId: string;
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
/* Tier 1 VNode Wire Protocol & Mandatory Catalog Prop Schema                 */
/* -------------------------------------------------------------------------- */

export type VPropPrimitive = string | number | boolean | null;
export type VStyleObject = Readonly<Record<string, string | number>>;
export type VJsonValue =
  | VPropPrimitive
  | readonly VJsonValue[]
  | { readonly [key: string]: VJsonValue };
export type VPropValue = VPropPrimitive | readonly VPropPrimitive[] | VStyleObject | VJsonValue;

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

export type VNodePropSchema =
  | "string"
  | "number"
  | "boolean"
  | "url"
  | "json"
  | { readonly enum: readonly string[] }
  | { readonly arrayOf: "string" | "number" | "boolean" | "json" };

/** Optional structural & security rules placed on a catalog component policy (`$`-prefixed). */
export interface VNodeComponentRules {
  /**
   * When `true`, enables thin-passthrough mode for a host-registered real UI library component:
   * allows arbitrary non-dangerous JSON-safe props, named VNode slots, sanitized `style`/`className`,
   * and interaction events, protected by component-agnostic boundary security checks.
   */
  readonly $passthrough?: true;
  /** Allowed immediate parent component tags; component is rejected unless direct parent matches. */
  readonly $parent?: readonly string[];
  /** Allowed ancestor component tags; component is rejected unless a valid ancestor matches. */
  readonly $ancestor?: readonly string[];
  /** Allowed named slots on this component; when present, undeclared slot names are rejected. */
  readonly $slots?: readonly string[];
  /** Allowed direct child component tags; when present, text nodes and unlisted tags are rejected. */
  readonly $children?: readonly string[];
  /** Forbid attaching any guest `events` to this component (e.g. `<HostSecretInput>`). */
  readonly $forbidEvents?: true;
  /** Forbid guest `style` / `className` props on this component (e.g. `<HostSecretInput>`). */
  readonly $forbidAuthorStyle?: true;
  /** Forbid mounting this component inside an author `<form>` element. */
  readonly $forbidFormAncestor?: true;
}

export type VNodeComponentPolicy = Readonly<
  Record<string, VNodePropSchema | readonly string[] | boolean | undefined>
> &
  VNodeComponentRules;

/** Mandatory component catalog declaration mapping ComponentName -> allowed prop schemas & structural rules. */
export type VNodeCatalogPolicy = Readonly<Record<string, VNodeComponentPolicy>>;

export interface StaticTreeSnapshot {
  readonly protocolVersion: 2;
  readonly catalogVersion: string;
  readonly stateSeq: number;
  readonly root: VElement;
  /** Optional binding to the message ID that produced this snapshot (rejects cross-card cache reuse). */
  readonly messageId?: string;
  /** Optional deterministic hash of the card source that produced this snapshot (rejects stale-source cache reuse). */
  readonly sourceHash?: string;
}
