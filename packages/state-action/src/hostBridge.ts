import { ClientStateSession, isValidSnapshotStateObject } from "./coordinator";
import type { ClientStateSessionOptions, CryptoIdSource } from "./coordinator";
import { isSuspensionCause } from "./types";
import type {
  EmitActionInput,
  EmitActionOutcome,
  JsonObject,
  JsonValue,
  LocalDropReason,
  ProposeStateInput,
  ProposeStateOutcome,
  StateCommitCause,
  StateCoordinator,
  StateOperation,
  StateWriteOrigin,
  SurfaceDiagnostic,
  SurfaceIdentity,
  SuspensionCause,
  UserActivationToken,
} from "./types";

// ---- Structural Session / Renderer Protocol Types (zero @genui/* or DOM dependency) ----

export type BridgeStateEffect =
  | {
      readonly type: "proposeState";
      readonly surfaceId: string;
      readonly surfaceGeneration?: number;
      readonly sourceRevision: number;
      readonly operationId: string;
      readonly baseRevision: number;
      readonly operations: readonly { readonly op: "set"; readonly key: string; readonly value: JsonValue }[];
    }
  | {
      readonly type: "initState";
      readonly surfaceId: string;
      readonly surfaceGeneration?: number;
      readonly sourceRevision: number;
      readonly operationId: string;
      readonly expectedRevision: 0;
      readonly defaults: Readonly<Record<string, JsonValue>>;
      readonly schemaVersion: number;
    };

export interface BridgeActionEffect {
  readonly type: "emitAction";
  readonly surfaceId: string;
  readonly surfaceGeneration?: number;
  readonly sourceRevision: number;
  readonly action: string;
  readonly requestId: string;
  readonly expectedStateRevision: number;
  readonly payload: JsonValue;
}

export interface BridgeNavigateEffect {
  readonly type: "navigate";
  readonly surfaceId: string;
  readonly url: string;
}

export type BridgeEffect = BridgeStateEffect | BridgeActionEffect | BridgeNavigateEffect;

export type BridgeStateReceipt = {
  readonly surfaceId?: string;
  readonly surfaceGeneration?: number;
} & (
  | {
      readonly type: "accepted";
      readonly operationId: string;
      readonly revision: number;
      readonly state: Record<string, JsonValue>;
    }
  | {
      readonly type: "conflict";
      readonly operationId: string;
      readonly revision: number;
      readonly state: Record<string, JsonValue>;
    }
  | {
      readonly type: "denied";
      readonly operationId: string;
      readonly code: string;
      /** True when the host/bridge refused the request locally before handing it to external transport; omitted means provenance is undeclared (never infer "sent to server" from omission). */
      readonly local?: boolean;
    }
  | {
      readonly type: "uncertain";
      readonly operationId: string;
      readonly code?: "STATE_UNCERTAIN" | "FORBIDDEN" | "RETRY_BUDGET_EXHAUSTED";
      readonly reason?: string;
      readonly suspensionCause?: SuspensionCause;
    }
  | {
      readonly type: "withdrawn";
      readonly operationId: string;
      readonly reason: LocalDropReason;
      readonly draftOperations: readonly StateOperation[];
      readonly revision: number;
      readonly state: Record<string, JsonValue>;
    }
  | {
      readonly type: "snapshot";
      readonly revision: number;
      readonly state: Record<string, JsonValue>;
      readonly operationId?: string;
    }
);

export interface BridgeResultReceipt {
  readonly surfaceId?: string;
  readonly surfaceGeneration?: number;
  readonly requestId: string;
  readonly status: string;
  readonly uncertain?: boolean;
  readonly reason?: string;
  readonly committedStateRevision?: number;
  readonly state?: Record<string, JsonValue>;
}

export interface BridgeFrameEnvelope {
  readonly surfaceId: string;
  readonly surfaceGeneration?: number;
  readonly sourceRevision: number;
  readonly stateRevision: number;
  readonly runtimeEpoch: number;
  readonly frameRevision: number;
}

export interface BridgeFrameResultLike {
  readonly changed?: boolean;
  readonly frame: { readonly envelope: BridgeFrameEnvelope } | null;
  readonly status: string;
  readonly effects: readonly BridgeEffect[];
}

export interface SurfaceHostGestureMeta {
  readonly sessionInstanceId: string;
  readonly sourceRevision: number;
  readonly runtimeEpoch: number;
  readonly frameRevision: number;
  readonly dispatchSeq: number;
  /** Original guest `proposeState.operationId`s coalesced into `input.saveOperations` (`P5-4`). */
  readonly coalescedOperationIds?: readonly string[];
}

export interface SurfaceHostPush {
  readonly identity: SurfaceIdentity;
  readonly revision: number;
  readonly state: JsonObject;
  readonly origin?: StateWriteOrigin | null;
  readonly cause?: StateCommitCause | null;
  /** Per-push override for monotonic CAS guarantee; defaults to bridge `revisionFence` (`false`). */
  readonly monotonicCasGuaranteed?: boolean;
}

export interface SurfaceHostTransport {
  sendStateProposal(input: ProposeStateInput): Promise<ProposeStateOutcome>;
  sendAction?(input: EmitActionInput, gesture: SurfaceHostGestureMeta): Promise<EmitActionOutcome>;
  /**
   * When `true` (default) and a single `dispatch` emits `[proposeState, emitAction]` while no prior
   * write is in flight, coalesces them into a single atomic `sendAction` carrying `input.saveOperations`.
   * Set `false` only when `sendAction` cannot execute `saveOperations` atomically; in that mode the
   * bridge sends `proposeState` first and gates the paired `emitAction` on that write committing.
   */
  readonly atomicSaveWithAction?: boolean;
  subscribeStatePush?(listener: (push: SurfaceHostPush) => void): () => void;
}

export interface BridgeLogEntry {
  readonly at: number;
  readonly level: "info" | "warn" | "error";
  readonly code?: string;
  readonly message: string;
}

export interface BridgeSuspendOptions {
  readonly reason?: string;
  readonly cause?: SuspensionCause;
}

export type BridgeInteractionOutcomeEvent =
  | {
      readonly dispatchSeq: number;
      readonly kind: "write";
      readonly operationId: string;
      readonly result: "saved" | "unsupported" | "conflict" | "denied" | "uncertain";
      readonly code?: string;
      /**
       * `true` ONLY when refused inside the bridge before `transport` is ever invoked (`R6-1`).
       * Once handed to `transport`, actual wire-transmission vs pre-wire transport gating remains the host transport's own fact (`msg=d1fc4a43`).
       */
      readonly local?: boolean;
      /** Frozen capability-suspension cause captured at the exact moment this local `FORBIDDEN` refusal was decided (`msg=aee89242`). */
      readonly suspensionCause?: SuspensionCause;
    }
  | {
      readonly dispatchSeq: number;
      readonly kind: "write";
      readonly operationId: string;
      readonly result: "withdrawn";
      readonly reason: LocalDropReason;
      readonly draftOperations: readonly StateOperation[];
    }
  | {
      readonly dispatchSeq: number;
      readonly kind: "action";
      readonly requestId: string;
      readonly result: "sent" | "not-sent" | "conflict" | "denied" | "uncertain";
      readonly code?: string;
      /**
       * `true` ONLY when refused inside the bridge before `transport` is ever invoked (`R6-1`).
       * Once handed to `transport`, actual wire-transmission vs pre-wire transport gating remains the host transport's own fact (`msg=d1fc4a43`).
       */
      readonly local?: boolean;
      /** Frozen capability-suspension cause captured at the exact moment this local `FORBIDDEN` refusal was decided (`msg=aee89242`). */
      readonly suspensionCause?: SuspensionCause;
    };

export type UncertainRetryResult =
  | { readonly ok: true; readonly id: string; readonly attempts: number }
  | {
      readonly ok: false;
      readonly code: "STALE_RECEIPT" | "FORBIDDEN" | "RETRY_BUDGET_EXHAUSTED";
      readonly message: string;
      readonly suspensionCause?: SuspensionCause;
    };

export interface BridgeTimerScheduler {
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(id: unknown): void;
}

export interface SurfaceHostBridgeOptions {
  readonly identity: SurfaceIdentity;
  readonly actorId?: string;
  readonly sessionInstanceId?: string;
  readonly cryptoSource?: CryptoIdSource | null;
  readonly transport: SurfaceHostTransport;
  readonly initialSnapshot?: { readonly revision: number; readonly state: JsonObject } | null;
  /**
   * When `> 0`, an outbound write with no answer after `uncertainAfterMs` transitions to `STATE_UNCERTAIN`
   * (without blind infinite resend) so the surface can surface retry controls using the same `operationId`.
   */
  readonly uncertainAfterMs?: number;
  readonly revisionFence?: boolean;
  readonly sessionOptions?: Omit<
    ClientStateSessionOptions,
    "identity" | "actorId" | "sessionInstanceId" | "cryptoSource" | "revisionFence"
  >;
  readonly onLog?: (entry: BridgeLogEntry) => void;
  readonly onDiagnostic?: (diagnostic: SurfaceDiagnostic) => void;
  readonly onInteractionOutcome?: (event: BridgeInteractionOutcomeEvent) => void;
  readonly now?: () => number;
  readonly scheduler?: BridgeTimerScheduler;
}

export interface SurfaceHostAdapters {
  proposeState(effect: BridgeStateEffect, reply: (receipt: BridgeStateReceipt) => void): void;
  subscribeState(surfaceId: string, listener: (receipt: BridgeStateReceipt) => void): () => void;
  emitAction?: (effect: BridgeActionEffect, reply: (receipt: BridgeResultReceipt) => void) => void;
}

export interface BridgeResultInfo {
  readonly revisionSpace?: "authority" | "local" | "preview" | string;
  readonly sourceRevision?: number | null;
  /** Optional `Surface` object incarnation handle (weakly retained) so retired incarnations cannot re-bind or advance frames. */
  readonly surface?: object | null;
}

export interface SurfaceHostBridge {
  readonly session: ClientStateSession;
  readonly coordinator: StateCoordinator;
  readonly adapters: SurfaceHostAdapters;
  onResult(result: BridgeFrameResultLike, kind: string, info?: BridgeResultInfo): void;
  /**
   * Explicitly binds (or re-binds after `unbindSource`) the active `Surface` object incarnation and real
   * host `sourceRevision` (`source-unbind-api.md`), invalidating any old gesture tokens even when
   * numeric frame tuples coincide.
   */
  bindSource(params: {
    readonly sourceRevision: number;
    readonly runtimeEpoch?: number;
    readonly frameRevision?: number;
    readonly finished: boolean;
    readonly surface?: object | null;
  }): boolean;
  /**
   * Retires the bridge's active source binding synchronously and idempotently without fabricating a
   * synthetic `sourceRevision` (`source-unbind-api.md`): clears pending gestures, withdraws never-external
   * writes (`SOURCE_UNBOUND`), cancels waiting/never-external actions (`SOURCE_UNBOUND`), and keeps
   * already-external requests frozen for exact reconciliation without reviving withdrawn work.
   */
  unbindSource(reason?: string): void;
  notifyTrustedGesture(params?: { allowedAction?: string }): UserActivationToken | null;
  /**
   * Bounded explicit same-envelope recovery for an `uncertain` standalone write or `initState` (`P5-2` & `R6-6`):
   * resends the exact frozen `ProposeStateInput` (including canonical first `operationId`, `sourceRevision`,
   * `expectedRevision`, and `operations` — never turning a second `initState` waiter ID into a duplicate init),
   * delivering the terminal receipt (`accepted` / `conflict` / `denied` / `snapshot`) to all registered waiters.
   */
  retryUncertainWrite(
    operationId?: string,
    onResult?: (receipt: BridgeStateReceipt) => void,
    options?: { readonly resetBudget?: boolean },
  ): boolean;
  /** Structured uncertain-write / `initState` retry returning explicit `FORBIDDEN` or `RETRY_BUDGET_EXHAUSTED` failure codes (`P5-2` & `R6-6`). */
  retryUncertainWriteWithStatus(
    operationId?: string,
    onResult?: (receipt: BridgeStateReceipt) => void,
    options?: { readonly resetBudget?: boolean },
  ): UncertainRetryResult;
  /**
   * Bounded explicit same-envelope recovery for an `uncertain` action (`R2`):
   * resends the exact frozen `EmitActionInput` + `frozenGesture` (including original `sourceRevision`
   * and `saveOperations` even after a source switch). Returns `true` when a retry attempt was launched.
   */
  retryUncertainAction(
    requestId?: string,
    onResult?: (receipt: BridgeResultReceipt) => void,
    options?: { readonly resetBudget?: boolean },
  ): boolean;
  /** Structured uncertain-action retry returning explicit `FORBIDDEN` or `RETRY_BUDGET_EXHAUSTED` failure codes (`P5-2`). */
  retryUncertainActionWithStatus(
    requestId?: string,
    onResult?: (receipt: BridgeResultReceipt) => void,
    options?: { readonly resetBudget?: boolean },
  ): UncertainRetryResult;
  /**
   * Explicitly re-opens a bounded recovery window for any currently `uncertain` write or action (`P5-2`)
   * after a long server outage (> `maxElapsedMs`) or exhausted retry count, keeping the EXACT same frozen
   * `operationId` / `requestId`, `sourceRevision`, `expectedRevision`, and body without minting new IDs.
   */
  rearmUncertainRecovery():
    | { readonly ok: true; readonly operationId: string | null; readonly requestId: string | null }
    | { readonly ok: false; readonly code: "FORBIDDEN"; readonly message: string; readonly suspensionCause?: SuspensionCause };
  /** Suspends outbound sends/retries on 401/403 while preserving any already-uncertain frozen request (`P5-1` & `msg=aee89242`). */
  suspendExternalCapabilities(reasonOrOptions?: string | BridgeSuspendOptions): void;
  /** Resumes outbound capability after host authentication/access is restored (`P5-1`). */
  resumeExternalCapabilities(): void;
  applyPush(push: SurfaceHostPush): BridgeStateReceipt | null;
  dispose(): void;
}

type PlannedStateEntry =
  | {
      readonly kind: "denied";
      readonly diagnostic: SurfaceDiagnostic;
      readonly dispatchSeq: number;
      readonly local?: boolean;
    }
  | {
      readonly kind: "withdrawn";
      readonly dropReason: LocalDropReason;
      readonly draftOperations: readonly StateOperation[];
      readonly dispatchSeq: number;
    }
  | {
      readonly kind: "outbound";
      readonly proposal: ProposeStateInput;
      readonly draftOperations: readonly StateOperation[];
      readonly dispatchSeq: number;
    }
  | {
      readonly kind: "queued";
      readonly draftOperations: readonly StateOperation[];
      readonly dispatchSeq: number;
    }
  | {
      readonly kind: "coalesced_into_action";
      readonly actionRequestId: string;
      readonly saveOperationId: string;
      readonly draftOperations: readonly StateOperation[];
      readonly dispatchSeq: number;
    };

type PlannedActionEntry =
  | { readonly kind: "aborted_by_state"; readonly code: string; readonly message: string; readonly dispatchSeq: number }
  | {
      readonly kind: "not_sent";
      readonly code: string;
      readonly dispatchSeq: number;
      readonly local?: boolean;
      readonly suspensionCause?: SuspensionCause;
    }
  | {
      readonly kind: "denied";
      readonly diagnostic: SurfaceDiagnostic;
      readonly dispatchSeq: number;
      readonly local?: boolean;
    }
  | {
      readonly kind: "ready";
      readonly request: EmitActionInput;
      readonly gesture: SurfaceHostGestureMeta;
      readonly coalescedGuestOpIds: readonly string[];
      readonly dispatchSeq: number;
    }
  | {
      readonly kind: "waiting";
      readonly waitingOnOperationId: string;
      readonly gesture: SurfaceHostGestureMeta;
      readonly dispatchSeq: number;
    };

interface InitReplyWaiter {
  readonly operationId: string;
  readonly reply: (receipt: BridgeStateReceipt) => void;
  readonly externalDeniedCode?: string;
  handedToTransport: boolean;
}

interface InFlightStateTrack {
  readonly operationId: string;
  readonly sourceRevision: number;
  readonly isInit: boolean;
  readonly dispatchSeq: number;
  readonly draftOperations: readonly StateOperation[];
  reply: (receipt: BridgeStateReceipt) => void;
  readonly initWaiters: InitReplyWaiter[];
  readonly retryResultListeners: Array<(receipt: BridgeStateReceipt) => void>;
  timerId: unknown | null;
  sendGeneration: number;
  handedToTransport: boolean;
}

interface QueuedInitTrack {
  readonly sourceRevision: number;
  readonly primaryOperationId: string;
  readonly primaryReply: (receipt: BridgeStateReceipt) => void;
  readonly waiters: InitReplyWaiter[];
  readonly retryResultListeners: Array<(receipt: BridgeStateReceipt) => void>;
}

interface InFlightActionTrack {
  readonly requestId: string;
  readonly frozenRequest: EmitActionInput;
  readonly frozenGesture: SurfaceHostGestureMeta;
  readonly coalescedGuestOpIds: readonly string[];
  readonly guestStateReplies: Map<string, { reply: (receipt: BridgeStateReceipt) => void; dispatchSeq: number }>;
  readonly dispatchSeq: number;
  initialReply: ((receipt: BridgeResultReceipt) => void) | null;
  readonly retryResultListeners: Array<(receipt: BridgeResultReceipt) => void>;
  timerId: unknown | null;
  sendGeneration: number;
  handedToTransport: boolean;
  uncertain: boolean;
}

interface WaitingActionTrack {
  readonly requestId: string;
  readonly gesture: SurfaceHostGestureMeta;
  readonly dispatchSeq: number;
  readonly reply: (receipt: BridgeResultReceipt) => void;
}

function defaultScheduler(): BridgeTimerScheduler {
  const g = globalThis as unknown as {
    setTimeout?: (cb: () => void, ms: number) => unknown;
    clearTimeout?: (id: unknown) => void;
  };
  return {
    setTimer: (cb, ms) => (typeof g.setTimeout === "function" ? g.setTimeout(cb, ms) : null),
    clearTimer: (id) => {
      if (id !== null && id !== undefined && typeof g.clearTimeout === "function") {
        g.clearTimeout(id);
      }
    },
  };
}

function sameSurfaceIdentity(a: SurfaceIdentity, b: SurfaceIdentity): boolean {
  return (
    a.scopeId === b.scopeId &&
    a.surfaceId === b.surfaceId &&
    a.surfaceGeneration === b.surfaceGeneration &&
    a.stateSchemaVersion === b.stateSchemaVersion
  );
}

function asReceiptState(state: JsonObject): Record<string, JsonValue> {
  return state as unknown as Record<string, JsonValue>;
}

/**
 * Pure protocol + single `ClientStateSession` / `StateCoordinator` host bridge:
 * - Zero duplicate queues: all CAS staging, optimistic overlay, gesture token verification,
 *   deferred action gating, and uncertain write recovery live in the single `ClientStateSession`.
 * - Atomic `dispatch` batch boundary: `onResult(result, "dispatch")` binds the trusted gesture
 *   credential strictly to that single `dispatch`'s emitted effects BEFORE frame advancement or
 *   synchronous receipt re-entry, coalescing same-click `[proposeState, emitAction]` into atomic
 *   `EmitActionInput.saveOperations` (when `atomicSaveWithAction !== false`) and aborting the
 *   action if its paired state write is refused.
 */
export function createSurfaceHostBridge(options: SurfaceHostBridgeOptions): SurfaceHostBridge {
  const { identity, transport } = options;
  const now = () => (options.now ? options.now() : Date.now());
  const scheduler = options.scheduler ?? defaultScheduler();
  const actorId = typeof options.actorId === "string" && options.actorId.length > 0 ? options.actorId : undefined;
  const where = {
    surfaceId: identity.surfaceId,
    surfaceGeneration: identity.surfaceGeneration,
  } as const;

  let disposed = false;
  let dispatchSeq = 0;
  let latestSourceRevision: number | null = null;
  let committedFrame: { sourceRevision: number; runtimeEpoch: number; frameRevision: number } | null = null;
  let currentIncarnation: object | null | undefined = undefined;
  let pendingToken: UserActivationToken | null = null;
  let pendingTokenClearTimer: unknown | null = null;

  // WeakSet of retired `Surface` object incarnations (`R5`): zero capacity eviction and zero GC retention!
  const retiredObjectIncarnations = new WeakSet<object>();

  const isRetiredIncarnation = (inc: unknown): boolean => {
    if (inc === undefined || inc === null) return false;
    if (typeof inc !== "object") return true;
    return retiredObjectIncarnations.has(inc);
  };

  const retireIncarnation = (inc: unknown): void => {
    if (inc !== undefined && inc !== null && typeof inc === "object") {
      retiredObjectIncarnations.add(inc);
    }
  };

  const stateListeners = new Set<(receipt: BridgeStateReceipt) => void>();
  const plannedStates = new Map<string, PlannedStateEntry>();
  const plannedActions = new Map<string, PlannedActionEntry>();
  const coalescedStateReplies = new Map<
    string,
    { reply: (receipt: BridgeStateReceipt) => void; dispatchSeq: number; draftOperations: readonly StateOperation[] }
  >();
  const coalescedGuestOpToActionTrack = new Map<string, InFlightActionTrack>();
  const queuedStateReplies = new Map<
    string,
    { reply: (receipt: BridgeStateReceipt) => void; dispatchSeq: number; draftOperations: readonly StateOperation[] }
  >();
  const inFlightStates = new Map<string, InFlightStateTrack>();
  const sentLocalOperationIds = new Set<string>();
  let queuedInitTrack: QueuedInitTrack | null = null;
  let inFlightAction: InFlightActionTrack | null = null;
  let waitingAction: WaitingActionTrack | null = null;

  const rememberSentOperationId = (opId: string): void => {
    if (sentLocalOperationIds.size >= 256 && !sentLocalOperationIds.has(opId)) {
      const oldest = sentLocalOperationIds.keys().next().value;
      if (oldest !== undefined) sentLocalOperationIds.delete(oldest);
    }
    sentLocalOperationIds.add(opId);
  };

  const emitLog = (level: BridgeLogEntry["level"], message: string, code?: string): void => {
    try {
      options.onLog?.({ at: now(), level, ...(code ? { code } : {}), message });
    } catch {
      // Isolate observer failures so internal bridge fences always complete
    }
  };

  const emitOutcome = (event: BridgeInteractionOutcomeEvent): void => {
    try {
      options.onInteractionOutcome?.(event);
    } catch {
      // Isolate observer failures so internal bridge fences always complete
    }
  };

  const invokeReplySafely = <T>(fn: ((receipt: T) => void) | null | undefined, receipt: T): void => {
    if (!fn) return;
    try {
      fn(receipt);
    } catch {
      // Isolate adapter callback failures so internal bridge fences and sibling waiters still complete
    }
  };

  const session = new ClientStateSession({
    ...options.sessionOptions,
    identity,
    actorId,
    sessionInstanceId: options.sessionInstanceId,
    cryptoSource: options.cryptoSource,
    revisionFence: options.revisionFence,
    now,
  });

  // Settle any bridge-queued / planned never-external writes synchronously when the coordinator locally withdraws
  // them (`P5-3 #3 & #4`, `R6-2` unbind/streaming, and `R6-1` dependent writes behind an unhanded suspended write).
  // Genuinely external requests (`inFlightStates` with `handedToTransport === true`) are NEVER settled here:
  // they answer only via their own server receipt.
  const unsubscribeCoordinator = session.subscribeCoordinator((change) => {
    if (disposed || change.type !== "dropped") return;
    const rev = session.currentStateRevision;
    const stateSnap = session.view().confirmed;
    for (const req of change.requests) {
      const activeTrack = inFlightStates.get(req.operationId);
      if (activeTrack && activeTrack.handedToTransport) continue;
      if (inFlightAction && inFlightAction.handedToTransport && inFlightAction.frozenRequest.saveOperations?.operationId === req.operationId) {
        continue;
      }
      const draftOps: readonly StateOperation[] = req.operations.map((op) => ({ ...op }));

      const queued = queuedStateReplies.get(req.operationId);
      if (queued) {
        queuedStateReplies.delete(req.operationId);
        const retainedOps = draftOps.length > 0 ? draftOps : queued.draftOperations;
        emitLog("warn", `withdrawn queued write ${req.operationId}: ${change.dropReason}`, change.code);
        emitOutcome({
          dispatchSeq: queued.dispatchSeq,
          kind: "write",
          operationId: req.operationId,
          result: "withdrawn",
          reason: change.dropReason,
          draftOperations: retainedOps,
        });
        invokeReplySafely(queued.reply, {
          ...where,
          type: "withdrawn",
          operationId: req.operationId,
          reason: change.dropReason,
          draftOperations: retainedOps,
          revision: rev,
          state: stateSnap,
        });
      }

      for (const [opId, coalesced] of Array.from(coalescedStateReplies.entries())) {
        if (opId === req.operationId) {
          coalescedStateReplies.delete(opId);
          const retainedOps = coalesced.draftOperations.length > 0 ? coalesced.draftOperations : draftOps;
          emitLog("warn", `withdrawn coalesced write ${opId}: ${change.dropReason}`, change.code);
          emitOutcome({
            dispatchSeq: coalesced.dispatchSeq,
            kind: "write",
            operationId: opId,
            result: "withdrawn",
            reason: change.dropReason,
            draftOperations: retainedOps,
          });
          invokeReplySafely(coalesced.reply, {
            ...where,
            type: "withdrawn",
            operationId: opId,
            reason: change.dropReason,
            draftOperations: retainedOps,
            revision: rev,
            state: stateSnap,
          });
        }
      }

      const planned = plannedStates.get(req.operationId);
      if (
        planned &&
        (planned.kind === "queued" || planned.kind === "outbound" || planned.kind === "coalesced_into_action")
      ) {
        plannedStates.set(req.operationId, {
          kind: "withdrawn",
          dropReason: change.dropReason,
          draftOperations: draftOps.length > 0 ? draftOps : planned.draftOperations,
          dispatchSeq: planned.dispatchSeq,
        });
      }
      for (const [opId, p] of Array.from(plannedStates.entries())) {
        if (p.kind === "coalesced_into_action" && p.saveOperationId === req.operationId) {
          plannedStates.set(opId, {
            kind: "withdrawn",
            dropReason: change.dropReason,
            draftOperations: p.draftOperations.length > 0 ? p.draftOperations : draftOps,
            dispatchSeq: p.dispatchSeq,
          });
        }
      }
    }
  });

  if (options.initialSnapshot && options.initialSnapshot.revision > 0) {
    session.applyAuthoritativePush(options.initialSnapshot.revision, options.initialSnapshot.state, identity);
  }

  const drainDiagnostics = (): void => {
    for (const diagnostic of session.drainDiagnostics()) {
      try {
        options.onDiagnostic?.(diagnostic);
      } catch {
        // Isolate observer failures so internal bridge fences always complete
      }
      emitLog(
        diagnostic.code === "WRITE_UNCERTAIN" ||
          diagnostic.code === "RESULT_UNCONFIRMED" ||
          diagnostic.code === "SOURCE_UNBOUND"
          ? "warn"
          : "error",
        `${diagnostic.code}: ${diagnostic.message}`,
        diagnostic.code,
      );
    }
  };
  drainDiagnostics();

  const clearPendingToken = (): void => {
    pendingToken = null;
    if (pendingTokenClearTimer !== null) {
      scheduler.clearTimer(pendingTokenClearTimer);
      pendingTokenClearTimer = null;
    }
  };

  const clearUncertainTimer = (track: { timerId: unknown | null }): void => {
    if (track.timerId !== null) {
      scheduler.clearTimer(track.timerId);
      track.timerId = null;
    }
  };

  const transitionWriteToUncertain = (track: InFlightStateTrack, reason: string): void => {
    if (disposed || !inFlightStates.has(track.operationId)) return;
    clearUncertainTimer(track);
    const frozen = session.markInFlightUncertain(reason, now());
    drainDiagnostics();
    if (!frozen) return;
    const baseUncertainReceipt: BridgeStateReceipt = {
      ...where,
      type: "uncertain",
      operationId: track.operationId,
      reason,
    };
    if (track.isInit) {
      for (const waiter of track.initWaiters) {
        invokeReplySafely(waiter.reply, {
          ...where,
          type: "uncertain",
          operationId: waiter.operationId,
          reason,
        });
      }
      if (queuedInitTrack) {
        for (const waiter of queuedInitTrack.waiters) {
          invokeReplySafely(waiter.reply, {
            ...where,
            type: "uncertain",
            operationId: waiter.operationId,
            reason,
          });
        }
      }
      if (track.retryResultListeners.length > 0) {
        const listeners = track.retryResultListeners.splice(0, track.retryResultListeners.length);
        for (const listener of listeners) {
          invokeReplySafely(listener, baseUncertainReceipt);
        }
      }
      return;
    }
    emitOutcome({
      dispatchSeq: track.dispatchSeq,
      kind: "write",
      operationId: track.operationId,
      result: "uncertain",
      code: "STATE_UNCERTAIN",
    });
    invokeReplySafely(track.reply, baseUncertainReceipt);
    for (const waiter of track.initWaiters) {
      invokeReplySafely(waiter.reply, {
        ...where,
        type: "uncertain",
        operationId: waiter.operationId,
        reason,
      });
    }
    if (queuedInitTrack) {
      for (const waiter of queuedInitTrack.waiters) {
        invokeReplySafely(waiter.reply, {
          ...where,
          type: "uncertain",
          operationId: waiter.operationId,
          reason,
        });
      }
    }
    if (track.retryResultListeners.length > 0) {
      const listeners = track.retryResultListeners.splice(0, track.retryResultListeners.length);
      for (const listener of listeners) {
        invokeReplySafely(listener, baseUncertainReceipt);
      }
    }
  };

  const armUncertainTimer = (track: InFlightStateTrack): void => {
    clearUncertainTimer(track);
    const ms = options.uncertainAfterMs;
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return;
    const expectedGen = track.sendGeneration;
    track.timerId = scheduler.setTimer(() => {
      track.timerId = null;
      if (disposed || track.sendGeneration !== expectedGen || !inFlightStates.has(track.operationId)) return;
      transitionWriteToUncertain(track, `No response within ${ms}ms`);
    }, ms);
  };

  const transitionActionToUncertain = (actionTrack: InFlightActionTrack, reason: string): void => {
    if (disposed || inFlightAction !== actionTrack) return;
    clearUncertainTimer(actionTrack);
    const frozen = session.markActionUncertain(actionTrack.requestId, reason, now());
    drainDiagnostics();
    if (!frozen) return;

    actionTrack.uncertain = true;

    for (const [opId, st] of actionTrack.guestStateReplies.entries()) {
      emitOutcome({
        dispatchSeq: st.dispatchSeq,
        kind: "write",
        operationId: opId,
        result: "uncertain",
        code: "STATE_UNCERTAIN",
      });
      invokeReplySafely(st.reply, {
        ...where,
        type: "uncertain",
        operationId: opId,
        reason,
      });
    }

    emitLog("warn", `action ${actionTrack.frozenRequest.action} uncertain: ${reason}`, "RESULT_UNCONFIRMED");
    emitOutcome({
      dispatchSeq: actionTrack.dispatchSeq,
      kind: "action",
      requestId: actionTrack.requestId,
      result: "uncertain",
      code: "RESULT_UNCONFIRMED",
    });

    const uncertainReceipt: BridgeResultReceipt = {
      ...where,
      requestId: actionTrack.requestId,
      status: "uncertain: RESULT_UNCONFIRMED",
      uncertain: true,
      reason,
    };
    // Keep `initialReply` alive across intermediate `uncertain` notifications (`R2a`) so the original
    // `emitAction` caller still receives the definitive terminal receipt once settled (with or without retry).
    invokeReplySafely(actionTrack.initialReply, uncertainReceipt);
    if (actionTrack.retryResultListeners.length > 0) {
      const listeners = actionTrack.retryResultListeners.splice(0, actionTrack.retryResultListeners.length);
      for (const listener of listeners) {
        invokeReplySafely(listener, uncertainReceipt);
      }
    }
  };

  const armActionUncertainTimer = (actionTrack: InFlightActionTrack): void => {
    clearUncertainTimer(actionTrack);
    const ms = options.uncertainAfterMs;
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return;
    const expectedGen = actionTrack.sendGeneration;
    actionTrack.timerId = scheduler.setTimer(() => {
      actionTrack.timerId = null;
      if (disposed || inFlightAction !== actionTrack || actionTrack.sendGeneration !== expectedGen) return;
      transitionActionToUncertain(actionTrack, `No response within ${ms}ms`);
    }, ms);
  };

  const settleWaitingActionIfResolved = (): void => {
    if (!waitingAction || disposed) return;
    const status = session.getActionStatus(waitingAction.requestId);
    if (status && status.status === "not_sent") {
      const current = waitingAction;
      waitingAction = null;
      const cancelCode =
        status.code === "SOURCE_UNBOUND" ||
        status.code === "PREVIEW_NOT_FINISHED" ||
        status.code === "SOURCE_SWITCHED" ||
        status.code === "FORBIDDEN" ||
        status.code === "STATE_CONFLICT"
          ? status.code
          : "WRITE_NOT_SAVED";
      const frozenCause = cancelCode === "FORBIDDEN" ? status.suspensionCause : undefined;
      emitLog("warn", `action ${status.action} not sent: ${cancelCode}`, cancelCode);
      emitOutcome({
        dispatchSeq: current.dispatchSeq,
        kind: "action",
        requestId: current.requestId,
        result: "not-sent",
        code: cancelCode,
        ...(cancelCode === "FORBIDDEN" ? { local: true } : {}),
        ...(frozenCause !== undefined ? { suspensionCause: frozenCause } : {}),
      });
      invokeReplySafely(current.reply, {
        ...where,
        requestId: current.requestId,
        status: `not sent: ${cancelCode}`,
      });
      return;
    }
    if (inFlightAction !== null || session.isExternalCapabilitiesSuspended) return;
    const readyReq = session.takeReadyAction();
    if (readyReq && readyReq.requestId === waitingAction.requestId) {
      const current = waitingAction;
      waitingAction = null;
      startOutboundAction(readyReq, current.gesture, current.reply, [], current.dispatchSeq);
    }
  };

  const settleQueuedInitSnapshotIfConfirmed = (): void => {
    if (!queuedInitTrack || session.currentStateRevision <= 0) return;
    const settled = queuedInitTrack;
    queuedInitTrack = null;
    session.clearStagedCreateIfAbsentIfMatches(settled.primaryOperationId);
    const snapRev = session.currentStateRevision;
    const snapState = session.view().confirmed;
    for (const waiter of settled.waiters) {
      invokeReplySafely(waiter.reply, {
        ...where,
        type: "snapshot",
        operationId: waiter.operationId,
        revision: snapRev,
        state: snapState,
      });
    }
    if (settled.retryResultListeners.length > 0) {
      const listeners = settled.retryResultListeners.splice(0, settled.retryResultListeners.length);
      for (const listener of listeners) {
        invokeReplySafely(listener, {
          ...where,
          type: "snapshot",
          operationId: settled.primaryOperationId,
          revision: snapRev,
          state: snapState,
        });
      }
    }
  };

  const retireSupersededQueuedInitForSource = (nextSourceRev: number): void => {
    if (!queuedInitTrack || queuedInitTrack.sourceRevision === nextSourceRev) return;
    const superseded = queuedInitTrack;
    queuedInitTrack = null;
    session.clearStagedCreateIfAbsentIfMatches(superseded.primaryOperationId);
    session.cancelUnhandedInFlightInit(superseded.primaryOperationId);
    if (session.currentStateRevision > 0) {
      const snapRev = session.currentStateRevision;
      const snapState = session.view().confirmed;
      for (const waiter of superseded.waiters) {
        invokeReplySafely(waiter.reply, {
          ...where,
          type: "snapshot",
          operationId: waiter.operationId,
          revision: snapRev,
          state: snapState,
        });
      }
      if (superseded.retryResultListeners.length > 0) {
        const listeners = superseded.retryResultListeners.splice(0, superseded.retryResultListeners.length);
        for (const listener of listeners) {
          invokeReplySafely(listener, {
            ...where,
            type: "snapshot",
            operationId: superseded.primaryOperationId,
            revision: snapRev,
            state: snapState,
          });
        }
      }
      return;
    }
    for (const waiter of superseded.waiters) {
      invokeReplySafely(waiter.reply, {
        ...where,
        type: "denied",
        operationId: waiter.operationId,
        code: waiter.externalDeniedCode ?? "STALE_EVENT",
        ...(waiter.handedToTransport ? {} : { local: true }),
      });
    }
    if (superseded.retryResultListeners.length > 0) {
      const primaryWasHanded =
        superseded.waiters.find((w) => w.operationId === superseded.primaryOperationId)?.handedToTransport === true;
      const listeners = superseded.retryResultListeners.splice(0, superseded.retryResultListeners.length);
      for (const listener of listeners) {
        invokeReplySafely(listener, {
          ...where,
          type: "denied",
          operationId: superseded.primaryOperationId,
          code: "STALE_EVENT",
          ...(primaryWasHanded ? {} : { local: true }),
        });
      }
    }
  };

  const promoteNextQueuedWriteIfOutbound = (): void => {
    if (disposed) return;
    settleQueuedInitSnapshotIfConfirmed();
    if (inFlightAction !== null || session.isExternalCapabilitiesSuspended) return;
    if (!session.currentOutboundProposal() && queuedInitTrack !== null && session.currentStateRevision === 0) {
      session.promoteStagedInitIfIdle();
      drainDiagnostics();
      if (disposed || session.isExternalCapabilitiesSuspended) return;
    }
    const outbound = session.currentOutboundProposal();
    if (!outbound || inFlightStates.has(outbound.operationId)) return;
    if (queuedInitTrack && queuedInitTrack.primaryOperationId === outbound.operationId) {
      const staged = queuedInitTrack;
      queuedInitTrack = null;
      startOutboundWrite(outbound, staged.primaryReply, true, 0, outbound.operations, staged.waiters, staged);
      return;
    }
    const queued = queuedStateReplies.get(outbound.operationId);
    if (!queued) return;
    queuedStateReplies.delete(outbound.operationId);
    startOutboundWrite(outbound, queued.reply, false, queued.dispatchSeq, queued.draftOperations);
  };

  const reportBridgeCorrelationMismatch = (
    phase: "state" | "action",
    code: "STALE_RECEIPT" | "GENERATION_MISMATCH",
    message: string,
  ): void => {
    const diagnostic: SurfaceDiagnostic = {
      code,
      phase,
      origin: "host",
      message,
      surfaceId: identity.surfaceId,
    };
    try {
      options.onDiagnostic?.(diagnostic);
    } catch {
      // Isolate observer failures
    }
    emitLog("error", `${code}: ${message}`, code);
  };

  const handleStateOutcome = (expectedOperationId: string, outcome: ProposeStateOutcome): void => {
    if (disposed) return;
    const track = inFlightStates.get(expectedOperationId);
    if (!track) return;

    if (!outcome || typeof outcome !== "object" || typeof outcome.operationId !== "string") {
      const msg = `Malformed state outcome for "${expectedOperationId}"`;
      reportBridgeCorrelationMismatch("state", "STALE_RECEIPT", `Ignored ${msg}`);
      transitionWriteToUncertain(track, msg);
      return;
    }

    const withIdentity: ProposeStateOutcome =
      outcome.identity !== undefined || outcome.kind !== "denied" ? outcome : { ...outcome, identity };
    if (!withIdentity.identity || !sameSurfaceIdentity(withIdentity.identity, identity)) {
      const mismatchCode =
        withIdentity.identity && withIdentity.identity.surfaceGeneration !== identity.surfaceGeneration
          ? "GENERATION_MISMATCH"
          : "STALE_RECEIPT";
      const msg = `State outcome had mismatched SurfaceIdentity for "${expectedOperationId}"`;
      reportBridgeCorrelationMismatch("state", mismatchCode, `Ignored ${msg}`);
      transitionWriteToUncertain(track, msg);
      return;
    }
    if (withIdentity.operationId !== expectedOperationId) {
      const msg = `State outcome had mismatched operationId "${withIdentity.operationId}" (expected "${expectedOperationId}")`;
      reportBridgeCorrelationMismatch("state", "STALE_RECEIPT", `Ignored ${msg}`);
      transitionWriteToUncertain(track, msg);
      return;
    }

    // R8-2 & R8-3: Atomically retire the external bridge track ONLY inside `onSettledBeforeNotify` — AFTER
    // `session.applyServerOutcomeWithStatus` validates the response body as terminal (`applied === true`) and
    // BEFORE any `dropped`/`view` observer runs! If the body is invalid (`applied === false`), `track` stays in
    // `inFlightStates` (`handedToTransport === true`) across `drainDiagnostics()` and `transitionWriteToUncertain`,
    // so an `onDiagnostic`/`onLog` suspension callback NEVER misclassifies the external request as never-sent.
    const appliedRes = session.applyServerOutcomeWithStatus(withIdentity, () => {
      clearUncertainTimer(track);
      inFlightStates.delete(expectedOperationId);
    });
    drainDiagnostics();
    if (disposed) return;
    if (!appliedRes.applied) {
      if (inFlightStates.get(expectedOperationId) === track) {
        transitionWriteToUncertain(track, `Rejected invalid state outcome shape for "${expectedOperationId}"`);
      }
      return;
    }

    const flushWriteRetryListeners = (canonicalReceipt: BridgeStateReceipt): void => {
      if (track.retryResultListeners.length > 0) {
        const listeners = track.retryResultListeners.splice(0, track.retryResultListeners.length);
        for (const listener of listeners) {
          invokeReplySafely(listener, canonicalReceipt);
        }
      }
    };

    if (track.isInit) {
      if (withIdentity.kind === "accepted" || withIdentity.kind === "conflict" || session.currentStateRevision > 0) {
        const snapRev =
          session.currentStateRevision > 0
            ? session.currentStateRevision
            : (withIdentity as Extract<ProposeStateOutcome, { kind: "accepted" | "conflict" }>).revision;
        const snapState =
          session.currentStateRevision > 0
            ? session.view().confirmed
            : asReceiptState((withIdentity as Extract<ProposeStateOutcome, { kind: "accepted" | "conflict" }>).state);
        for (const waiter of track.initWaiters) {
          invokeReplySafely(waiter.reply, {
            ...where,
            type: "snapshot",
            operationId: waiter.operationId,
            revision: snapRev,
            state: snapState,
          });
        }
        settleQueuedInitSnapshotIfConfirmed();
        flushWriteRetryListeners({
          ...where,
          type: "snapshot",
          operationId: track.operationId,
          revision: snapRev,
          state: snapState,
        });
      } else {
        const deniedOutcome = withIdentity as Extract<ProposeStateOutcome, { kind: "denied" }>;
        const nextInitTakingOver =
          queuedInitTrack !== null &&
          queuedInitTrack.sourceRevision === latestSourceRevision &&
          session.currentStateRevision === 0 &&
          (session.currentOutboundProposal()?.operationId === queuedInitTrack.primaryOperationId ||
            session.stagedCreateIfAbsent?.operationId === queuedInitTrack.primaryOperationId);
        const activeCurrentSourceInit =
          !nextInitTakingOver && session.currentStateRevision === 0
            ? Array.from(inFlightStates.values()).find((t) => t.isInit && t.sourceRevision === latestSourceRevision)
            : undefined;
        if (nextInitTakingOver && queuedInitTrack) {
          for (const waiter of track.initWaiters) {
            if (!queuedInitTrack.waiters.some((w) => w.operationId === waiter.operationId)) {
              queuedInitTrack.waiters.push({
                operationId: waiter.operationId,
                reply: waiter.reply,
                externalDeniedCode: waiter.externalDeniedCode ?? deniedOutcome.code,
                handedToTransport: waiter.handedToTransport,
              });
            }
          }
          if (session.isExternalCapabilitiesSuspended) {
            const frozenCause = session.suspensionCause ?? "unknown";
            for (const waiter of queuedInitTrack.waiters) {
              invokeReplySafely(waiter.reply, {
                ...where,
                type: "uncertain",
                operationId: waiter.operationId,
                code: "FORBIDDEN",
                reason: "External capabilities are suspended",
                suspensionCause: frozenCause,
              });
            }
          }
        } else if (activeCurrentSourceInit) {
          for (const waiter of track.initWaiters) {
            if (!activeCurrentSourceInit.initWaiters.some((w) => w.operationId === waiter.operationId)) {
              activeCurrentSourceInit.initWaiters.push({
                operationId: waiter.operationId,
                reply: waiter.reply,
                externalDeniedCode: waiter.externalDeniedCode ?? deniedOutcome.code,
                handedToTransport: waiter.handedToTransport,
              });
            }
          }
        } else {
          for (const waiter of track.initWaiters) {
            invokeReplySafely(waiter.reply, {
              ...where,
              type: "denied",
              operationId: waiter.operationId,
              code: waiter.externalDeniedCode ?? deniedOutcome.code,
            });
          }
        }
        flushWriteRetryListeners({
          ...where,
          type: "denied",
          operationId: track.operationId,
          code: deniedOutcome.code,
        });
      }
    } else if (withIdentity.kind === "accepted") {
      emitLog("info", `accepted ${withIdentity.operationId} -> revision ${withIdentity.revision}`);
      emitOutcome({
        dispatchSeq: track.dispatchSeq,
        kind: "write",
        operationId: withIdentity.operationId,
        result: "saved",
      });
      const acceptedReceipt: BridgeStateReceipt = {
        ...where,
        type: "accepted",
        operationId: withIdentity.operationId,
        revision: withIdentity.revision,
        state: asReceiptState(withIdentity.state),
      };
      invokeReplySafely(track.reply, acceptedReceipt);
      for (const waiter of track.initWaiters) {
        invokeReplySafely(waiter.reply, {
          ...where,
          type: "snapshot",
          operationId: waiter.operationId,
          revision: session.currentStateRevision,
          state: session.view().confirmed,
        });
      }
      flushWriteRetryListeners(acceptedReceipt);
    } else if (withIdentity.kind === "conflict") {
      emitLog("warn", `conflict ${withIdentity.operationId} -> revision ${withIdentity.revision}`, "STATE_CONFLICT");
      emitOutcome({
        dispatchSeq: track.dispatchSeq,
        kind: "write",
        operationId: withIdentity.operationId,
        result: "conflict",
        code: "STATE_CONFLICT",
      });
      const conflictReceipt: BridgeStateReceipt = {
        ...where,
        type: "conflict",
        operationId: withIdentity.operationId,
        revision: withIdentity.revision,
        state: asReceiptState(withIdentity.state),
      };
      invokeReplySafely(track.reply, conflictReceipt);
      if (session.currentStateRevision > 0) {
        for (const waiter of track.initWaiters) {
          invokeReplySafely(waiter.reply, {
            ...where,
            type: "snapshot",
            operationId: waiter.operationId,
            revision: session.currentStateRevision,
            state: session.view().confirmed,
          });
        }
      } else {
        for (const waiter of track.initWaiters) {
          invokeReplySafely(waiter.reply, {
            ...where,
            type: "denied",
            operationId: waiter.operationId,
            code: "STATE_CONFLICT",
          });
        }
      }
      flushWriteRetryListeners(conflictReceipt);
    } else {
      emitLog("error", `denied ${withIdentity.operationId}: ${withIdentity.code}`, withIdentity.code);
      emitOutcome({
        dispatchSeq: track.dispatchSeq,
        kind: "write",
        operationId: withIdentity.operationId,
        result: withIdentity.code === "UNSUPPORTED_CAPABILITY" ? "unsupported" : "denied",
        code: withIdentity.code,
      });
      const deniedReceipt: BridgeStateReceipt = {
        ...where,
        type: "denied",
        operationId: withIdentity.operationId,
        code: withIdentity.code,
      };
      invokeReplySafely(track.reply, deniedReceipt);
      const nextInitTakingOver =
        queuedInitTrack !== null &&
        queuedInitTrack.sourceRevision === latestSourceRevision &&
        session.currentStateRevision === 0 &&
        (session.currentOutboundProposal()?.operationId === queuedInitTrack.primaryOperationId ||
          session.stagedCreateIfAbsent?.operationId === queuedInitTrack.primaryOperationId);
      if (session.currentStateRevision > 0) {
        for (const waiter of track.initWaiters) {
          invokeReplySafely(waiter.reply, {
            ...where,
            type: "snapshot",
            operationId: waiter.operationId,
            revision: session.currentStateRevision,
            state: session.view().confirmed,
          });
        }
        settleQueuedInitSnapshotIfConfirmed();
      } else if (nextInitTakingOver && queuedInitTrack) {
        for (const waiter of track.initWaiters) {
          if (!queuedInitTrack.waiters.some((w) => w.operationId === waiter.operationId)) {
            queuedInitTrack.waiters.push({
              operationId: waiter.operationId,
              reply: waiter.reply,
              externalDeniedCode: waiter.externalDeniedCode ?? withIdentity.code,
              handedToTransport: waiter.handedToTransport,
            });
          }
        }
        if (session.isExternalCapabilitiesSuspended) {
          const frozenCause = session.suspensionCause ?? "unknown";
          for (const waiter of queuedInitTrack.waiters) {
            invokeReplySafely(waiter.reply, {
              ...where,
              type: "uncertain",
              operationId: waiter.operationId,
              code: "FORBIDDEN",
              reason: "External capabilities are suspended",
              suspensionCause: frozenCause,
            });
          }
        }
      } else {
        for (const waiter of track.initWaiters) {
          invokeReplySafely(waiter.reply, {
            ...where,
            type: "denied",
            operationId: waiter.operationId,
            code: waiter.externalDeniedCode ?? withIdentity.code,
          });
        }
      }
      flushWriteRetryListeners(deniedReceipt);
    }

    promoteNextQueuedWriteIfOutbound();
    settleWaitingActionIfResolved();
  };

  const canDispatchWriteAttemptNow = (proposal: ProposeStateInput, track: InFlightStateTrack, expectedGen: number): boolean =>
    !disposed &&
    track.sendGeneration === expectedGen &&
    inFlightStates.get(proposal.operationId) === track &&
    !session.isExternalCapabilitiesSuspended &&
    session.currentOutboundProposal()?.operationId === proposal.operationId;

  const launchWriteAttempt = (proposal: ProposeStateInput, track: InFlightStateTrack, expectedGen: number): boolean => {
    // R6-7: Final synchronous handoff gate AFTER all observer-capable checks (`view`, `onDiagnostic`, `onLog`)!
    if (!canDispatchWriteAttemptNow(proposal, track, expectedGen)) {
      return false;
    }
    armUncertainTimer(track);
    if (!canDispatchWriteAttemptNow(proposal, track, expectedGen)) {
      clearUncertainTimer(track);
      return false;
    }
    rememberSentOperationId(proposal.operationId);
    track.handedToTransport = true;
    if (track.isInit) {
      for (const waiter of track.initWaiters) {
        waiter.handedToTransport = true;
      }
    }
    session.markInFlightHandedToTransport(proposal.operationId);

    let attemptPromise: Promise<ProposeStateOutcome>;
    try {
      attemptPromise = Promise.resolve(transport.sendStateProposal(proposal));
    } catch (syncErr) {
      attemptPromise = Promise.reject(syncErr);
    }
    void attemptPromise.then(
      (outcome) => {
        if (disposed || track.sendGeneration !== expectedGen || inFlightStates.get(proposal.operationId) !== track) return;
        handleStateOutcome(proposal.operationId, outcome);
      },
      (err) => {
        if (disposed || track.sendGeneration !== expectedGen || inFlightStates.get(proposal.operationId) !== track) return;
        const reason = err instanceof Error ? err.message : "Transport request failed";
        transitionWriteToUncertain(track, reason);
      },
    );
    return true;
  };

  const startOutboundWrite = (
    proposal: ProposeStateInput,
    reply: (receipt: BridgeStateReceipt) => void,
    isInit: boolean,
    seq: number,
    draftOperations: readonly StateOperation[] = proposal.operations,
    initialWaiters?: readonly InitReplyWaiter[],
    fromQueuedInitStage?: QueuedInitTrack,
  ): void => {
    const resolvedInitWaiters: InitReplyWaiter[] = isInit
      ? initialWaiters
        ? [...initialWaiters]
        : [{ operationId: proposal.operationId, reply, handedToTransport: false }]
      : [];
    // R6-1 & R8-2: Live suspension gate immediately before first transport handoff!
    if (session.isExternalCapabilitiesSuspended) {
      const frozenCause: SuspensionCause = session.suspensionCause ?? "unknown";
      if (
        fromQueuedInitStage &&
        isInit &&
        session.currentStateRevision === 0 &&
        !session.isSourceUnbound &&
        fromQueuedInitStage.sourceRevision === latestSourceRevision
      ) {
        session.demoteUnhandedInitToStaged(proposal.operationId);
        if (session.stagedCreateIfAbsent?.operationId === fromQueuedInitStage.primaryOperationId) {
          queuedInitTrack = fromQueuedInitStage;
          for (const waiter of resolvedInitWaiters) {
            invokeReplySafely(waiter.reply, {
              ...where,
              type: "uncertain",
              operationId: waiter.operationId,
              code: "FORBIDDEN",
              reason: "External capabilities are suspended",
              suspensionCause: frozenCause,
            });
          }
          if (fromQueuedInitStage.retryResultListeners.length > 0) {
            const listeners = fromQueuedInitStage.retryResultListeners.splice(
              0,
              fromQueuedInitStage.retryResultListeners.length,
            );
            for (const listener of listeners) {
              invokeReplySafely(listener, {
                ...where,
                type: "uncertain",
                operationId: fromQueuedInitStage.primaryOperationId,
                code: "FORBIDDEN",
                reason: "External capabilities are suspended",
                suspensionCause: frozenCause,
              });
            }
          }
          settleWaitingActionIfResolved();
          return;
        }
      }
      session.suspendExternalCapabilities({
        cause: frozenCause,
        inFlightHandedToTransport: false,
        actionHandedToTransport: inFlightAction === null || inFlightAction.handedToTransport,
      });
      drainDiagnostics();
      if (!isInit) {
        emitOutcome({
          dispatchSeq: seq,
          kind: "write",
          operationId: proposal.operationId,
          result: "denied",
          code: "FORBIDDEN",
          local: true,
          suspensionCause: frozenCause,
        });
        invokeReplySafely(reply, {
          ...where,
          type: "denied",
          operationId: proposal.operationId,
          code: "FORBIDDEN",
          local: true,
        });
      } else {
        for (const waiter of resolvedInitWaiters) {
          invokeReplySafely(waiter.reply, {
            ...where,
            type: "denied",
            operationId: waiter.operationId,
            code: waiter.externalDeniedCode ?? "FORBIDDEN",
            ...(waiter.handedToTransport ? {} : { local: true }),
          });
        }
      }
      settleWaitingActionIfResolved();
      return;
    }

    const track: InFlightStateTrack = {
      operationId: proposal.operationId,
      sourceRevision: proposal.sourceRevision,
      isInit,
      dispatchSeq: seq,
      draftOperations,
      reply,
      initWaiters: resolvedInitWaiters,
      retryResultListeners: fromQueuedInitStage ? [...fromQueuedInitStage.retryResultListeners] : [],
      timerId: null,
      sendGeneration: 1,
      handedToTransport: false,
    };
    inFlightStates.set(proposal.operationId, track);
    const launched = launchWriteAttempt(proposal, track, track.sendGeneration);
    if (!launched) {
      clearUncertainTimer(track);
      inFlightStates.delete(proposal.operationId);
      if (
        !disposed &&
        fromQueuedInitStage &&
        session.isExternalCapabilitiesSuspended &&
        session.currentStateRevision === 0 &&
        !session.isSourceUnbound &&
        fromQueuedInitStage.sourceRevision === latestSourceRevision
      ) {
        session.demoteUnhandedInitToStaged(proposal.operationId);
        if (session.stagedCreateIfAbsent?.operationId === fromQueuedInitStage.primaryOperationId) {
          queuedInitTrack = fromQueuedInitStage;
        }
      }
    }
  };

  const retryWriteTrack = (
    track: InFlightStateTrack,
    onResult?: (receipt: BridgeStateReceipt) => void,
    retryOptions?: { readonly resetBudget?: boolean },
    nextPrimaryReply?: (receipt: BridgeStateReceipt) => void,
  ): UncertainRetryResult => {
    if (disposed || inFlightStates.get(track.operationId) !== track) {
      return {
        ok: false,
        code: "STALE_RECEIPT",
        message: `State write "${track.operationId}" is not awaiting uncertain recovery`,
      };
    }
    const preRetrySnapshot = session.captureWriteRetrySnapshot(track.operationId);
    const res = session.retryUncertainWriteWithStatus(track.operationId, now(), retryOptions);
    drainDiagnostics();

    // R6-7: Revalidate disposal, active track identity, and capability suspension AFTER all observer callbacks!
    if (disposed || inFlightStates.get(track.operationId) !== track) {
      session.restoreWriteRetrySnapshot(preRetrySnapshot);
      return {
        ok: false,
        code: "STALE_RECEIPT",
        message: disposed ? "Host bridge is disposed" : `State write "${track.operationId}" is not awaiting uncertain recovery`,
      };
    }
    if (!res.ok || session.isExternalCapabilitiesSuspended) {
      if (res.ok) {
        session.restoreWriteRetrySnapshot(preRetrySnapshot);
      }
      const failCode = !res.ok
        ? res.code === "LIMIT_EXCEEDED"
          ? "RETRY_BUDGET_EXHAUSTED"
          : res.code
        : "FORBIDDEN";
      const frozenCause =
        failCode === "FORBIDDEN"
          ? (!res.ok && res.suspensionCause ? res.suspensionCause : (session.suspensionCause ?? "unknown"))
          : undefined;
      const failMessage = !res.ok
        ? res.message
        : `Uncertain write "${track.operationId}" retry blocked because external capabilities were suspended before handoff`;
      if (!track.isInit && (failCode === "FORBIDDEN" || failCode === "RETRY_BUDGET_EXHAUSTED")) {
        emitOutcome({
          dispatchSeq: track.dispatchSeq,
          kind: "write",
          operationId: track.operationId,
          result: "uncertain",
          code: failCode,
          ...(frozenCause !== undefined ? { suspensionCause: frozenCause } : {}),
        });
      }
      return {
        ok: false,
        code: failCode,
        message: failMessage,
        ...(frozenCause !== undefined ? { suspensionCause: frozenCause } : {}),
      };
    }

    const nextGen = track.sendGeneration + 1;
    track.sendGeneration = nextGen;
    const launched = launchWriteAttempt(res.proposal, track, nextGen);
    if (!launched) {
      track.sendGeneration = nextGen - 1;
      session.restoreWriteRetrySnapshot(preRetrySnapshot);
      if (disposed || inFlightStates.get(track.operationId) !== track) {
        return {
          ok: false,
          code: "STALE_RECEIPT",
          message: disposed ? "Host bridge is disposed" : `State write "${track.operationId}" is not awaiting uncertain recovery`,
        };
      }
      const frozenCause: SuspensionCause = session.suspensionCause ?? "unknown";
      const msg = `Uncertain write "${track.operationId}" retry blocked because external capabilities were suspended before handoff`;
      if (!track.isInit) {
        emitOutcome({
          dispatchSeq: track.dispatchSeq,
          kind: "write",
          operationId: track.operationId,
          result: "uncertain",
          code: "FORBIDDEN",
          suspensionCause: frozenCause,
        });
      }
      return { ok: false, code: "FORBIDDEN", message: msg, suspensionCause: frozenCause };
    }

    if (nextPrimaryReply) {
      track.reply = nextPrimaryReply;
    }
    if (onResult) {
      track.retryResultListeners.push(onResult);
    }
    return { ok: true, id: track.operationId, attempts: res.attempts };
  };

  const handleActionOutcome = (actionTrack: InFlightActionTrack, outcome: EmitActionOutcome): void => {
    if (disposed || inFlightAction !== actionTrack) return;
    const saveOpId = actionTrack.frozenRequest.saveOperations?.operationId;

    if (!outcome || typeof outcome !== "object" || typeof outcome.requestId !== "string") {
      const msg = `Malformed action outcome for "${actionTrack.requestId}"`;
      reportBridgeCorrelationMismatch("action", "STALE_RECEIPT", `Ignored ${msg}`);
      transitionActionToUncertain(actionTrack, msg);
      return;
    }

    const withIdentity: EmitActionOutcome =
      outcome.identity !== undefined || outcome.kind !== "denied" ? outcome : { ...outcome, identity };
    if (!withIdentity.identity || !sameSurfaceIdentity(withIdentity.identity, identity)) {
      const mismatchCode =
        withIdentity.identity && withIdentity.identity.surfaceGeneration !== identity.surfaceGeneration
          ? "GENERATION_MISMATCH"
          : "STALE_RECEIPT";
      const msg = `Action outcome had mismatched SurfaceIdentity for "${actionTrack.requestId}"`;
      reportBridgeCorrelationMismatch("action", mismatchCode, `Ignored ${msg}`);
      transitionActionToUncertain(actionTrack, msg);
      return;
    }
    if (withIdentity.requestId !== actionTrack.requestId) {
      const msg = `Action outcome had mismatched requestId "${withIdentity.requestId}" (expected "${actionTrack.requestId}")`;
      reportBridgeCorrelationMismatch("action", "STALE_RECEIPT", `Ignored ${msg}`);
      transitionActionToUncertain(actionTrack, msg);
      return;
    }

    const appliedRes = session.applyActionOutcomeWithStatus(withIdentity, saveOpId, () => {
      clearUncertainTimer(actionTrack);
      actionTrack.uncertain = false;
      if (inFlightAction === actionTrack) {
        inFlightAction = null;
      }
      for (const opId of actionTrack.coalescedGuestOpIds) {
        coalescedGuestOpToActionTrack.delete(opId);
      }
    });
    drainDiagnostics();
    if (disposed) return;
    if (!appliedRes.applied) {
      if (inFlightAction === actionTrack) {
        transitionActionToUncertain(actionTrack, `Rejected invalid action outcome shape for "${actionTrack.requestId}"`);
      }
      return;
    }

    let finalActionReceipt: BridgeResultReceipt;
    if (withIdentity.kind === "receipt") {
      const stateRev = withIdentity.stateRevision ?? withIdentity.committedStateRevision;
      for (const [opId, st] of actionTrack.guestStateReplies.entries()) {
        emitOutcome({ dispatchSeq: st.dispatchSeq, kind: "write", operationId: opId, result: "saved" });
        st.reply({
          ...where,
          type: "accepted",
          operationId: opId,
          revision: stateRev,
          state: asReceiptState(withIdentity.state),
        });
      }
      actionTrack.guestStateReplies.clear();
      emitLog(
        "info",
        `action ${actionTrack.frozenRequest.action} ${withIdentity.actionId}: ${withIdentity.status} on revision ${withIdentity.committedStateRevision}`,
      );
      emitOutcome({
        dispatchSeq: actionTrack.dispatchSeq,
        kind: "action",
        requestId: actionTrack.requestId,
        result: "sent",
      });
      finalActionReceipt = {
        ...where,
        requestId: actionTrack.requestId,
        status: withIdentity.status === "queued" ? "queued for the agent" : "duplicate (already queued)",
        committedStateRevision: withIdentity.committedStateRevision,
        state: asReceiptState(withIdentity.state),
      };
    } else if (withIdentity.kind === "conflict") {
      for (const [opId, st] of actionTrack.guestStateReplies.entries()) {
        emitOutcome({
          dispatchSeq: st.dispatchSeq,
          kind: "write",
          operationId: opId,
          result: "conflict",
          code: "STATE_CONFLICT",
        });
        st.reply({
          ...where,
          type: "conflict",
          operationId: opId,
          revision: withIdentity.currentStateRevision,
          state: asReceiptState(withIdentity.state),
        });
      }
      actionTrack.guestStateReplies.clear();
      emitLog(
        "warn",
        `action ${actionTrack.frozenRequest.action} conflict at revision ${withIdentity.currentStateRevision} (expected ${actionTrack.frozenRequest.expectedStateRevision})`,
        "STATE_CONFLICT",
      );
      emitOutcome({
        dispatchSeq: actionTrack.dispatchSeq,
        kind: "action",
        requestId: actionTrack.requestId,
        result: "conflict",
        code: "STATE_CONFLICT",
      });
      finalActionReceipt = {
        ...where,
        requestId: actionTrack.requestId,
        status: "conflict: the state changed first; not sent",
        committedStateRevision: withIdentity.currentStateRevision,
        state: asReceiptState(withIdentity.state),
      };
    } else {
      for (const [opId, st] of actionTrack.guestStateReplies.entries()) {
        emitOutcome({
          dispatchSeq: st.dispatchSeq,
          kind: "write",
          operationId: opId,
          result: withIdentity.code === "UNSUPPORTED_CAPABILITY" ? "unsupported" : "denied",
          code: withIdentity.code,
        });
        st.reply({
          ...where,
          type: "denied",
          operationId: opId,
          code: withIdentity.code,
        });
      }
      actionTrack.guestStateReplies.clear();
      emitLog(
        "error",
        `action ${actionTrack.frozenRequest.action} denied: ${withIdentity.code}: ${withIdentity.message}`,
        withIdentity.code,
      );
      emitOutcome({
        dispatchSeq: actionTrack.dispatchSeq,
        kind: "action",
        requestId: actionTrack.requestId,
        result: "denied",
        code: withIdentity.code,
      });
      finalActionReceipt = {
        ...where,
        requestId: actionTrack.requestId,
        status: `denied: ${withIdentity.code}`,
      };
    }

    if (actionTrack.initialReply !== null) {
      const r = actionTrack.initialReply;
      actionTrack.initialReply = null;
      r(finalActionReceipt);
    }
    if (actionTrack.retryResultListeners.length > 0) {
      const listeners = actionTrack.retryResultListeners.splice(0, actionTrack.retryResultListeners.length);
      for (const listener of listeners) {
        listener(finalActionReceipt);
      }
    }

    promoteNextQueuedWriteIfOutbound();
    settleWaitingActionIfResolved();
  };

  const canDispatchActionAttemptNow = (actionTrack: InFlightActionTrack, expectedGen: number): boolean =>
    !disposed &&
    inFlightAction === actionTrack &&
    actionTrack.sendGeneration === expectedGen &&
    typeof transport.sendAction === "function" &&
    !session.isExternalCapabilitiesSuspended &&
    session.getActionStatus(actionTrack.requestId)?.submissionStatus === "submitting";

  const launchActionAttempt = (actionTrack: InFlightActionTrack, expectedGen: number): boolean => {
    // R6-7: Final synchronous handoff gate AFTER all observer-capable checks (`view`, `onDiagnostic`, `onLog`)!
    if (!canDispatchActionAttemptNow(actionTrack, expectedGen)) {
      return false;
    }
    armActionUncertainTimer(actionTrack);
    if (!canDispatchActionAttemptNow(actionTrack, expectedGen)) {
      clearUncertainTimer(actionTrack);
      return false;
    }
    const saveOpId = actionTrack.frozenRequest.saveOperations?.operationId;
    if (saveOpId) {
      rememberSentOperationId(saveOpId);
    }
    actionTrack.handedToTransport = true;
    session.markActionHandedToTransport(actionTrack.requestId);

    let attemptPromise: Promise<EmitActionOutcome>;
    try {
      attemptPromise = Promise.resolve(transport.sendAction!(actionTrack.frozenRequest, actionTrack.frozenGesture));
    } catch (syncErr) {
      attemptPromise = Promise.reject(syncErr);
    }
    void attemptPromise.then(
      (outcome) => {
        if (disposed || inFlightAction !== actionTrack || actionTrack.sendGeneration !== expectedGen) return;
        handleActionOutcome(actionTrack, outcome);
      },
      (err) => {
        if (disposed || inFlightAction !== actionTrack || actionTrack.sendGeneration !== expectedGen) return;
        const reason = err instanceof Error ? err.message : "Action transport failed";
        transitionActionToUncertain(actionTrack, reason);
      },
    );
    return true;
  };

  const startOutboundAction = (
    request: EmitActionInput,
    gesture: SurfaceHostGestureMeta,
    reply: (receipt: BridgeResultReceipt) => void,
    coalescedGuestOpIds: readonly string[],
    seq: number,
  ): void => {
    if (!transport.sendAction) {
      for (const opId of coalescedGuestOpIds) {
        const st = coalescedStateReplies.get(opId);
        coalescedStateReplies.delete(opId);
        invokeReplySafely(st?.reply, {
          ...where,
          type: "denied",
          operationId: opId,
          code: "UNSUPPORTED_CAPABILITY",
          local: true,
        });
      }
      invokeReplySafely(reply, { ...where, requestId: request.requestId, status: "denied: UNSUPPORTED_CAPABILITY" });
      return;
    }

    // R6-1: Live suspension gate immediately before first transport handoff!
    if (session.isExternalCapabilitiesSuspended) {
      const frozenCause: SuspensionCause = session.suspensionCause ?? "unknown";
      const activeOutbound = session.currentOutboundProposal();
      const activeStateTrack = activeOutbound ? inFlightStates.get(activeOutbound.operationId) : undefined;
      session.suspendExternalCapabilities({
        cause: frozenCause,
        inFlightHandedToTransport: activeOutbound
          ? Boolean(
              (activeStateTrack && activeStateTrack.handedToTransport) ||
                session.isCurrentOutboundHandedToTransport,
            )
          : true,
        actionHandedToTransport: false,
      });
      drainDiagnostics();
      for (const opId of coalescedGuestOpIds) {
        const st = coalescedStateReplies.get(opId);
        coalescedStateReplies.delete(opId);
        if (st) {
          emitOutcome({
            dispatchSeq: st.dispatchSeq,
            kind: "write",
            operationId: opId,
            result: "denied",
            code: "FORBIDDEN",
            local: true,
            suspensionCause: frozenCause,
          });
          invokeReplySafely(st.reply, {
            ...where,
            type: "denied",
            operationId: opId,
            code: "FORBIDDEN",
            local: true,
          });
        }
      }
      emitOutcome({
        dispatchSeq: seq,
        kind: "action",
        requestId: request.requestId,
        result: "denied",
        code: "FORBIDDEN",
        local: true,
        suspensionCause: frozenCause,
      });
      invokeReplySafely(reply, {
        ...where,
        requestId: request.requestId,
        status: "denied: FORBIDDEN",
      });
      return;
    }

    const guestStateReplies = new Map<string, { reply: (receipt: BridgeStateReceipt) => void; dispatchSeq: number }>();
    for (const opId of coalescedGuestOpIds) {
      const st = coalescedStateReplies.get(opId);
      if (st) {
        coalescedStateReplies.delete(opId);
        guestStateReplies.set(opId, st);
      }
    }

    const actionTrack: InFlightActionTrack = {
      requestId: request.requestId,
      frozenRequest: Object.isFrozen(request) ? request : Object.freeze({ ...request }),
      frozenGesture: Object.freeze({
        ...gesture,
        ...(coalescedGuestOpIds.length > 0
          ? { coalescedOperationIds: Object.freeze([...coalescedGuestOpIds]) }
          : {}),
      }),
      coalescedGuestOpIds: [...coalescedGuestOpIds],
      guestStateReplies,
      dispatchSeq: seq,
      initialReply: reply,
      retryResultListeners: [],
      timerId: null,
      sendGeneration: 1,
      handedToTransport: false,
      uncertain: false,
    };
    inFlightAction = actionTrack;
    for (const opId of coalescedGuestOpIds) {
      coalescedGuestOpToActionTrack.set(opId, actionTrack);
    }
    launchActionAttempt(actionTrack, actionTrack.sendGeneration);
  };

  const retryActionTrack = (
    actionTrack: InFlightActionTrack,
    onResult?: (receipt: BridgeResultReceipt) => void,
    retryOptions?: { readonly resetBudget?: boolean },
  ): UncertainRetryResult => {
    if (disposed || inFlightAction !== actionTrack) {
      return {
        ok: false,
        code: "STALE_RECEIPT",
        message: `Action "${actionTrack.requestId}" is not awaiting uncertain recovery`,
      };
    }
    const preRetrySnapshot = session.captureActionRetrySnapshot(actionTrack.requestId);
    // R6-5: Use `session.retryUncertainAction` as the single authoritative recovery eligibility check
    // so direct `session.markActionUncertain(...)` and bridge-timed `actionTrack.uncertain` never diverge!
    const res = session.retryUncertainAction(actionTrack.requestId, now(), retryOptions);
    drainDiagnostics();

    // R6-7: Revalidate disposal, active track identity, and capability suspension AFTER all observer callbacks!
    if (disposed || inFlightAction !== actionTrack) {
      session.restoreActionRetrySnapshot(preRetrySnapshot);
      return {
        ok: false,
        code: "STALE_RECEIPT",
        message: disposed ? "Host bridge is disposed" : `Action "${actionTrack.requestId}" is not awaiting uncertain recovery`,
      };
    }
    if (!res.ok || session.isExternalCapabilitiesSuspended) {
      if (res.ok) {
        session.restoreActionRetrySnapshot(preRetrySnapshot);
      }
      const failCode = !res.ok
        ? res.code === "LIMIT_EXCEEDED"
          ? "RETRY_BUDGET_EXHAUSTED"
          : res.code
        : "FORBIDDEN";
      const frozenCause =
        failCode === "FORBIDDEN"
          ? (!res.ok && res.suspensionCause ? res.suspensionCause : (session.suspensionCause ?? "unknown"))
          : undefined;
      const failMessage = !res.ok
        ? res.message
        : `Uncertain action "${actionTrack.requestId}" retry blocked because external capabilities were suspended before handoff`;
      if (failCode === "FORBIDDEN" || failCode === "RETRY_BUDGET_EXHAUSTED") {
        actionTrack.uncertain = true;
        emitOutcome({
          dispatchSeq: actionTrack.dispatchSeq,
          kind: "action",
          requestId: actionTrack.requestId,
          result: "uncertain",
          code: failCode,
          ...(frozenCause !== undefined ? { suspensionCause: frozenCause } : {}),
        });
      }
      return {
        ok: false,
        code: failCode,
        message: failMessage,
        ...(frozenCause !== undefined ? { suspensionCause: frozenCause } : {}),
      };
    }

    const nextGen = actionTrack.sendGeneration + 1;
    actionTrack.uncertain = false;
    actionTrack.sendGeneration = nextGen;
    const launched = launchActionAttempt(actionTrack, nextGen);
    if (!launched) {
      actionTrack.sendGeneration = nextGen - 1;
      actionTrack.uncertain = true;
      session.restoreActionRetrySnapshot(preRetrySnapshot);
      if (disposed || inFlightAction !== actionTrack) {
        return {
          ok: false,
          code: "STALE_RECEIPT",
          message: disposed ? "Host bridge is disposed" : `Action "${actionTrack.requestId}" is not awaiting uncertain recovery`,
        };
      }
      const frozenCause: SuspensionCause = session.suspensionCause ?? "unknown";
      const msg = `Uncertain action "${actionTrack.requestId}" retry blocked because external capabilities were suspended before handoff`;
      emitOutcome({
        dispatchSeq: actionTrack.dispatchSeq,
        kind: "action",
        requestId: actionTrack.requestId,
        result: "uncertain",
        code: "FORBIDDEN",
        suspensionCause: frozenCause,
      });
      return { ok: false, code: "FORBIDDEN", message: msg, suspensionCause: frozenCause };
    }

    if (onResult) {
      actionTrack.retryResultListeners.push(onResult);
    }
    return { ok: true, id: actionTrack.requestId, attempts: res.attempts };
  };

  const applyPush = (push: SurfaceHostPush): BridgeStateReceipt | null => {
    if (disposed) return null;
    if (!push || typeof push !== "object" || !push.identity || typeof push.identity !== "object") {
      reportBridgeCorrelationMismatch("state", "STALE_RECEIPT", "Ignored malformed snapshot push envelope");
      return null;
    }
    if (!sameSurfaceIdentity(push.identity, identity)) return null;
    if (
      typeof push.revision !== "number" ||
      !Number.isSafeInteger(push.revision) ||
      push.revision < 0 ||
      !isValidSnapshotStateObject(push.state)
    ) {
      reportBridgeCorrelationMismatch(
        "state",
        "STALE_RECEIPT",
        `Ignored snapshot push with invalid revision or state payload for "${identity.surfaceId}"`,
      );
      return null;
    }
    if (push.monotonicCasGuaranteed !== undefined && typeof push.monotonicCasGuaranteed !== "boolean") {
      reportBridgeCorrelationMismatch(
        "state",
        "STALE_RECEIPT",
        `Ignored snapshot push with invalid monotonicCasGuaranteed flag for "${identity.surfaceId}"`,
      );
      return null;
    }

    const pushCause = push.cause ?? push.origin ?? undefined;
    const casDeclared = Boolean(push.monotonicCasGuaranteed ?? session.revisionFence);

    // Provenance-verified own write push (`P10-1` / `P10-3`):
    // 1. Only a complete, well-typed `push.cause` (`operationId` + `actorId` + `clientSessionId` + `baseRevision`)
    //    against a bridge with non-empty locally known `actorId` and `sessionInstanceId` proves our own open
    //    request committed (`snapshot` for `init`, `accepted` for `proposeState`). Missing or mismatched fields
    //    NEVER invent `accepted` and fall through to conservative non-proof handling.
    // 2. Viewer-scoped `origin` echoes, in-flight action `saveOperations`, and already-accepted local commits
    //    suppress duplicate foreign-snapshot treatment only when `actorId` is locally known and matches — EXCEPT
    //    when an authoritative `revision > currentStateRevision` push carries an independent CAS guarantee
    //    (`monotonicCasGuaranteed` / `revisionFence`) for an open pure `init` (`P10-3`), which must pass through
    //    to the snapshot-only pure-`init` settlement below without fabricating `accepted`.
    if (
      push.revision > 0 &&
      push.cause !== undefined &&
      push.cause !== null &&
      typeof push.cause === "object" &&
      typeof push.cause.operationId === "string"
    ) {
      const openOwnTrack = inFlightStates.get(push.cause.operationId);
      if (
        openOwnTrack &&
        openOwnTrack.handedToTransport &&
        session.canCorrelateOwnInFlightPush(push.revision, push.state, push.identity, push.cause)
      ) {
        handleStateOutcome(openOwnTrack.operationId, {
          kind: "accepted",
          identity: push.identity,
          revision: push.revision,
          state: push.state,
          operationId: openOwnTrack.operationId,
        });
        session.recordConfirmedByEcho(openOwnTrack.operationId, push.revision);
        return null;
      }
    }
    if (push.revision > 0 && pushCause && typeof pushCause.operationId === "string") {
      const openOwnTrack = inFlightStates.get(pushCause.operationId);
      const matchesKnownBridgeActor =
        typeof actorId === "string" &&
        actorId.length > 0 &&
        typeof pushCause.actorId === "string" &&
        pushCause.actorId === actorId;
      if (sentLocalOperationIds.has(pushCause.operationId) && matchesKnownBridgeActor) {
        const isCasSettleablePureInit =
          casDeclared &&
          push.revision > session.currentStateRevision &&
          openOwnTrack !== undefined &&
          openOwnTrack.isInit;
        const isOriginOnlyOpenTrackEcho =
          openOwnTrack !== undefined && push.cause === undefined && !isCasSettleablePureInit;
        const isInFlightActionSave =
          inFlightAction !== null &&
          inFlightAction.handedToTransport &&
          inFlightAction.frozenRequest.saveOperations?.operationId === pushCause.operationId;
        if (
          isOriginOnlyOpenTrackEcho ||
          isInFlightActionSave ||
          (!openOwnTrack &&
            (session.hasAcceptedLocalCommit(pushCause.operationId, push.revision) ||
              push.revision <= session.currentStateRevision))
        ) {
          return null;
        }
      }
    }

    // Revision 0 means "no committed state on server yet": record snapshot readiness without
    // overriding defaults or terminating an active expectedRevision=0 write.
    if (push.revision === 0) {
      session.applyAuthoritativePush(0, push.state, push.identity);
      drainDiagnostics();
      return null;
    }

    if (push.revision <= session.currentStateRevision) {
      return null;
    }

    // msg=b0855d52: Only a pure create-if-absent `init` (`track.isInit === true`) may be retired by a
    // confirmed `revision > 0` snapshot when the host declares monotonic CAS (`monotonicCasGuaranteed` / `revisionFence`).
    // Ordinary writes and actions are NEVER settled by a foreign snapshot.
    const activeOutboundBeforePush = session.currentOutboundProposal();
    const activeTrackBeforePush = activeOutboundBeforePush
      ? inFlightStates.get(activeOutboundBeforePush.operationId)
      : undefined;
    const casGuaranteedForPureInit = casDeclared && Boolean(activeTrackBeforePush?.isInit);

    const retiredInitTracks: InFlightStateTrack[] = [];
    let settledQueuedInit: QueuedInitTrack | null = null as QueuedInitTrack | null;
    session.applyAuthoritativePush(push.revision, push.state, push.identity, {
      monotonicCasGuaranteed: casGuaranteedForPureInit,
      ...(push.cause ? { cause: push.cause } : {}),
      ...(push.origin ? { origin: push.origin } : {}),
      onSettledBeforeNotify: () => {
        if (casDeclared && session.currentStateRevision > 0) {
          for (const [opId, track] of Array.from(inFlightStates.entries())) {
            if (track.isInit && session.currentOutboundProposal()?.operationId !== opId) {
              clearUncertainTimer(track);
              inFlightStates.delete(opId);
              retiredInitTracks.push(track);
            }
          }
        }
        if (queuedInitTrack && session.currentStateRevision > 0) {
          settledQueuedInit = queuedInitTrack;
          queuedInitTrack = null;
          session.clearStagedCreateIfAbsentIfMatches(settledQueuedInit.primaryOperationId);
        }
      },
    });
    drainDiagnostics();
    if (disposed) return null;

    if (retiredInitTracks.length > 0 || settledQueuedInit !== null) {
      const snapRev = session.currentStateRevision;
      const snapState = session.view().confirmed;
      for (const track of retiredInitTracks) {
        for (const waiter of track.initWaiters) {
          invokeReplySafely(waiter.reply, {
            ...where,
            type: "snapshot",
            operationId: waiter.operationId,
            revision: snapRev,
            state: snapState,
          });
        }
        if (track.retryResultListeners.length > 0) {
          const listeners = track.retryResultListeners.splice(0, track.retryResultListeners.length);
          for (const listener of listeners) {
            invokeReplySafely(listener, {
              ...where,
              type: "snapshot",
              operationId: track.operationId,
              revision: snapRev,
              state: snapState,
            });
          }
        }
      }
      if (settledQueuedInit) {
        for (const waiter of settledQueuedInit.waiters) {
          invokeReplySafely(waiter.reply, {
            ...where,
            type: "snapshot",
            operationId: waiter.operationId,
            revision: snapRev,
            state: snapState,
          });
        }
        if (settledQueuedInit.retryResultListeners.length > 0) {
          const listeners = settledQueuedInit.retryResultListeners.splice(
            0,
            settledQueuedInit.retryResultListeners.length,
          );
          for (const listener of listeners) {
            invokeReplySafely(listener, {
              ...where,
              type: "snapshot",
              operationId: settledQueuedInit.primaryOperationId,
              revision: snapRev,
              state: snapState,
            });
          }
        }
      }
    }

    settleQueuedInitSnapshotIfConfirmed();
    promoteNextQueuedWriteIfOutbound();
    settleWaitingActionIfResolved();
    if (disposed) return null;

    const confirmedRev = session.currentStateRevision;
    const confirmedState = session.view().confirmed;
    const receipt: BridgeStateReceipt = {
      ...where,
      type: "snapshot",
      revision: confirmedRev,
      state: confirmedState,
    };
    for (const listener of Array.from(stateListeners)) {
      listener(receipt);
    }
    return receipt;
  };

  const unsubscribeTransportPush = transport.subscribeStatePush ? transport.subscribeStatePush((push) => void applyPush(push)) : null;

  const retryUncertainWriteInternal = (
    operationId?: string,
    onResult?: (receipt: BridgeStateReceipt) => void,
    retryOptions?: { readonly resetBudget?: boolean },
  ): UncertainRetryResult => {
    if (disposed) {
      return {
        ok: false,
        code: "STALE_RECEIPT",
        message: "Host bridge is disposed",
      };
    }
    const canonicalOutboundId = session.currentOutboundProposal()?.operationId;
    const targetId = operationId ?? canonicalOutboundId ?? Array.from(inFlightStates.keys())[0];
    const track = targetId ? inFlightStates.get(targetId) : undefined;
    if (track && targetId) {
      return retryWriteTrack(track, onResult, retryOptions);
    }
    if (
      queuedInitTrack !== null &&
      session.stagedCreateIfAbsent?.operationId === queuedInitTrack.primaryOperationId &&
      (operationId === undefined ||
        operationId === queuedInitTrack.primaryOperationId ||
        queuedInitTrack.waiters.some((w) => w.operationId === operationId))
    ) {
      const stagedId = queuedInitTrack.primaryOperationId;
      if (session.isExternalCapabilitiesSuspended) {
        const diag = session.recordSuspendedWriteRetryDiagnostic(stagedId);
        drainDiagnostics();
        return {
          ok: false,
          code: "FORBIDDEN",
          message: diag.message,
          suspensionCause: diag.suspensionCause,
        };
      }
      if (onResult) {
        queuedInitTrack.retryResultListeners.push(onResult);
      }
      promoteNextQueuedWriteIfOutbound();
      const promotedTrack = inFlightStates.get(stagedId);
      if (promotedTrack && promotedTrack.handedToTransport) {
        return { ok: true, id: stagedId, attempts: 1 };
      }
      if (session.isExternalCapabilitiesSuspended) {
        const diag = session.recordSuspendedWriteRetryDiagnostic(stagedId);
        drainDiagnostics();
        return {
          ok: false,
          code: "FORBIDDEN",
          message: diag.message,
          suspensionCause: diag.suspensionCause,
        };
      }
      return {
        ok: false,
        code: "STALE_RECEIPT",
        message: `State write "${stagedId}" is no longer awaiting uncertain recovery`,
      };
    }
    return {
      ok: false,
      code: "STALE_RECEIPT",
      message: `State write "${targetId ?? operationId ?? ""}" is not awaiting uncertain recovery`,
    };
  };

  const rawCoordinator = session.asStateCoordinator();
  const coordinator: StateCoordinator = {
    get revisionFence(): boolean {
      return rawCoordinator.revisionFence;
    },
    proposeOperations: (intent) => rawCoordinator.proposeOperations(intent),
    view: () => rawCoordinator.view(),
    subscribe: (listener) => rawCoordinator.subscribe(listener),
    retry: (operationId: string) => retryUncertainWriteInternal(operationId).ok,
  };

  const withdrawNeverExternalWorkForSourceRetire = (keepBoundRevision: boolean, reason?: string): void => {
    const lifecycleCode: "SOURCE_UNBOUND" | "PREVIEW_NOT_FINISHED" = keepBoundRevision
      ? "PREVIEW_NOT_FINISHED"
      : "SOURCE_UNBOUND";

    // Phase 1: Pure internal state transitions & source fence BEFORE invoking any external callback!
    const activeOutbound = session.currentOutboundProposal();
    const activeStateTrack = activeOutbound ? inFlightStates.get(activeOutbound.operationId) : undefined;
    const inFlightHanded = activeOutbound
      ? Boolean(
          (activeStateTrack && activeStateTrack.handedToTransport) ||
            session.isCurrentOutboundHandedToTransport ||
            (inFlightAction &&
              inFlightAction.handedToTransport &&
              inFlightAction.frozenRequest.saveOperations?.operationId === activeOutbound.operationId),
        )
      : true;
    const hasPlannedNeverExternalAction = Array.from(plannedActions.values()).some((p) => p.kind === "ready");
    const actionHanded =
      !hasPlannedNeverExternalAction && (inFlightAction === null || inFlightAction.handedToTransport);

    const deferredInitDenials: InitReplyWaiter[] = [];
    for (const [opId, track] of Array.from(inFlightStates.entries())) {
      if (!track.handedToTransport) {
        clearUncertainTimer(track);
        inFlightStates.delete(opId);
        if (track.isInit) {
          deferredInitDenials.push(...track.initWaiters);
        } else {
          queuedStateReplies.set(opId, {
            reply: track.reply,
            dispatchSeq: track.dispatchSeq,
            draftOperations: track.draftOperations,
          });
        }
      }
    }
    if (queuedInitTrack && session.currentStateRevision > 0) {
      settleQueuedInitSnapshotIfConfirmed();
    } else if (queuedInitTrack) {
      const carriedInit = queuedInitTrack;
      queuedInitTrack = null;
      session.clearStagedCreateIfAbsentIfMatches(carriedInit.primaryOperationId);
      session.cancelUnhandedInFlightInit(carriedInit.primaryOperationId);
      deferredInitDenials.push(...carriedInit.waiters);
    }

    const remainingCoalesced: Array<
      [string, { reply: (receipt: BridgeStateReceipt) => void; dispatchSeq: number; draftOperations: readonly StateOperation[] }]
    > = Array.from(coalescedStateReplies.entries());
    coalescedStateReplies.clear();

    let deferredCancelledAction: InFlightActionTrack | null = null;
    if (inFlightAction && !inFlightAction.handedToTransport) {
      const cancelledAction = inFlightAction;
      inFlightAction = null;
      deferredCancelledAction = cancelledAction;
      clearUncertainTimer(cancelledAction);
      for (const opId of cancelledAction.coalescedGuestOpIds) {
        coalescedGuestOpToActionTrack.delete(opId);
      }
      const saveOps = cancelledAction.frozenRequest.saveOperations?.operations ?? [];
      for (const [opId, st] of cancelledAction.guestStateReplies.entries()) {
        remainingCoalesced.push([
          opId,
          {
            reply: st.reply,
            dispatchSeq: st.dispatchSeq,
            draftOperations: saveOps,
          },
        ]);
      }
      cancelledAction.guestStateReplies.clear();
    }

    for (const [reqId, plan] of Array.from(plannedActions.entries())) {
      if (plan.kind === "ready" || plan.kind === "waiting") {
        plannedActions.set(reqId, {
          kind: "not_sent",
          code: lifecycleCode,
          dispatchSeq: plan.dispatchSeq,
          local: true,
        });
      }
    }

    for (const [opId, plan] of Array.from(plannedStates.entries())) {
      if (plan.kind === "queued" || plan.kind === "outbound" || plan.kind === "coalesced_into_action") {
        plannedStates.set(opId, {
          kind: "withdrawn",
          dropReason: "source-unbound",
          draftOperations: plan.draftOperations,
          dispatchSeq: plan.dispatchSeq,
        });
      }
    }

    if (keepBoundRevision && latestSourceRevision !== null) {
      session.markSourceStreaming(latestSourceRevision, {
        inFlightHandedToTransport: inFlightHanded,
        actionHandedToTransport: actionHanded,
      });
    } else {
      session.unbindSource({
        reason,
        inFlightHandedToTransport: inFlightHanded,
        actionHandedToTransport: actionHanded,
      });
    }

    // Phase 2: Deliver external notifications AFTER fence & internal plan transitions are complete!
    drainDiagnostics();
    for (const waiter of deferredInitDenials) {
      invokeReplySafely(waiter.reply, {
        ...where,
        type: "denied",
        operationId: waiter.operationId,
        code: waiter.externalDeniedCode ?? lifecycleCode,
        ...(waiter.handedToTransport ? {} : { local: true }),
      });
    }
    if (deferredCancelledAction) {
      emitOutcome({
        dispatchSeq: deferredCancelledAction.dispatchSeq,
        kind: "action",
        requestId: deferredCancelledAction.requestId,
        result: "not-sent",
        code: lifecycleCode,
        local: true,
      });
      invokeReplySafely(deferredCancelledAction.initialReply, {
        ...where,
        requestId: deferredCancelledAction.requestId,
        status: `not sent: ${lifecycleCode}`,
      });
    }
    const rev = session.currentStateRevision;
    const stateSnap = session.view().confirmed;
    for (const [opId, st] of remainingCoalesced) {
      emitOutcome({
        dispatchSeq: st.dispatchSeq,
        kind: "write",
        operationId: opId,
        result: "withdrawn",
        reason: "source-unbound",
        draftOperations: st.draftOperations,
      });
      invokeReplySafely(st.reply, {
        ...where,
        type: "withdrawn",
        operationId: opId,
        reason: "source-unbound",
        draftOperations: st.draftOperations,
        revision: rev,
        state: stateSnap,
      });
    }
    settleWaitingActionIfResolved();
  };

  const adapters: SurfaceHostAdapters = {
    proposeState(effect, reply) {
      if (disposed) return;

      if (
        effect.surfaceId !== identity.surfaceId ||
        (effect.surfaceGeneration !== undefined && effect.surfaceGeneration !== identity.surfaceGeneration)
      ) {
        const mismatchCode =
          effect.surfaceGeneration !== undefined && effect.surfaceGeneration !== identity.surfaceGeneration
            ? "GENERATION_MISMATCH"
            : "STALE_RECEIPT";
        reportBridgeCorrelationMismatch(
          "state",
          mismatchCode,
          `Rejected ${effect.type} "${effect.operationId}" with mismatched surface identity`,
        );
        reply({
          ...where,
          type: "denied",
          operationId: effect.operationId,
          code: mismatchCode,
          local: true,
        });
        return;
      }

      if (effect.type === "initState") {
        if (session.currentStateRevision > 0) {
          reply({
            ...where,
            type: "snapshot",
            operationId: effect.operationId,
            revision: session.currentStateRevision,
            state: session.view().confirmed,
          });
          return;
        }
        if (session.isSourceUnbound) {
          emitLog(
            "warn",
            `SOURCE_UNBOUND: Refused initState "${effect.operationId}" while surface source is unbound`,
            "SOURCE_UNBOUND",
          );
          reply({
            ...where,
            type: "denied",
            operationId: effect.operationId,
            code: "SOURCE_UNBOUND",
            local: true,
          });
          return;
        }
        if (committedFrame === null || committedFrame.sourceRevision !== effect.sourceRevision) {
          emitLog(
            "warn",
            `PREVIEW_NOT_FINISHED: Refused initState "${effect.operationId}" before committed source frame binding`,
            "PREVIEW_NOT_FINISHED",
          );
          reply({
            ...where,
            type: "denied",
            operationId: effect.operationId,
            code: "PREVIEW_NOT_FINISHED",
            local: true,
          });
          return;
        }
        if (session.isExternalCapabilitiesSuspended) {
          invokeReplySafely(reply, {
            ...where,
            type: "denied",
            operationId: effect.operationId,
            code: "FORBIDDEN",
            local: true,
          });
          return;
        }

        // Duplicate / concurrent `initState` for the SAME persistent `SurfaceIdentity` (e.g. React StrictMode
        // double-mount while the first `initState` is still in flight or `uncertain`): attach to the existing
        // active track and deliver the outcome under this caller's own `effect.operationId` without sending a
        // second `initState` write, and without treating `revision 0` or defaults as initialized (`msg=47cee363` & `R6-6`).
        const activeInitOrZeroTrack = Array.from(inFlightStates.values())[0];
        if (activeInitOrZeroTrack || inFlightAction !== null) {
          if (activeInitOrZeroTrack && activeInitOrZeroTrack.sourceRevision === effect.sourceRevision) {
            const existingIdx = activeInitOrZeroTrack.initWaiters.findIndex((w) => w.operationId === effect.operationId);
            const waiterHanded = activeInitOrZeroTrack.isInit && activeInitOrZeroTrack.handedToTransport;
            if (existingIdx >= 0) {
              activeInitOrZeroTrack.initWaiters[existingIdx] = {
                operationId: effect.operationId,
                reply,
                handedToTransport: waiterHanded,
              };
            } else {
              activeInitOrZeroTrack.initWaiters.push({
                operationId: effect.operationId,
                reply,
                handedToTransport: waiterHanded,
              });
            }
            if (session.inFlightStatus === "uncertain") {
              if (activeInitOrZeroTrack.isInit) {
                // R6-6: Genuine `initState` retry/new-waiter arrival at the SAME `sourceRevision` while canonical
                // `init` is `uncertain` re-transmits the EXACT frozen canonical `init` proposal and fans out the
                // terminal snapshot/denial to all waiters under their own `operationId`s!
                const retried = retryWriteTrack(activeInitOrZeroTrack);
                if (!retried.ok && !disposed && (retried.code === "FORBIDDEN" || retried.code === "RETRY_BUDGET_EXHAUSTED")) {
                  invokeReplySafely(reply, {
                    ...where,
                    type: "uncertain",
                    operationId: effect.operationId,
                    code: retried.code,
                    reason: retried.message,
                    ...(retried.suspensionCause !== undefined ? { suspensionCause: retried.suspensionCause } : {}),
                  });
                }
              } else {
                invokeReplySafely(reply, {
                  ...where,
                  type: "uncertain",
                  operationId: effect.operationId,
                  reason: "Initial state request is awaiting uncertain recovery",
                });
              }
            }
            return;
          }

          // R6-9 & R8-1: Authoritative `sourceRevision` advanced while an older external revision-0 request is still out!
          // Establish BOTH `session.queuedInit` (`prepareStagedCreateIfAbsent`) AND `bridge`'s `queuedInitTrack` ownership
          // BEFORE invoking `publishStagedCreateIfAbsentView()` / `drainDiagnostics()`, then revalidate disposal, source,
          // and suspension after observer callbacks so obsolete never-external waiters terminate honestly right away.
          if (
            queuedInitTrack &&
            queuedInitTrack.sourceRevision === effect.sourceRevision &&
            session.stagedCreateIfAbsent?.operationId === queuedInitTrack.primaryOperationId
          ) {
            const existingIdx = queuedInitTrack.waiters.findIndex((w) => w.operationId === effect.operationId);
            if (existingIdx >= 0) {
              queuedInitTrack.waiters[existingIdx] = {
                operationId: effect.operationId,
                reply,
                handedToTransport: false,
              };
            } else {
              queuedInitTrack.waiters.push({
                operationId: effect.operationId,
                reply,
                handedToTransport: false,
              });
            }
          } else {
            if (queuedInitTrack) {
              retireSupersededQueuedInitForSource(effect.sourceRevision);
            }
            const staged = session.prepareStagedCreateIfAbsent(effect.defaults as JsonObject, effect.operationId);
            if (!staged) {
              drainDiagnostics();
              const code = session.isExternalCapabilitiesSuspended || !session.canUseExternalCapabilities
                ? "FORBIDDEN"
                : "INVALID_STATE_PAYLOAD";
              invokeReplySafely(reply, {
                ...where,
                type: "denied",
                operationId: effect.operationId,
                code,
                local: true,
              });
              return;
            }
            const thisQueuedInit: QueuedInitTrack = {
              sourceRevision: staged.sourceRevision,
              primaryOperationId: staged.operationId,
              primaryReply: reply,
              waiters: [{ operationId: effect.operationId, reply, handedToTransport: false }],
              retryResultListeners: [],
            };
            queuedInitTrack = thisQueuedInit;
            session.publishStagedCreateIfAbsentView();
            drainDiagnostics();

            if (disposed) return;
            if (session.currentStateRevision > 0) {
              settleQueuedInitSnapshotIfConfirmed();
              return;
            }
            if (queuedInitTrack !== thisQueuedInit) {
              return;
            }
            if (
              session.stagedCreateIfAbsent?.operationId !== staged.operationId ||
              session.isSourceUnbound ||
              committedFrame === null ||
              committedFrame.sourceRevision !== staged.sourceRevision ||
              latestSourceRevision !== staged.sourceRevision
            ) {
              queuedInitTrack = null;
              session.clearStagedCreateIfAbsentIfMatches(staged.operationId);
              session.cancelUnhandedInFlightInit(staged.operationId);
              const retireCode = session.isSourceUnbound
                ? "SOURCE_UNBOUND"
                : committedFrame === null
                  ? "PREVIEW_NOT_FINISHED"
                  : "STALE_EVENT";
              for (const waiter of thisQueuedInit.waiters) {
                invokeReplySafely(waiter.reply, {
                  ...where,
                  type: "denied",
                  operationId: waiter.operationId,
                  code: waiter.externalDeniedCode ?? retireCode,
                  ...(waiter.handedToTransport ? {} : { local: true }),
                });
              }
              return;
            }
            if (session.isExternalCapabilitiesSuspended) {
              const frozenCause = session.suspensionCause ?? "unknown";
              for (const waiter of thisQueuedInit.waiters) {
                invokeReplySafely(waiter.reply, {
                  ...where,
                  type: "uncertain",
                  operationId: waiter.operationId,
                  code: "FORBIDDEN",
                  reason: "External capabilities are suspended",
                  suspensionCause: frozenCause,
                });
              }
              return;
            }
          }

          const liveExternalTrack =
            activeInitOrZeroTrack && inFlightStates.get(activeInitOrZeroTrack.operationId) === activeInitOrZeroTrack
              ? activeInitOrZeroTrack
              : undefined;
          if (!liveExternalTrack && inFlightAction === null) {
            promoteNextQueuedWriteIfOutbound();
            return;
          }
          if (liveExternalTrack && session.inFlightStatus === "uncertain") {
            if (liveExternalTrack.isInit) {
              const retried = retryWriteTrack(liveExternalTrack);
              if (!retried.ok && !disposed && (retried.code === "FORBIDDEN" || retried.code === "RETRY_BUDGET_EXHAUSTED")) {
                invokeReplySafely(reply, {
                  ...where,
                  type: "uncertain",
                  operationId: effect.operationId,
                  code: retried.code,
                  reason: retried.message,
                  ...(retried.suspensionCause !== undefined ? { suspensionCause: retried.suspensionCause } : {}),
                });
              }
            } else {
              invokeReplySafely(reply, {
                ...where,
                type: "uncertain",
                operationId: effect.operationId,
                reason: "Initial state request is awaiting uncertain recovery",
              });
            }
          } else if (inFlightAction && inFlightAction.uncertain) {
            invokeReplySafely(reply, {
              ...where,
              type: "uncertain",
              operationId: effect.operationId,
              reason: "Initial state request is awaiting uncertain action recovery",
            });
          }
          return;
        }

        const proposal = session.buildCreateIfAbsentProposal(effect.defaults as JsonObject, effect.operationId);
        drainDiagnostics();
        if (disposed) return;
        if (!proposal) {
          const code = session.isExternalCapabilitiesSuspended || !session.canUseExternalCapabilities
            ? "FORBIDDEN"
            : "INVALID_STATE_PAYLOAD";
          invokeReplySafely(reply, {
            ...where,
            type: "denied",
            operationId: effect.operationId,
            code,
            local: true,
          });
          return;
        }
        if (session.currentStateRevision > 0) {
          session.cancelUnhandedInFlightInit(proposal.operationId);
          invokeReplySafely(reply, {
            ...where,
            type: "snapshot",
            operationId: effect.operationId,
            revision: session.currentStateRevision,
            state: session.view().confirmed,
          });
          return;
        }
        if (
          !session.isExternalCapabilitiesSuspended &&
          (session.isSourceUnbound ||
            committedFrame === null ||
            committedFrame.sourceRevision !== proposal.sourceRevision ||
            latestSourceRevision !== proposal.sourceRevision ||
            session.currentOutboundProposal()?.operationId !== proposal.operationId)
        ) {
          session.cancelUnhandedInFlightInit(proposal.operationId);
          const retireCode = session.isSourceUnbound
            ? "SOURCE_UNBOUND"
            : committedFrame === null
              ? "PREVIEW_NOT_FINISHED"
              : "STALE_EVENT";
          invokeReplySafely(reply, {
            ...where,
            type: "denied",
            operationId: effect.operationId,
            code: retireCode,
            local: true,
          });
          return;
        }
        startOutboundWrite(proposal, reply, true, 0);
        return;
      }

      // 0. Check whether this `proposeState` is `Surface.retryState()` re-sending a guest operationId
      //    that was coalesced into an atomic `save+action` (`R2`).
      const coalescedTrack = coalescedGuestOpToActionTrack.get(effect.operationId);
      if (coalescedTrack && inFlightAction === coalescedTrack && !plannedStates.has(effect.operationId)) {
        const prevSeq = coalescedTrack.guestStateReplies.get(effect.operationId)?.dispatchSeq ?? coalescedTrack.dispatchSeq;
        coalescedTrack.guestStateReplies.set(effect.operationId, { reply, dispatchSeq: prevSeq });
        if (coalescedTrack.uncertain || session.getActionStatus(coalescedTrack.requestId)?.status === "uncertain") {
          const retried = retryActionTrack(coalescedTrack);
          if (!retried.ok && !disposed && (retried.code === "FORBIDDEN" || retried.code === "RETRY_BUDGET_EXHAUSTED")) {
            const frozenCause = retried.code === "FORBIDDEN" ? retried.suspensionCause : undefined;
            emitOutcome({
              dispatchSeq: prevSeq,
              kind: "write",
              operationId: effect.operationId,
              result: "uncertain",
              code: retried.code,
              ...(frozenCause !== undefined ? { suspensionCause: frozenCause } : {}),
            });
            invokeReplySafely(reply, {
              ...where,
              type: "uncertain",
              operationId: effect.operationId,
              code: retried.code,
              reason: retried.message,
              ...(retried.suspensionCause !== undefined ? { suspensionCause: retried.suspensionCause } : {}),
            });
          }
        }
        return;
      }

      // 1. Check whether this `proposeState` is `Surface.retryState()` re-sending an active `uncertain` standalone write.
      const existingTrack = inFlightStates.get(effect.operationId);
      if (existingTrack && !plannedStates.has(effect.operationId) && session.inFlightStatus === "uncertain") {
        const retried = retryWriteTrack(existingTrack, undefined, undefined, reply);
        if (!retried.ok && !disposed && (retried.code === "FORBIDDEN" || retried.code === "RETRY_BUDGET_EXHAUSTED")) {
          invokeReplySafely(reply, {
            ...where,
            type: "uncertain",
            operationId: effect.operationId,
            code: retried.code,
            reason: retried.message,
            ...(retried.suspensionCause !== undefined ? { suspensionCause: retried.suspensionCause } : {}),
          });
        }
        return;
      }

      // 2. Planned inside `onResult(result, "dispatch")`.
      const plan = plannedStates.get(effect.operationId);
      plannedStates.delete(effect.operationId);
      if (plan) {
        if (plan.kind === "withdrawn") {
          emitOutcome({
            dispatchSeq: plan.dispatchSeq,
            kind: "write",
            operationId: effect.operationId,
            result: "withdrawn",
            reason: plan.dropReason,
            draftOperations: plan.draftOperations,
          });
          invokeReplySafely(reply, {
            ...where,
            type: "withdrawn",
            operationId: effect.operationId,
            reason: plan.dropReason,
            draftOperations: plan.draftOperations,
            revision: session.currentStateRevision,
            state: session.view().confirmed,
          });
          return;
        }
        if (plan.kind === "denied") {
          emitOutcome({
            dispatchSeq: plan.dispatchSeq,
            kind: "write",
            operationId: effect.operationId,
            result: plan.diagnostic.code === "UNSUPPORTED_CAPABILITY" ? "unsupported" : "denied",
            code: plan.diagnostic.code,
            local: true,
            ...(plan.diagnostic.suspensionCause !== undefined
              ? { suspensionCause: plan.diagnostic.suspensionCause }
              : {}),
          });
          invokeReplySafely(reply, {
            ...where,
            type: "denied",
            operationId: effect.operationId,
            code: plan.diagnostic.code,
            local: true,
          });
          return;
        }
        if (plan.kind === "coalesced_into_action") {
          if (session.isExternalCapabilitiesSuspended) {
            const frozenCause: SuspensionCause = session.suspensionCause ?? "unknown";
            const activeOutbound = session.currentOutboundProposal();
            const activeStateTrack = activeOutbound ? inFlightStates.get(activeOutbound.operationId) : undefined;
            session.suspendExternalCapabilities({
              cause: frozenCause,
              inFlightHandedToTransport: activeOutbound ? Boolean(activeStateTrack && activeStateTrack.handedToTransport) : true,
              actionHandedToTransport: false,
            });
            drainDiagnostics();
            emitOutcome({
              dispatchSeq: plan.dispatchSeq,
              kind: "write",
              operationId: effect.operationId,
              result: "denied",
              code: "FORBIDDEN",
              local: true,
              suspensionCause: frozenCause,
            });
            invokeReplySafely(reply, {
              ...where,
              type: "denied",
              operationId: effect.operationId,
              code: "FORBIDDEN",
              local: true,
            });
            return;
          }
          if (inFlightAction && inFlightAction.requestId === plan.actionRequestId) {
            inFlightAction.guestStateReplies.set(effect.operationId, { reply, dispatchSeq: plan.dispatchSeq });
            coalescedGuestOpToActionTrack.set(effect.operationId, inFlightAction);
            if (inFlightAction.uncertain) {
              invokeReplySafely(reply, {
                ...where,
                type: "uncertain",
                operationId: effect.operationId,
                code: "STATE_UNCERTAIN",
                reason: session.getActionStatus(inFlightAction.requestId)?.error,
              });
            }
          } else {
            coalescedStateReplies.set(effect.operationId, {
              reply,
              dispatchSeq: plan.dispatchSeq,
              draftOperations: plan.draftOperations,
            });
          }
          return;
        }
        if (plan.kind === "queued") {
          queuedStateReplies.set(effect.operationId, {
            reply,
            dispatchSeq: plan.dispatchSeq,
            draftOperations: plan.draftOperations,
          });
          promoteNextQueuedWriteIfOutbound();
          return;
        }
        startOutboundWrite(plan.proposal, reply, false, plan.dispatchSeq, plan.draftOperations);
        return;
      }

      // 3. Direct harness invocation outside `onResult(..., "dispatch")`.
      const fallbackSeq = ++dispatchSeq;
      if (committedFrame === null) {
        emitOutcome({
          dispatchSeq: fallbackSeq,
          kind: "write",
          operationId: effect.operationId,
          result: "denied",
          code: "PREVIEW_NOT_FINISHED",
          local: true,
        });
        invokeReplySafely(reply, {
          ...where,
          type: "denied",
          operationId: effect.operationId,
          code: "PREVIEW_NOT_FINISHED",
          local: true,
        });
        return;
      }
      const ops: readonly StateOperation[] = effect.operations.map((op) => ({
        op: "set",
        key: op.key,
        value: op.value,
      }));
      const proposed = session.proposeOperations(ops, {
        operationId: effect.operationId,
        sourceRevision: effect.sourceRevision,
        expectedRevision: effect.baseRevision,
      });
      drainDiagnostics();
      if (!proposed.ok) {
        emitOutcome({
          dispatchSeq: fallbackSeq,
          kind: "write",
          operationId: effect.operationId,
          result: proposed.diagnostic.code === "UNSUPPORTED_CAPABILITY" ? "unsupported" : "denied",
          code: proposed.diagnostic.code,
          local: true,
          ...(proposed.diagnostic.suspensionCause !== undefined
            ? { suspensionCause: proposed.diagnostic.suspensionCause }
            : {}),
        });
        invokeReplySafely(reply, {
          ...where,
          type: "denied",
          operationId: effect.operationId,
          code: proposed.diagnostic.code,
          local: true,
        });
        return;
      }
      if (proposed.status === "outbound" && proposed.outboundProposal) {
        startOutboundWrite(proposed.outboundProposal, reply, false, fallbackSeq, ops);
      } else {
        queuedStateReplies.set(effect.operationId, {
          reply,
          dispatchSeq: fallbackSeq,
          draftOperations: ops,
        });
      }
    },

    subscribeState(_surfaceId, listener) {
      if (disposed) return () => {};
      stateListeners.add(listener);
      if (session.currentStateRevision > 0) {
        listener({
          ...where,
          type: "snapshot",
          revision: session.currentStateRevision,
          state: asReceiptState(session.effectiveState()),
        });
      }
      return () => {
        stateListeners.delete(listener);
      };
    },

    ...(typeof transport.sendAction === "function"
      ? {
          emitAction(effect: BridgeActionEffect, reply: (receipt: BridgeResultReceipt) => void) {
            if (disposed) return;

            if (
              effect.surfaceId !== identity.surfaceId ||
              (effect.surfaceGeneration !== undefined && effect.surfaceGeneration !== identity.surfaceGeneration)
            ) {
              const mismatchCode =
                effect.surfaceGeneration !== undefined && effect.surfaceGeneration !== identity.surfaceGeneration
                  ? "GENERATION_MISMATCH"
                  : "STALE_RECEIPT";
              reportBridgeCorrelationMismatch(
                "action",
                mismatchCode,
                `Rejected emitAction "${effect.requestId}" with mismatched surface identity`,
              );
              reply({
                ...where,
                requestId: effect.requestId,
                status: `denied: ${mismatchCode}`,
              });
              return;
            }

            const plan = plannedActions.get(effect.requestId);
            plannedActions.delete(effect.requestId);

            if (!plan) {
              // Action effect did NOT originate from a `dispatch` result (e.g. timer tick or replay)
              // or was called directly: consume any pending gesture token if present, else refuse.
              const fallbackSeq = ++dispatchSeq;
              const usedToken = pendingToken;
              clearPendingToken();
              if (committedFrame === null) {
                emitOutcome({
                  dispatchSeq: fallbackSeq,
                  kind: "action",
                  requestId: effect.requestId,
                  result: "denied",
                  code: "PREVIEW_NOT_FINISHED",
                  local: true,
                });
                reply({
                  ...where,
                  requestId: effect.requestId,
                  status: "denied: PREVIEW_NOT_FINISHED",
                });
                return;
              }
              const fallbackGesture: SurfaceHostGestureMeta = {
                sessionInstanceId: session.sessionInstanceId,
                sourceRevision: committedFrame.sourceRevision,
                runtimeEpoch: committedFrame.runtimeEpoch,
                frameRevision: committedFrame.frameRevision,
                dispatchSeq: fallbackSeq,
              };
              const enqueued = session.enqueueActionWithGesture({
                action: effect.action,
                payload: effect.payload,
                requestId: effect.requestId,
                activationToken: usedToken,
                nowMs: now(),
              });
              drainDiagnostics();
              if (!enqueued.ok) {
                const isGestureError =
                  enqueued.diagnostic.code === "USER_ACTIVATION_REQUIRED" ||
                  enqueued.diagnostic.code === "STALE_ACTIVATION_TOKEN";
                emitOutcome({
                  dispatchSeq: fallbackSeq,
                  kind: "action",
                  requestId: effect.requestId,
                  result: isGestureError ? "not-sent" : "denied",
                  code: enqueued.diagnostic.code,
                  local: true,
                  ...(enqueued.diagnostic.suspensionCause !== undefined
                    ? { suspensionCause: enqueued.diagnostic.suspensionCause }
                    : {}),
                });
                invokeReplySafely(reply, {
                  ...where,
                  requestId: effect.requestId,
                  status: isGestureError
                    ? `not sent: ${enqueued.diagnostic.code}`
                    : `denied: ${enqueued.diagnostic.code}`,
                });
                return;
              }
              if (enqueued.status === "ready") {
                startOutboundAction(enqueued.request, fallbackGesture, reply, [], fallbackSeq);
                return;
              }
              waitingAction = {
                requestId: effect.requestId,
                gesture: fallbackGesture,
                dispatchSeq: fallbackSeq,
                reply,
              };
              settleWaitingActionIfResolved();
              return;
            }

            if (plan.kind === "aborted_by_state") {
              emitLog("warn", `action ${effect.action} not sent: WRITE_NOT_SAVED (${plan.code})`, "WRITE_NOT_SAVED");
              emitOutcome({
                dispatchSeq: plan.dispatchSeq,
                kind: "action",
                requestId: effect.requestId,
                result: "not-sent",
                code: "WRITE_NOT_SAVED",
                local: true,
              });
              invokeReplySafely(reply, {
                ...where,
                requestId: effect.requestId,
                status: "not sent: WRITE_NOT_SAVED",
              });
              return;
            }

            if (plan.kind === "not_sent") {
              emitLog("warn", `action ${effect.action} not sent: ${plan.code}`, plan.code);
              emitOutcome({
                dispatchSeq: plan.dispatchSeq,
                kind: "action",
                requestId: effect.requestId,
                result: "not-sent",
                code: plan.code,
                local: true,
                ...(plan.suspensionCause !== undefined ? { suspensionCause: plan.suspensionCause } : {}),
              });
              invokeReplySafely(reply, {
                ...where,
                requestId: effect.requestId,
                status: `not sent: ${plan.code}`,
              });
              return;
            }

            if (plan.kind === "denied") {
              const isGestureError =
                plan.diagnostic.code === "USER_ACTIVATION_REQUIRED" ||
                plan.diagnostic.code === "STALE_ACTIVATION_TOKEN";
              const resultKind = isGestureError ? "not-sent" : "denied";
              emitLog("warn", `action ${effect.action} refused: ${plan.diagnostic.code}`, plan.diagnostic.code);
              emitOutcome({
                dispatchSeq: plan.dispatchSeq,
                kind: "action",
                requestId: effect.requestId,
                result: resultKind,
                code: plan.diagnostic.code,
                local: true,
                ...(plan.diagnostic.suspensionCause !== undefined
                  ? { suspensionCause: plan.diagnostic.suspensionCause }
                  : {}),
              });
              invokeReplySafely(reply, {
                ...where,
                requestId: effect.requestId,
                status: isGestureError ? `not sent: ${plan.diagnostic.code}` : `denied: ${plan.diagnostic.code}`,
              });
              return;
            }

            if (plan.kind === "waiting") {
              waitingAction = {
                requestId: effect.requestId,
                gesture: plan.gesture,
                dispatchSeq: plan.dispatchSeq,
                reply,
              };
              // Handle synchronous transport settlement that may have occurred during `proposeState` in the same loop!
              settleWaitingActionIfResolved();
              return;
            }

            startOutboundAction(plan.request, plan.gesture, reply, plan.coalescedGuestOpIds, plan.dispatchSeq);
          },
        }
      : {}),
  };

  return {
    session,
    coordinator,
    adapters,

    onResult(result, kind, info) {
      if (disposed) return;

      const denyResultEffectsAsUnbound = (message: string): void => {
        const seq = ++dispatchSeq;
        const unboundDiag: SurfaceDiagnostic = {
          code: "SOURCE_UNBOUND",
          phase: "state",
          origin: "host",
          message,
          surfaceId: identity.surfaceId,
        };
        for (const effect of result.effects) {
          if (effect.type === "proposeState") {
            plannedStates.set(effect.operationId, { kind: "denied", diagnostic: unboundDiag, dispatchSeq: seq });
          } else if (effect.type === "emitAction") {
            plannedActions.set(effect.requestId, {
              kind: "denied",
              diagnostic: { ...unboundDiag, phase: "action" },
              dispatchSeq: seq,
            });
          }
        }
      };

      const isSourceLifecycleKind = kind === "source" || kind === "finish" || kind === "finishSource";

      // 1. Check `Surface` incarnation before accepting any frame (`source-unbind-api.md`):
      //    a retired incarnation or foreign late callback cannot advance frames or re-open an unbound bridge.
      if (info?.surface !== undefined && info.surface !== null) {
        if (isRetiredIncarnation(info.surface)) {
          emitLog("warn", "SOURCE_UNBOUND: Ignored result from retired Surface incarnation", "SOURCE_UNBOUND");
          denyResultEffectsAsUnbound("Surface incarnation was already retired");
          return;
        }
        if (
          currentIncarnation !== undefined &&
          currentIncarnation !== null &&
          info.surface !== currentIncarnation &&
          !isSourceLifecycleKind
        ) {
          emitLog("warn", "SOURCE_UNBOUND: Ignored non-source callback from non-current Surface incarnation", "SOURCE_UNBOUND");
          denyResultEffectsAsUnbound("Callback came from a non-current Surface incarnation");
          return;
        }
      }

      const isNonAuthoritativeSpace =
        info !== undefined &&
        ((info.revisionSpace !== undefined && info.revisionSpace !== "authority") || info.sourceRevision === null);

      if (isNonAuthoritativeSpace) {
        this.unbindSource("Surface entered non-authoritative preview/local space");
        denyResultEffectsAsUnbound("Surface is in non-authoritative preview/local space; external writes and actions are disabled");
        return;
      }

      // 2. While unbound, ONLY an authoritative source lifecycle frame (`source` / `finish` / `finishSource`)
      //    with an envelope can re-bind; ordinary late `state` / `result` / `tick` / `deferred` / `dispatch`
      //    callbacks MUST NOT lift `unbindSource`!
      if (session.isSourceUnbound) {
        const env = result.frame?.envelope;
        if (!isSourceLifecycleKind || !env) {
          clearPendingToken();
          denyResultEffectsAsUnbound("Surface source is unbound; awaiting explicit formal source re-binding");
          return;
        }
        const authRev =
          info?.sourceRevision !== undefined && info.sourceRevision !== null ? info.sourceRevision : env.sourceRevision;
        this.bindSource({
          sourceRevision: authRev,
          runtimeEpoch: env.runtimeEpoch,
          frameRevision: env.frameRevision,
          finished: result.status === "ready",
          surface: info?.surface,
        });
        // Explicitly refuse any action effect emitted outside `dispatch`.
        for (const effect of result.effects) {
          if (effect.type === "emitAction") {
            const seq = ++dispatchSeq;
            plannedActions.set(effect.requestId, {
              kind: "denied",
              diagnostic: {
                code: "USER_ACTIVATION_REQUIRED",
                phase: "action",
                origin: "host",
                message: `Action "${effect.action}" cannot be emitted from "${kind}" without a direct user dispatch`,
                surfaceId: identity.surfaceId,
              },
              dispatchSeq: seq,
            });
          }
        }
        return;
      }

      if (kind !== "dispatch") {
        // Never allow an unused gesture token or stale frame to survive across non-dispatch frames.
        clearPendingToken();
        const env = result.frame?.envelope;
        const isNewSurfaceIncarnation =
          info?.surface !== undefined &&
          info.surface !== null &&
          currentIncarnation !== undefined &&
          currentIncarnation !== null &&
          info.surface !== currentIncarnation &&
          isSourceLifecycleKind;

        if (isNewSurfaceIncarnation && env) {
          const authRev =
            info?.sourceRevision !== undefined && info.sourceRevision !== null ? info.sourceRevision : env.sourceRevision;
          this.bindSource({
            sourceRevision: authRev,
            runtimeEpoch: env.runtimeEpoch,
            frameRevision: env.frameRevision,
            finished: result.status === "ready",
            surface: info?.surface,
          });
        } else {
          if (info?.surface !== undefined && info.surface !== null && currentIncarnation === undefined) {
            currentIncarnation = info.surface;
          }
          if (env) {
            const authRev =
              info?.sourceRevision !== undefined && info.sourceRevision !== null ? info.sourceRevision : env.sourceRevision;
            retireSupersededQueuedInitForSource(authRev);
            latestSourceRevision = authRev;
            committedFrame = {
              sourceRevision: authRev,
              runtimeEpoch: env.runtimeEpoch,
              frameRevision: env.frameRevision,
            };
          }
          if (result.status === "ready" && latestSourceRevision !== null) {
            session.markSourceFinished(latestSourceRevision);
          } else if (result.status === "preview" && latestSourceRevision !== null) {
            withdrawNeverExternalWorkForSourceRetire(true, "Surface returned to unfinished streaming preview");
          }
          if (env && committedFrame !== null) {
            session.advanceFrame(committedFrame);
          }
          drainDiagnostics();
          settleWaitingActionIfResolved();
        }
        // Explicitly refuse any action effect emitted outside `dispatch` (e.g. from `tick` timers).
        for (const effect of result.effects) {
          if (effect.type === "emitAction") {
            const seq = ++dispatchSeq;
            plannedActions.set(effect.requestId, {
              kind: "denied",
              diagnostic: {
                code: "USER_ACTIVATION_REQUIRED",
                phase: "action",
                origin: "host",
                message: `Action "${effect.action}" cannot be emitted from "${kind}" without a direct user dispatch`,
                surfaceId: identity.surfaceId,
              },
              dispatchSeq: seq,
            });
          }
        }
        return;
      }

      // `kind === "dispatch"`:
      // 1. Capture and immediately clear `pendingToken` so it applies ONLY to this dispatch's effects
      //    and can NEVER leak to a second click, timer tick, or receipt replay.
      // 2. Plan all `[proposeState, emitAction]` effects against the pre-dispatch `committedFrame`
      //    (the exact frame shown when the user activated the control) BEFORE advancing to `result.frame`
      //    or executing synchronous `reply(...)` re-entries.
      const seq = ++dispatchSeq;
      const dispatchToken = pendingToken;
      clearPendingToken();

      const proposeEffects = result.effects.filter(
        (e): e is Extract<BridgeStateEffect, { type: "proposeState" }> => e.type === "proposeState",
      );
      const actionEffects = result.effects.filter((e): e is BridgeActionEffect => e.type === "emitAction");

      if (committedFrame === null) {
        const unreadyDiag: SurfaceDiagnostic = {
          code: "PREVIEW_NOT_FINISHED",
          phase: "state",
          origin: "host",
          message: "Surface has no committed source frame; external writes and actions are disabled",
          surfaceId: identity.surfaceId,
        };
        for (const pe of proposeEffects) {
          plannedStates.set(pe.operationId, { kind: "denied", diagnostic: unreadyDiag, dispatchSeq: seq });
        }
        for (const ae of actionEffects) {
          plannedActions.set(ae.requestId, {
            kind: "denied",
            diagnostic: { ...unreadyDiag, phase: "action" },
            dispatchSeq: seq,
          });
        }
        return;
      }

      const gestureMeta: SurfaceHostGestureMeta = {
        sessionInstanceId: session.sessionInstanceId,
        sourceRevision: committedFrame.sourceRevision,
        runtimeEpoch: committedFrame.runtimeEpoch,
        frameRevision: committedFrame.frameRevision,
        dispatchSeq: seq,
      };

      const useAtomicSave =
        typeof transport.sendAction === "function" &&
        transport.atomicSaveWithAction !== false &&
        proposeEffects.length > 0 &&
        actionEffects.length === 1 &&
        session.inFlightStatus === "idle" &&
        inFlightAction === null;

      let batchStateFailure: SurfaceDiagnostic | null = null;
      const deferredAtomicOpIds: string[] = [];
      const plannedDraftOpsById = new Map<string, readonly StateOperation[]>();

      for (const pe of proposeEffects) {
        const ops: readonly StateOperation[] = pe.operations.map((op) => ({
          op: "set",
          key: op.key,
          value: op.value,
        }));
        plannedDraftOpsById.set(pe.operationId, ops);
        if (batchStateFailure !== null) {
          plannedStates.set(pe.operationId, {
            kind: "denied",
            diagnostic: batchStateFailure,
            dispatchSeq: seq,
          });
          continue;
        }
        const res = session.proposeOperations(ops, {
          operationId: pe.operationId,
          sourceRevision: pe.sourceRevision,
          expectedRevision: pe.baseRevision,
          deferOutbound: useAtomicSave,
        });
        if (!res.ok) {
          batchStateFailure = res.diagnostic;
          plannedStates.set(pe.operationId, {
            kind: "denied",
            diagnostic: res.diagnostic,
            dispatchSeq: seq,
          });
        } else if (useAtomicSave) {
          deferredAtomicOpIds.push(pe.operationId);
          plannedStates.set(pe.operationId, {
            kind: "queued",
            draftOperations: ops,
            dispatchSeq: seq,
          });
        } else if (res.status === "outbound" && res.outboundProposal) {
          plannedStates.set(pe.operationId, {
            kind: "outbound",
            proposal: res.outboundProposal,
            draftOperations: ops,
            dispatchSeq: seq,
          });
        } else {
          plannedStates.set(pe.operationId, {
            kind: "queued",
            draftOperations: ops,
            dispatchSeq: seq,
          });
        }
      }

      for (const ae of actionEffects) {
        if (batchStateFailure !== null) {
          if (deferredAtomicOpIds.length > 0) {
            const promoted = session.flushQueuedProposal();
            if (promoted) {
              plannedStates.set(promoted.operationId, {
                kind: "outbound",
                proposal: promoted,
                draftOperations: plannedDraftOpsById.get(promoted.operationId) ?? promoted.operations,
                dispatchSeq: seq,
              });
            }
            deferredAtomicOpIds.length = 0;
          }
          plannedActions.set(ae.requestId, {
            kind: "aborted_by_state",
            code: batchStateFailure.code,
            message: batchStateFailure.message,
            dispatchSeq: seq,
          });
          continue;
        }

        const actRes = session.enqueueActionWithGesture({
          action: ae.action,
          payload: ae.payload,
          requestId: ae.requestId,
          activationToken: dispatchToken,
          nowMs: now(),
        });

        if (!actRes.ok) {
          // Action failed pre-flight (e.g. missing/stale gesture or invalid payload): flush any
          // valid `deferOutbound` state proposals as ordinary state writes so they are not stranded!
          if (deferredAtomicOpIds.length > 0) {
            const promoted = session.flushQueuedProposal();
            if (promoted) {
              plannedStates.set(promoted.operationId, {
                kind: "outbound",
                proposal: promoted,
                draftOperations: plannedDraftOpsById.get(promoted.operationId) ?? promoted.operations,
                dispatchSeq: seq,
              });
            }
            deferredAtomicOpIds.length = 0;
          }
          plannedActions.set(ae.requestId, {
            kind: "denied",
            diagnostic: actRes.diagnostic,
            dispatchSeq: seq,
          });
        } else if (actRes.status === "ready") {
          const saveOpId = actRes.request.saveOperations?.operationId;
          const coalescedIds = saveOpId ? [...deferredAtomicOpIds] : [];
          deferredAtomicOpIds.length = 0;
          if (saveOpId) {
            for (const opId of coalescedIds) {
              plannedStates.set(opId, {
                kind: "coalesced_into_action",
                actionRequestId: ae.requestId,
                saveOperationId: saveOpId,
                draftOperations: plannedDraftOpsById.get(opId) ?? actRes.request.saveOperations!.operations,
                dispatchSeq: seq,
              });
            }
          }
          plannedActions.set(ae.requestId, {
            kind: "ready",
            request: actRes.request,
            gesture: gestureMeta,
            coalescedGuestOpIds: coalescedIds,
            dispatchSeq: seq,
          });
        } else {
          plannedActions.set(ae.requestId, {
            kind: "waiting",
            waitingOnOperationId: actRes.waitingOnOperationId,
            gesture: gestureMeta,
            dispatchSeq: seq,
          });
        }
      }

      // Advance session frame AFTER binding this dispatch's effects!
      const env = result.frame?.envelope;
      if (env) {
        retireSupersededQueuedInitForSource(env.sourceRevision);
        latestSourceRevision = env.sourceRevision;
        committedFrame = {
          sourceRevision: env.sourceRevision,
          runtimeEpoch: env.runtimeEpoch,
          frameRevision: env.frameRevision,
        };
      }
      if (result.status === "ready" && latestSourceRevision !== null) {
        session.markSourceFinished(latestSourceRevision);
      } else if (result.status === "preview" && latestSourceRevision !== null) {
        withdrawNeverExternalWorkForSourceRetire(true, "Surface returned to unfinished streaming preview");
      }
      if (env && committedFrame !== null) {
        session.advanceFrame(committedFrame);
      }
      drainDiagnostics();
      settleWaitingActionIfResolved();
    },

    bindSource(params) {
      if (disposed) return false;
      if (params.surface !== undefined && params.surface !== null && isRetiredIncarnation(params.surface)) {
        emitLog("warn", "SOURCE_UNBOUND: Refused bindSource for retired Surface incarnation", "SOURCE_UNBOUND");
        return false;
      }
      clearPendingToken();
      if (
        currentIncarnation !== undefined &&
        currentIncarnation !== null &&
        params.surface !== undefined &&
        params.surface !== currentIncarnation
      ) {
        retireIncarnation(currentIncarnation);
      }
      if (params.surface !== undefined) {
        currentIncarnation = params.surface;
      }
      const runtimeEpoch = params.runtimeEpoch ?? 1;
      const frameRevision = params.frameRevision ?? 0;
      retireSupersededQueuedInitForSource(params.sourceRevision);
      session.bindSource({
        sourceRevision: params.sourceRevision,
        runtimeEpoch,
        frameRevision,
        finished: params.finished,
      });
      drainDiagnostics();
      settleWaitingActionIfResolved();
      latestSourceRevision = params.sourceRevision;
      committedFrame = params.finished
        ? {
            sourceRevision: params.sourceRevision,
            runtimeEpoch,
            frameRevision,
          }
        : null;
      return true;
    },

    unbindSource(reason) {
      if (disposed) return;
      clearPendingToken();
      if (currentIncarnation !== undefined && currentIncarnation !== null) {
        retireIncarnation(currentIncarnation);
        currentIncarnation = null;
      }
      latestSourceRevision = null;
      committedFrame = null;
      withdrawNeverExternalWorkForSourceRetire(false, reason);
    },

    notifyTrustedGesture(params) {
      if (disposed || !session.sessionInstanceId || committedFrame === null || session.isSourceUnbound) return null;
      clearPendingToken();
      const minted = session.mintActivationToken({
        allowedAction: params?.allowedAction,
        nowMs: now(),
      });
      pendingToken = minted;
      pendingTokenClearTimer = scheduler.setTimer(() => {
        pendingTokenClearTimer = null;
        if (pendingToken === minted) {
          pendingToken = null;
        }
      }, 0);
      return minted;
    },

    retryUncertainWrite(operationId, onResult, retryOptions) {
      return retryUncertainWriteInternal(operationId, onResult, retryOptions).ok;
    },

    retryUncertainWriteWithStatus(operationId, onResult, retryOptions) {
      return retryUncertainWriteInternal(operationId, onResult, retryOptions);
    },

    retryUncertainAction(requestId, onResult, retryOptions) {
      return this.retryUncertainActionWithStatus(requestId, onResult, retryOptions).ok;
    },

    retryUncertainActionWithStatus(requestId, onResult, retryOptions) {
      if (disposed) {
        return {
          ok: false,
          code: "STALE_RECEIPT",
          message: "Host bridge is disposed",
        };
      }
      const targetId = requestId ?? inFlightAction?.requestId;
      // R6-5: Never mutate `session` when the bridge holds no matching in-flight action track;
      // when it does, `retryActionTrack` consults `session.retryUncertainAction` as the single eligibility source.
      if (!inFlightAction || !targetId || inFlightAction.requestId !== targetId) {
        return {
          ok: false,
          code: "STALE_RECEIPT",
          message: `Action "${targetId ?? ""}" is not awaiting uncertain recovery`,
        };
      }
      return retryActionTrack(inFlightAction, onResult, retryOptions);
    },

    rearmUncertainRecovery() {
      if (disposed) {
        return {
          ok: false,
          code: "FORBIDDEN",
          message: "Host bridge is disposed",
        };
      }
      const res = session.rearmUncertainRecovery(now());
      drainDiagnostics();
      if (
        res.ok &&
        res.operationId === null &&
        queuedInitTrack !== null &&
        session.stagedCreateIfAbsent?.operationId === queuedInitTrack.primaryOperationId
      ) {
        return {
          ok: true,
          operationId: queuedInitTrack.primaryOperationId,
          requestId: res.requestId,
        };
      }
      return res;
    },

    suspendExternalCapabilities(reasonOrOptions) {
      if (disposed) return;
      clearPendingToken();
      const opts = typeof reasonOrOptions === "object" && reasonOrOptions !== null ? reasonOrOptions : undefined;
      const suspendMsg =
        typeof reasonOrOptions === "string"
          ? reasonOrOptions
          : opts?.reason ?? "Surface external permissions revoked (401/403)";
      const frozenCause: SuspensionCause =
        opts && isSuspensionCause(opts.cause) ? opts.cause : "unknown";

      const forbiddenStateDiag: SurfaceDiagnostic = {
        code: "FORBIDDEN",
        phase: "state",
        origin: "host",
        message: suspendMsg,
        surfaceId: identity.surfaceId,
        suspensionCause: frozenCause,
      };
      const forbiddenActionDiag: SurfaceDiagnostic = {
        ...forbiddenStateDiag,
        phase: "action",
      };

      // Phase 1 (R6-1 & R8-2): Establish live suspension fence & complete ALL internal map/plan transitions
      // BEFORE invoking ANY external callback (`reply`, `onInteractionOutcome`, `onDiagnostic`, `onLog`),
      // so synchronous re-entry inside a callback can NEVER cross into `transport`, and callback exceptions
      // can NEVER prevent the suspension fence from taking effect!
      const activeOutbound = session.currentOutboundProposal();
      const activeStateTrack = activeOutbound ? inFlightStates.get(activeOutbound.operationId) : undefined;
      const inFlightHanded = activeOutbound
        ? Boolean(
            (activeStateTrack && activeStateTrack.handedToTransport) ||
              session.isCurrentOutboundHandedToTransport ||
              (inFlightAction &&
                inFlightAction.handedToTransport &&
                inFlightAction.frozenRequest.saveOperations?.operationId === activeOutbound.operationId),
          )
        : true;
      const hasPlannedNeverExternalAction = Array.from(plannedActions.values()).some((p) => p.kind === "ready");
      const actionHanded =
        !hasPlannedNeverExternalAction && (inFlightAction === null || inFlightAction.handedToTransport);

      for (const [opId, plan] of Array.from(plannedStates.entries())) {
        if (plan.kind === "outbound" || plan.kind === "coalesced_into_action") {
          plannedStates.set(opId, {
            kind: "denied",
            diagnostic: forbiddenStateDiag,
            dispatchSeq: plan.dispatchSeq,
            local: true,
          });
        }
      }

      for (const [reqId, plan] of Array.from(plannedActions.entries())) {
        if (plan.kind === "ready") {
          plannedActions.set(reqId, {
            kind: "denied",
            diagnostic: forbiddenActionDiag,
            dispatchSeq: plan.dispatchSeq,
            local: true,
          });
        } else if (plan.kind === "waiting") {
          plannedActions.set(reqId, {
            kind: "not_sent",
            code: "FORBIDDEN",
            dispatchSeq: plan.dispatchSeq,
            local: true,
            suspensionCause: frozenCause,
          });
        }
      }

      const deferredInitDenials: InitReplyWaiter[] = [];
      const deferredStateDenials: Array<{
        readonly operationId: string;
        readonly dispatchSeq: number;
        readonly reply: (receipt: BridgeStateReceipt) => void;
      }> = [];

      for (const [opId, track] of Array.from(inFlightStates.entries())) {
        if (!track.handedToTransport) {
          clearUncertainTimer(track);
          inFlightStates.delete(opId);
          if (track.isInit) {
            deferredInitDenials.push(...track.initWaiters);
          } else {
            deferredStateDenials.push({
              operationId: opId,
              dispatchSeq: track.dispatchSeq,
              reply: track.reply,
            });
          }
        }
      }
      const willRetainQueuedInit =
        queuedInitTrack !== null &&
        session.currentStateRevision === 0 &&
        !session.isSourceUnbound &&
        queuedInitTrack.sourceRevision === latestSourceRevision &&
        (inFlightStates.size > 0 ||
          (inFlightAction !== null && inFlightAction.handedToTransport) ||
          session.stagedCreateIfAbsent?.operationId === queuedInitTrack.primaryOperationId ||
          activeOutbound?.operationId === queuedInitTrack.primaryOperationId);
      if (queuedInitTrack && session.currentStateRevision > 0) {
        settleQueuedInitSnapshotIfConfirmed();
      } else if (queuedInitTrack && !willRetainQueuedInit) {
        const unhandedQueuedInit = queuedInitTrack;
        queuedInitTrack = null;
        session.clearStagedCreateIfAbsentIfMatches(unhandedQueuedInit.primaryOperationId);
        deferredInitDenials.push(...unhandedQueuedInit.waiters);
      }

      let deferredCancelledAction: InFlightActionTrack | null = null;
      if (inFlightAction && !inFlightAction.handedToTransport) {
        const cancelledAction = inFlightAction;
        inFlightAction = null;
        deferredCancelledAction = cancelledAction;
        clearUncertainTimer(cancelledAction);
        for (const opId of cancelledAction.coalescedGuestOpIds) {
          coalescedGuestOpToActionTrack.delete(opId);
        }
        for (const [opId, st] of cancelledAction.guestStateReplies.entries()) {
          deferredStateDenials.push({
            operationId: opId,
            dispatchSeq: st.dispatchSeq,
            reply: st.reply,
          });
        }
        cancelledAction.guestStateReplies.clear();
      }

      for (const [opId, st] of Array.from(coalescedStateReplies.entries())) {
        coalescedStateReplies.delete(opId);
        deferredStateDenials.push({
          operationId: opId,
          dispatchSeq: st.dispatchSeq,
          reply: st.reply,
        });
      }

      session.suspendExternalCapabilities({
        reason: suspendMsg,
        cause: frozenCause,
        inFlightHandedToTransport: inFlightHanded,
        actionHandedToTransport: actionHanded,
      });
      if (
        queuedInitTrack &&
        inFlightStates.size === 0 &&
        (inFlightAction === null || !inFlightAction.handedToTransport) &&
        session.stagedCreateIfAbsent?.operationId !== queuedInitTrack.primaryOperationId
      ) {
        const orphanedQueuedInit = queuedInitTrack;
        queuedInitTrack = null;
        deferredInitDenials.push(...orphanedQueuedInit.waiters);
      }

      // Phase 2 (R6-1): Deliver external notifications now that `session.isExternalCapabilitiesSuspended === true`
      // and all prepared plans have been transitioned!
      drainDiagnostics();
      for (const waiter of deferredInitDenials) {
        invokeReplySafely(waiter.reply, {
          ...where,
          type: "denied",
          operationId: waiter.operationId,
          code: waiter.externalDeniedCode ?? "FORBIDDEN",
          ...(waiter.handedToTransport ? {} : { local: true }),
        });
      }
      for (const st of deferredStateDenials) {
        emitOutcome({
          dispatchSeq: st.dispatchSeq,
          kind: "write",
          operationId: st.operationId,
          result: "denied",
          code: "FORBIDDEN",
          local: true,
          suspensionCause: frozenCause,
        });
        invokeReplySafely(st.reply, {
          ...where,
          type: "denied",
          operationId: st.operationId,
          code: "FORBIDDEN",
          local: true,
        });
      }
      if (deferredCancelledAction) {
        emitOutcome({
          dispatchSeq: deferredCancelledAction.dispatchSeq,
          kind: "action",
          requestId: deferredCancelledAction.requestId,
          result: "denied",
          code: "FORBIDDEN",
          local: true,
          suspensionCause: frozenCause,
        });
        invokeReplySafely(deferredCancelledAction.initialReply, {
          ...where,
          requestId: deferredCancelledAction.requestId,
          status: "denied: FORBIDDEN",
        });
      }
      settleWaitingActionIfResolved();
    },

    resumeExternalCapabilities() {
      if (disposed) return;
      session.resumeExternalCapabilities();
      drainDiagnostics();
      promoteNextQueuedWriteIfOutbound();
      settleWaitingActionIfResolved();
    },

    applyPush,

    dispose() {
      if (disposed) return;
      disposed = true;
      clearPendingToken();
      unsubscribeCoordinator();
      unsubscribeTransportPush?.();
      for (const track of inFlightStates.values()) {
        clearUncertainTimer(track);
      }
      inFlightStates.clear();
      if (inFlightAction) {
        clearUncertainTimer(inFlightAction);
        inFlightAction = null;
      }
      coalescedGuestOpToActionTrack.clear();
      plannedStates.clear();
      plannedActions.clear();
      coalescedStateReplies.clear();
      queuedStateReplies.clear();
      queuedInitTrack = null;
      waitingAction = null;
      stateListeners.clear();
    },
  };
}

// ---- Thin Outer DOM Trusted-Activation Helper (structural target, zero DOM lib dependency) ----

export interface DomActivationEventLike {
  readonly isTrusted?: boolean;
  readonly type?: string;
  readonly button?: number;
  readonly key?: string;
}

export interface DomActivationElementLike {
  addEventListener(type: string, listener: (event: DomActivationEventLike) => void, useCapture?: boolean): void;
  removeEventListener(type: string, listener: (event: DomActivationEventLike) => void, useCapture?: boolean): void;
}

const DOM_ACTIVATION_EVENTS = ["pointerdown", "pointerup", "click", "keydown", "input", "change"] as const;

/**
 * Attaches capture-phase listeners that mint a short-lived `UserActivationToken` ONLY when
 * `event.isTrusted === true` (ignoring synthetic `.click()` / `dispatchEvent`), automatically
 * expiring at the end of the current event turn or upon the first `dispatch` consumption.
 */
export function attachDomActivation(
  bridge: Pick<SurfaceHostBridge, "notifyTrustedGesture">,
  element: DomActivationElementLike | null | undefined,
): () => void {
  if (!element) return () => {};
  const onEvent = (event: DomActivationEventLike): void => {
    if (event.isTrusted !== true) return;
    if ((event.type === "pointerdown" || event.type === "pointerup") && event.button !== undefined && event.button !== 0) {
      return;
    }
    if (
      event.type === "keydown" &&
      event.key !== undefined &&
      event.key !== "Enter" &&
      event.key !== " " &&
      event.key !== "Spacebar"
    ) {
      return;
    }
    bridge.notifyTrustedGesture();
  };
  for (const name of DOM_ACTIVATION_EVENTS) {
    element.addEventListener(name, onEvent, true);
  }
  return () => {
    for (const name of DOM_ACTIVATION_EVENTS) {
      element.removeEventListener(name, onEvent, true);
    }
  };
}
