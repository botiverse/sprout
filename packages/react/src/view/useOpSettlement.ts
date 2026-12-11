/**
 * Hook managing shared-op settlement, optimistic pending state tracking, static
 * snapshot emission, frame application, and server snapshot reconciliation.
 */
import { useCallback } from "react";
import type {
  OpConflictDetail,
  SharedOpRequest,
  SproutOpRejectCode,
  ViewerSnapshot,
} from "@sprout-build/protocol";
import type { LocalOpMeta, SproutRuntime, V2SurfaceFrame } from "@sprout-build/core";
import { formatRejectCodeMessage, formatTransportErrorMessage } from "../hostState.js";
import { MAX_STAGE_NAME_CHARS, sanitizeHostDisplayText } from "../hostText.js";
import type {
  HostConflictNotice,
  HostTransportFailureNotice,
  SharedOpAck,
} from "../staticTypes.js";
import {
  isStageConfirmStillValid,
  normalizeSnapshotProp,
  resolveStageLockerName,
} from "./snapshotHelpers.js";
import type {
  InFlightOpRecord,
  InputOpBinding,
  RuntimeBinding,
  ViewMutableRefs,
  ViewStateSetters,
} from "./types.js";
import {
  findVNodeItemLabel,
  locateConflictInputAnchor,
  matchOpToInputDraft,
} from "./vnodeHelpers.js";

export interface OpSettlementApi {
  readonly syncVisiblePendingSets: () => void;
  readonly clearInFlightOp: (opId: string) => InFlightOpRecord | undefined;
  readonly hasUnconfirmedHostState: (rt: SproutRuntime | null, nextFrame: V2SurfaceFrame) => boolean;
  readonly emitStaticSnapshotIfChanged: (rt: SproutRuntime, nextFrame: V2SurfaceFrame | null) => void;
  readonly applyFrameUpdate: (rt: SproutRuntime, nextFrame: V2SurfaceFrame | null) => void;
  readonly applyRuntimeMutationFrame: (rt: SproutRuntime, nextFrame: V2SurfaceFrame | null) => void;
  readonly reconcileHostStateWithSnapshot: (rt: SproutRuntime, nextSnap: ViewerSnapshot) => void;
  readonly isKnownOpOnCurrentCard: (opId: string, rt: SproutRuntime | null) => boolean;
  readonly getLiveRuntime: () => SproutRuntime | null;
  readonly settleConfirm: (opId: string, nextConfirmedSnapshot?: ViewerSnapshot) => void;
  readonly buildRuleRejectionInfo: (
    code: SproutOpRejectCode,
    stateName: string,
  ) => { readonly message: string; readonly closedBy: string | null; readonly isPoll: boolean };
  readonly settleRuleReject: (
    opId: string,
    code: SproutOpRejectCode,
    message?: string,
    conflict?: OpConflictDetail,
  ) => void;
  readonly settleTransportFailure: (opId: string, message?: string) => void;
  readonly dispatchWireOpToHost: (
    rt: SproutRuntime,
    wireOp: SharedOpRequest,
    meta: LocalOpMeta,
    explicitBinding?: RuntimeBinding,
    isUnmountFlush?: boolean,
    explicitInputBinding?: InputOpBinding,
  ) => void;
}

export function useOpSettlement(
  refs: ViewMutableRefs,
  setters: ViewStateSetters,
): OpSettlementApi {
  const syncVisiblePendingSets = useCallback(() => {
    const states = new Set<string>();
    const nodes = new Set<string>();
    const stageNodes = new Set<string>();
    for (const rec of refs.inFlightOpsRef.current.values()) {
      if (!rec.visible) continue;
      if (rec.isStage) {
        states.add(rec.state);
        if (rec.sourceNodeId) stageNodes.add(rec.sourceNodeId);
      } else if (rec.trackPending) {
        states.add(rec.state);
        if (rec.sourceNodeId) nodes.add(rec.sourceNodeId);
      }
    }
    setters.setVisiblePendingStates(states);
    setters.setVisiblePendingNodeIds(nodes);
    setters.setVisibleStagePendingNodeIds(stageNodes);
  }, [refs, setters]);

  const clearInFlightOp = useCallback(
    (opId: string): InFlightOpRecord | undefined => {
      const rec = refs.inFlightOpsRef.current.get(opId);
      if (!rec) return undefined;
      if (rec.timerId !== null) clearTimeout(rec.timerId);
      refs.inFlightOpsRef.current.delete(opId);
      syncVisiblePendingSets();
      return rec;
    },
    [refs, syncVisiblePendingSets],
  );

  const hasUnconfirmedHostState = useCallback(
    (rt: SproutRuntime | null, nextFrame: V2SurfaceFrame): boolean => {
      if (refs.cbRef.current.streaming) return true;
      if (nextFrame.pendingStates.length > 0 || nextFrame.pendingNodeIds.length > 0) return true;
      if (rt && (rt.getPendingOps().length > 0 || rt.frameStale)) return true;
      if (refs.inFlightOpsRef.current.size > 0) return true;
      if (refs.delayedTimersRef.current.size > 0) return true;
      if (refs.pendingStageConfirmRef.current !== null) return true;
      return false;
    },
    [refs],
  );

  const emitStaticSnapshotIfChanged = useCallback(
    (rt: SproutRuntime, nextFrame: V2SurfaceFrame | null) => {
      if (!nextFrame) return;
      const binding = refs.runtimeBindingsRef.current.get(rt);
      if (
        !binding ||
        refs.runtimeRef.current !== rt ||
        refs.committedIdentityRef.current !== binding.identityKey
      ) {
        return;
      }
      if (hasUnconfirmedHostState(rt, nextFrame)) return;
      const toStatic = refs.toStaticSnapshotRef.current;
      if (!toStatic) return;
      const snap = toStatic(nextFrame);
      if (!snap) return;
      const key = `${snap.stateSeq}:${JSON.stringify(snap.root)}`;
      if (refs.lastStaticEmitKeyRef.current === key) return;
      refs.lastStaticEmitKeyRef.current = key;
      binding.onStaticSnapshot?.(snap);
    },
    [refs, hasUnconfirmedHostState],
  );

  const applyFrameUpdate = useCallback(
    (rt: SproutRuntime, nextFrame: V2SurfaceFrame | null) => {
      if (!nextFrame) return;
      const binding = refs.runtimeBindingsRef.current.get(rt);
      if (
        !binding ||
        refs.runtimeRef.current !== rt ||
        refs.committedIdentityRef.current !== binding.identityKey
      ) {
        return;
      }
      if (refs.hadFallbackBeforeHydrateRef.current && !refs.didFadeRef.current) {
        refs.didFadeRef.current = true;
      }
      refs.evictedNeedsRefreshRef.current = false;
      refs.lastRenderedRootRef.current = nextFrame.root;
      setters.setShowColdSkeleton(false);
      setters.setCompileFailed(false);
      setters.setEvictedSnapshot(null);
      setters.setFrame({ identityKey: binding.identityKey, frame: nextFrame });
      binding.onFrame?.(nextFrame);
      emitStaticSnapshotIfChanged(rt, nextFrame);
      refs.tickArmRef.current?.();
    },
    [refs, setters, emitStaticSnapshotIfChanged],
  );

  const applyRuntimeMutationFrame = useCallback(
    (rt: SproutRuntime, nextFrame: V2SurfaceFrame | null) => {
      const binding = refs.runtimeBindingsRef.current.get(rt);
      if (
        !binding ||
        refs.runtimeRef.current !== rt ||
        refs.committedIdentityRef.current !== binding.identityKey
      ) {
        return;
      }
      if (nextFrame) {
        applyFrameUpdate(rt, nextFrame);
        return;
      }
      if (rt.renderErrorStale) {
        setters.setFrame(null);
        setters.setEvictedSnapshot(null);
        setters.setCompileFailed(true);
        return;
      }
      if (!rt.hydrated && rt.frameStale) {
        if (refs.inViewportRef.current) {
          const refreshed = rt.refresh();
          if (refreshed) {
            applyFrameUpdate(rt, refreshed);
            return;
          }
          if (rt.renderErrorStale) {
            setters.setFrame(null);
            setters.setEvictedSnapshot(null);
            setters.setCompileFailed(true);
            return;
          }
        }
        refs.evictedNeedsRefreshRef.current = true;
      }
    },
    [refs, setters, applyFrameUpdate],
  );

  const reconcileHostStateWithSnapshot = useCallback(
    (rt: SproutRuntime, nextSnap: ViewerSnapshot) => {
      const safeSnap = normalizeSnapshotProp(nextSnap);
      if (!safeSnap) return;
      const curStage = refs.pendingStageConfirmRef.current;
      if (curStage && curStage.runtime === rt && !isStageConfirmStillValid(rt, curStage, safeSnap)) {
        refs.pendingStageConfirmRef.current = null;
        setters.setPendingStageConfirm(null);
        applyRuntimeMutationFrame(rt, rt.cancelPendingOp(curStage.opId));
      }

      if (refs.conflictNoticesRef.current.length > 0) {
        setters.setConflictNotices((prev) => {
          let changed = false;
          const nextList: HostConflictNotice[] = [];
          for (const c of prev) {
            if (safeSnap.lockedStates.includes(c.state)) {
              changed = true;
              continue;
            }
            const st = safeSnap.states[c.state];
            if (st && "seq" in st && typeof st.seq === "number" && st.seq > c.conflict.currentSeq) {
              changed = true;
              nextList.push({
                ...c,
                conflict: {
                  currentSeq: st.seq,
                  currentValue: "value" in st ? st.value : c.conflict.currentValue,
                  updatedBy:
                    "updatedBy" in st && typeof st.updatedBy === "string"
                      ? st.updatedBy
                      : c.conflict.updatedBy,
                },
              });
            } else {
              nextList.push(c);
            }
          }
          return changed ? nextList : prev;
        });
      }
    },
    [refs, setters, applyRuntimeMutationFrame],
  );

  const isKnownOpOnCurrentCard = useCallback(
    (opId: string, rt: SproutRuntime | null): boolean => {
      if (refs.inFlightOpsRef.current.has(opId)) return true;
      if (rt && rt.getPendingOps().some((o) => o.opId === opId)) return true;
      if (refs.transportFailuresRef.current.some((t) => t.retryOp.opId === opId)) return true;
      return false;
    },
    [refs],
  );

  const getLiveRuntime = useCallback((): SproutRuntime | null => {
    const rt = refs.runtimeRef.current;
    if (!rt) return null;
    const binding = refs.runtimeBindingsRef.current.get(rt);
    if (!binding || binding.identityKey !== refs.committedIdentityRef.current) return null;
    return rt;
  }, [refs]);

  const settleConfirm = useCallback(
    (opId: string, nextConfirmedSnapshot?: ViewerSnapshot) => {
      const rt = getLiveRuntime();
      if (!rt || !isKnownOpOnCurrentCard(opId, rt)) return;
      const confirmedState =
        refs.inFlightOpsRef.current.get(opId)?.state ??
        rt.getPendingOps().find((o) => o.opId === opId)?.state ??
        refs.transportFailuresRef.current.find((t) => t.retryOp.opId === opId)?.state;
      clearInFlightOp(opId);
      if (refs.transportFailuresRef.current.some((t) => t.retryOp.opId === opId)) {
        refs.transportFailuresRef.current = refs.transportFailuresRef.current.filter(
          (t) => t.retryOp.opId !== opId,
        );
        setters.setTransportFailures(refs.transportFailuresRef.current);
      }
      const normalizedSnapshot =
        nextConfirmedSnapshot !== undefined ? normalizeSnapshotProp(nextConfirmedSnapshot) : undefined;
      let next: V2SurfaceFrame | null = null;
      try {
        next = rt.confirmSharedOp(opId, normalizedSnapshot);
      } catch (err) {
        refs.runtimeBindingsRef.current.get(rt)?.onDiagnostics?.([
          {
            code: "RUNTIME_ERROR",
            message: err instanceof Error ? err.message : String(err),
          },
        ]);
        return;
      }
      if (confirmedState && refs.conflictNoticesRef.current.some((c) => c.state === confirmedState)) {
        const remaining = refs.conflictNoticesRef.current.filter((c) => c.state !== confirmedState);
        refs.conflictNoticesRef.current = remaining;
        setters.setConflictNotices(remaining);
      }
      applyRuntimeMutationFrame(rt, next);
      if (normalizedSnapshot) {
        reconcileHostStateWithSnapshot(rt, normalizedSnapshot);
      }
    },
    [
      refs,
      setters,
      getLiveRuntime,
      isKnownOpOnCurrentCard,
      clearInFlightOp,
      applyRuntimeMutationFrame,
      reconcileHostStateWithSnapshot,
    ],
  );

  const buildRuleRejectionInfo = useCallback(
    (
      code: SproutOpRejectCode,
      stateName: string,
    ): { readonly message: string; readonly closedBy: string | null; readonly isPoll: boolean } => {
      const rt = getLiveRuntime();
      const decl = rt?.declaration ?? null;
      const snap = rt?.projectedSnapshot ?? null;
      const spec = decl?.shared[stateName];
      const closedBy =
        code === "stage_locked" ? resolveStageLockerName(decl, snap, stateName) : null;
      const isPoll = spec?.kind === "perUser";
      return {
        message: formatRejectCodeMessage(code, refs.cbRef.current.locale, { closedBy, isPoll }),
        closedBy,
        isPoll,
      };
    },
    [refs, getLiveRuntime],
  );

  const settleRuleReject = useCallback(
    (
      opId: string,
      code: SproutOpRejectCode,
      _message?: string,
      conflict?: OpConflictDetail,
    ) => {
      const rt = getLiveRuntime();
      if (!rt || !isKnownOpOnCurrentCard(opId, rt)) return;
      const rec = clearInFlightOp(opId);
      const pendingBefore = rt.getPendingOps().find((o) => o.opId === opId);
      if (refs.transportFailuresRef.current.some((t) => t.retryOp.opId === opId)) {
        refs.transportFailuresRef.current = refs.transportFailuresRef.current.filter(
          (t) => t.retryOp.opId !== opId,
        );
        setters.setTransportFailures(refs.transportFailuresRef.current);
      }
      const next = rt.rejectSharedOp(opId, code, _message, conflict);
      applyRuntimeMutationFrame(rt, next);
      const stateName = rec?.state ?? pendingBefore?.state ?? "";
      if (code === "conflict") {
        setters.setRuleRejection(null);
        if (rec) {
          const curState = rt.projectedSnapshot.states[stateName];
          const fallbackConflict: OpConflictDetail = conflict ?? {
            currentSeq: curState && "seq" in curState ? curState.seq : 0,
            currentValue: curState && "value" in curState ? curState.value : null,
            updatedBy: curState && "updatedBy" in curState ? curState.updatedBy : null,
          };
          const rootForLookup = refs.lastRenderedRootRef.current ?? refs.preDispatchRootRef.current;
          const anchorNodeId = rec.bindsInput
            ? locateConflictInputAnchor(rootForLookup, rec.sourceNodeId)
            : undefined;
          const itemLabel =
            (anchorNodeId ? findVNodeItemLabel(rootForLookup, anchorNodeId) : undefined) ??
            (sanitizeHostDisplayText(stateName, MAX_STAGE_NAME_CHARS) || undefined);
          const entry: HostConflictNotice = {
            state: stateName,
            itemLabel,
            draftValue: anchorNodeId ? rec.draftText : undefined,
            draftKind: anchorNodeId ? rec.draftKind : undefined,
            draftHandlerId: anchorNodeId ? rec.draftHandlerId : undefined,
            draftEventKey: anchorNodeId ? rec.draftEventKey : undefined,
            draftArgsKind: anchorNodeId ? rec.draftArgsKind : undefined,
            conflict: fallbackConflict,
            originalOp: rec.wireOp,
            sourceNodeId: rec.sourceNodeId,
            anchorNodeId,
          };
          const nextConflicts = [
            ...refs.conflictNoticesRef.current.filter((c) => c.state !== stateName),
            entry,
          ];
          refs.conflictNoticesRef.current = nextConflicts;
          setters.setConflictNotices(nextConflicts);
        }
        return;
      }
      const ruleItemLabel =
        (!rec?.fromInputMismatch
          ? findVNodeItemLabel(
              refs.lastRenderedRootRef.current ?? refs.preDispatchRootRef.current,
              rec?.sourceNodeId,
            )
          : undefined) ?? (sanitizeHostDisplayText(stateName, MAX_STAGE_NAME_CHARS) || undefined);
      const rejInfo = buildRuleRejectionInfo(code, stateName);
      setters.setRuleRejection({
        kind: "rule",
        code,
        state: stateName,
        itemLabel: ruleItemLabel,
        message: rejInfo.message,
        closedBy: rejInfo.closedBy,
        isPoll: rejInfo.isPoll,
      });
    },
    [
      refs,
      setters,
      getLiveRuntime,
      isKnownOpOnCurrentCard,
      clearInFlightOp,
      applyRuntimeMutationFrame,
      buildRuleRejectionInfo,
    ],
  );

  const settleTransportFailure = useCallback(
    (opId: string, _message?: string) => {
      const rt = getLiveRuntime();
      if (
        !rt ||
        (!refs.inFlightOpsRef.current.has(opId) && !rt.getPendingOps().some((o) => o.opId === opId))
      ) {
        return;
      }
      const rec = clearInFlightOp(opId);
      const next = rt.cancelPendingOp(opId);
      applyRuntimeMutationFrame(rt, next);
      if (!rec) return;
      const transportItemLabel =
        (!rec.fromInputMismatch
          ? findVNodeItemLabel(
              refs.lastRenderedRootRef.current ?? refs.preDispatchRootRef.current,
              rec.sourceNodeId,
            )
          : undefined) ?? (sanitizeHostDisplayText(rec.state, MAX_STAGE_NAME_CHARS) || undefined);
      const entry: HostTransportFailureNotice = {
        kind: "transport",
        state: rec.state,
        itemLabel: transportItemLabel,
        message: formatTransportErrorMessage(refs.cbRef.current.locale),
        retryOp: rec.wireOp,
        sourceNodeId: rec.sourceNodeId,
        bindsInput: rec.bindsInput,
        draftText: rec.draftText,
        draftKind: rec.draftKind,
        draftHandlerId: rec.draftHandlerId,
        draftEventKey: rec.draftEventKey,
        draftArgsKind: rec.draftArgsKind,
        fromInputMismatch: rec.fromInputMismatch,
      };
      const nextTransports = [
        ...refs.transportFailuresRef.current.filter((t) => t.retryOp.opId !== opId),
        entry,
      ];
      refs.transportFailuresRef.current = nextTransports;
      setters.setTransportFailures(nextTransports);
    },
    [refs, setters, getLiveRuntime, clearInFlightOp, applyRuntimeMutationFrame],
  );

  const dispatchWireOpToHost = useCallback(
    (
      rt: SproutRuntime,
      wireOp: SharedOpRequest,
      meta: LocalOpMeta,
      explicitBinding?: RuntimeBinding,
      isUnmountFlush = false,
      explicitInputBinding?: InputOpBinding,
    ) => {
      const binding = explicitBinding ?? refs.runtimeBindingsRef.current.get(rt);
      if (!binding || refs.committedIdentityRef.current !== binding.identityKey) {
        return;
      }
      if (isUnmountFlush) {
        binding.onSharedOp?.(wireOp, meta);
        return;
      }
      if (refs.runtimeRef.current !== rt) {
        return;
      }
      const spec = rt.declaration.shared[wireOp.state];
      const isStage = spec?.kind === "stage";
      const trackPending = spec?.kind !== "counter";
      const inputBinding =
        explicitInputBinding ??
        matchOpToInputDraft(wireOp, meta.localOp.sourceNodeId, refs.activeDispatchInputRef.current);

      const rec: InFlightOpRecord = {
        opId: wireOp.opId,
        state: wireOp.state,
        wireOp,
        sourceNodeId: meta.localOp.sourceNodeId,
        ...inputBinding,
        isStage,
        trackPending,
        visible: isStage,
        timerId: null,
      };

      if (!isStage && trackPending) {
        const delay = Math.max(0, refs.cbRef.current.pendingDelayMs);
        rec.timerId = setTimeout(() => {
          const current = refs.inFlightOpsRef.current.get(wireOp.opId);
          if (!current || refs.runtimeRef.current !== rt) return;
          current.visible = true;
          current.timerId = null;
          syncVisiblePendingSets();
        }, delay);
      }

      refs.inFlightOpsRef.current.set(wireOp.opId, rec);
      if (isStage) syncVisiblePendingSets();

      const res = binding.onSharedOp?.(wireOp, meta);
      if (res && typeof (res as Promise<SharedOpAck>).then === "function") {
        void (res as Promise<SharedOpAck>).then(
          (ack) => {
            if (
              !ack ||
              refs.runtimeRef.current !== rt ||
              refs.committedIdentityRef.current !== binding.identityKey
            ) {
              return;
            }
            if (ack.ok) {
              settleConfirm(wireOp.opId, ack.snapshot);
            } else if (ack.kind === "rule") {
              settleRuleReject(wireOp.opId, ack.code, ack.message, ack.conflict);
            } else {
              settleTransportFailure(wireOp.opId, ack.message);
            }
          },
          () => {
            if (
              refs.runtimeRef.current !== rt ||
              refs.committedIdentityRef.current !== binding.identityKey
            ) {
              return;
            }
            settleTransportFailure(wireOp.opId);
          },
        );
      }
    },
    [refs, syncVisiblePendingSets, settleConfirm, settleRuleReject, settleTransportFailure],
  );

  return {
    syncVisiblePendingSets,
    clearInFlightOp,
    hasUnconfirmedHostState,
    emitStaticSnapshotIfChanged,
    applyFrameUpdate,
    applyRuntimeMutationFrame,
    reconcileHostStateWithSnapshot,
    isKnownOpOnCurrentCard,
    getLiveRuntime,
    settleConfirm,
    buildRuleRejectionInfo,
    settleRuleReject,
    settleTransportFailure,
    dispatchWireOpToHost,
  };
}
