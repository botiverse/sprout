import type { ImportDescriptor } from "@sprout-build/compiler";
import { renderPlainTextFallback, toWireOp } from "@sprout-build/protocol";
import type {
  FallbackOptions,
  LocalPendingOp,
  OpConflictDetail,
  SharedOpRequest,
  SproutDeclaration,
  SproutOpRejectCode,
  StaticTreeSnapshot,
  ViewerSnapshot,
} from "@sprout-build/protocol";
import { extractSemanticView } from "../ax.js";
import type { ExtractSemanticViewOptions, SemanticView } from "../ax.js";
import { ModuleResolver } from "../modules.js";
import type { ModulePolicy, PrefetchResult } from "../modules.js";
import type { GuestSharedOpIntent, ScheduleInfo } from "../sandbox.js";
import { toStaticTreeSnapshot } from "../vnodeSanitize.js";
import type { V2SurfaceFrame } from "../vnodeSanitize.js";
import { executeDispatch } from "./dispatch.js";
import {
  finalizeFrame,
  flushCallbacks,
  handleUnguardedSandboxError,
  runGuardedRender,
  syncSharedToSandboxAndRender,
  withActiveSandbox,
} from "./sandboxHost.js";
import {
  buildGuestSharedPayloadJson,
  handleGuestSharedOp,
  prepareHostOpSubmission,
  recomputeProjection,
  reconcileConfirmedSnapshot,
} from "./sharedOps.js";
import { createRuntimeState, isRuntimeHydrated, pushDiag, serializeHostData } from "./state.js";
import type { RuntimeState } from "./state.js";
import type {
  DispatchOptions,
  HostOpSubmitResult,
  SproutRuntimeOptions,
  SproutRuntimeUpdateResult,
} from "./types.js";
import { executeUpdateSource } from "./updateSource.js";

export class SproutRuntime {
  private readonly s: RuntimeState;

  constructor(options: SproutRuntimeOptions) {
    this.s = createRuntimeState(options);
  }

  get messageId(): string {
    return this.s.messageId;
  }

  get scopeId(): string {
    return this.s.scopeId;
  }

  /** Authoritative static declaration extracted strictly from the file header (never QuickJS `exports`). */
  get declaration(): SproutDeclaration {
    return this.s.currentDeclaration;
  }

  get frame(): V2SurfaceFrame | null {
    return this.s.lastFrame;
  }

  get hydrated(): boolean {
    return isRuntimeHydrated(this.s);
  }

  /** Current optimistically projected `ViewerSnapshot`. */
  get projectedSnapshot(): ViewerSnapshot {
    return this.s.projection.snapshot;
  }

  /** Latest server-confirmed `ViewerSnapshot` (without optimistic pending overlays). */
  get confirmedViewerSnapshot(): ViewerSnapshot {
    return this.s.confirmedSnapshot;
  }

  /** True when the latest rendered frame is stale (evicted after state/theme mutation or failed sync re-render). */
  get frameStale(): boolean {
    return this.s.staleWhileEvicted || this.s.frameStaleAfterRenderError;
  }

  /** True when a synchronous re-render failed after a state mutation/rollback, leaving `frame` stale. */
  get renderErrorStale(): boolean {
    return this.s.frameStaleAfterRenderError;
  }

  getPendingOps(): readonly LocalPendingOp[] {
    return [...this.s.pendingOps];
  }

  /** Structured imports discovered in the latest compiled source (for parallel Multi-CDN prefetch). */
  get imports(): readonly ImportDescriptor[] {
    return this.s.lastImports;
  }

  /** Whether background timer/rAF ticking is paused (e.g. offscreen or background tab). */
  get isPaused(): boolean {
    return this.s.paused;
  }

  /** Pauses timer/rAF execution and lowers pool eviction priority while offscreen/hidden. */
  pause(): void {
    this.s.paused = true;
    this.s.pool?.setPriority(this.s.poolKey, "low");
  }

  /** Resumes timer/rAF execution when the card returns to viewport/foreground. */
  resume(): void {
    this.s.paused = false;
    this.s.pool?.setPriority(this.s.poolKey, this.s.userInteracted ? "interactive" : "normal");
  }

  /** Returns current live QuickJS heap memory usage (or `{ used: 0, limit }` if not hydrated). */
  memory(): { used: number; limit: number } {
    const fallback = { used: 0, limit: this.s.sandboxOpts.memoryLimit ?? 32 * 1024 * 1024 };
    if (this.s.disposed || !this.hydrated) return fallback;
    if (this.s.pool) {
      return this.s.pool.peekSandbox(this.s.poolKey, (sb) => sb.memory()) ?? fallback;
    }
    return this.s.standaloneSandbox ? this.s.standaloneSandbox.memory() : fallback;
  }

  registerModules(modules: Readonly<Record<string, string>>): void {
    const s = this.s;
    if (s.disposed) return;
    s.allowImports = true;
    for (const [spec, src] of Object.entries(modules)) {
      if (typeof spec === "string" && typeof src === "string") {
        s.registeredModules[spec] = src;
      }
    }
    if (this.hydrated && s.sandboxDepth === 0) {
      if (s.pool) {
        s.pool.peekSandbox(s.poolKey, (sb) => sb.registerModules(s.registeredModules));
      } else {
        s.standaloneSandbox?.registerModules(s.registeredModules);
      }
    }
  }

  registerVirtualModules(modules: Readonly<Record<string, readonly string[]>>): void {
    const s = this.s;
    if (s.disposed) return;
    s.allowImports = true;
    for (const [spec, names] of Object.entries(modules)) {
      if (typeof spec === "string" && Array.isArray(names)) {
        s.virtualModules[spec] = [...names];
      }
    }
    if (this.hydrated && s.sandboxDepth === 0) {
      if (s.pool) {
        s.pool.peekSandbox(s.poolKey, (sb) => sb.registerVirtualModules(s.virtualModules));
      } else {
        s.standaloneSandbox?.registerVirtualModules(s.virtualModules);
      }
    }
  }

  async prefetchModules(
    resolverOrPolicy?: ModuleResolver | ModulePolicy,
    imports: readonly ImportDescriptor[] = this.s.lastImports,
  ): Promise<PrefetchResult> {
    const s = this.s;
    const resolver =
      resolverOrPolicy instanceof ModuleResolver
        ? resolverOrPolicy
        : new ModuleResolver(
            resolverOrPolicy ??
              s.modulePolicy ?? {
                providers: [],
                hostComponentNames: s.componentNames,
              },
          );
    const res = await resolver.prefetchImports(imports);
    if (!s.disposed && Object.keys(res.modules).length > 0) {
      this.registerModules(res.modules);
    }
    return res;
  }

  getSemanticView(opts: ExtractSemanticViewOptions = {}): SemanticView {
    const s = this.s;
    return extractSemanticView(s.currentDeclaration, s.projection.snapshot, {
      id: s.messageId,
      ...(s.lastFrame?.semanticValues ? { semanticValues: s.lastFrame.semanticValues } : {}),
      ...opts,
    });
  }

  getStaticSnapshot(): StaticTreeSnapshot | null {
    const s = this.s;
    if (
      s.streaming ||
      s.staleWhileEvicted ||
      s.frameStaleAfterRenderError ||
      s.pendingOps.length > 0 ||
      s.delayedRemoveOpIds.size > 0
    ) {
      return null;
    }
    return s.lastFrame ? toStaticTreeSnapshot(s.lastFrame) : null;
  }

  refresh(): V2SurfaceFrame | null {
    const s = this.s;
    if (s.disposed || !s.compiledCode || s.sandboxDepth > 0 || s.flushCallbackDepth > 0) {
      return null;
    }
    if (this.hydrated && !s.staleWhileEvicted) {
      return s.lastFrame;
    }
    try {
      let didRehydrateNow = false;
      const frame = withActiveSandbox(s, (sandbox, didRehydrate) => {
        didRehydrateNow = didRehydrate;
        if (!didRehydrate) {
          sandbox.setSharedV2(buildGuestSharedPayloadJson(s), false);
        }
        return finalizeFrame(s, sandbox.render());
      });
      s.staleWhileEvicted = false;
      if (didRehydrateNow) {
        s.sandboxRanAfterInitialRender = false;
        s.hadTouchedLocalState = false;
      }
      return frame;
    } catch (err) {
      s.frameStaleAfterRenderError = true;
      handleUnguardedSandboxError(s, err);
      return null;
    }
  }

  renderPlainTextFallback(opts?: FallbackOptions): string {
    const s = this.s;
    return renderPlainTextFallback(s.currentDeclaration.shared, s.projection.snapshot, {
      ...(s.currentDeclaration.fallbackTemplate !== undefined
        ? { template: s.currentDeclaration.fallbackTemplate }
        : {}),
      ...opts,
    });
  }

  updateSource(source: string, opts: { streaming?: boolean } = {}): SproutRuntimeUpdateResult {
    return executeUpdateSource(this.s, source, opts);
  }

  dispatch(
    handlerId: string,
    args: readonly unknown[] = [],
    opts: DispatchOptions = {},
  ): SproutRuntimeUpdateResult {
    return executeDispatch(this.s, handlerId, args, opts);
  }

  setViewerSnapshot(snapshot: ViewerSnapshot): V2SurfaceFrame | null {
    const s = this.s;
    if (s.disposed) return null;
    s.hasExternalSnapshot = true;
    const cancelEffects = reconcileConfirmedSnapshot(s, snapshot);
    if (!this.hydrated) {
      s.staleWhileEvicted = true;
      flushCallbacks(s, cancelEffects);
      return null;
    }
    if (s.sandboxDepth > 0 || s.flushCallbackDepth > 0) {
      s.deferredSyncPending = true;
      flushCallbacks(s, cancelEffects, { stopOnDispose: true });
      return null;
    }
    const frame = syncSharedToSandboxAndRender(s);
    flushCallbacks(s, cancelEffects, { stopOnDispose: true });
    return frame;
  }

  confirmSharedOp(opId: string, nextConfirmedSnapshot?: ViewerSnapshot): V2SurfaceFrame | null {
    const s = this.s;
    if (s.disposed) return null;
    s.pendingOps = s.pendingOps.filter((op) => op.opId !== opId);
    s.delayedRemoveOpIds.delete(opId);
    s.aheadConflictOpIds.delete(opId);
    let cancelEffects: Array<() => void> = [];
    if (nextConfirmedSnapshot) {
      s.hasExternalSnapshot = true;
      cancelEffects = reconcileConfirmedSnapshot(s, nextConfirmedSnapshot);
    } else {
      recomputeProjection(s);
    }
    if (!this.hydrated) {
      s.staleWhileEvicted = true;
      flushCallbacks(s, cancelEffects, { stopOnDispose: true });
      return null;
    }
    if (s.sandboxDepth > 0 || s.flushCallbackDepth > 0) {
      s.deferredSyncPending = true;
      flushCallbacks(s, cancelEffects, { stopOnDispose: true });
      return null;
    }
    const frame = syncSharedToSandboxAndRender(s);
    flushCallbacks(s, cancelEffects, { stopOnDispose: true });
    return frame;
  }

  rejectSharedOp(
    opId: string,
    code: SproutOpRejectCode,
    _message?: string,
    conflict?: OpConflictDetail,
  ): V2SurfaceFrame | null {
    const s = this.s;
    if (s.disposed) return null;
    const target = s.pendingOps.find((op) => op.opId === opId);
    s.pendingOps = s.pendingOps.filter((op) => op.opId !== opId);
    s.delayedRemoveOpIds.delete(opId);
    s.aheadConflictOpIds.delete(opId);
    if (target) {
      s.lastErrors[target.state] = code;
      s.activeDispatchRollback?.touchedErrorStates.delete(target.state);
      if (conflict) {
        s.conflicts[target.state] = conflict;
        s.knownConflictSeqs[target.state] = Math.max(
          s.knownConflictSeqs[target.state] ?? 0,
          conflict.currentSeq,
        );
        s.activeDispatchRollback?.touchedConflictStates.delete(target.state);
      }
    }
    recomputeProjection(s);
    return this.syncAfterHostStateChange();
  }

  cancelPendingOp(opId: string): V2SurfaceFrame | null {
    const s = this.s;
    if (s.disposed) return null;
    if (!s.pendingOps.some((op) => op.opId === opId)) return null;
    s.pendingOps = s.pendingOps.filter((op) => op.opId !== opId);
    s.delayedRemoveOpIds.delete(opId);
    s.aheadConflictOpIds.delete(opId);
    recomputeProjection(s);
    return this.syncAfterHostStateChange();
  }

  clearStateFeedback(state: string): V2SurfaceFrame | null {
    const s = this.s;
    if (s.disposed) return null;
    const hadError = Object.hasOwn(s.lastErrors, state);
    const hadConflict = Object.hasOwn(s.conflicts, state);
    delete s.knownConflictSeqs[state];
    if (!hadError && !hadConflict) return null;
    delete s.lastErrors[state];
    delete s.conflicts[state];
    return this.syncAfterHostStateChange();
  }

  submitHostOp(
    request: SharedOpRequest,
    opts: { sourceNodeId?: string; opId?: string } = {},
  ): HostOpSubmitResult {
    const s = this.s;
    const prepared = prepareHostOpSubmission(s, request, opts);
    if (!prepared.ok) {
      const frame = prepared.needsErrorSync
        ? this.hydrated && s.flushCallbackDepth === 0
          ? syncSharedToSandboxAndRender(s)
          : ((s.staleWhileEvicted = !this.hydrated || s.staleWhileEvicted),
            (s.deferredSyncPending = this.hydrated || s.deferredSyncPending),
            s.lastFrame)
        : s.lastFrame;
      return { ok: false, rejection: prepared.rejection, frame };
    }
    let frame: V2SurfaceFrame | null = null;
    if (!this.hydrated) {
      s.staleWhileEvicted = true;
    } else if (s.flushCallbackDepth > 0) {
      s.deferredSyncPending = true;
    } else {
      frame = syncSharedToSandboxAndRender(s);
    }
    return { ok: true, wireOp: prepared.wireOp, meta: prepared.meta, frame };
  }

  flushDelayedRemove(opId: string): SharedOpRequest | null {
    const s = this.s;
    if (s.disposed || !s.delayedRemoveOpIds.has(opId)) return null;
    const localOp = s.pendingOps.find((op) => op.opId === opId);
    s.delayedRemoveOpIds.delete(opId);
    if (!localOp) return null;

    if (s.confirmedSnapshot.lockedStates.includes(localOp.state)) {
      s.pendingOps = s.pendingOps.filter((op) => op.opId !== opId);
      recomputeProjection(s);
      this.syncAfterHostStateChange();
      flushCallbacks(s, [() => s.callbacks.onDelayedRemoveCancelled?.(localOp, "stage_locked")], {
        stopOnDispose: true,
      });
      return null;
    }

    const wireLocalOp: LocalPendingOp = { ...localOp, delayedRemove: false };
    s.pendingOps = [...s.pendingOps.filter((p) => p.opId !== opId), wireLocalOp];
    recomputeProjection(s);
    const wireOp = toWireOp(wireLocalOp);
    flushCallbacks(
      s,
      [
        () =>
          s.callbacks.onSharedOp?.(wireOp, {
            localOp: wireLocalOp,
            isIrreversibleStageTransition: false,
            delayedRemove: false,
          }),
      ],
      { stopOnDispose: true },
    );
    return wireOp;
  }

  undoDelayedRemove(opId: string): V2SurfaceFrame | null {
    const s = this.s;
    if (s.disposed || !s.delayedRemoveOpIds.has(opId)) return null;
    const localOp = s.pendingOps.find((op) => op.opId === opId);
    s.delayedRemoveOpIds.delete(opId);
    s.pendingOps = s.pendingOps.filter((op) => op.opId !== opId);
    recomputeProjection(s);
    const frame = this.syncAfterHostStateChange();
    if (localOp) {
      flushCallbacks(s, [() => s.callbacks.onDelayedRemoveCancelled?.(localOp, "undone")], {
        stopOnDispose: true,
      });
    }
    return frame;
  }

  setColorScheme(scheme: "light" | "dark"): V2SurfaceFrame | null {
    const s = this.s;
    if (s.disposed || s.colorScheme === scheme) return null;
    s.colorScheme = scheme;
    if (s.sandboxDepth > 0) {
      s.deferredEnvSyncPending = true;
      return null;
    }
    if (!s.usesColorScheme) return null;
    if (!this.hydrated) {
      s.staleWhileEvicted = true;
      return null;
    }
    if (!s.compiledCode) return null;
    return runGuardedRender(s, (sandbox) => sandbox.setColorScheme(scheme));
  }

  setChatContext(text: string | null): V2SurfaceFrame | null {
    const s = this.s;
    if (s.disposed) return null;
    s.chatContext = text;
    if (!this.hydrated) {
      s.staleWhileEvicted = true;
      return null;
    }
    if (!s.compiledCode) return null;
    if (s.sandboxDepth > 0) {
      s.deferredEnvSyncPending = true;
      return null;
    }
    return runGuardedRender(s, (sandbox) => sandbox.setChatContext(text));
  }

  /**
   * Replaces the host data guest code reads via `useHostData()` / `host.data` and re-renders
   * (no recompile). Values are compared by serialized JSON, so passing an equal value is a no-op.
   * Oversized or unserializable values clear the data and report a `RESOURCE_BLOCKED` diagnostic.
   */
  setHostData(value: unknown): V2SurfaceFrame | null {
    const s = this.s;
    if (s.disposed) return null;
    const next = serializeHostData(value, s.maxHostDataChars);
    if (next.error) {
      pushDiag(s, "RESOURCE_BLOCKED", next.error);
      try {
        s.callbacks.onLog?.("warn", next.error);
      } catch {
        // Never let a throwing `onLog` break host data sync.
      }
    }
    if (next.json === s.hostDataJson) return null;
    s.hostDataJson = next.json;
    if (!this.hydrated) {
      s.staleWhileEvicted = true;
      return null;
    }
    if (s.sandboxDepth > 0) {
      s.deferredHostDataPending = true;
      s.deferredEnvSyncPending = true;
      return null;
    }
    if (!s.compiledCode) {
      // Keep the live sandbox in sync even before a successful compile (no frame to render yet).
      try {
        withActiveSandbox(s, (sandbox) => sandbox.setHostData(next.json), true, false);
      } catch (err) {
        handleUnguardedSandboxError(s, err);
      }
      return null;
    }
    return runGuardedRender(s, (sandbox) => sandbox.setHostData(next.json));
  }

  setReducedMotion(reduce: boolean): V2SurfaceFrame | null {
    const s = this.s;
    if (s.disposed) return null;
    s.reducedMotion = reduce;
    if (!this.hydrated) {
      s.staleWhileEvicted = true;
      return null;
    }
    if (!s.compiledCode) return null;
    if (s.sandboxDepth > 0) {
      s.deferredEnvSyncPending = true;
      return null;
    }
    return runGuardedRender(s, (sandbox) => sandbox.setReducedMotion(reduce));
  }

  tick(nowMs: number): { frame: V2SurfaceFrame | null; nextAt: number | null; raf: boolean } {
    const s = this.s;
    if (s.disposed || s.paused || !s.compiledCode || !this.hydrated || s.sandboxDepth > 0) {
      return { frame: null, nextAt: null, raf: false };
    }
    if (s.minRafIntervalMs > 0) {
      const sched = this.schedule();
      if (sched.raf && (sched.nextAt === null || sched.nextAt > nowMs)) {
        if (nowMs - s.lastRafTickAt < s.minRafIntervalMs) {
          return { frame: null, nextAt: sched.nextAt, raf: true };
        }
      }
    }
    try {
      const out = withActiveSandbox(s, (sandbox) => sandbox.tick(nowMs), false, false);
      if (out.ranTimer || out.frame !== null) {
        s.sandboxRanAfterInitialRender = true;
        s.lastRafTickAt = nowMs;
      }
      const frame = out.frame ? finalizeFrame(s, out.frame) : null;
      return { frame, nextAt: out.nextAt, raf: out.raf };
    } catch (err) {
      s.sandboxRanAfterInitialRender = true;
      handleUnguardedSandboxError(s, err);
      return { frame: null, nextAt: null, raf: false };
    }
  }

  schedule(): ScheduleInfo {
    const s = this.s;
    if (s.disposed || s.paused || !s.compiledCode || !this.hydrated || s.sandboxDepth > 0) {
      return { raf: false, nextAt: null, count: 0 };
    }
    try {
      return withActiveSandbox(s, (sandbox) => sandbox.schedule(), false, false);
    } catch (err) {
      handleUnguardedSandboxError(s, err);
      return { raf: false, nextAt: null, count: 0 };
    }
  }

  dispose(): void {
    const s = this.s;
    if (s.disposed) return;
    s.disposed = true;
    s.isHydrated = false;

    const rollbackExcluded = s.activeDispatchRollback?.addedOpIds;
    const finalizeDelayed: Array<() => void> = [];
    if (s.delayedRemoveOpIds.size > 0) {
      const locked = new Set(s.confirmedSnapshot.lockedStates);
      for (const op of s.pendingOps) {
        if (!s.delayedRemoveOpIds.has(op.opId)) continue;
        if (rollbackExcluded?.has(op.opId)) continue;
        if (locked.has(op.state)) {
          finalizeDelayed.push(() => s.callbacks.onDelayedRemoveCancelled?.(op, "stage_locked"));
        } else {
          const wireLocalOp: LocalPendingOp = { ...op, delayedRemove: false };
          const wireOp = toWireOp(wireLocalOp);
          finalizeDelayed.push(() =>
            s.callbacks.onSharedOp?.(wireOp, {
              localOp: wireLocalOp,
              isIrreversibleStageTransition: false,
              delayedRemove: false,
            }),
          );
        }
      }
      s.delayedRemoveOpIds.clear();
    }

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

    if (s.sandboxDepth > 0) {
      s.deferredDisposeEffects.push(...finalizeDelayed);
    } else {
      flushCallbacks(s, finalizeDelayed);
    }
  }

  private handleGuestSharedOp(intent: GuestSharedOpIntent): string {
    return handleGuestSharedOp(this.s, intent);
  }

  private syncAfterHostStateChange(): V2SurfaceFrame | null {
    const s = this.s;
    if (!this.hydrated) {
      s.staleWhileEvicted = true;
      return null;
    }
    if (s.sandboxDepth > 0 || s.flushCallbackDepth > 0) {
      s.deferredSyncPending = true;
      return null;
    }
    return syncSharedToSandboxAndRender(s);
  }
}
