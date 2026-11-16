export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

declare const USER_ACTIVATION_BRAND: unique symbol;

/**
 * Opaque user-gesture token minted ONLY by a trusted host renderer inside an authentic
 * pointer/keyboard event handler. Guest code inside QuickJS cannot forge or serialize one.
 * Binds full `SurfaceIdentity` (`scopeId`, `surfaceId`, `surfaceGeneration`), `sourceRevision`,
 * `runtimeEpoch`, and exact `frameRevision` (v6 §15 Item 4 & Cody 0bfc12c0).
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
  | { readonly op: "set"; readonly key: string; readonly value: JsonValue };

export interface ProposeStateInput {
  readonly identity: SurfaceIdentity;
  readonly sourceRevision: number;
  readonly expectedRevision: number;
  readonly operationId: string;
  readonly operations: readonly StateOperation[];
}

export type StateDenialCode =
  | "FORBIDDEN"
  | "SURFACE_NOT_FOUND"
  | "GENERATION_MISMATCH"
  | "SCHEMA_MISMATCH"
  | "MISSING_SURFACE_ID"
  | "DUPLICATE_SURFACE_ID"
  | "PREVIEW_NOT_FINISHED"
  | "PAYLOAD_TOO_LARGE"
  | "LIMIT_EXCEEDED"
  | "PENDING_QUEUE_FULL"
  | "INVALID_JSON_VALUE"
  | "REQUEST_ID_CONFLICT"
  | "MISSING_ID_GENERATOR";

export type ProposeStateOutcome =
  | {
      readonly kind: "accepted";
      readonly identity?: SurfaceIdentity;
      readonly revision: number;
      readonly state: JsonObject;
      readonly operationId: string;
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
  /** Optional state operations to commit atomically before recording the action ("save-and-submit", v4 §6). */
  readonly saveOperations?: {
    readonly operationId: string;
    readonly operations: readonly StateOperation[];
  };
}

export type ActionDenialCode =
  | StateDenialCode
  | "USER_ACTIVATION_REQUIRED"
  | "STALE_ACTIVATION_TOKEN"
  | "HOST_CONFIRMATION_DECLINED"
  | "UNKNOWN_ACTION";

export type EmitActionOutcome =
  | {
      readonly kind: "receipt";
      readonly actionId: string;
      readonly requestId: string;
      readonly committedStateRevision: number;
      readonly state: JsonObject;
      readonly status: "queued" | "duplicate";
    }
  | {
      readonly kind: "conflict";
      readonly requestId: string;
      readonly currentStateRevision: number;
      readonly state: JsonObject;
    }
  | {
      readonly kind: "denied";
      readonly requestId: string;
      readonly code: ActionDenialCode;
      readonly message: string;
    };

export type SurfaceDiagnosticPhase = "state" | "action" | "module" | "validate" | "event";

export interface SurfaceDiagnostic {
  readonly code:
    | StateDenialCode
    | ActionDenialCode
    | "STATE_CONFLICT"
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
}

/** Untrusted state view formatted for an agent reading or paging a surface's state (v4 §6). */
export interface AgentStateReadResult {
  readonly identity: SurfaceIdentity;
  readonly revision: number;
  readonly updatedByActor: string | null;
  readonly untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA";
  readonly entries: JsonObject;
  readonly truncated: boolean;
  readonly nextCursor: string | null;
  readonly totalKeys: number;
}

export interface HostAuthorizer {
  canRead(actorId: string, identity: SurfaceIdentity): boolean;
  canWrite(actorId: string, identity: SurfaceIdentity): boolean;
  canEmitAction(actorId: string, identity: SurfaceIdentity, action: string): boolean;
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
