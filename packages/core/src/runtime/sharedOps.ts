import {
  canWrite,
  isTransitionIrreversible,
  projectOptimisticSnapshot,
  toWireOp,
} from "@sprout-build/protocol";
import type {
  LocalPendingOp,
  RejectedLocalOp,
  SharedOpAction,
  SharedOpRequest,
  SproutDeclaration,
  ViewerFieldState,
  ViewerSnapshot,
  ViewerStageState,
} from "@sprout-build/protocol";
import type { GuestSharedOpIntent } from "../sandbox.js";
import type { Diagnostic } from "../types.js";
import { pushDiag, stageOrInvoke } from "./state.js";
import type { RuntimeState } from "./state.js";
import { buildInitialViewerSnapshot, cloneNullMap } from "./types.js";
import type { LocalOpMeta, SharedHostSnapshot } from "./types.js";

export function snapshotSharedState(s: RuntimeState): SharedHostSnapshot {
  return {
    pendingOps: [...s.pendingOps],
    delayedRemoveOpIds: new Set(s.delayedRemoveOpIds),
    aheadConflictOpIds: new Set(s.aheadConflictOpIds),
    lastErrors: cloneNullMap(s.lastErrors),
    conflicts: cloneNullMap(s.conflicts),
    knownConflictSeqs: cloneNullMap(s.knownConflictSeqs),
    projection: s.projection,
  };
}

export function restoreSharedState(s: RuntimeState, snap: SharedHostSnapshot): void {
  s.pendingOps = snap.pendingOps;
  s.delayedRemoveOpIds.clear();
  for (const id of snap.delayedRemoveOpIds) s.delayedRemoveOpIds.add(id);
  s.aheadConflictOpIds.clear();
  for (const id of snap.aheadConflictOpIds) s.aheadConflictOpIds.add(id);
  s.lastErrors = snap.lastErrors;
  s.conflicts = snap.conflicts;
  s.knownConflictSeqs = snap.knownConflictSeqs;
  s.projection = snap.projection;
}

export function toProjectionOps(
  s: RuntimeState,
  ops: readonly LocalPendingOp[],
  extraAheadOpId?: string,
): LocalPendingOp[] {
  if (s.aheadConflictOpIds.size === 0 && !extraAheadOpId) return [...ops];
  return ops.map((op) => {
    if (op.ifSeq === undefined) return op;
    if (!s.aheadConflictOpIds.has(op.opId) && op.opId !== extraAheadOpId) return op;
    const confirmedState = s.confirmedSnapshot.states[op.state];
    const confirmedSeq =
      confirmedState && "seq" in confirmedState && typeof confirmedState.seq === "number"
        ? confirmedState.seq
        : 0;
    if (confirmedSeq < op.ifSeq) {
      const { ifSeq: _omitted, ...withoutIfSeq } = op;
      return withoutIfSeq;
    }
    return op;
  });
}

export function recomputeProjection(s: RuntimeState): void {
  s.projection = projectOptimisticSnapshot(
    s.currentDeclaration.shared,
    s.confirmedSnapshot,
    toProjectionOps(s, s.pendingOps),
    s.actor,
  );
}

export function applyDeclaration(
  s: RuntimeState,
  declaration: SproutDeclaration,
  advisoryDiags: Diagnostic[],
  cancelEffects: Array<() => void>,
): void {
  const prevSchemaJson = JSON.stringify(s.currentDeclaration.shared);
  const nextSchemaJson = JSON.stringify(declaration.shared);
  const schemaChanged = prevSchemaJson !== nextSchemaJson;
  s.currentDeclaration = declaration;
  s.compileDiagnostics = advisoryDiags;

  if (!s.hasExternalSnapshot && (schemaChanged || Object.keys(s.confirmedSnapshot.states).length === 0)) {
    if (s.delayedRemoveOpIds.size > 0) {
      for (const op of s.pendingOps) {
        if (s.delayedRemoveOpIds.has(op.opId)) {
          cancelEffects.push(() => s.callbacks.onDelayedRemoveCancelled?.(op, "schema_changed"));
        }
      }
    }
    s.confirmedSnapshot = buildInitialViewerSnapshot(declaration, s.actor);
    s.pendingOps = [];
    s.delayedRemoveOpIds.clear();
    s.aheadConflictOpIds.clear();
    s.lastErrors = Object.create(null);
    s.conflicts = Object.create(null);
    s.knownConflictSeqs = Object.create(null);
  } else if (schemaChanged && s.delayedRemoveOpIds.size > 0) {
    const kept: LocalPendingOp[] = [];
    for (const op of s.pendingOps) {
      if (s.delayedRemoveOpIds.has(op.opId)) {
        const spec = Object.hasOwn(declaration.shared, op.state) ? declaration.shared[op.state] : undefined;
        if (!spec || spec.kind !== "list") {
          s.delayedRemoveOpIds.delete(op.opId);
          cancelEffects.push(() => s.callbacks.onDelayedRemoveCancelled?.(op, "schema_changed"));
          continue;
        }
      }
      kept.push(op);
    }
    s.pendingOps = kept;
  }

  recomputeProjection(s);
}

export function reconcileConfirmedSnapshot(
  s: RuntimeState,
  nextSnapshot: ViewerSnapshot,
): Array<() => void> {
  s.confirmedSnapshot = nextSnapshot;
  const locked = new Set(nextSnapshot.lockedStates);
  const cancelEffects: Array<() => void> = [];

  if (s.delayedRemoveOpIds.size > 0) {
    const kept: LocalPendingOp[] = [];
    for (const op of s.pendingOps) {
      if (s.delayedRemoveOpIds.has(op.opId) && locked.has(op.state)) {
        s.delayedRemoveOpIds.delete(op.opId);
        cancelEffects.push(() => s.callbacks.onDelayedRemoveCancelled?.(op, "stage_locked"));
        continue;
      }
      kept.push(op);
    }
    s.pendingOps = kept;
  }

  if (s.aheadConflictOpIds.size > 0) {
    for (const op of s.pendingOps) {
      if (!s.aheadConflictOpIds.has(op.opId) || op.ifSeq === undefined) continue;
      const st = nextSnapshot.states[op.state];
      const confirmedSeq = st && "seq" in st && typeof st.seq === "number" ? st.seq : 0;
      if (confirmedSeq >= op.ifSeq) {
        s.aheadConflictOpIds.delete(op.opId);
      }
    }
  }

  for (const stateName of Object.keys(s.knownConflictSeqs)) {
    const st = nextSnapshot.states[stateName];
    const confirmedSeq = st && "seq" in st && typeof st.seq === "number" ? st.seq : 0;
    if (confirmedSeq >= s.knownConflictSeqs[stateName]! || locked.has(stateName)) {
      delete s.knownConflictSeqs[stateName];
    }
  }

  recomputeProjection(s);
  return cancelEffects;
}

/**
 * Computes the expected server `field.seq` for an auto-`ifSeq` write, advancing global seq
 * identically to `@sprout-build/protocol`'s `applySharedOp` (`nextSeq = snapshot.seq + 1`) and
 * `projectOptimisticSnapshot`.
 */
export function predictFieldSeq(s: RuntimeState, stateName: string): number | undefined {
  const confirmedField = s.confirmedSnapshot.states[stateName] as ViewerFieldState | undefined;
  if (!confirmedField || confirmedField.redacted === true) return undefined;

  let globalSeq = s.confirmedSnapshot.seq;
  let fieldSeq = confirmedField.seq;
  const rejectedIds = new Set(s.projection.rejectedLocalOps.map((r) => r.opId));

  for (const op of s.pendingOps) {
    if (rejectedIds.has(op.opId)) continue;
    if (op.delayedRemove === true && s.delayedRemoveOpIds.has(op.opId)) continue;
    globalSeq += 1;
    if (op.state === stateName && op.op.type === "set") {
      fieldSeq = globalSeq;
    }
  }
  return fieldSeq;
}

export function buildGuestSharedPayloadJson(s: RuntimeState): string {
  const kinds: Record<string, string> = Object.create(null);
  const writableStates: string[] = [];
  const advanceableTargets: Record<string, string[]> = Object.create(null);
  const lockedSet = new Set(s.projection.snapshot.lockedStates);

  for (const [name, spec] of Object.entries(s.currentDeclaration.shared)) {
    kinds[name] = spec.kind;
    if (spec.kind === "stage") {
      const curState = s.projection.snapshot.states[name] as ViewerStageState | undefined;
      const current = curState?.current ?? spec.initial ?? spec.stages[0] ?? "";
      const targets: string[] = [];
      for (const [edge, rule] of Object.entries(spec.advance)) {
        const arrow = edge.indexOf("->");
        if (arrow === -1) continue;
        const from = edge.slice(0, arrow);
        const to = edge.slice(arrow + 2);
        if (from === current && canWrite(rule, s.actor)) {
          targets.push(to);
        }
      }
      advanceableTargets[name] = targets;
      if (targets.length > 0 && !lockedSet.has(name)) {
        writableStates.push(name);
      }
    } else if (!lockedSet.has(name) && canWrite(spec.write, s.actor)) {
      writableStates.push(name);
    }
  }

  return JSON.stringify({
    kinds,
    snapshot: s.projection.snapshot,
    pendingStates: s.projection.pendingStates,
    writableStates,
    advanceableTargets,
    lastErrors: s.lastErrors,
    conflicts: s.conflicts,
  });
}

export function handleGuestSharedOp(s: RuntimeState, intent: GuestSharedOpIntent): string {
  // Host-side defense-in-depth origin check (does not rely solely on guest runtime).
  if (!s.inDispatch) {
    pushDiag(s, "ORIGIN_DENIED", "Shared state writes are only allowed during user event dispatch");
    return "";
  }
  if (s.streaming) {
    pushDiag(s, "ORIGIN_DENIED", "Shared state writes are disabled while streaming");
    return "";
  }
  // Count EVERY op attempt (accepted OR locally rejected) toward per-dispatch limit.
  if (s.sharedOpsInDispatch >= s.maxSharedOpsPerDispatch) {
    if (!s.rateLimitedInDispatch) {
      s.rateLimitedInDispatch = true;
      pushDiag(s, "RATE_LIMITED", `At most ${s.maxSharedOpsPerDispatch} shared state ops per user event`);
    }
    return "";
  }
  s.sharedOpsInDispatch++;

  const stateName = typeof intent.state === "string" ? intent.state : "";
  const schema = s.currentDeclaration.shared;
  if (!Object.hasOwn(schema, stateName)) {
    const rej: RejectedLocalOp = {
      opId: "",
      state: stateName,
      code: "validation_failed",
      message: `Unknown shared state "${stateName}".`,
    };
    stageOrInvoke(s, () => s.callbacks.onLocalOpRejected?.(rej, intent.sourceNodeId));
    return "";
  }

  const spec = schema[stateName]!;
  const rawOp = intent.op as SharedOpAction;
  const opId = s.opIdGen();

  let ifSeq: number | undefined;
  if (typeof intent.ifSeq === "number" && Number.isSafeInteger(intent.ifSeq)) {
    ifSeq = intent.ifSeq;
  } else if (intent.ifSeq === undefined && spec.kind === "field" && spec.conflictMode === "ifSeq") {
    ifSeq = predictFieldSeq(s, stateName);
  }

  const isListAppend = spec.kind === "list" && rawOp && rawOp.type === "append";
  const isDelayedRemove =
    spec.kind === "list" && rawOp && rawOp.type === "remove" && s.delayedRemoveMs > 0;

  const localOp: LocalPendingOp = {
    messageId: s.messageId,
    state: stateName,
    op: rawOp,
    opId,
    ...(ifSeq !== undefined ? { ifSeq } : {}),
    ...(intent.sourceNodeId ? { sourceNodeId: intent.sourceNodeId } : {}),
    enqueuedAt: s.now(),
    ...(isListAppend ? { provisionalItemId: `pending_${opId}` } : {}),
    ...(isDelayedRemove ? { delayedRemove: true } : {}),
  };

  const nextPending = [...s.pendingOps, localOp];
  const nextProj = projectOptimisticSnapshot(
    schema,
    s.confirmedSnapshot,
    toProjectionOps(s, nextPending),
    s.actor,
  );

  const localRejection = nextProj.rejectedLocalOps.find((r) => r.opId === opId);
  if (localRejection) {
    if (s.activeDispatchRollback && !s.activeDispatchRollback.touchedErrorStates.has(stateName)) {
      s.activeDispatchRollback.touchedErrorStates.set(stateName, s.lastErrors[stateName]);
    }
    s.lastErrors[stateName] = localRejection.code;
    stageOrInvoke(s, () => s.callbacks.onLocalOpRejected?.(localRejection, intent.sourceNodeId));
    return buildGuestSharedPayloadJson(s);
  }

  if (s.activeDispatchRollback) {
    s.activeDispatchRollback.addedOpIds.add(opId);
    if (!s.activeDispatchRollback.touchedErrorStates.has(stateName)) {
      s.activeDispatchRollback.touchedErrorStates.set(stateName, s.lastErrors[stateName]);
    }
    if (!s.activeDispatchRollback.touchedConflictStates.has(stateName)) {
      s.activeDispatchRollback.touchedConflictStates.set(stateName, s.conflicts[stateName]);
    }
  }
  s.pendingOps = nextPending;
  s.projection = nextProj;
  delete s.lastErrors[stateName];
  delete s.conflicts[stateName];

  let isIrreversible = false;
  if (spec.kind === "stage" && rawOp.type === "advance") {
    const stageState = s.confirmedSnapshot.states[stateName] as ViewerStageState | undefined;
    const currentStage = stageState?.current ?? spec.initial ?? spec.stages[0] ?? "";
    isIrreversible = isTransitionIrreversible(spec, currentStage, rawOp.to);
  }

  if (isDelayedRemove) {
    s.delayedRemoveOpIds.add(opId);
    stageOrInvoke(s, () => {
      if (!s.disposed) s.callbacks.onDelayedRemoveQueued?.(localOp);
    });
  } else {
    const wireOp = toWireOp(localOp);
    const meta: LocalOpMeta = {
      localOp,
      isIrreversibleStageTransition: isIrreversible,
      delayedRemove: false,
    };
    stageOrInvoke(s, () => s.callbacks.onSharedOp?.(wireOp, meta));
  }

  return buildGuestSharedPayloadJson(s);
}

export type PreparedHostOpResult =
  | { readonly ok: true; readonly wireOp: SharedOpRequest; readonly meta: LocalOpMeta }
  | { readonly ok: false; readonly rejection: RejectedLocalOp; readonly needsErrorSync: boolean };

export function prepareHostOpSubmission(
  s: RuntimeState,
  request: SharedOpRequest,
  opts: { sourceNodeId?: string; opId?: string },
): PreparedHostOpResult {
  const stateName = typeof request.state === "string" ? request.state : "";
  if (s.disposed || s.streaming || s.sandboxDepth > 0) {
    return {
      ok: false,
      needsErrorSync: false,
      rejection: {
        opId: opts.opId ?? request.opId,
        state: stateName,
        code: "validation_failed",
        message: "Host op submission is unavailable while disposed, streaming, or executing.",
      },
    };
  }

  const schema = s.currentDeclaration.shared;
  if (!Object.hasOwn(schema, stateName)) {
    return {
      ok: false,
      needsErrorSync: false,
      rejection: {
        opId: opts.opId ?? request.opId,
        state: stateName,
        code: "validation_failed",
        message: `Unknown shared state "${stateName}".`,
      },
    };
  }

  const spec = schema[stateName]!;
  const opId = opts.opId ?? request.opId ?? s.opIdGen();
  const isListAppend = spec.kind === "list" && request.op.type === "append";

  const localOp: LocalPendingOp = {
    messageId: s.messageId,
    state: stateName,
    op: request.op,
    opId,
    ...(request.ifSeq !== undefined ? { ifSeq: request.ifSeq } : {}),
    ...(opts.sourceNodeId ? { sourceNodeId: opts.sourceNodeId } : {}),
    enqueuedAt: s.now(),
    ...(isListAppend ? { provisionalItemId: `pending_${opId}` } : {}),
  };

  // If the host is resolving a server-reported conflict (`Keep mine` with `ifSeq === conflict.currentSeq`)
  // before the corresponding WebSocket snapshot has caught up to `conflict.currentSeq`, validate schema,
  // locks, and permissions locally without falsely rejecting `ifSeq` against the older cached seq — while
  // STILL sending the exact `ifSeq` over the wire and STILL rejecting if `confirmedSnapshot` already moved past it.
  const confirmedState = s.confirmedSnapshot.states[stateName];
  const confirmedSeq =
    confirmedState && "seq" in confirmedState && typeof confirmedState.seq === "number"
      ? confirmedState.seq
      : 0;
  const resolvingAheadConflict =
    request.ifSeq !== undefined &&
    (s.conflicts[stateName]?.currentSeq === request.ifSeq ||
      s.knownConflictSeqs[stateName] === request.ifSeq) &&
    confirmedSeq < request.ifSeq;

  const nextPending = [...s.pendingOps.filter((p) => p.opId !== opId), localOp];
  const nextProj = projectOptimisticSnapshot(
    schema,
    s.confirmedSnapshot,
    toProjectionOps(s, nextPending, resolvingAheadConflict ? opId : undefined),
    s.actor,
  );
  const localRejection = nextProj.rejectedLocalOps.find((r) => r.opId === opId);
  if (localRejection) {
    s.lastErrors[stateName] = localRejection.code;
    return { ok: false, needsErrorSync: true, rejection: localRejection };
  }

  s.pendingOps = nextPending;
  if (resolvingAheadConflict) s.aheadConflictOpIds.add(opId);
  else s.aheadConflictOpIds.delete(opId);
  s.projection = nextProj;
  delete s.lastErrors[stateName];
  delete s.conflicts[stateName];

  let isIrreversible = false;
  if (spec.kind === "stage" && request.op.type === "advance") {
    const stageState = s.confirmedSnapshot.states[stateName] as ViewerStageState | undefined;
    const currentStage = stageState?.current ?? spec.initial ?? spec.stages[0] ?? "";
    isIrreversible = isTransitionIrreversible(spec, currentStage, request.op.to);
  }

  return {
    ok: true,
    wireOp: toWireOp(localOp),
    meta: {
      localOp,
      isIrreversibleStageTransition: isIrreversible,
      delayedRemove: false,
    },
  };
}
