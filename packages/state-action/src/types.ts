export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

declare const USER_ACTIVATION_BRAND: unique symbol;

/**
 * Opaque user-gesture token minted ONLY by a trusted host renderer inside an authentic
 * pointer/keyboard event handler. Guest code inside QuickJS cannot forge or serialize one.
 * Binds full `SurfaceIdentity` (`scopeId`, `surfaceId`, `surfaceGeneration`), `sessionInstanceId`,
 * `sourceRevision`, `runtimeEpoch`, and exact `frameRevision` (v6 §15 Item 4 & v9 §18 R4).
 */
export interface UserActivationToken {
  readonly [USER_ACTIVATION_BRAND]: true;
  readonly scopeId: string;
  readonly surfaceId: string;
  readonly surfaceGeneration: number;
  readonly sessionInstanceId: string;
  readonly sourceRevision: number;
  readonly runtimeEpoch: number;
  readonly frameRevision: number;
  readonly allowedAction?: string;
  readonly issuedAtMs: number;
}

/**
 * Persistent surface identity (v4 §6):
 * - `surfaceGeneration` persists across browser refreshes and remounts; it increments ONLY
 *   when a surface ID is explicitly removed and reused in the same host scope.
 * - `runtimeEpoch` (tracked separately on frames/tokens) is mount-local.
 */
export interface SurfaceIdentity {
  readonly scopeId: string;
  readonly surfaceId: string;
  readonly surfaceGeneration: number;
  readonly stateSchemaVersion: number;
}

export type StateOperation =
  | { readonly op: "init"; readonly initialState: JsonObject }
  | { readonly op: "set"; readonly key: string; readonly value: JsonValue }
  | { readonly op: "delete"; readonly key: string };

export interface ProposeStateInput {
  readonly identity: SurfaceIdentity;
  readonly sourceRevision: number;
  readonly expectedRevision: number;
  readonly operationId: string;
  readonly operations: readonly StateOperation[];
  /** Optional mount/session correlation ID echoed in server commit `cause` (v10 §19 B / K2). */
  readonly clientSessionId?: string;
}

export const STATE_DENIAL_CODES = [
  "FORBIDDEN",
  "SURFACE_NOT_FOUND",
  "GENERATION_MISMATCH",
  "SCHEMA_MISMATCH",
  "MISSING_SURFACE_ID",
  "DUPLICATE_SURFACE_ID",
  "PREVIEW_NOT_FINISHED",
  "PAYLOAD_TOO_LARGE",
  "LIMIT_EXCEEDED",
  "PENDING_QUEUE_FULL",
  "INVALID_JSON_VALUE",
  "REQUEST_ID_CONFLICT",
  "MISSING_ID_GENERATOR",
  "STALE_EVENT",
  "UNSUPPORTED_CAPABILITY",
] as const;

export type StateDenialCode = (typeof STATE_DENIAL_CODES)[number];

export function isStateDenialCode(value: unknown): value is StateDenialCode {
  return typeof value === "string" && (STATE_DENIAL_CODES as readonly string[]).includes(value);
}

export type ProposeStateOutcome =
  | {
      readonly kind: "accepted";
      readonly identity?: SurfaceIdentity;
      /** Exact revision of `state` returned in this envelope. */
      readonly revision: number;
      readonly state: JsonObject;
      readonly operationId: string;
      /**
       * Present on idempotent replay when `state` has since advanced past the original commit's
       * snapshot ring (v10 §19 D / K4: never mislabel current state as the historical commit snapshot).
       */
      readonly committedRevision?: number;
    }
  | {
      readonly kind: "conflict";
      readonly identity?: SurfaceIdentity;
      readonly revision: number;
      readonly state: JsonObject;
      readonly operationId: string;
    }
  | {
      readonly kind: "denied";
      readonly identity?: SurfaceIdentity;
      readonly code: StateDenialCode;
      readonly message: string;
      readonly operationId: string;
    };

export interface EmitActionInput {
  readonly identity: SurfaceIdentity;
  readonly sourceRevision: number;
  readonly action: string;
  readonly requestId: string;
  readonly expectedStateRevision: number;
  readonly payload: JsonValue;
  readonly clientSessionId?: string;
  /** Optional state operations to commit atomically before recording the action ("save-and-submit", v4 §6 & v9 §18 B2). */
  readonly saveOperations?: {
    readonly operationId: string;
    readonly operations: readonly StateOperation[];
  };
}

export const ACTION_DENIAL_CODES = [
  ...STATE_DENIAL_CODES,
  "USER_ACTIVATION_REQUIRED",
  "STALE_ACTIVATION_TOKEN",
  "HOST_CONFIRMATION_DECLINED",
  "IN_FLIGHT_WRITE_PENDING",
  "UNKNOWN_ACTION",
] as const;

export type ActionDenialCode = (typeof ACTION_DENIAL_CODES)[number];

export function isActionDenialCode(value: unknown): value is ActionDenialCode {
  return typeof value === "string" && (ACTION_DENIAL_CODES as readonly string[]).includes(value);
}

export type EmitActionOutcome =
  | {
      readonly kind: "receipt";
      readonly identity?: SurfaceIdentity;
      readonly actionId: string;
      readonly requestId: string;
      readonly committedStateRevision: number;
      readonly state: JsonObject;
      readonly status: "queued" | "duplicate";
      /**
       * Present on idempotent replay after outbox ack + snapshot ring rotation when `state` is
       * the current surface snapshot at a newer revision than `committedStateRevision` (v10 §19 D).
       */
      readonly stateRevision?: number;
    }
  | {
      readonly kind: "conflict";
      readonly identity?: SurfaceIdentity;
      readonly requestId: string;
      readonly currentStateRevision: number;
      readonly state: JsonObject;
    }
  | {
      readonly kind: "denied";
      readonly identity?: SurfaceIdentity;
      readonly requestId: string;
      readonly code: ActionDenialCode;
      readonly message: string;
    };

/**
 * `@genui/session` single-queue coordinator delegation contract (`packages/session/src/coordinator.ts`).
 */
export interface StateIntent {
  readonly operationId: string;
  readonly sourceRevision: number;
  readonly operations: readonly StateOperation[];
}

export type CoordinatorRequestState = "queued" | "sent" | "uncertain";

export interface CoordinatorView {
  readonly confirmedRevision: number;
  readonly confirmed: Record<string, JsonValue>;
  readonly shown: Record<string, JsonValue>;
  readonly requests: {
    operationId: string;
    state: CoordinatorRequestState;
    expectedRevision: number | null;
    operations: StateOperation[];
    attempts: number;
  }[];
}

export const LOCAL_DROP_REASONS = ["source-switched", "source-unbound", "concurrent-state", "conflict", "denied"] as const;
export type LocalDropReason = (typeof LOCAL_DROP_REASONS)[number];

export const SUSPENSION_CAUSES = ["authentication", "authorization", "host-policy", "unknown"] as const;
export type SuspensionCause = (typeof SUSPENSION_CAUSES)[number];

export function isSuspensionCause(value: unknown): value is SuspensionCause {
  return typeof value === "string" && (SUSPENSION_CAUSES as readonly string[]).includes(value);
}

export type CoordinatorChange =
  | { readonly type: "view" }
  | {
      readonly type: "dropped";
      readonly code: "STATE_CONFLICT" | "STATE_DENIED";
      readonly dropReason: LocalDropReason;
      readonly reason: string;
      readonly requests: { operationId: string; operations: StateOperation[] }[];
    }
  | {
      readonly type: "uncertain";
      readonly operationId: string;
      readonly attempts: number;
      readonly reason?: string;
    };

export interface StateCoordinator {
  proposeOperations(
    intent: StateIntent,
  ): { status: "sent" | "queued" } | { status: "refused"; code: string; message: string };
  view(): CoordinatorView;
  subscribe(listener: (change: CoordinatorChange) => void): () => void;
  retry(operationId: string): boolean;
  readonly revisionFence: boolean;
}

/** Bounded agent execution outcome for an accepted action (v10 §19 C: distinct from outbox queuing). */
export interface ActionExecutionResult {
  readonly identity: SurfaceIdentity;
  readonly requestId: string;
  readonly sourceRevision: number;
  readonly resultRevision: number;
  readonly status: "running" | "succeeded" | "failed";
  readonly result?: JsonValue;
  readonly code?: string;
  readonly error?: string;
}

export type ClientActionLifecycleStatus =
  | "waiting_for_write"
  | "ready"
  | "not_sent"
  | "submitting"
  | "uncertain"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "conflict"
  | "denied";

export type ClientActionSubmissionStatus =
  | "waiting_for_write"
  | "ready"
  | "not_sent"
  | "submitting"
  | "uncertain"
  | "queued"
  | "conflict"
  | "denied";

export interface ClientActionStatusRecord {
  readonly requestId: string;
  readonly action: string;
  readonly origin: "submitted" | "observed_history";
  readonly sourceRevision: number;
  readonly status: ClientActionLifecycleStatus;
  readonly submissionStatus?: ClientActionSubmissionStatus;
  readonly executionStatus?: "running" | "succeeded" | "failed";
  readonly committedStateRevision?: number;
  readonly resultRevision?: number;
  readonly attempts?: number;
  readonly result?: JsonValue;
  readonly code?: string;
  readonly error?: string;
  readonly suspensionCause?: SuspensionCause;
}

export type SurfaceDiagnosticPhase = "state" | "action" | "module" | "validate" | "event";

export interface SurfaceDiagnostic {
  readonly code:
    | StateDenialCode
    | ActionDenialCode
    | "STATE_CONFLICT"
    | "WRITE_UNCERTAIN"
    | "STATE_UNCERTAIN"
    | "RESULT_UNCONFIRMED"
    | "RETRY_BUDGET_EXHAUSTED"
    | "SOURCE_UNBOUND"
    | "SOURCE_SWITCHED"
    | "STALE_EVENT"
    | "STALE_RECEIPT"
    | "EFFECT_SUPPRESSED"
    | "INVALID_EVENT"
    | "FRAME_BASE_MISMATCH"
    | "UNSUPPORTED_CAPABILITY"
    | "FINAL_INVALID"
    | "MODULE_ASYNC_INIT_UNSUPPORTED"
    | "MODULE_NOT_READY"
    | "MODULE_REQUIRES_DOM";
  readonly phase: SurfaceDiagnosticPhase;
  readonly origin: "host";
  readonly message: string;
  readonly surfaceId: string;
  readonly withdrawnOperationIds?: readonly string[];
  readonly suspensionCause?: SuspensionCause;
}

/** Server-verified commit provenance attached to authoritative state pushes & commits (v10 §19 B / K2). */
export interface StateCommitCause {
  readonly actorId: string;
  readonly clientSessionId?: string;
  readonly operationId: string;
  readonly baseRevision: number;
  readonly source?: "client" | "action" | "agent" | "retire";
}

/** Compatible origin shape accepted on `applyAuthoritativePush` (`cause` or `origin`). */
export interface StateWriteOrigin {
  readonly actorId?: string;
  readonly clientSessionId?: string;
  readonly operationId: string;
  readonly baseRevision?: number;
  readonly source?: "client" | "action" | "agent" | "retire";
}

/** Full authoritative surface state view for viewers / SSE initial & reconnect snapshots (v10 §19 G / K9). */
export interface ViewerStateSnapshot {
  readonly kind?: "snapshot";
  readonly identity: SurfaceIdentity;
  readonly revision: number;
  readonly state: JsonObject;
  readonly updatedByActor: string | null;
  readonly lastCause: StateCommitCause | null;
}

/** Event emitted synchronously after an authoritative state mutation commits (v10 §19 B & G). */
export interface SurfaceStateChangeEvent {
  readonly identity: SurfaceIdentity;
  readonly revision: number;
  readonly stateRevision: number;
  readonly state: JsonObject;
  readonly cause: StateCommitCause;
  /** Alias for `cause` so adapters reading either `cause` or `origin` receive identical provenance. */
  readonly origin: StateCommitCause;
}

/** Status query response for uncertain request recovery (v10 §19 E / K6). */
export type RequestStatusOutcome =
  | {
      readonly kind: "status";
      readonly identity: SurfaceIdentity;
      readonly id: string;
      readonly requestKind: "state" | "action" | null;
      readonly status: "accepted" | "unknown";
      readonly committedRevision?: number;
      readonly actionId?: string;
      readonly deliveryStatus?: "pending" | "acknowledged";
      readonly currentRevision: number;
      readonly currentState: JsonObject;
    }
  | {
      readonly kind: "denied";
      readonly identity: SurfaceIdentity;
      readonly id: string;
      readonly code: "FORBIDDEN" | "GENERATION_MISMATCH" | "INVALID_JSON_VALUE";
      readonly message: string;
    };

export interface OversizedAgentKeyRef {
  readonly key: string;
  readonly utf8Bytes: number;
  readonly revision: number;
}

/** Untrusted state view formatted for an agent reading or paging a surface's state (v4 §6 & v10 §19 G). */
export interface AgentStateReadResult {
  readonly identity: SurfaceIdentity;
  readonly revision: number;
  readonly updatedByActor: string | null;
  readonly untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA";
  readonly entries: JsonObject;
  readonly truncated: boolean;
  readonly nextCursor: string | null;
  /** Version-pinned cursor `<revision>:<key>` so follow-up pages detect concurrent mutations. */
  readonly versionedNextCursor: string | null;
  /** Keys omitted from `entries` because a single entry exceeded `maxBytes`; read via `readAgentStateValueChunk`. */
  readonly oversizedKeys: readonly OversizedAgentKeyRef[];
  readonly totalKeys: number;
}

/** Bounded UTF-8 slice of a single oversized state value pinned to `expectedRevision` (v10 §19 G). */
export interface AgentValueChunkResult {
  readonly kind: "chunk";
  readonly identity: SurfaceIdentity;
  readonly revision: number;
  readonly key: string;
  readonly untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA";
  readonly utf8TotalBytes: number;
  readonly byteOffset: number;
  readonly nextByteOffset: number | null;
  readonly utf8Chunk: string;
}

export interface HostAuthorizer {
  canRead(actorId: string, identity: SurfaceIdentity): boolean;
  canWrite(actorId: string, identity: SurfaceIdentity): boolean;
  canEmitAction(actorId: string, identity: SurfaceIdentity, action: string): boolean;
}

/**
 * Synchronous host-provided authority for the active `sourceRevision` of a persistent surface (`v27 §35`):
 * - Returns an exact safe non-negative integer (`0..Number.MAX_SAFE_INTEGER`) when the surface has a
 *   trusted, active source revision in the current transaction/log.
 * - Returns `null` or `undefined` when no active source revision is registered or recoverable for
 *   `identity` (new writes and actions are then denied with `UNSUPPORTED_CAPABILITY`, while ordinary
 *   reads and idempotent replays of already-accepted requests remain available).
 */
export interface SourceAuthority {
  current(identity: SurfaceIdentity): number | null | undefined;
}

export interface OutboxActionRecord {
  readonly actionId: string;
  readonly requestId: string;
  readonly actorId: string;
  readonly identity: SurfaceIdentity;
  readonly sourceRevision: number;
  readonly action: string;
  readonly payload: JsonValue;
  readonly committedStateRevision: number;
  readonly stateSnapshot: JsonObject;
}

/** Explicit lifecycle record for an unacknowledged outbox action cancelled when its surface generation was retired (v12 §20 C3). */
export interface CancelledOutboxActionRecord extends OutboxActionRecord {
  readonly cancelledReason: "surface_retired";
  readonly retiredByGeneration: number;
}
