import { sourcePositionOf } from "@sprout-build/compiler";
import { classifyDomApiError } from "../modules.js";
import { createSandbox } from "../sandbox.js";
import type { RawGuestFrame, Sandbox } from "../sandbox.js";
import { isSafeHttpUrl } from "../types.js";
import type { Diagnostic } from "../types.js";
import { sanitizeV2Frame } from "../vnodeSanitize.js";
import type { V2SurfaceFrame } from "../vnodeSanitize.js";
import { buildGuestSharedPayloadJson, handleGuestSharedOp } from "./sharedOps.js";
import {
  ensureLastFrameFingerprint,
  flushPendingDiagnostics,
  isRuntimeHydrated,
  pushDiag,
  stageOrInvoke,
} from "./state.js";
import type { RuntimeState } from "./state.js";
import {
  MAX_HOST_ACTION_RESULT_CHARS,
  isInterruptedSandboxError,
  isSandboxError,
  safeErrorMessage,
} from "./types.js";

export function createFreshSandbox(s: RuntimeState): Sandbox {
  const sb = createSandbox(
    {
      onLog: (level, msg) => s.callbacks.onLog?.(level, msg),
      onDraft: (text) => {
        if (!s.inDispatch) {
          pushDiag(s, "ORIGIN_DENIED", "host.chat.draft is only allowed during user event dispatch");
          return;
        }
        if (s.streaming) {
          pushDiag(s, "ORIGIN_DENIED", "host.chat.draft is disabled while streaming");
          return;
        }
        if (s.draftsInDispatch >= s.maxDraftsPerDispatch) {
          if (!s.draftRateLimitedInDispatch) {
            s.draftRateLimitedInDispatch = true;
            pushDiag(s, "RATE_LIMITED", `At most ${s.maxDraftsPerDispatch} host.chat.draft call(s) per user event`);
          }
          return;
        }
        s.draftsInDispatch++;
        stageOrInvoke(s, () => {
          if (!s.disposed) s.callbacks.onDraft?.(text);
        });
      },
      onOpenLink: (url) => {
        if (!s.inDispatch) {
          pushDiag(s, "ORIGIN_DENIED", "host.openLink is only allowed during user event dispatch");
          return;
        }
        if (s.streaming) {
          pushDiag(s, "ORIGIN_DENIED", "host.openLink is disabled while streaming");
          return;
        }
        if (!isSafeHttpUrl(url)) {
          pushDiag(s, "RESOURCE_BLOCKED", "host.openLink requires a valid http(s) URL");
          return;
        }
        if (s.openLinksInDispatch >= s.maxOpenLinksPerDispatch) {
          if (!s.openLinkRateLimitedInDispatch) {
            s.openLinkRateLimitedInDispatch = true;
            pushDiag(s, "RATE_LIMITED", `At most ${s.maxOpenLinksPerDispatch} host.openLink call(s) per user event`);
          }
          return;
        }
        s.openLinksInDispatch++;
        stageOrInvoke(s, () => {
          if (!s.disposed) s.callbacks.onOpenLink?.(url);
        });
      },
      onHostInvoke: (action, params) => {
        if (!s.inDispatch) {
          const msg = `host.invoke("${action}") is only allowed during user event dispatch`;
          pushDiag(s, "ORIGIN_DENIED", msg);
          return msg;
        }
        if (s.streaming) {
          const msg = `host.invoke("${action}") is disabled while streaming`;
          pushDiag(s, "ORIGIN_DENIED", msg);
          return msg;
        }
        const manifestActions = s.manifest?.actions;
        if (manifestActions && !Object.hasOwn(manifestActions, action)) {
          const msg = `host.invoke("${action}") is not declared in HostManifest`;
          pushDiag(s, "ORIGIN_DENIED", msg);
          return msg;
        }
        const actionMax = manifestActions?.[action]?.maxPerEvent;
        const prevActionCount = s.hostActionCountsInDispatch[action] ?? 0;
        if (
          s.hostActionsInDispatch >= s.maxHostActionsPerDispatch ||
          (actionMax !== undefined && prevActionCount >= actionMax)
        ) {
          const msg = `host.invoke("${action}") exceeded per-event action limit`;
          if (!s.hostActionRateLimitedInDispatch) {
            s.hostActionRateLimitedInDispatch = true;
            pushDiag(s, "RATE_LIMITED", msg);
          }
          return msg;
        }
        s.hostActionsInDispatch++;
        s.hostActionCountsInDispatch[action] = prevActionCount + 1;
        const id = ++s.hostInvokeSeq;
        const epoch = s.sandboxEpoch;
        stageOrInvoke(s, () => {
          if (!s.disposed) runHostAction(s, id, epoch, action, params);
        });
        return id;
      },
      onEndEvent: (stoppedPropagation, defaultPrevented) => {
        // Drop host `inDispatch` immediately after event handler returns, BEFORE post-handler
        // `renderTree()` + `flushEffects()` run inside `__dispatch` (defense-in-depth P0-5).
        s.inDispatch = false;
        if (stoppedPropagation) s.lastDispatchStoppedPropagation = true;
        if (defaultPrevented) s.lastDispatchDefaultPrevented = true;
      },
      onSharedOp: (intent) => handleGuestSharedOp(s, intent),
      onDenied: (what, origin, detail) => {
        pushDiag(
          s,
          "ORIGIN_DENIED",
          `${what} (${detail || "action"}) denied outside user event (origin: ${origin})`,
        );
      },
    },
    {
      now: s.now,
      isolated: s.sandboxOpts.isolated,
      memoryLimit: s.sandboxOpts.memoryLimit,
      maxStackSize: s.sandboxOpts.maxStackSize,
      maxInterruptTicks: s.sandboxOpts.maxInterruptTicks,
      budgetMs: s.sandboxOpts.budgetMs,
    },
  );

  s.sandboxEpoch++;
  if (s.componentNames.length > 0) sb.defineComponents(s.componentNames);
  if (s.allowImports) sb.setImportsEnabled(true);
  if (Object.keys(s.virtualModules).length > 0) sb.registerVirtualModules(s.virtualModules);
  if (Object.keys(s.registeredModules).length > 0) sb.registerModules(s.registeredModules);
  if (s.chatContext !== null) sb.setChatContext(s.chatContext);
  if (s.hostDataJson !== null) sb.setHostData(s.hostDataJson);
  if (s.reducedMotion) sb.setReducedMotion(true);
  if (s.colorScheme !== "light") sb.setColorScheme(s.colorScheme);
  sb.setSharedV2(buildGuestSharedPayloadJson(s), false);
  return sb;
}

type HostActionOutcome = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string };

function errorText(err: unknown): string {
  const msg = safeErrorMessage(err);
  return (msg || "Host action failed").slice(0, 500);
}

/**
 * Runs the host `onHostAction` handler for an accepted `host.invoke()` and delivers its (possibly
 * async) result back to the guest promise. Synchronous throws still propagate to the caller's
 * `flushCallbacks` (logged as a host callback error) after the guest is told.
 */
function runHostAction(s: RuntimeState, id: number, epoch: number, action: string, params: unknown): void {
  const handler = s.callbacks.onHostAction;
  if (!handler) {
    queueSettle(s, id, epoch, { ok: false, error: `No host handler for "${action}"` });
    return;
  }
  let ret: unknown;
  try {
    ret = handler(action, params);
  } catch (err) {
    queueSettle(s, id, epoch, { ok: false, error: errorText(err) });
    throw err;
  }
  Promise.resolve(ret).then(
    (value) => settleHostAction(s, id, epoch, { ok: true, value }),
    (err: unknown) => settleHostAction(s, id, epoch, { ok: false, error: errorText(err) }),
  );
}

function queueSettle(s: RuntimeState, id: number, epoch: number, outcome: HostActionOutcome): void {
  void Promise.resolve().then(() => settleHostAction(s, id, epoch, outcome));
}

function serializeOutcome(outcome: HostActionOutcome): string {
  if (!outcome.ok) return JSON.stringify({ ok: false, error: outcome.error });
  if (outcome.value === undefined) return '{"ok":true}';
  let json: string | undefined;
  try {
    json = JSON.stringify({ ok: true, value: outcome.value });
  } catch {
    json = undefined;
  }
  if (json === undefined) return JSON.stringify({ ok: false, error: "Host action result is not JSON-serializable" });
  if (json.length > MAX_HOST_ACTION_RESULT_CHARS) {
    return JSON.stringify({ ok: false, error: `Host action result exceeds ${MAX_HOST_ACTION_RESULT_CHARS} characters` });
  }
  return json;
}

function settleHostAction(s: RuntimeState, id: number, epoch: number, outcome: HostActionOutcome): void {
  // The guest promise lives in one QuickJS context: drop results for disposed/evicted/replaced sandboxes.
  if (s.disposed || epoch !== s.sandboxEpoch || !isRuntimeHydrated(s)) return;
  if (s.sandboxDepth > 0 || s.flushCallbackDepth > 0) {
    queueSettle(s, id, epoch, outcome);
    return;
  }
  const frame = runGuardedRender(s, (sandbox) => sandbox.settleInvoke(id, serializeOutcome(outcome)));
  if (frame) {
    try {
      s.callbacks.onAsyncFrame?.(frame);
    } catch (err) {
      try {
        s.callbacks.onLog?.("error", `Host callback error: ${safeErrorMessage(err)}`);
      } catch {
        // Never let a throwing `onLog` escape a microtask.
      }
    }
  }
}

export function invalidateSandbox(s: RuntimeState): void {
  ensureLastFrameFingerprint(s);
  s.isHydrated = false;
  if (s.pool) {
    s.pool.release(s.poolKey);
  } else if (s.standaloneSandbox) {
    if (s.sandboxDepth > 0) {
      s.pendingStandaloneDispose = true;
    } else {
      s.standaloneSandbox.unmount();
      s.standaloneSandbox.dispose();
      s.standaloneSandbox = null;
    }
  }
}

export function handleUnguardedSandboxError(s: RuntimeState, err: unknown): void {
  if (isInterruptedSandboxError(err)) {
    invalidateSandbox(s);
    s.staleWhileEvicted = true;
  }
  const msg = safeErrorMessage(err);
  try {
    s.callbacks.onLog?.("error", msg);
  } catch {
    // Never allow a throwing `onLog` to break sandbox error handling.
  }
}

export function finalizeFrame(
  s: RuntimeState,
  raw: RawGuestFrame,
  preflushedDiags?: Diagnostic[],
): V2SurfaceFrame {
  s.usesColorScheme = raw.usesColorScheme === true;
  s.hadTouchedLocalState = raw.hasTouchedLocalState === true;
  const extra = [
    ...s.compileDiagnostics,
    ...(preflushedDiags ?? flushPendingDiagnostics(s)),
  ];
  // Assign a strictly monotonic host-owned revision so re-hydration never reuses old
  // frame numbers and guest code can never forge revision values.
  const nextRevision = ++s.hostRevision;
  const frame = sanitizeV2Frame(
    { ...raw, revision: nextRevision },
    {
      components: s.components,
      stateSeq: s.projection.snapshot.seq,
      scopeId: s.scopeId,
      messageId: s.messageId,
      ...(s.strictSourceHash !== undefined ? { sourceHash: s.strictSourceHash } : {}),
      resolveResource: s.resolveResource,
      resourcePolicy: s.resourcePolicy,
      pendingStates: s.projection.pendingStates,
      pendingNodeIds: s.projection.pendingNodeIds,
      lockedStates: s.projection.snapshot.lockedStates,
      maxNodes: s.limits.maxNodes,
      maxDepth: s.limits.maxDepth,
      maxTextLength: s.limits.maxTextLength,
      maxFrameTextChars: s.limits.maxFrameTextChars,
    },
  );

  const mergedDiagnostics =
    extra.length > 0 ? [...extra, ...(frame.diagnostics ?? [])] : frame.diagnostics;
  const finalFrame: V2SurfaceFrame = mergedDiagnostics
    ? { ...frame, diagnostics: mergedDiagnostics }
    : frame;
  s.frameStaleAfterRenderError = false;
  s.lastFrame = finalFrame;
  // Computed lazily on eviction/invalidation/rehydration instead of serializing every 60fps frame.
  s.lastFrameFingerprint = null;
  return finalFrame;
}

export function runGuardedRender(
  s: RuntimeState,
  fn: (sandbox: Sandbox) => RawGuestFrame | null,
  preflushedDiags?: Diagnostic[],
): V2SurfaceFrame | null {
  try {
    s.sandboxRanAfterInitialRender = true;
    const raw = withActiveSandbox(s, (sandbox) => fn(sandbox));
    return raw ? finalizeFrame(s, raw, preflushedDiags) : null;
  } catch (err) {
    s.frameStaleAfterRenderError = true;
    handleUnguardedSandboxError(s, err);
    return null;
  }
}

export function syncSharedToSandboxAndRender(
  s: RuntimeState,
  preflushedDiags?: Diagnostic[],
): V2SurfaceFrame | null {
  if (!s.compiledCode || !isRuntimeHydrated(s) || s.disposed) return null;
  return runGuardedRender(
    s,
    (sandbox) => sandbox.setSharedV2(buildGuestSharedPayloadJson(s), true),
    preflushedDiags,
  );
}

export function syncSharedToSandboxAndRenderStrict(
  s: RuntimeState,
  preflushedDiags?: Diagnostic[],
): V2SurfaceFrame | null {
  if (!s.compiledCode || !isRuntimeHydrated(s) || s.disposed) return null;
  s.sandboxRanAfterInitialRender = true;
  const raw = withActiveSandbox(s, (sandbox) =>
    sandbox.setSharedV2(buildGuestSharedPayloadJson(s), true),
  );
  return raw ? finalizeFrame(s, raw, preflushedDiags) : null;
}

export function flushCallbacks(
  s: RuntimeState,
  list: Array<() => void>,
  opts: { stopOnDispose?: boolean; collectErrors?: Diagnostic[] } = {},
): void {
  if (list.length === 0) return;
  s.flushCallbackDepth++;
  try {
    for (const fn of list) {
      if (opts.stopOnDispose && s.disposed) break;
      try {
        fn();
      } catch (err) {
        const msg = `Host callback error: ${safeErrorMessage(err)}`;
        opts.collectErrors?.push({ code: "RUNTIME_ERROR", message: msg });
        try {
          s.callbacks.onLog?.("error", msg);
        } catch {
          // Never let a throwing `onLog` abort remaining host callbacks.
        }
      }
    }
  } finally {
    s.flushCallbackDepth--;
    if (
      s.flushCallbackDepth === 0 &&
      s.sandboxDepth === 0 &&
      !s.suppressAutoDeferredSync &&
      s.deferredSyncPending &&
      !s.disposed
    ) {
      s.deferredSyncPending = false;
      if (isRuntimeHydrated(s)) {
        syncSharedToSandboxAndRender(s);
      } else {
        s.staleWhileEvicted = true;
      }
    }
  }
}

export function withActiveSandbox<T>(
  s: RuntimeState,
  fn: (sandbox: Sandbox, didRehydrate: boolean) => T,
  skipAutoLoad = false,
  touch = true,
): T {
  const run = (sb: Sandbox, rehydratedFromPool: boolean): T => {
    s.sandboxDepth++;
    try {
      let didRehydrate = false;
      if (!s.isHydrated) {
        s.isHydrated = true;
        if (!skipAutoLoad && (rehydratedFromPool || s.compiledCode !== null) && s.compiledCode) {
          sb.setSharedV2(buildGuestSharedPayloadJson(s), false);
          sb.load(s.compiledCode, false);
          didRehydrate = true;
        }
      }
      return fn(sb, didRehydrate);
    } finally {
      s.sandboxDepth--;
      if (s.sandboxDepth === 0) {
        if (s.pendingStandaloneDispose && s.standaloneSandbox) {
          s.pendingStandaloneDispose = false;
          s.standaloneSandbox.unmount();
          s.standaloneSandbox.dispose();
          s.standaloneSandbox = null;
        }
        if (s.deferredDisposeEffects.length > 0) {
          const effects = s.deferredDisposeEffects;
          s.deferredDisposeEffects = [];
          flushCallbacks(s, effects);
        }
        if (
          s.deferredEnvSyncPending &&
          !s.disposed &&
          isRuntimeHydrated(s) &&
          s.compiledCode
        ) {
          s.deferredEnvSyncPending = false;
          const syncHostData = s.deferredHostDataPending;
          s.deferredHostDataPending = false;
          runGuardedRender(s, (sandbox) => {
            const f0 = syncHostData ? sandbox.setHostData(s.hostDataJson) : null;
            const f1 = sandbox.setChatContext(s.chatContext);
            const f2 = sandbox.setReducedMotion(s.reducedMotion);
            const f3 = sandbox.setColorScheme(s.colorScheme);
            return f3 ?? f2 ?? f1 ?? f0;
          });
        }
        if (
          s.deferredSyncPending &&
          !s.suppressAutoDeferredSync &&
          s.flushCallbackDepth === 0 &&
          !s.disposed
        ) {
          s.deferredSyncPending = false;
          if (isRuntimeHydrated(s)) {
            syncSharedToSandboxAndRender(s);
          } else {
            s.staleWhileEvicted = true;
          }
        }
      }
    }
  };

  if (s.pool) {
    if (!touch) {
      const peeked = s.pool.peekSandbox(s.poolKey, (sb) => run(sb, false));
      if (peeked !== undefined) return peeked;
    }
    const priority = s.paused ? "low" : s.userInteracted ? "interactive" : "normal";
    return s.pool.withSandbox(
      s.poolKey,
      () => {
        s.isHydrated = false;
        return createFreshSandbox(s);
      },
      () => {
        ensureLastFrameFingerprint(s);
        s.isHydrated = false;
        if (s.deferredSyncPending) {
          s.staleWhileEvicted = true;
        }
        s.callbacks.onEvict?.(s.frameStaleAfterRenderError ? null : s.lastFrame);
      },
      (sb, rehydrated) => run(sb, rehydrated),
      { touch, priority },
    );
  }

  if (!s.standaloneSandbox) {
    s.isHydrated = false;
    s.standaloneSandbox = createFreshSandbox(s);
  }
  return run(s.standaloneSandbox, false);
}

export function errorFrom(
  s: RuntimeState,
  err: unknown,
  strictSource?: string,
): { code: Diagnostic["code"]; message: string; line?: number; column?: number } {
  if (isSandboxError(err)) {
    const se = err;
    const mapped =
      strictSource && se.at ? sourcePositionOf(strictSource, se.at.line, se.at.column) : null;
    const posPart = mapped ? { line: mapped.line, column: mapped.column } : {};
    if (!se.interrupted) {
      const domClass = classifyDomApiError(se.message, se.guestStack, s.componentNames);
      if (domClass) {
        return {
          code: "DOM_API_UNSUPPORTED",
          message: domClass.diagnostic.message,
          ...posPart,
        };
      }
    }
    const code: Diagnostic["code"] = se.interrupted ? "INTERRUPTED" : "RUNTIME_ERROR";
    return { code, message: se.message, ...posPart };
  }
  return { code: "RUNTIME_ERROR", message: safeErrorMessage(err) };
}
