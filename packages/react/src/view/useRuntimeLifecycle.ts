/**
 * Runtime hydration, viewport intersection, offline/read-only guard, cold skeleton
 * timer, and `SproutRuntime` mount/dispose lifecycle hook for `<SproutView>`.
 */
import { useEffect, useRef } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { ActorIdentity, ComponentRegistryPolicy } from "@sprout-build/protocol";
import type { SandboxPool, SproutRuntime, V2SurfaceFrame } from "@sprout-build/core";
import { VIEW_HOST_COPY } from "../constants.js";
import { setEngineBooting } from "../context.js";
import { buildRuntimeCallbacks } from "./buildRuntimeCallbacks.js";
import type { RuntimeBinding, ViewMutableRefs, ViewStateSetters } from "./types.js";
import type { OpSettlementApi } from "./useOpSettlement.js";

export interface UseRuntimeLifecycleParams {
  readonly messageId: string;
  readonly cardIdentityKey: string;
  readonly actorKey: string;
  readonly componentRulesRef: ComponentRegistryPolicy;
  readonly pool: SandboxPool | null | undefined;
  readonly online: boolean;
  readonly effectiveReadOnly: boolean;
  readonly offlineReadOnlyDelayMs: number;
  readonly pendingDelayMs: number;
  readonly shouldHydrate: boolean;
  readonly hydrationAttempt: number;
  readonly hydrationFailed: boolean;
  readonly effectiveFrame: V2SurfaceFrame | null;
  readonly canUseWarmCache: boolean;
  readonly effectiveCompileFailed: boolean;
  readonly containerRef: MutableRefObject<HTMLDivElement | null>;
  readonly runtimeGenRef: MutableRefObject<number>;
  readonly isUnmountingRef: MutableRefObject<boolean>;
  readonly initialColorSchemeRef: MutableRefObject<"light" | "dark">;
  readonly initialChatContextRef: MutableRefObject<string | null>;
  readonly initialReducedMotionRef: MutableRefObject<boolean>;
  readonly actorRef: MutableRefObject<ActorIdentity>;
  readonly refs: ViewMutableRefs;
  readonly setters: ViewStateSetters;
  readonly settlement: OpSettlementApi;
  readonly setOfflineReadOnly: Dispatch<SetStateAction<boolean>>;
  readonly setInViewport: Dispatch<SetStateAction<boolean>>;
  readonly setRuntimeGen: Dispatch<SetStateAction<number>>;
}

export function useRuntimeLifecycle(params: UseRuntimeLifecycleParams): void {
  const {
    messageId,
    cardIdentityKey,
    actorKey,
    componentRulesRef,
    pool,
    online,
    effectiveReadOnly,
    offlineReadOnlyDelayMs,
    pendingDelayMs,
    shouldHydrate,
    hydrationAttempt,
    hydrationFailed,
    effectiveFrame,
    canUseWarmCache,
    effectiveCompileFailed,
    containerRef,
    runtimeGenRef,
    isUnmountingRef,
    initialColorSchemeRef,
    initialChatContextRef,
    initialReducedMotionRef,
    actorRef,
    refs,
    setters,
    settlement,
    setOfflineReadOnly,
    setInViewport,
    setRuntimeGen,
  } = params;

  const { getLiveRuntime, applyFrameUpdate, applyRuntimeMutationFrame } = settlement;

  useEffect(() => {
    if (online) {
      setOfflineReadOnly(false);
      return;
    }
    const timer = setTimeout(() => {
      setOfflineReadOnly(true);
    }, Math.max(0, offlineReadOnlyDelayMs));
    return () => clearTimeout(timer);
  }, [online, offlineReadOnlyDelayMs, setOfflineReadOnly]);

  const prevOnlineRef = useRef(online);
  useEffect(() => {
    const wasOnline = prevOnlineRef.current;
    prevOnlineRef.current = online;
    if (!wasOnline && online && hydrationFailed && shouldHydrate) {
      setters.setHydrationFailed(false);
      setters.setHydrationAttempt((n) => n + 1);
    }
  }, [online, hydrationFailed, shouldHydrate, setters]);

  useEffect(() => {
    if (!effectiveReadOnly) return;
    const rt = getLiveRuntime();
    if (refs.delayedTimersRef.current.size > 0) {
      for (const [opId, timer] of refs.delayedTimersRef.current.entries()) {
        clearTimeout(timer);
        refs.delayedTimersRef.current.delete(opId);
        if (rt) {
          applyRuntimeMutationFrame(rt, rt.undoDelayedRemove(opId));
        }
      }
      setters.setDelayedRemoves([]);
    }
    const curStage = refs.pendingStageConfirmRef.current;
    if (curStage) {
      refs.pendingStageConfirmRef.current = null;
      setters.setPendingStageConfirm(null);
      if (rt && curStage.runtime === rt) {
        applyRuntimeMutationFrame(rt, rt.cancelPendingOp(curStage.opId));
      }
    }
  }, [effectiveReadOnly, refs, setters, getLiveRuntime, applyRuntimeMutationFrame]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      refs.inViewportRef.current = true;
      setInViewport(true);
      return;
    }
    const io = new IntersectionObserver((entries) => {
      const visible = entries[0]?.isIntersecting !== false;
      refs.inViewportRef.current = visible;
      const rt = getLiveRuntime();
      if (visible) {
        setInViewport(true);
        rt?.resume?.();
        if (refs.evictedNeedsRefreshRef.current && rt && !rt.hydrated) {
          const refreshed = rt.refresh();
          if (refreshed) applyFrameUpdate(rt, refreshed);
        }
        refs.tickArmRef.current?.();
      } else {
        refs.tickSuspendRef.current?.();
        rt?.pause?.();
      }
    });
    io.observe(el);
    return () => io.disconnect();
  }, [containerRef, refs, setInViewport, getLiveRuntime, applyFrameUpdate]);

  useEffect(() => {
    if (
      !shouldHydrate ||
      effectiveFrame !== null ||
      canUseWarmCache ||
      hydrationFailed ||
      effectiveCompileFailed
    ) {
      setters.setShowColdSkeleton(false);
      return;
    }
    const timer = setTimeout(() => {
      setters.setShowColdSkeleton(true);
    }, Math.max(0, pendingDelayMs));
    return () => clearTimeout(timer);
  }, [
    shouldHydrate,
    effectiveFrame,
    canUseWarmCache,
    hydrationFailed,
    effectiveCompileFailed,
    pendingDelayMs,
    setters,
  ]);

  useEffect(() => {
    if (!shouldHydrate) return;
    let cancelled = false;
    let flushingOnUnmount = false;
    let createdRuntime: SproutRuntime | null = null;
    const activeInFlight = refs.inFlightOpsRef.current;
    const activeDelayed = refs.delayedTimersRef.current;
    const capturedIdentityKey = cardIdentityKey;
    const binding: RuntimeBinding = {
      identityKey: capturedIdentityKey,
      onSharedOp: refs.cbRef.current.onSharedOp,
      onHostAction: refs.cbRef.current.onHostAction,
      onDraft: refs.cbRef.current.onDraft,
      onOpenLink: refs.cbRef.current.onOpenLink,
      onStaticSnapshot: refs.cbRef.current.onStaticSnapshot,
      onDiagnostics: refs.cbRef.current.onDiagnostics,
      onFrame: refs.cbRef.current.onFrame,
      onLog: refs.cbRef.current.onLog,
    };

    void (async () => {
      try {
        const mod = await refs.cbRef.current.loadCore();
        if (cancelled || refs.committedIdentityRef.current !== capturedIdentityKey) return;
        refs.toStaticSnapshotRef.current = mod.toStaticTreeSnapshot;
        refs.moduleResolverCtorRef.current = mod.ModuleResolver ?? null;
        if (!mod.getEngine()) {
          setEngineBooting(true);
          try {
            await mod.initEngine();
          } finally {
            setEngineBooting(false);
          }
        }
        if (cancelled || refs.committedIdentityRef.current !== capturedIdentityKey) return;

        let rtRef!: SproutRuntime;
        const callbacks = buildRuntimeCallbacks({
          getRuntime: () => rtRef,
          isCancelled: () => cancelled,
          isFlushingOnUnmount: () => flushingOnUnmount,
          capturedIdentityKey,
          binding,
          mod,
          activeDelayed,
          refs,
          setters,
          settlement,
        });
        const rt = new mod.SproutRuntime({
          messageId,
          components: componentRulesRef,
          manifest: refs.cbRef.current.manifest,
          modulePolicy: refs.cbRef.current.modulePolicy,
          actor: actorRef.current,
          snapshot: refs.initialSnapshotPropRef.current,
          pool,
          chatContext: initialChatContextRef.current,
          hostData: refs.hostDataRef.current,
          reducedMotion: initialReducedMotionRef.current,
          colorScheme: initialColorSchemeRef.current,
          delayedRemoveMs: refs.cbRef.current.delayedRemoveMs,
          resolveResource: refs.cbRef.current.resolveResource,
          resourcePolicy: refs.cbRef.current.resourcePolicy,
          now: () => Date.now(),
          callbacks,
        });
        rtRef = rt;
        createdRuntime = rt;
        refs.runtimeBindingsRef.current.set(rt, binding);
        refs.syncedRuntimeRef.current = null;
        refs.runtimeRef.current = rt;
        refs.prefetchedSpecsRef.current.clear();
        refs.inFlightSpecsRef.current.clear();
        refs.prefetchDiagnosticsRef.current.clear();
        refs.lastSyncedSnapshotRef.current = refs.initialSnapshotPropRef.current;
        refs.lastSyncedColorSchemeRef.current = initialColorSchemeRef.current;
        refs.lastSyncedChatContextRef.current = initialChatContextRef.current;
        refs.lastSyncedHostDataRef.current = refs.hostDataRef.current;
        refs.lastSyncedReducedMotionRef.current = initialReducedMotionRef.current;
        setters.setHydrationFailed(false);
        runtimeGenRef.current += 1;
        setRuntimeGen(runtimeGenRef.current);
      } catch (err) {
        if (!cancelled && refs.committedIdentityRef.current === capturedIdentityKey) {
          const hadQueuedInteraction = refs.pendingActivationQueueRef.current.length > 0;
          refs.pendingActivationQueueRef.current = [];
          setters.setActivatingNodeIds(new Set());
          setters.setNeedsSourceSync(false);
          setters.setShowColdSkeleton(false);
          setters.setHydrationFailed(true);
          if (hadQueuedInteraction) {
            setters.setHostNotice(VIEW_HOST_COPY.actionFailed(refs.cbRef.current.locale));
          }
          binding.onDiagnostics?.([
            {
              code: "RUNTIME_ERROR",
              message: err instanceof Error ? err.message : String(err),
            },
          ]);
        }
      }
    })();

    const cleanupRuntime = () => {
      cancelled = true;
      for (const rec of activeInFlight.values()) {
        if (rec.timerId !== null) clearTimeout(rec.timerId);
      }
      activeInFlight.clear();
      const heldOpIds = [...activeDelayed.keys()];
      for (const timer of activeDelayed.values()) {
        clearTimeout(timer);
      }
      activeDelayed.clear();
      refs.pendingStageConfirmRef.current = null;
      if (createdRuntime) {
        refs.pendingActivationQueueRef.current = [];
        setters.setActivatingNodeIds(new Set());
        if (refs.syncedRuntimeRef.current === createdRuntime) refs.syncedRuntimeRef.current = null;
        if (refs.runtimeRef.current === createdRuntime) refs.runtimeRef.current = null;
        const allowUnmountFlush =
          isUnmountingRef.current &&
          refs.committedIdentityRef.current === capturedIdentityKey &&
          refs.onlineRef.current &&
          !refs.cbRef.current.effectiveReadOnly;
        if (!allowUnmountFlush) {
          for (const opId of heldOpIds) {
            createdRuntime.undoDelayedRemove(opId);
          }
          createdRuntime.dispose();
        } else {
          flushingOnUnmount = true;
          try {
            createdRuntime.dispose();
          } finally {
            flushingOnUnmount = false;
          }
        }
        for (const rec of activeInFlight.values()) {
          if (rec.timerId !== null) clearTimeout(rec.timerId);
        }
        activeInFlight.clear();
      }
      setters.setPendingStageConfirm(null);
      setters.setDelayedRemoves([]);
      setters.setConflictNotices([]);
      setters.setRuleRejection(null);
      setters.setTransportFailures([]);
      setters.setVisiblePendingStates(new Set());
      setters.setVisiblePendingNodeIds(new Set());
      setters.setVisibleStagePendingNodeIds(new Set());
      setRuntimeGen(0);
    };
    return cleanupRuntime;
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- dynamic values sync via dedicated effects; keyed on rules identity (not registry wrapper identity).
  }, [shouldHydrate, messageId, componentRulesRef, actorKey, pool, hydrationAttempt]);
}
