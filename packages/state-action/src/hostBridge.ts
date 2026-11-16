import { ClientStateSession } from "./coordinator";
import type { ClientStateSessionOptions, CryptoIdSource } from "./coordinator";
import type {
  EmitActionInput,
  EmitActionOutcome,
  JsonObject,
  JsonValue,
  ProposeStateInput,
  ProposeStateOutcome,
  StateCommitCause,
  StateCoordinator,
  StateOperation,
  StateWriteOrigin,
  SurfaceDiagnostic,
  SurfaceIdentity,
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
    }
  | {
      readonly type: "uncertain";
      readonly operationId: string;
      readonly reason?: string;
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
}

export interface SurfaceHostPush {
  readonly identity: SurfaceIdentity;
  readonly revision: number;
  readonly state: JsonObject;
  readonly origin?: StateWriteOrigin | null;
  readonly cause?: StateCommitCause | null;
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

export type BridgeInteractionOutcomeEvent =
  | {
      readonly dispatchSeq: number;
      readonly kind: "write";
      readonly operationId: string;
      readonly result: "saved" | "unsupported" | "conflict" | "denied" | "uncertain";
      readonly code?: string;
    }
  | {
      readonly dispatchSeq: number;
      readonly kind: "action";
      readonly requestId: string;
      readonly result: "sent" | "not-sent" | "conflict" | "denied";
      readonly code?: string;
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

export interface SurfaceHostBridge {
  readonly session: ClientStateSession;
  readonly coordinator: StateCoordinator;
  readonly adapters: SurfaceHostAdapters;
  onResult(result: BridgeFrameResultLike, kind: string): void;
  notifyTrustedGesture(params?: { allowedAction?: string }): UserActivationToken | null;
  applyPush(push: SurfaceHostPush): BridgeStateReceipt | null;
  dispose(): void;
}

type PlannedStateEntry =
  | { readonly kind: "denied"; readonly diagnostic: SurfaceDiagnostic; readonly dispatchSeq: number }
  | { readonly kind: "outbound"; readonly proposal: ProposeStateInput; readonly dispatchSeq: number }
  | { readonly kind: "queued"; readonly dispatchSeq: number }
  | {
      readonly kind: "coalesced_into_action";
      readonly actionRequestId: string;
      readonly saveOperationId: string;
      readonly dispatchSeq: number;
    };

type PlannedActionEntry =
  | { readonly kind: "aborted_by_state"; readonly code: string; readonly message: string; readonly dispatchSeq: number }
  | { readonly kind: "denied"; readonly diagnostic: SurfaceDiagnostic; readonly dispatchSeq: number }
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

interface InFlightStateTrack {
  readonly operationId: string;
  readonly isInit: boolean;
  readonly dispatchSeq: number;
  reply: (receipt: BridgeStateReceipt) => void;
  timerId: unknown | null;
  sendGeneration: number;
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
  const now = options.now ?? (() => Date.now());
  const scheduler = options.scheduler ?? defaultScheduler();
  const actorId = typeof options.actorId === "string" && options.actorId.length > 0 ? options.actorId : undefined;
  const where = {
    surfaceId: identity.surfaceId,
    surfaceGeneration: identity.surfaceGeneration,
  } as const;

  let disposed = false;
  let dispatchSeq = 0;
  let latestSourceRevision = 1;
  let committedFrame = { sourceRevision: 1, runtimeEpoch: 1, frameRevision: 0 };
  let pendingToken: UserActivationToken | null = null;
  let pendingTokenClearTimer: unknown | null = null;

  const stateListeners = new Set<(receipt: BridgeStateReceipt) => void>();
  const plannedStates = new Map<string, PlannedStateEntry>();
  const plannedActions = new Map<string, PlannedActionEntry>();
  const coalescedStateReplies = new Map<
    string,
    { reply: (receipt: BridgeStateReceipt) => void; dispatchSeq: number }
  >();
  const queuedStateReplies = new Map<
    string,
    { reply: (receipt: BridgeStateReceipt) => void; dispatchSeq: number }
  >();
  const inFlightStates = new Map<string, InFlightStateTrack>();
  const sentLocalOperationIds = new Set<string>();
  let waitingAction: WaitingActionTrack | null = null;

  const rememberSentOperationId = (opId: string): void => {
    if (sentLocalOperationIds.size >= 256 && !sentLocalOperationIds.has(opId)) {
      const oldest = sentLocalOperationIds.keys().next().value;
      if (oldest !== undefined) sentLocalOperationIds.delete(oldest);
    }
    sentLocalOperationIds.add(opId);
  };

  const emitLog = (level: BridgeLogEntry["level"], message: string, code?: string): void => {
    options.onLog?.({ at: now(), level, ...(code ? { code } : {}), message });
  };

  const emitOutcome = (event: BridgeInteractionOutcomeEvent): void => {
    options.onInteractionOutcome?.(event);
  };

  const session = new ClientStateSession({
    ...options.sessionOptions,
    identity,
    actorId,
    sessionInstanceId: options.sessionInstanceId,
    cryptoSource: options.cryptoSource,
    revisionFence: options.revisionFence,
  });

  if (options.initialSnapshot && options.initialSnapshot.revision > 0) {
    session.applyAuthoritativePush(options.initialSnapshot.revision, options.initialSnapshot.state, identity);
  }

  const drainDiagnostics = (): void => {
    for (const diagnostic of session.drainDiagnostics()) {
      options.onDiagnostic?.(diagnostic);
      emitLog(
        diagnostic.code === "WRITE_UNCERTAIN" ? "warn" : "error",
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

  const clearUncertainTimer = (track: InFlightStateTrack): void => {
    if (track.timerId !== null) {
      scheduler.clearTimer(track.timerId);
      track.timerId = null;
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
      const reason = `No response within ${ms}ms`;
      const frozen = session.markInFlightUncertain(reason, now());
      drainDiagnostics();
      if (!frozen) return;
      if (!track.isInit) {
        emitOutcome({
          dispatchSeq: track.dispatchSeq,
          kind: "write",
          operationId: track.operationId,
          result: "uncertain",
          code: "STATE_UNCERTAIN",
        });
      }
      track.reply({
        ...where,
        type: "uncertain",
        operationId: track.operationId,
        reason,
      });
    }, ms);
  };

  const settleWaitingActionIfResolved = (): void => {
    if (!waitingAction || disposed) return;
    const readyReq = session.takeReadyAction();
    if (readyReq && readyReq.requestId === waitingAction.requestId) {
      const current = waitingAction;
      waitingAction = null;
      void transmitAction(readyReq, current.gesture, current.reply, [], current.dispatchSeq);
      return;
    }
    const status = session.getActionStatus(waitingAction.requestId);
    if (status && status.status === "not_sent") {
      const current = waitingAction;
      waitingAction = null;
      emitLog("warn", `action ${status.action} not sent: WRITE_NOT_SAVED`, "WRITE_NOT_SAVED");
      emitOutcome({
        dispatchSeq: current.dispatchSeq,
        kind: "action",
        requestId: current.requestId,
        result: "not-sent",
        code: "WRITE_NOT_SAVED",
      });
      current.reply({
        ...where,
        requestId: current.requestId,
        status: "not sent: WRITE_NOT_SAVED",
      });
    }
  };

  const promoteNextQueuedWriteIfOutbound = (): void => {
    if (disposed) return;
    const outbound = session.currentOutboundProposal();
    if (!outbound || inFlightStates.has(outbound.operationId)) return;
    const queued = queuedStateReplies.get(outbound.operationId);
    if (!queued) return;
    queuedStateReplies.delete(outbound.operationId);
    startOutboundWrite(outbound, queued.reply, false, queued.dispatchSeq);
  };

  const handleStateOutcome = (operationId: string, outcome: ProposeStateOutcome): void => {
    if (disposed) return;
    const track = inFlightStates.get(operationId);
    if (track) {
      clearUncertainTimer(track);
      inFlightStates.delete(operationId);
    }

    const withIdentity: ProposeStateOutcome = outcome.identity ? outcome : { ...outcome, identity };
    session.applyServerOutcome(withIdentity);
    drainDiagnostics();

    if (track) {
      if (track.isInit) {
        if (withIdentity.kind === "accepted" || withIdentity.kind === "conflict") {
          track.reply({
            ...where,
            type: "snapshot",
            operationId: withIdentity.operationId,
            revision: withIdentity.revision,
            state: asReceiptState(withIdentity.state),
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
        track.reply({
          ...where,
          type: "accepted",
          operationId: withIdentity.operationId,
          revision: withIdentity.revision,
          state: asReceiptState(withIdentity.state),
        });
      } else if (withIdentity.kind === "conflict") {
        emitLog("warn", `conflict ${withIdentity.operationId} -> revision ${withIdentity.revision}`, "STATE_CONFLICT");
        emitOutcome({
          dispatchSeq: track.dispatchSeq,
          kind: "write",
          operationId: withIdentity.operationId,
          result: "conflict",
          code: "STATE_CONFLICT",
        });
        track.reply({
          ...where,
          type: "conflict",
          operationId: withIdentity.operationId,
          revision: withIdentity.revision,
          state: asReceiptState(withIdentity.state),
        });
      } else {
        emitLog("error", `denied ${withIdentity.operationId}: ${withIdentity.code}`, withIdentity.code);
        emitOutcome({
          dispatchSeq: track.dispatchSeq,
          kind: "write",
          operationId: withIdentity.operationId,
          result: withIdentity.code === "UNSUPPORTED_CAPABILITY" ? "unsupported" : "denied",
          code: withIdentity.code,
        });
        track.reply({
          ...where,
          type: "denied",
          operationId: withIdentity.operationId,
          code: withIdentity.code,
        });
      }
    }

    promoteNextQueuedWriteIfOutbound();
    settleWaitingActionIfResolved();
  };

  const transmitWriteAttempt = async (proposal: ProposeStateInput, track: InFlightStateTrack, expectedGen: number): Promise<void> => {
    rememberSentOperationId(proposal.operationId);
    armUncertainTimer(track);
    try {
      const outcome = await transport.sendStateProposal(proposal);
      if (disposed || track.sendGeneration !== expectedGen || !inFlightStates.has(proposal.operationId)) return;
      handleStateOutcome(proposal.operationId, outcome);
    } catch (err) {
      if (disposed || track.sendGeneration !== expectedGen || !inFlightStates.has(proposal.operationId)) return;
      clearUncertainTimer(track);
      const reason = err instanceof Error ? err.message : "Transport request failed";
      const frozen = session.markInFlightUncertain(reason, now());
      drainDiagnostics();
      if (!frozen) return;
      if (!track.isInit) {
        emitOutcome({
          dispatchSeq: track.dispatchSeq,
          kind: "write",
          operationId: track.operationId,
          result: "uncertain",
          code: "STATE_UNCERTAIN",
        });
      }
      track.reply({
        ...where,
        type: "uncertain",
        operationId: track.operationId,
        reason,
      });
    }
  };

  const startOutboundWrite = (
    proposal: ProposeStateInput,
    reply: (receipt: BridgeStateReceipt) => void,
    isInit: boolean,
    seq: number,
  ): void => {
    const track: InFlightStateTrack = {
      operationId: proposal.operationId,
      isInit,
      dispatchSeq: seq,
      reply,
      timerId: null,
      sendGeneration: 1,
    };
    inFlightStates.set(proposal.operationId, track);
    void transmitWriteAttempt(proposal, track, track.sendGeneration);
  };

  const transmitAction = async (
    request: EmitActionInput,
    gesture: SurfaceHostGestureMeta,
    reply: (receipt: BridgeResultReceipt) => void,
    coalescedGuestOpIds: readonly string[],
    seq: number,
  ): Promise<void> => {
    if (!transport.sendAction) {
      for (const opId of coalescedGuestOpIds) {
        const st = coalescedStateReplies.get(opId);
        coalescedStateReplies.delete(opId);
        st?.reply({ ...where, type: "denied", operationId: opId, code: "UNSUPPORTED_CAPABILITY" });
      }
      reply({ ...where, requestId: request.requestId, status: "denied: UNSUPPORTED_CAPABILITY" });
      return;
    }

    const saveOpId = request.saveOperations?.operationId;
    if (saveOpId) rememberSentOperationId(saveOpId);

    let outcome: EmitActionOutcome;
    try {
      outcome = await transport.sendAction(request, gesture);
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : "Action transport failed";
      if (saveOpId) {
        session.markInFlightUncertain(msg, now());
        session.markSubmittedActionTransportFailed(request.requestId, msg, "STATE_UNCERTAIN");
        drainDiagnostics();
        for (const opId of coalescedGuestOpIds) {
          const st = coalescedStateReplies.get(opId);
          coalescedStateReplies.delete(opId);
          if (st) {
            emitOutcome({
              dispatchSeq: st.dispatchSeq,
              kind: "write",
              operationId: opId,
              result: "uncertain",
              code: "STATE_UNCERTAIN",
            });
            st.reply({
              ...where,
              type: "uncertain",
              operationId: opId,
              reason: msg,
            });
          }
        }
        emitLog("warn", `action ${request.action} transport uncertain: ${msg}`, "STATE_UNCERTAIN");
        emitOutcome({
          dispatchSeq: seq,
          kind: "action",
          requestId: request.requestId,
          result: "not-sent",
          code: "STATE_UNCERTAIN",
        });
        reply({
          ...where,
          requestId: request.requestId,
          status: "not sent: STATE_UNCERTAIN",
        });
        return;
      }
      session.markSubmittedActionTransportFailed(request.requestId, msg, "TRANSPORT_ERROR");
      drainDiagnostics();
      emitLog("error", `action ${request.action} transport failed: ${msg}`, "TRANSPORT_ERROR");
      emitOutcome({
        dispatchSeq: seq,
        kind: "action",
        requestId: request.requestId,
        result: "not-sent",
        code: "TRANSPORT_ERROR",
      });
      reply({
        ...where,
        requestId: request.requestId,
        status: "not sent: TRANSPORT_ERROR",
      });
      return;
    }
    if (disposed) return;

    const withIdentity: EmitActionOutcome = outcome.identity ? outcome : { ...outcome, identity };
    session.applyActionOutcome(withIdentity, saveOpId);
    drainDiagnostics();

    if (withIdentity.kind === "receipt") {
      const stateRev = withIdentity.stateRevision ?? withIdentity.committedStateRevision;
      for (const opId of coalescedGuestOpIds) {
        const st = coalescedStateReplies.get(opId);
        coalescedStateReplies.delete(opId);
        if (st) {
          emitOutcome({ dispatchSeq: st.dispatchSeq, kind: "write", operationId: opId, result: "saved" });
          st.reply({
            ...where,
            type: "accepted",
            operationId: opId,
            revision: stateRev,
            state: asReceiptState(withIdentity.state),
          });
        }
      }
      emitLog(
        "info",
        `action ${request.action} ${withIdentity.actionId}: ${withIdentity.status} on revision ${withIdentity.committedStateRevision}`,
      );
      emitOutcome({ dispatchSeq: seq, kind: "action", requestId: request.requestId, result: "sent" });
      reply({
        ...where,
        requestId: request.requestId,
        status: withIdentity.status === "queued" ? "queued for the agent" : "duplicate (already queued)",
        committedStateRevision: withIdentity.committedStateRevision,
        state: asReceiptState(withIdentity.state),
      });
    } else if (withIdentity.kind === "conflict") {
      for (const opId of coalescedGuestOpIds) {
        const st = coalescedStateReplies.get(opId);
        coalescedStateReplies.delete(opId);
        if (st) {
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
      }
      emitLog(
        "warn",
        `action ${request.action} conflict at revision ${withIdentity.currentStateRevision} (expected ${request.expectedStateRevision})`,
        "STATE_CONFLICT",
      );
      emitOutcome({
        dispatchSeq: seq,
        kind: "action",
        requestId: request.requestId,
        result: "conflict",
        code: "STATE_CONFLICT",
      });
      reply({
        ...where,
        requestId: request.requestId,
        status: "conflict: the state changed first; not sent",
        committedStateRevision: withIdentity.currentStateRevision,
        state: asReceiptState(withIdentity.state),
      });
    } else {
      for (const opId of coalescedGuestOpIds) {
        const st = coalescedStateReplies.get(opId);
        coalescedStateReplies.delete(opId);
        if (st) {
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
      }
      emitLog("error", `action ${request.action} denied: ${withIdentity.code}: ${withIdentity.message}`, withIdentity.code);
      emitOutcome({
        dispatchSeq: seq,
        kind: "action",
        requestId: request.requestId,
        result: "denied",
        code: withIdentity.code,
      });
      reply({
        ...where,
        requestId: request.requestId,
        status: `denied: ${withIdentity.code}`,
      });
    }

    promoteNextQueuedWriteIfOutbound();
    settleWaitingActionIfResolved();
  };

  const applyPush = (push: SurfaceHostPush): BridgeStateReceipt | null => {
    if (disposed || !sameSurfaceIdentity(push.identity, identity)) return null;
    const pushCause = push.cause ?? push.origin ?? undefined;

    // Own write push echo: let the in-flight request/action settle with its exact guest IDs
    // instead of treating our own server commit as a foreign concurrent snapshot.
    if (
      pushCause &&
      typeof pushCause.operationId === "string" &&
      sentLocalOperationIds.has(pushCause.operationId) &&
      (actorId === undefined || pushCause.actorId === undefined || pushCause.actorId === actorId)
    ) {
      return null;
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

    session.applyAuthoritativePush(push.revision, push.state, push.identity, {
      ...(push.cause ? { cause: push.cause } : {}),
      ...(push.origin ? { origin: push.origin } : {}),
    });
    drainDiagnostics();
    settleWaitingActionIfResolved();

    const receipt: BridgeStateReceipt = {
      ...where,
      type: "snapshot",
      revision: push.revision,
      state: asReceiptState(push.state),
    };
    for (const listener of Array.from(stateListeners)) {
      listener(receipt);
    }
    return receipt;
  };

  const unsubscribeTransportPush = transport.subscribeStatePush ? transport.subscribeStatePush((push) => void applyPush(push)) : null;

  const coordinator = session.asStateCoordinator();

  const adapters: SurfaceHostAdapters = {
    proposeState(effect, reply) {
      if (disposed) return;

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
        const proposal = session.buildCreateIfAbsentProposal(effect.defaults as JsonObject, effect.operationId);
        drainDiagnostics();
        if (!proposal) return;
        startOutboundWrite(proposal, reply, true, 0);
        return;
      }

      // 1. Check whether this `proposeState` is `Surface.retryState()` re-sending the active `uncertain` operationId.
      const existingTrack = inFlightStates.get(effect.operationId);
      if (existingTrack && !plannedStates.has(effect.operationId) && session.inFlightStatus === "uncertain") {
        const retried = session.retryUncertainWrite(effect.operationId);
        drainDiagnostics();
        const frozen = session.currentOutboundProposal();
        if (retried && frozen && frozen.operationId === effect.operationId) {
          existingTrack.reply = reply;
          existingTrack.sendGeneration += 1;
          void transmitWriteAttempt(frozen, existingTrack, existingTrack.sendGeneration);
          return;
        }
      }

      // 2. Planned inside `onResult(result, "dispatch")`.
      const plan = plannedStates.get(effect.operationId);
      plannedStates.delete(effect.operationId);
      if (plan) {
        if (plan.kind === "denied") {
          emitOutcome({
            dispatchSeq: plan.dispatchSeq,
            kind: "write",
            operationId: effect.operationId,
            result: plan.diagnostic.code === "UNSUPPORTED_CAPABILITY" ? "unsupported" : "denied",
            code: plan.diagnostic.code,
          });
          reply({
            ...where,
            type: "denied",
            operationId: effect.operationId,
            code: plan.diagnostic.code,
          });
          return;
        }
        if (plan.kind === "coalesced_into_action") {
          coalescedStateReplies.set(effect.operationId, { reply, dispatchSeq: plan.dispatchSeq });
          return;
        }
        if (plan.kind === "queued") {
          queuedStateReplies.set(effect.operationId, { reply, dispatchSeq: plan.dispatchSeq });
          promoteNextQueuedWriteIfOutbound();
          return;
        }
        startOutboundWrite(plan.proposal, reply, false, plan.dispatchSeq);
        return;
      }

      // 3. Direct harness invocation outside `onResult(..., "dispatch")`.
      const fallbackSeq = ++dispatchSeq;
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
        });
        reply({
          ...where,
          type: "denied",
          operationId: effect.operationId,
          code: proposed.diagnostic.code,
        });
        return;
      }
      if (proposed.status === "outbound" && proposed.outboundProposal) {
        startOutboundWrite(proposed.outboundProposal, reply, false, fallbackSeq);
      } else {
        queuedStateReplies.set(effect.operationId, { reply, dispatchSeq: fallbackSeq });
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
            const plan = plannedActions.get(effect.requestId);
            plannedActions.delete(effect.requestId);

            if (!plan) {
              // Action effect did NOT originate from a `dispatch` result (e.g. timer tick or replay)
              // or was called directly: consume any pending gesture token if present, else refuse.
              const fallbackSeq = ++dispatchSeq;
              const usedToken = pendingToken;
              clearPendingToken();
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
                emitOutcome({
                  dispatchSeq: fallbackSeq,
                  kind: "action",
                  requestId: effect.requestId,
                  result: "not-sent",
                  code: enqueued.diagnostic.code,
                });
                reply({
                  ...where,
                  requestId: effect.requestId,
                  status: `not sent: ${enqueued.diagnostic.code}`,
                });
                return;
              }
              if (enqueued.status === "ready") {
                void transmitAction(enqueued.request, fallbackGesture, reply, [], fallbackSeq);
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
              });
              reply({
                ...where,
                requestId: effect.requestId,
                status: "not sent: WRITE_NOT_SAVED",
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
              });
              reply({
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

            void transmitAction(plan.request, plan.gesture, reply, plan.coalescedGuestOpIds, plan.dispatchSeq);
          },
        }
      : {}),
  };

  return {
    session,
    coordinator,
    adapters,

    onResult(result, kind) {
      if (disposed) return;

      if (kind !== "dispatch") {
        // Never allow an unused gesture token or stale frame to survive across non-dispatch frames.
        const env = result.frame?.envelope;
        if (env) {
          latestSourceRevision = env.sourceRevision;
          committedFrame = {
            sourceRevision: env.sourceRevision,
            runtimeEpoch: env.runtimeEpoch,
            frameRevision: env.frameRevision,
          };
        }
        if (result.status === "ready") {
          session.markSourceFinished(latestSourceRevision);
        } else if (result.status === "preview") {
          session.markSourceStreaming(latestSourceRevision);
        }
        if (env) {
          session.advanceFrame(committedFrame);
        }
        drainDiagnostics();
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

      const gestureMeta: SurfaceHostGestureMeta = {
        sessionInstanceId: session.sessionInstanceId,
        sourceRevision: committedFrame.sourceRevision,
        runtimeEpoch: committedFrame.runtimeEpoch,
        frameRevision: committedFrame.frameRevision,
        dispatchSeq: seq,
      };

      const proposeEffects = result.effects.filter(
        (e): e is Extract<BridgeStateEffect, { type: "proposeState" }> => e.type === "proposeState",
      );
      const actionEffects = result.effects.filter((e): e is BridgeActionEffect => e.type === "emitAction");

      const useAtomicSave =
        typeof transport.sendAction === "function" &&
        transport.atomicSaveWithAction !== false &&
        proposeEffects.length > 0 &&
        actionEffects.length === 1 &&
        session.inFlightStatus === "idle";

      let batchStateFailure: SurfaceDiagnostic | null = null;
      const deferredAtomicOpIds: string[] = [];

      for (const pe of proposeEffects) {
        if (batchStateFailure !== null) {
          plannedStates.set(pe.operationId, {
            kind: "denied",
            diagnostic: batchStateFailure,
            dispatchSeq: seq,
          });
          continue;
        }
        const ops: readonly StateOperation[] = pe.operations.map((op) => ({
          op: "set",
          key: op.key,
          value: op.value,
        }));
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
            dispatchSeq: seq,
          });
        } else if (res.status === "outbound" && res.outboundProposal) {
          plannedStates.set(pe.operationId, {
            kind: "outbound",
            proposal: res.outboundProposal,
            dispatchSeq: seq,
          });
        } else {
          plannedStates.set(pe.operationId, {
            kind: "queued",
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
        latestSourceRevision = env.sourceRevision;
        committedFrame = {
          sourceRevision: env.sourceRevision,
          runtimeEpoch: env.runtimeEpoch,
          frameRevision: env.frameRevision,
        };
      }
      if (result.status === "ready") {
        session.markSourceFinished(latestSourceRevision);
      } else if (result.status === "preview") {
        session.markSourceStreaming(latestSourceRevision);
      }
      if (env) {
        session.advanceFrame(committedFrame);
      }
      drainDiagnostics();
    },

    notifyTrustedGesture(params) {
      if (disposed || !session.sessionInstanceId) return null;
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

    applyPush,

    dispose() {
      if (disposed) return;
      disposed = true;
      clearPendingToken();
      unsubscribeTransportPush?.();
      for (const track of inFlightStates.values()) {
        clearUncertainTimer(track);
      }
      inFlightStates.clear();
      plannedStates.clear();
      plannedActions.clear();
      coalescedStateReplies.clear();
      queuedStateReplies.clear();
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
