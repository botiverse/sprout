import type { Diagnostic } from "../types.js";
import type { V2SurfaceFrame } from "../vnodeSanitize.js";
import {
  errorFrom,
  finalizeFrame,
  flushCallbacks,
  invalidateSandbox,
  syncSharedToSandboxAndRender,
  syncSharedToSandboxAndRenderStrict,
  withActiveSandbox,
} from "./sandboxHost.js";
import { buildGuestSharedPayloadJson, recomputeProjection } from "./sharedOps.js";
import {
  ensureLastFrameFingerprint,
  flushPendingDiagnostics,
  isRuntimeHydrated,
} from "./state.js";
import type { RuntimeState } from "./state.js";
import { frameFingerprint, isInterruptedSandboxError } from "./types.js";
import type { DispatchOptions, DispatchRollbackLog, SproutRuntimeUpdateResult } from "./types.js";

/**
 * Dispatches a user event handler by its deterministic string `handlerId`
 * with LRU click-replay safety and transactional side-effect rollback.
 */
export function executeDispatch(
  s: RuntimeState,
  handlerId: string,
  args: readonly unknown[] = [],
  opts: DispatchOptions = {},
): SproutRuntimeUpdateResult {
  if (s.disposed || !s.compiledCode) {
    const error = {
      code: "RUNTIME_ERROR" as const,
      message: s.disposed
        ? "Cannot dispatch event on a disposed runtime."
        : "Cannot dispatch event before source has been compiled.",
    };
    return {
      frame: null,
      declaration: s.currentDeclaration,
      replayed: false,
      error,
      diagnostics: [{ code: error.code, message: error.message }],
    };
  }
  if (s.sandboxDepth > 0) {
    const error = {
      code: "RUNTIME_ERROR" as const,
      message: "Re-entrant dispatch() is not allowed while the sandbox is executing.",
    };
    return {
      frame: s.lastFrame,
      declaration: s.currentDeclaration,
      replayed: false,
      error,
      diagnostics: [{ code: error.code, message: error.message }],
    };
  }

  if (
    opts.expectedRevision !== undefined &&
    s.lastFrame !== null &&
    opts.expectedRevision !== s.lastFrame.revision
  ) {
    return {
      frame: s.lastFrame,
      declaration: s.currentDeclaration,
      replayed: false,
      staleFrame: true,
      diagnostics: [],
    };
  }

  const seenFingerprint = ensureLastFrameFingerprint(s);
  const wasStaleWhileEvicted = s.staleWhileEvicted;
  const wasLocalStateTouched = s.hadTouchedLocalState;
  const wasSandboxRanAfterInitialRender = s.sandboxRanAfterInitialRender;
  const revBefore = s.hostRevision;

  const prevSuppress = s.suppressAutoDeferredSync;
  const prevRollback = s.activeDispatchRollback;
  const prevStaged = s.stagedEffects;

  const dispatchRollback: DispatchRollbackLog = {
    addedOpIds: new Set(),
    touchedErrorStates: new Map(),
    touchedConflictStates: new Map(),
  };
  const staged: Array<() => void> = [];

  s.activeDispatchRollback = dispatchRollback;
  s.stagedEffects = staged;
  s.suppressAutoDeferredSync = true;
  s.sharedOpsInDispatch = 0;
  s.rateLimitedInDispatch = false;
  s.openLinksInDispatch = 0;
  s.openLinkRateLimitedInDispatch = false;
  s.draftsInDispatch = 0;
  s.draftRateLimitedInDispatch = false;
  s.hostActionsInDispatch = 0;
  s.hostActionCountsInDispatch = Object.create(null);
  s.hostActionRateLimitedInDispatch = false;
  s.lastDispatchStoppedPropagation = false;
  s.lastDispatchDefaultPrevented = false;
  s.pendingDiagnostics = [];

  let skippedReplayFrame: V2SurfaceFrame | null = null;
  let frame: V2SurfaceFrame | null = null;
  let dispatchDiags: Diagnostic[] = [];
  const callbackErrors: Diagnostic[] = [];
  let postFlushError: SproutRuntimeUpdateResult["error"] | undefined;
  let postFlushStale = false;

  try {
    try {
      const raw = withActiveSandbox(s, (sandbox, didRehydrate) => {
        if (didRehydrate) {
          const rehydratedRaw = sandbox.render();
          const rehydratedFrame = finalizeFrame(s, rehydratedRaw);
          const rehydratedFp = frameFingerprint(rehydratedFrame);
          s.staleWhileEvicted = false;
          const treeMatchesSeen = seenFingerprint !== null && rehydratedFp === seenFingerprint;
          if (
            wasStaleWhileEvicted ||
            wasLocalStateTouched ||
            wasSandboxRanAfterInitialRender ||
            !treeMatchesSeen
          ) {
            // Fresh re-hydration render just completed with nothing else executed yet.
            s.sandboxRanAfterInitialRender = false;
            skippedReplayFrame = rehydratedFrame;
            return null;
          }
        }
        s.inDispatch = true;
        s.sandboxRanAfterInitialRender = true;
        try {
          return sandbox.dispatch(handlerId, args, s.requireTrustedEvents);
        } finally {
          s.inDispatch = false;
        }
      });

      s.stagedEffects = prevStaged;
      s.activeDispatchRollback = prevRollback;

      if (skippedReplayFrame !== null) {
        const freshFrame: V2SurfaceFrame = skippedReplayFrame;
        return {
          frame: freshFrame,
          declaration: s.currentDeclaration,
          replayed: false,
          staleFrame: true,
          diagnostics: freshFrame.diagnostics ?? [],
        };
      }

      dispatchDiags = flushPendingDiagnostics(s);
      if (s.deferredSyncPending) {
        // A snapshot/confirm/reject arrived re-entrantly (e.g. from `onLog`) during dispatch:
        // render the fresh authoritative state once in its own per-phase budget.
        s.deferredSyncPending = false;
        frame = syncSharedToSandboxAndRenderStrict(s, dispatchDiags);
      } else if (raw !== null) {
        frame = finalizeFrame(s, raw, dispatchDiags);
      }
      if (!s.paused) {
        s.userInteracted = true;
        s.pool?.setPriority(s.poolKey, "interactive");
      }
    } catch (err) {
      s.inDispatch = false;
      s.stagedEffects = prevStaged;
      s.activeDispatchRollback = prevRollback;

      // Scoped rollback: undo ONLY ops & error/conflict entries created by THIS dispatch.
      const hadAddedOps = dispatchRollback.addedOpIds.size > 0;
      if (hadAddedOps) {
        s.pendingOps = s.pendingOps.filter((op) => !dispatchRollback.addedOpIds.has(op.opId));
        for (const id of dispatchRollback.addedOpIds) {
          s.delayedRemoveOpIds.delete(id);
        }
      }
      for (const [state, prevCode] of dispatchRollback.touchedErrorStates) {
        if (prevCode === undefined) delete s.lastErrors[state];
        else s.lastErrors[state] = prevCode;
      }
      for (const [state, prevConflict] of dispatchRollback.touchedConflictStates) {
        if (prevConflict === undefined) delete s.conflicts[state];
        else s.conflicts[state] = prevConflict;
      }
      recomputeProjection(s);

      const hadDeferredHostSync = s.deferredSyncPending;
      s.deferredSyncPending = false;
      const preErrorDiags = flushPendingDiagnostics(s);
      const error = errorFrom(s, err, s.strictSource);

      if (isInterruptedSandboxError(err)) {
        invalidateSandbox(s);
        if (hadDeferredHostSync) {
          s.staleWhileEvicted = true;
        }
      } else if (isRuntimeHydrated(s) && !s.disposed) {
        if (hadDeferredHostSync) {
          syncSharedToSandboxAndRender(s);
        } else if (hadAddedOps || dispatchRollback.touchedErrorStates.size > 0) {
          try {
            withActiveSandbox(
              s,
              (sandbox) => {
                sandbox.setSharedV2(buildGuestSharedPayloadJson(s), false);
              },
              true,
            );
          } catch {
            invalidateSandbox(s);
          }
        }
      }

      return {
        frame: s.lastFrame,
        declaration: s.currentDeclaration,
        replayed: false,
        error,
        ...(s.lastDispatchStoppedPropagation ? { stoppedPropagation: true } : {}),
        ...(s.lastDispatchDefaultPrevented ? { defaultPrevented: true } : {}),
        diagnostics: [
          ...s.compileDiagnostics,
          ...preErrorDiags,
          {
            code: error.code,
            message: error.message,
            ...(error.line !== undefined ? { line: error.line, column: error.column } : {}),
          },
        ],
      };
    }

    // Flush staged side-effect callbacks OUTSIDE the rollback `try/catch` AFTER QuickJS has
    // exited and host state is committed.
    if (!s.disposed) {
      flushCallbacks(s, staged, { stopOnDispose: true, collectErrors: callbackErrors });
    }

    if (
      s.deferredSyncPending &&
      !s.disposed &&
      s.flushCallbackDepth === 0 &&
      s.sandboxDepth === 0
    ) {
      s.deferredSyncPending = false;
      if (isRuntimeHydrated(s)) {
        try {
          const synced = syncSharedToSandboxAndRenderStrict(s);
          if (synced !== null) frame = synced;
        } catch (syncErr) {
          if (isInterruptedSandboxError(syncErr)) {
            invalidateSandbox(s);
            s.staleWhileEvicted = true;
          }
          postFlushError = errorFrom(s, syncErr, s.strictSource);
          callbackErrors.push({
            code: postFlushError.code,
            message: postFlushError.message,
            ...(postFlushError.line !== undefined
              ? { line: postFlushError.line, column: postFlushError.column }
              : {}),
          });
        }
      } else {
        s.staleWhileEvicted = true;
        postFlushStale = true;
      }
    }

    if (!s.disposed && !isRuntimeHydrated(s) && s.staleWhileEvicted) {
      postFlushStale = true;
    }

    const frameUpdated = frame !== null || s.hostRevision !== revBefore;
    const finalFrame = s.disposed ? frame : (frameUpdated ? s.lastFrame : null);
    const baseDiagnostics = finalFrame?.diagnostics ?? dispatchDiags;
    const diagnostics =
      callbackErrors.length > 0 ? [...baseDiagnostics, ...callbackErrors] : baseDiagnostics;
    return {
      frame: finalFrame,
      declaration: s.currentDeclaration,
      replayed: true,
      ...(s.lastDispatchStoppedPropagation ? { stoppedPropagation: true } : {}),
      ...(s.lastDispatchDefaultPrevented ? { defaultPrevented: true } : {}),
      ...(postFlushStale ? { staleFrame: true } : {}),
      ...(postFlushError ? { error: postFlushError } : {}),
      diagnostics,
    };
  } finally {
    s.inDispatch = false;
    s.suppressAutoDeferredSync = prevSuppress;
    s.stagedEffects = prevStaged;
    s.activeDispatchRollback = prevRollback;
    s.sharedOpsInDispatch = 0;
    s.rateLimitedInDispatch = false;
    s.openLinksInDispatch = 0;
    s.openLinkRateLimitedInDispatch = false;
    s.draftsInDispatch = 0;
    s.draftRateLimitedInDispatch = false;
    s.hostActionsInDispatch = 0;
    s.hostActionCountsInDispatch = Object.create(null);
    s.hostActionRateLimitedInDispatch = false;
  }
}
