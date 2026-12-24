/**
 * Runtime synchronization hooks for `<SproutView>`:
 * - Source/streaming compilation + parallel Multi-CDN module prefetch + pre-activation queue replay
 * - Snapshot, colorScheme, chatContext, hostData, reducedMotion, slowPaused propagation
 * - Guest rAF / timer tick scheduler with visibility & viewport suspension
 */
import { useEffect } from "react";
import type { ViewerSnapshot } from "@sprout-build/protocol";
import type {
  Diagnostic,
  ModulePolicy,
  ModuleResolver,
  SproutRuntime,
  V2SurfaceFrame,
} from "@sprout-build/core";
import { BUILTIN_VIRTUAL_IMPORTS, VIEW_HOST_COPY } from "../constants.js";
import { isSlowKeyPaused } from "../context.js";
import { normalizeScopePrefixesJson, safeRenderFallback } from "./snapshotHelpers.js";
import type { ViewMutableRefs, ViewStateSetters } from "./types.js";
import type { OpSettlementApi } from "./useOpSettlement.js";
import {
  detectInputArgsKind,
  extractInputEventText,
  findEventKeyForHandler,
  hasMatchingTargetHandler,
  isTextChangeEvent,
} from "./vnodeHelpers.js";

const sharedModuleResolvers = new WeakMap<ModulePolicy, ModuleResolver>();

export interface UseSourceAndTickSyncParams {
  readonly runtimeGen: number;
  readonly moduleSyncGen: number;
  readonly source: string;
  readonly streaming: boolean;
  readonly safeSnapshotProp: ViewerSnapshot | undefined;
  readonly resolvedScheme: "light" | "dark";
  readonly chatContext: string | null;
  readonly hostData: unknown;
  readonly reducedMotion: boolean;
  readonly effectiveReadOnly: boolean;
  readonly slowResetKey: string;
  readonly slowPaused: boolean | undefined;
  readonly slowResumeSeq: number;
  readonly refs: ViewMutableRefs;
  readonly setters: ViewStateSetters;
  readonly settlement: OpSettlementApi;
}

export function useSourceAndTickSync(params: UseSourceAndTickSyncParams): void {
  const {
    runtimeGen,
    moduleSyncGen,
    source,
    streaming,
    safeSnapshotProp,
    resolvedScheme,
    chatContext,
    hostData,
    reducedMotion,
    effectiveReadOnly,
    slowResetKey,
    slowPaused,
    slowResumeSeq,
    refs,
    setters,
    settlement,
  } = params;

  const {
    getLiveRuntime,
    applyFrameUpdate,
    applyRuntimeMutationFrame,
    reconcileHostStateWithSnapshot,
  } = settlement;

  useEffect(() => {
    const rt = getLiveRuntime();
    if (runtimeGen === 0 || !rt) return;
    let rafId = 0;

    const runSync = () => {
      const liveRt = getLiveRuntime();
      if (!liveRt || liveRt !== rt) return;
      const binding = refs.runtimeBindingsRef.current.get(liveRt);
      if (streaming) {
        refs.lastStreamSyncAtRef.current =
          typeof performance !== "undefined" ? performance.now() : Date.now();
      } else {
        refs.lastStreamSyncAtRef.current = 0;
      }

      const latestSnap = refs.initialSnapshotPropRef.current;
      if (latestSnap && refs.lastSyncedSnapshotRef.current !== latestSnap) {
        refs.lastSyncedSnapshotRef.current = latestSnap;
        try {
          liveRt.setViewerSnapshot(latestSnap);
        } catch {
          // Ignore malformed external snapshot.
        }
      }

      const res = liveRt.updateSource(source, { streaming });
      setters.setDeclaration(res.declaration);
      refs.computedFallbackRef.current = safeRenderFallback(liveRt);

      const policy = refs.cbRef.current.modulePolicy;
      const missingImports =
        policy && res.imports && res.imports.length > 0
          ? res.imports.filter((imp) => {
              const spec = imp.specifier;
              if (!imp.complete || !spec) return false;
              if (BUILTIN_VIRTUAL_IMPORTS.has(spec)) return false;
              if (policy.virtualModules && Object.hasOwn(policy.virtualModules, spec)) return false;
              return (
                !refs.prefetchedSpecsRef.current.has(spec) &&
                !refs.inFlightSpecsRef.current.has(spec)
              );
            })
          : [];
      const hasInFlightImports =
        policy !== undefined &&
        res.imports !== undefined &&
        res.imports.some((imp) => imp.specifier && refs.inFlightSpecsRef.current.has(imp.specifier));

      if (policy && missingImports.length > 0) {
        for (const imp of missingImports) refs.inFlightSpecsRef.current.add(imp.specifier);
        let resolver = sharedModuleResolvers.get(policy);
        if (!resolver && refs.moduleResolverCtorRef.current) {
          resolver = new refs.moduleResolverCtorRef.current(policy);
          sharedModuleResolvers.set(policy, resolver);
        }
        const targetRt = liveRt;
        void targetRt
          .prefetchModules(resolver ?? policy, missingImports)
          .then((prefetched) => {
            if (refs.runtimeRef.current !== targetRt) return;
            for (const imp of missingImports) {
              refs.inFlightSpecsRef.current.delete(imp.specifier);
              refs.prefetchedSpecsRef.current.add(imp.specifier);
            }
            if (prefetched.diagnostics.length > 0) {
              for (const imp of missingImports) {
                const relevant = prefetched.diagnostics.filter(
                  (d) =>
                    d.message.includes(`"${imp.specifier}"`) ||
                    d.message.includes(imp.specifier.split("@")[0] ?? imp.specifier),
                );
                if (relevant.length > 0) {
                  refs.prefetchDiagnosticsRef.current.set(imp.specifier, relevant);
                }
              }
              if (refs.prefetchDiagnosticsRef.current.size === 0 && missingImports[0]) {
                refs.prefetchDiagnosticsRef.current.set(
                  missingImports[0].specifier,
                  prefetched.diagnostics,
                );
              }
            }
            setters.setModuleSyncGen((g) => g + 1);
          })
          .catch((err) => {
            if (refs.runtimeRef.current !== targetRt) return;
            for (const imp of missingImports) {
              refs.inFlightSpecsRef.current.delete(imp.specifier);
              refs.prefetchedSpecsRef.current.add(imp.specifier);
            }
            if (missingImports[0]) {
              refs.prefetchDiagnosticsRef.current.set(missingImports[0].specifier, [
                {
                  code: "MODULE_LOAD_ERROR",
                  message: err instanceof Error ? err.message : String(err),
                },
              ]);
            }
            setters.setModuleSyncGen((g) => g + 1);
          });
      }

      const waitingOnModules =
        (missingImports.length > 0 || hasInFlightImports) &&
        Boolean(res.error && /import is not supported|tried to import/i.test(res.error.message));

      const activePrefetchDiags: Diagnostic[] = [];
      if (res.imports) {
        for (const imp of res.imports) {
          const cachedDiags = refs.prefetchDiagnosticsRef.current.get(imp.specifier);
          if (cachedDiags) activePrefetchDiags.push(...cachedDiags);
        }
      }

      const isEmptyInitialStreamingFrame =
        streaming &&
        res.frame !== null &&
        res.frame.root.length === 0 &&
        (!refs.lastRenderedRootRef.current || refs.lastRenderedRootRef.current.length === 0);
      if (res.frame && !isEmptyInitialStreamingFrame) {
        applyFrameUpdate(liveRt, res.frame);
      }
      if (res.error && !streaming && !waitingOnModules) {
        setters.setShowColdSkeleton(false);
        if (!res.frame) {
          setters.setFrame(null);
          setters.setCompileFailed(true);
          setters.setStrictFailAfterStream(false);
        } else {
          setters.setStrictFailAfterStream(true);
          setters.setHostNotice(VIEW_HOST_COPY.updateFailed(refs.cbRef.current.locale));
        }
      } else if (!res.error) {
        setters.setCompileFailed(false);
        setters.setStrictFailAfterStream(false);
        setters.setHostNotice(null);
      }
      if (!waitingOnModules) {
        const mergedDiags =
          activePrefetchDiags.length > 0
            ? [...activePrefetchDiags, ...res.diagnostics]
            : res.diagnostics;
        if (mergedDiags.length > 0) binding?.onDiagnostics?.(mergedDiags);
      }

      if (!streaming && !waitingOnModules) {
        setters.setNeedsSourceSync(false);
      }
      if (!waitingOnModules && res.frame !== null) {
        refs.syncedRuntimeRef.current = liveRt;
      }

      const queued = refs.pendingActivationQueueRef.current;
      if (!waitingOnModules && queued.length > 0) {
        refs.pendingActivationQueueRef.current = [];
        setters.setActivatingNodeIds(new Set());
        if (res.frame && !res.error && !refs.cbRef.current.effectiveReadOnly && !streaming) {
          const first = queued[0]!;
          const sameSeq = res.frame.stateSeq === first.seenSeq;
          const sameTree = normalizeScopePrefixesJson(res.frame.root) === first.seenRootJson;
          if (!sameSeq || !sameTree) {
            setters.setHostNotice(VIEW_HOST_COPY.cardJustUpdated(refs.cbRef.current.locale));
            return;
          }
          let currentFrame = res.frame;
          for (let i = 0; i < queued.length; i++) {
            const ev = queued[i]!;
            if (i > 0) {
              if (
                currentFrame.stateSeq !== ev.seenSeq ||
                !hasMatchingTargetHandler(currentFrame.root, ev.sourceNodeId, ev.handlerId)
              ) {
                setters.setHostNotice(VIEW_HOST_COPY.cardJustUpdated(refs.cbRef.current.locale));
                break;
              }
            }
            refs.preDispatchRootRef.current = currentFrame.root;
            const pendingEventKey =
              ev.eventKey ?? findEventKeyForHandler(currentFrame.root, ev.sourceNodeId, ev.handlerId);
            refs.activeDispatchInputRef.current = {
              nodeId: ev.sourceNodeId,
              text: extractInputEventText(ev.args),
              handlerId: ev.handlerId,
              eventKey: pendingEventKey,
              argsKind: detectInputArgsKind(ev.args),
              isTextChange: isTextChangeEvent(ev.args, pendingEventKey),
            };
            let disp: ReturnType<SproutRuntime["dispatch"]>;
            try {
              disp = liveRt.dispatch(ev.handlerId, ev.args, {
                expectedRevision: currentFrame.revision,
              });
            } finally {
              refs.activeDispatchInputRef.current = null;
            }
            if (disp.frame) {
              currentFrame = disp.frame;
              applyFrameUpdate(liveRt, disp.frame);
            }
            if (disp.diagnostics.length > 0) binding?.onDiagnostics?.(disp.diagnostics);
            if (disp.error) {
              setters.setHostNotice(VIEW_HOST_COPY.actionFailed(refs.cbRef.current.locale));
              break;
            }
          }
        }
      }
    };

    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const shouldCoalesceStream =
      streaming &&
      refs.lastRenderedRootRef.current !== undefined &&
      refs.lastStreamSyncAtRef.current > 0 &&
      nowMs - refs.lastStreamSyncAtRef.current < 16 &&
      typeof requestAnimationFrame === "function";

    if (shouldCoalesceStream) {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        runSync();
      });
      return () => {
        if (rafId) cancelAnimationFrame(rafId);
      };
    }

    runSync();
    return undefined;
  }, [runtimeGen, moduleSyncGen, source, streaming, refs, setters, getLiveRuntime, applyFrameUpdate]);

  useEffect(() => {
    const rt = getLiveRuntime();
    if (runtimeGen === 0 || !rt || !safeSnapshotProp) return;
    if (refs.lastSyncedSnapshotRef.current === safeSnapshotProp) return;
    refs.lastSyncedSnapshotRef.current = safeSnapshotProp;
    let next: V2SurfaceFrame | null = null;
    try {
      next = rt.setViewerSnapshot(safeSnapshotProp);
    } catch {
      return;
    }
    refs.computedFallbackRef.current = safeRenderFallback(rt);
    applyRuntimeMutationFrame(rt, next);
    reconcileHostStateWithSnapshot(rt, safeSnapshotProp);
  }, [
    runtimeGen,
    safeSnapshotProp,
    refs,
    getLiveRuntime,
    applyRuntimeMutationFrame,
    reconcileHostStateWithSnapshot,
  ]);

  useEffect(() => {
    const rt = getLiveRuntime();
    if (runtimeGen === 0 || !rt) return;
    if (refs.lastSyncedColorSchemeRef.current === resolvedScheme) return;
    refs.lastSyncedColorSchemeRef.current = resolvedScheme;
    const next = rt.setColorScheme(resolvedScheme);
    applyRuntimeMutationFrame(rt, next);
  }, [runtimeGen, resolvedScheme, refs, getLiveRuntime, applyRuntimeMutationFrame]);

  useEffect(() => {
    const rt = getLiveRuntime();
    if (runtimeGen === 0 || !rt) return;
    const normalized = chatContext ?? null;
    if (refs.lastSyncedChatContextRef.current === normalized) return;
    refs.lastSyncedChatContextRef.current = normalized;
    const next = rt.setChatContext(normalized);
    applyRuntimeMutationFrame(rt, next);
  }, [runtimeGen, chatContext, refs, getLiveRuntime, applyRuntimeMutationFrame]);

  useEffect(() => {
    const rt = getLiveRuntime();
    if (runtimeGen === 0 || !rt) return;
    if (Object.is(refs.lastSyncedHostDataRef.current, hostData)) return;
    refs.lastSyncedHostDataRef.current = hostData;
    // The runtime compares serialized JSON, so equal content never re-renders the guest.
    const next = rt.setHostData(hostData);
    applyRuntimeMutationFrame(rt, next);
  }, [runtimeGen, hostData, refs, getLiveRuntime, applyRuntimeMutationFrame]);

  useEffect(() => {
    const rt = getLiveRuntime();
    if (runtimeGen === 0 || !rt) return;
    if (refs.lastSyncedReducedMotionRef.current === reducedMotion) return;
    refs.lastSyncedReducedMotionRef.current = reducedMotion;
    const next = rt.setReducedMotion(reducedMotion);
    applyRuntimeMutationFrame(rt, next);
  }, [runtimeGen, reducedMotion, refs, getLiveRuntime, applyRuntimeMutationFrame]);

  useEffect(() => {
    refs.slowPausedRef.current = slowPaused ?? isSlowKeyPaused(slowResetKey);
    if (refs.slowPausedRef.current) refs.tickCancelRef.current?.();
    else setters.setSlowResumeSeq((s) => s + 1);
  }, [slowResetKey, slowPaused, refs, setters]);

  useEffect(() => {
    const rt = getLiveRuntime();
    if (runtimeGen === 0 || !rt || effectiveReadOnly) return;
    const { tickCancelRef, tickSuspendRef, tickArmRef } = refs;
    const myEpoch = refs.tickEpochRef.current;
    const myIdentity = refs.committedIdentityRef.current;
    let rafId = 0;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const isStillLive = () =>
      !cancelled &&
      !refs.slowPausedRef.current &&
      refs.tickEpochRef.current === myEpoch &&
      refs.runtimeRef.current === rt &&
      refs.committedIdentityRef.current === myIdentity;

    const suspendTimers = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    };

    const cancelAll = () => {
      cancelled = true;
      suspendTimers();
    };
    tickCancelRef.current = cancelAll;
    tickSuspendRef.current = suspendTimers;

    const arm = () => {
      if (!isStillLive()) return;
      if (rafId !== 0 || timerId !== null) return;
      if (typeof document !== "undefined" && document.hidden) return;
      if (!refs.inViewportRef.current) return;
      const sched = rt.schedule();
      if (sched.raf) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          if (!isStillLive()) return;
          const out = rt.tick(Date.now());
          if (!isStillLive()) return;
          if (out.frame) applyFrameUpdate(rt, out.frame);
          arm();
        });
      } else if (sched.nextAt !== null) {
        const delay = Math.min(2_147_483_647, Math.max(4, sched.nextAt - Date.now()));
        timerId = setTimeout(() => {
          timerId = null;
          if (!isStillLive()) return;
          const out = rt.tick(Date.now());
          if (!isStillLive()) return;
          if (out.frame) applyFrameUpdate(rt, out.frame);
          arm();
        }, delay);
      }
    };

    tickArmRef.current = arm;
    arm();
    const onVisibility = () => {
      if (document.hidden) {
        suspendTimers();
        rt.pause?.();
      } else if (isStillLive()) {
        rt.resume?.();
        arm();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      cancelAll();
      if (tickCancelRef.current === cancelAll) tickCancelRef.current = null;
      if (tickSuspendRef.current === suspendTimers) tickSuspendRef.current = null;
      if (tickArmRef.current === arm) tickArmRef.current = null;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [runtimeGen, effectiveReadOnly, slowResumeSeq, refs, getLiveRuntime, applyFrameUpdate]);
}
