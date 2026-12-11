/**
 * Host chrome interactive action handlers: transport retry, rejection dismiss,
 * conflict "Use mine" / "Use theirs" / draft sync, delayed-remove undo, and
 * irreversible stage confirmation / cancellation.
 */
import { useCallback } from "react";
import type { SharedOpRequest } from "@sprout-build/protocol";
import type { LocalOpMeta, V2SurfaceFrame } from "@sprout-build/core";
import type { HostConflictNotice } from "../staticTypes.js";
import { isStageConfirmStillValid } from "./snapshotHelpers.js";
import type {
  ConflictProbeCapture,
  ViewMutableRefs,
  ViewStateSetters,
} from "./types.js";
import type { OpSettlementApi } from "./useOpSettlement.js";
import {
  buildInputProbeArgs,
  isEmptyNumberZeroCoercion,
  isNumericConflictInput,
  locateConflictInputAnchor,
  resolveLiveInputHandler,
} from "./vnodeHelpers.js";

export interface HostActionsApi {
  readonly handleRetryTransport: (targetOpId?: string) => void;
  readonly handleDismissRejection: (opId?: string) => void;
  readonly handleConflictKeepMine: (targetState?: string) => void;
  readonly handleConflictDraftChange: (nodeId: string, nextValue: string) => void;
  readonly handleConflictUseTheirs: (targetState?: string) => void;
  readonly handleUndoDelayedRemove: (opId: string) => void;
  readonly handleConfirmStage: () => void;
  readonly handleCancelStage: () => void;
}

export function useHostActions(
  refs: ViewMutableRefs,
  setters: ViewStateSetters,
  settlement: OpSettlementApi,
): HostActionsApi {
  const {
    getLiveRuntime,
    applyRuntimeMutationFrame,
    dispatchWireOpToHost,
    buildRuleRejectionInfo,
  } = settlement;

  const handleRetryTransport = useCallback(
    (targetOpId?: string) => {
      if (refs.cbRef.current.effectiveReadOnly || !refs.onlineRef.current) return;
      const list = refs.transportFailuresRef.current;
      const notice = targetOpId
        ? list.find((t) => t.retryOp.opId === targetOpId)
        : list[list.length - 1];
      if (!notice) return;
      const remaining = list.filter((t) => t.retryOp.opId !== notice.retryOp.opId);
      refs.transportFailuresRef.current = remaining;
      setters.setTransportFailures(remaining);
      const rt = getLiveRuntime();
      if (!rt) return;
      const res = rt.submitHostOp(notice.retryOp, {
        sourceNodeId: notice.sourceNodeId,
        opId: notice.retryOp.opId,
      });
      if (res.ok) {
        applyRuntimeMutationFrame(rt, res.frame);
        dispatchWireOpToHost(rt, res.wireOp, res.meta, undefined, false, {
          bindsInput: notice.bindsInput === true,
          draftText: notice.draftText,
          draftKind: notice.draftKind,
          draftHandlerId: notice.draftHandlerId,
          draftEventKey: notice.draftEventKey,
          draftArgsKind: notice.draftArgsKind,
          fromInputMismatch: notice.fromInputMismatch,
        });
      } else {
        applyRuntimeMutationFrame(rt, res.frame);
        if (res.rejection.code === "conflict") {
          const latest = rt.confirmedViewerSnapshot.states[notice.state];
          const anchorNodeId = notice.bindsInput
            ? locateConflictInputAnchor(
                refs.lastRenderedRootRef.current ?? refs.preDispatchRootRef.current,
                notice.sourceNodeId,
              )
            : undefined;
          const restored: HostConflictNotice = {
            state: notice.state,
            itemLabel: notice.itemLabel,
            draftValue: anchorNodeId ? notice.draftText : undefined,
            draftKind: anchorNodeId ? notice.draftKind : undefined,
            draftHandlerId: anchorNodeId ? notice.draftHandlerId : undefined,
            draftEventKey: anchorNodeId ? notice.draftEventKey : undefined,
            draftArgsKind: anchorNodeId ? notice.draftArgsKind : undefined,
            conflict: {
              currentSeq: latest && "seq" in latest && typeof latest.seq === "number" ? latest.seq : 0,
              currentValue: latest && "value" in latest ? latest.value : null,
              updatedBy:
                latest && "updatedBy" in latest && typeof latest.updatedBy === "string"
                  ? latest.updatedBy
                  : null,
            },
            originalOp: notice.retryOp,
            sourceNodeId: notice.sourceNodeId,
            anchorNodeId,
          };
          const nextConflicts = [
            ...refs.conflictNoticesRef.current.filter((item) => item.state !== notice.state),
            restored,
          ];
          refs.conflictNoticesRef.current = nextConflicts;
          setters.setConflictNotices(nextConflicts);
        } else {
          const rejInfo = buildRuleRejectionInfo(res.rejection.code, res.rejection.state);
          setters.setRuleRejection({
            kind: "rule",
            code: res.rejection.code,
            state: res.rejection.state,
            itemLabel: notice.itemLabel,
            message: rejInfo.message,
            closedBy: rejInfo.closedBy,
            isPoll: rejInfo.isPoll,
          });
        }
      }
    },
    [refs, setters, getLiveRuntime, applyRuntimeMutationFrame, dispatchWireOpToHost, buildRuleRejectionInfo],
  );

  const handleDismissRejection = useCallback(
    (opId?: string) => {
      if (opId) {
        refs.transportFailuresRef.current = refs.transportFailuresRef.current.filter(
          (t) => t.retryOp.opId !== opId,
        );
        setters.setTransportFailures(refs.transportFailuresRef.current);
      } else {
        setters.setRuleRejection(null);
        refs.transportFailuresRef.current = [];
        setters.setTransportFailures([]);
      }
    },
    [refs, setters],
  );

  const handleConflictKeepMine = useCallback(
    (targetState?: string) => {
      if (refs.cbRef.current.effectiveReadOnly || !refs.onlineRef.current) return;
      const list = refs.conflictNoticesRef.current;
      const c = targetState ? list.find((item) => item.state === targetState) : list[0];
      if (!c || c.draftUnaccepted) return;
      const rt = getLiveRuntime();
      if (!rt) return;
      const remaining = list.filter((item) => item.state !== c.state);
      refs.conflictNoticesRef.current = remaining;

      let opToSubmit: SharedOpRequest = c.originalOp;
      let probeFrame: V2SurfaceFrame | null = null;
      if (c.anchorNodeId) {
        const liveHandler = resolveLiveInputHandler(
          refs.lastRenderedRootRef.current,
          c.anchorNodeId,
          c.draftEventKey,
        );
        if (liveHandler.mounted) {
          if (!liveHandler.handlerId) {
            const restored = [...remaining, { ...c, draftUnaccepted: true }];
            refs.conflictNoticesRef.current = restored;
            setters.setConflictNotices(restored);
            return;
          }
          const probeArgs = buildInputProbeArgs(
            c.draftValue ?? "",
            c.draftArgsKind,
            liveHandler.eventKey ?? c.draftEventKey,
          );
          const probe: ConflictProbeCapture = {
            targetState: c.state,
            capturedOp: null,
            probeOpIds: [],
            probeDelayedRemoveOpIds: [],
          };
          refs.conflictProbeCaptureRef.current = probe;
          let probeError = false;
          try {
            const disp = rt.dispatch(liveHandler.handlerId, probeArgs);
            if (disp.frame) probeFrame = disp.frame;
            probeError = Boolean(disp.error);
          } finally {
            refs.conflictProbeCaptureRef.current = null;
            for (const pid of probe.probeOpIds) {
              const f = rt.cancelPendingOp(pid);
              if (f) probeFrame = f;
            }
            for (const did of probe.probeDelayedRemoveOpIds) {
              const f = rt.undoDelayedRemove(did);
              if (f) probeFrame = f;
            }
          }
          const emptyNumberZero = isEmptyNumberZeroCoercion(
            c.draftValue ?? "",
            isNumericConflictInput(
              c.draftKind,
              rt.declaration,
              c.state,
              refs.lastRenderedRootRef.current,
              c.anchorNodeId,
            ),
            probe.capturedOp,
          );
          if (probeError || !probe.capturedOp || emptyNumberZero) {
            if (probeFrame) applyRuntimeMutationFrame(rt, probeFrame);
            const restored = [...remaining, { ...c, draftUnaccepted: true }];
            refs.conflictNoticesRef.current = restored;
            setters.setConflictNotices(restored);
            return;
          }
          opToSubmit = probe.capturedOp;
        }
      }

      const freshOpId = `${opToSubmit.opId}_r${++refs.retrySeqRef.current}`;
      const res = rt.submitHostOp(
        { ...opToSubmit, opId: freshOpId, ifSeq: c.conflict.currentSeq },
        { sourceNodeId: c.sourceNodeId, opId: freshOpId },
      );
      if (res.ok) {
        setters.setConflictNotices(remaining);
        applyRuntimeMutationFrame(rt, res.frame ?? probeFrame);
        dispatchWireOpToHost(rt, res.wireOp, res.meta, undefined, false, {
          bindsInput: c.anchorNodeId !== undefined,
          draftText: c.draftValue,
          draftKind: c.draftKind,
          draftHandlerId: c.draftHandlerId,
          draftEventKey: c.draftEventKey,
          draftArgsKind: c.draftArgsKind,
          fromInputMismatch: c.anchorNodeId === undefined && c.sourceNodeId !== undefined,
        });
      } else {
        applyRuntimeMutationFrame(rt, res.frame ?? probeFrame);
        if (res.rejection.code === "conflict") {
          const latest = rt.confirmedViewerSnapshot.states[c.state];
          const refreshed: HostConflictNotice = {
            ...c,
            originalOp: opToSubmit,
            conflict: {
              currentSeq:
                latest && "seq" in latest && typeof latest.seq === "number"
                  ? latest.seq
                  : c.conflict.currentSeq,
              currentValue: latest && "value" in latest ? latest.value : c.conflict.currentValue,
              updatedBy:
                latest && "updatedBy" in latest && typeof latest.updatedBy === "string"
                  ? latest.updatedBy
                  : c.conflict.updatedBy,
            },
          };
          const restored = [...remaining, refreshed];
          refs.conflictNoticesRef.current = restored;
          setters.setConflictNotices(restored);
        } else {
          setters.setConflictNotices(remaining);
          const rejInfo = buildRuleRejectionInfo(res.rejection.code, res.rejection.state);
          setters.setRuleRejection({
            kind: "rule",
            code: res.rejection.code,
            state: res.rejection.state,
            itemLabel: c.itemLabel,
            message: rejInfo.message,
            closedBy: rejInfo.closedBy,
            isPoll: rejInfo.isPoll,
          });
        }
      }
    },
    [refs, setters, getLiveRuntime, applyRuntimeMutationFrame, dispatchWireOpToHost, buildRuleRejectionInfo],
  );

  const handleConflictDraftChange = useCallback(
    (nodeId: string, nextValue: string) => {
      const list = refs.conflictNoticesRef.current;
      if (!list.some((c) => c.anchorNodeId === nodeId)) return;
      const nextList = list.map((c) => {
        if (c.anchorNodeId !== nodeId) return c;
        const liveHandler = resolveLiveInputHandler(
          refs.lastRenderedRootRef.current,
          nodeId,
          c.draftEventKey,
        );
        const inert = liveHandler.mounted && !liveHandler.handlerId;
        return {
          ...c,
          draftValue: nextValue,
          ...(inert ? { draftUnaccepted: true } : {}),
        };
      });
      refs.conflictNoticesRef.current = nextList;
      setters.setConflictNotices(nextList);
    },
    [refs, setters],
  );

  const handleConflictUseTheirs = useCallback(
    (targetState?: string) => {
      const list = refs.conflictNoticesRef.current;
      const c = targetState ? list.find((item) => item.state === targetState) : list[0];
      if (!c) return;
      const remaining = list.filter((item) => item.state !== c.state);
      refs.conflictNoticesRef.current = remaining;
      setters.setConflictNotices(remaining);
      const rt = getLiveRuntime();
      if (!rt) return;
      applyRuntimeMutationFrame(rt, rt.clearStateFeedback(c.state));
    },
    [refs, setters, getLiveRuntime, applyRuntimeMutationFrame],
  );

  const handleUndoDelayedRemove = useCallback(
    (opId: string) => {
      const timer = refs.delayedTimersRef.current.get(opId);
      if (timer !== undefined) {
        clearTimeout(timer);
        refs.delayedTimersRef.current.delete(opId);
      }
      setters.setDelayedRemoves((prev) => prev.filter((d) => d.opId !== opId));
      const rt = getLiveRuntime();
      if (!rt) return;
      applyRuntimeMutationFrame(rt, rt.undoDelayedRemove(opId));
    },
    [refs, setters, getLiveRuntime, applyRuntimeMutationFrame],
  );

  const handleConfirmStage = useCallback(() => {
    if (refs.cbRef.current.effectiveReadOnly || !refs.onlineRef.current) return;
    const pending = refs.pendingStageConfirmRef.current;
    if (!pending) return;
    refs.pendingStageConfirmRef.current = null;
    setters.setPendingStageConfirm(null);
    const rt = getLiveRuntime();
    if (!rt || pending.runtime !== rt) return;
    if (!isStageConfirmStillValid(rt, pending)) {
      applyRuntimeMutationFrame(rt, rt.cancelPendingOp(pending.opId));
      return;
    }
    const localOp = rt.getPendingOps().find((o) => o.opId === pending.opId);
    const meta: LocalOpMeta = {
      localOp: localOp ?? {
        ...pending.wireOp,
        enqueuedAt: Date.now(),
      },
      isIrreversibleStageTransition: true,
      delayedRemove: false,
    };
    dispatchWireOpToHost(rt, pending.wireOp, meta);
  }, [refs, setters, getLiveRuntime, applyRuntimeMutationFrame, dispatchWireOpToHost]);

  const handleCancelStage = useCallback(() => {
    const pending = refs.pendingStageConfirmRef.current;
    if (!pending) return;
    refs.pendingStageConfirmRef.current = null;
    setters.setPendingStageConfirm(null);
    const rt = getLiveRuntime();
    if (!rt || pending.runtime !== rt) return;
    applyRuntimeMutationFrame(rt, rt.cancelPendingOp(pending.opId));
  }, [refs, setters, getLiveRuntime, applyRuntimeMutationFrame]);

  return {
    handleRetryTransport,
    handleDismissRejection,
    handleConflictKeepMine,
    handleConflictDraftChange,
    handleConflictUseTheirs,
    handleUndoDelayedRemove,
    handleConfirmStage,
    handleCancelStage,
  };
}
