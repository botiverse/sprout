/**
 * Constructs the `SproutRuntime` callbacks bag bound to a single card identity & runtime instance.
 */
import type {
  LocalPendingOp,
  SharedStateSpec,
  StageStateSpec,
} from "@sprout-build/protocol";
import type {
  LocalOpMeta,
  SproutRuntime,
  SproutRuntimeCallbacks,
  V2SurfaceFrame,
} from "@sprout-build/core";
import { formatStageConsequence } from "../hostState.js";
import {
  MAX_STAGE_NAME_CHARS,
  formatStageConfirmTitle,
  formatStageFallbackAction,
  sanitizeHostDisplayText,
} from "../hostText.js";
import type { HostDelayedRemoveItem } from "../staticTypes.js";
import type {
  ActiveStageConfirm,
  RuntimeBinding,
  SproutCoreModule,
  ViewMutableRefs,
  ViewStateSetters,
} from "./types.js";
import type { OpSettlementApi } from "./useOpSettlement.js";
import {
  findVNodeItemLabel,
  isEmptyNumberZeroCoercion,
  isNumericConflictInput,
  resolveRemovedItemLabel,
} from "./vnodeHelpers.js";

export interface BuildRuntimeCallbacksParams {
  readonly getRuntime: () => SproutRuntime;
  readonly isCancelled: () => boolean;
  readonly isFlushingOnUnmount: () => boolean;
  readonly capturedIdentityKey: string;
  readonly binding: RuntimeBinding;
  readonly mod: SproutCoreModule;
  readonly activeDelayed: Map<string, ReturnType<typeof setTimeout>>;
  readonly refs: ViewMutableRefs;
  readonly setters: ViewStateSetters;
  readonly settlement: OpSettlementApi;
}

export function buildRuntimeCallbacks(
  params: BuildRuntimeCallbacksParams,
): SproutRuntimeCallbacks {
  const {
    getRuntime,
    isCancelled,
    isFlushingOnUnmount,
    capturedIdentityKey,
    binding,
    mod,
    activeDelayed,
    refs,
    setters,
    settlement,
  } = params;

  return {
    onSharedOp: (wireOp, meta: LocalOpMeta) => {
      const rt = getRuntime();
      if (refs.committedIdentityRef.current !== capturedIdentityKey) return;
      const flushing = isFlushingOnUnmount();
      if (!flushing && refs.runtimeRef.current !== rt) return;
      const probe = refs.conflictProbeCaptureRef.current;
      if (probe) {
        probe.probeOpIds.push(wireOp.opId);
        if (wireOp.state === probe.targetState) {
          probe.capturedOp = wireOp;
        }
        return;
      }
      const activeInput = refs.activeDispatchInputRef.current;
      if (
        activeInput?.isTextChange &&
        refs.conflictNoticesRef.current.some(
          (c) =>
            c.state === wireOp.state &&
            c.anchorNodeId === activeInput.nodeId &&
            isEmptyNumberZeroCoercion(
              activeInput.text,
              isNumericConflictInput(
                c.draftKind,
                rt.declaration,
                wireOp.state,
                refs.lastRenderedRootRef.current ?? refs.preDispatchRootRef.current,
                c.anchorNodeId,
              ),
              wireOp,
            ),
        )
      ) {
        refs.activeDispatchSuppressedOpsRef.current?.push(wireOp.opId);
        return;
      }
      refs.activeDispatchEmittedOpsRef.current?.set(wireOp.state, wireOp);
      if (
        !flushing &&
        meta.isIrreversibleStageTransition &&
        refs.cbRef.current.confirmIrreversibleStage
      ) {
        const prevConfirm = refs.pendingStageConfirmRef.current;
        if (prevConfirm && prevConfirm.opId !== wireOp.opId && prevConfirm.runtime === rt) {
          rt.cancelPendingOp(prevConfirm.opId);
        }

        const stSpec = rt.declaration.shared[wireOp.state] as StageStateSpec | undefined;
        const targetStage = wireOp.op.type === "advance" ? wireOp.op.to : "";
        const locksStates = stSpec?.locks?.[targetStage] ?? [];
        const lockedKinds: SharedStateSpec["kind"][] = [];
        for (const key of locksStates) {
          const lockedSpec = rt.declaration.shared[key];
          if (lockedSpec) lockedKinds.push(lockedSpec.kind);
        }
        const title = formatStageConfirmTitle(targetStage, refs.cbRef.current.locale);
        const actionLabel = formatStageFallbackAction(targetStage, refs.cbRef.current.locale);
        const consequence = formatStageConsequence(lockedKinds, refs.cbRef.current.locale);
        const nextConfirm: ActiveStageConfirm = {
          opId: wireOp.opId,
          state: wireOp.state,
          targetStage,
          title,
          actionLabel,
          consequence,
          wireOp,
          locksStates,
          runtime: rt,
        };
        refs.pendingStageConfirmRef.current = nextConfirm;
        setters.setPendingStageConfirm(nextConfirm);
        return;
      }
      settlement.dispatchWireOpToHost(rt, wireOp, meta, binding, flushing);
    },
    onLocalOpRejected: (rej, sourceNodeId) => {
      const rt = getRuntime();
      if (
        refs.runtimeRef.current !== rt ||
        refs.committedIdentityRef.current !== capturedIdentityKey
      ) {
        return;
      }
      if (refs.conflictProbeCaptureRef.current) return;
      refs.rejectedInDispatchRef.current = true;
      if (rej.code === "conflict") {
        setters.setRuleRejection(null);
        return;
      }
      const activeInput = refs.activeDispatchInputRef.current;
      if (
        activeInput?.isTextChange &&
        refs.conflictNoticesRef.current.some(
          (c) => c.state === rej.state && c.anchorNodeId === activeInput.nodeId,
        )
      ) {
        return;
      }
      const localItemLabel =
        findVNodeItemLabel(
          refs.preDispatchRootRef.current ?? refs.lastRenderedRootRef.current,
          sourceNodeId,
        ) ?? (sanitizeHostDisplayText(rej.state, MAX_STAGE_NAME_CHARS) || undefined);
      const rejInfo = settlement.buildRuleRejectionInfo(rej.code, rej.state);
      setters.setRuleRejection({
        kind: "rule",
        code: rej.code,
        state: rej.state,
        itemLabel: localItemLabel,
        message: rejInfo.message,
        closedBy: rejInfo.closedBy,
        isPoll: rejInfo.isPoll,
      });
    },
    onDelayedRemoveQueued: (localOp: LocalPendingOp) => {
      const rt = getRuntime();
      if (
        isCancelled() ||
        refs.runtimeRef.current !== rt ||
        refs.committedIdentityRef.current !== capturedIdentityKey
      ) {
        return;
      }
      if (refs.conflictProbeCaptureRef.current) {
        refs.conflictProbeCaptureRef.current.probeDelayedRemoveOpIds.push(localOp.opId);
        return;
      }
      const itemId =
        localOp.op.type === "remove" && "id" in localOp.op ? localOp.op.id : "";
      const delay = Math.max(0, refs.cbRef.current.delayedRemoveMs);
      const itemLabel = resolveRemovedItemLabel(
        rt,
        refs.preDispatchRootRef.current ?? refs.lastRenderedRootRef.current,
        localOp.state,
        itemId,
      );
      const entry: HostDelayedRemoveItem = {
        opId: localOp.opId,
        state: localOp.state,
        itemId,
        itemLabel,
        enqueuedAt: localOp.enqueuedAt,
        expiresAt: localOp.enqueuedAt + delay,
      };
      setters.setDelayedRemoves((prev) => [...prev.filter((d) => d.opId !== localOp.opId), entry]);
      const timer = setTimeout(() => {
        activeDelayed.delete(localOp.opId);
        if (
          isCancelled() ||
          refs.runtimeRef.current !== rt ||
          refs.committedIdentityRef.current !== capturedIdentityKey
        ) {
          rt.undoDelayedRemove(localOp.opId);
          return;
        }
        setters.setDelayedRemoves((prev) => prev.filter((d) => d.opId !== localOp.opId));
        if (!refs.onlineRef.current || refs.cbRef.current.effectiveReadOnly) {
          settlement.applyRuntimeMutationFrame(rt, rt.undoDelayedRemove(localOp.opId));
          return;
        }
        rt.flushDelayedRemove(localOp.opId);
      }, delay);
      activeDelayed.set(localOp.opId, timer);
    },
    onDelayedRemoveCancelled: (localOp) => {
      const t = activeDelayed.get(localOp.opId);
      if (t !== undefined) {
        clearTimeout(t);
        activeDelayed.delete(localOp.opId);
      }
      setters.setDelayedRemoves((prev) => prev.filter((d) => d.opId !== localOp.opId));
    },
    onDraft: (text) => {
      const rt = getRuntime();
      if (refs.conflictProbeCaptureRef.current) return;
      if (
        refs.runtimeRef.current === rt &&
        refs.committedIdentityRef.current === capturedIdentityKey
      ) {
        binding.onDraft?.(text);
      }
    },
    onOpenLink: (url) => {
      const rt = getRuntime();
      if (refs.conflictProbeCaptureRef.current) return;
      if (
        refs.runtimeRef.current === rt &&
        refs.committedIdentityRef.current === capturedIdentityKey
      ) {
        binding.onOpenLink?.(url);
      }
    },
    onHostAction: (action, actionParams) => {
      const rt = getRuntime();
      if (refs.conflictProbeCaptureRef.current) return Promise.reject(new Error("Host action not sent"));
      if (
        refs.runtimeRef.current === rt &&
        refs.committedIdentityRef.current === capturedIdentityKey
      ) {
        const handler = binding.onHostAction;
        if (!handler) return Promise.reject(new Error(`No host handler for "${action}"`));
        return handler(action, actionParams);
      }
      return Promise.reject(new Error("Card is no longer active"));
    },
    onAsyncFrame: (frame) => {
      if (isCancelled()) return;
      settlement.applyRuntimeMutationFrame(getRuntime(), frame);
    },
    onLog: (level, msg) => {
      const rt = getRuntime();
      if (
        refs.runtimeRef.current === rt &&
        refs.committedIdentityRef.current === capturedIdentityKey
      ) {
        binding.onLog?.(level, msg);
      }
    },
    onEvict: (lastFrame: V2SurfaceFrame | null) => {
      const rt = getRuntime();
      if (
        isCancelled() ||
        !lastFrame ||
        refs.runtimeRef.current !== rt ||
        refs.committedIdentityRef.current !== capturedIdentityKey
      ) {
        return;
      }
      if (settlement.hasUnconfirmedHostState(rt, lastFrame)) return;
      const snap = mod.toStaticTreeSnapshot(lastFrame);
      if (snap) {
        setters.setEvictedSnapshot({ identityKey: capturedIdentityKey, snapshot: snap });
        settlement.emitStaticSnapshotIfChanged(rt, lastFrame);
      }
    },
  };
}
