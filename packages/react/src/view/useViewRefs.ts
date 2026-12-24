/**
 * Allocates and groups the stable mutable ref bag for `<SproutView>` so child hooks
 * receive a referentially stable `refs` object without re-triggering effects.
 */
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { MutableRefObject } from "react";
import type {
  ActorIdentity,
  VNode as ProtocolVNode,
  SharedOpRequest,
  StaticTreeSnapshot,
  ViewerSnapshot,
} from "@sprout-build/protocol";
import type { Diagnostic, SproutRuntime } from "@sprout-build/core";
import type {
  HostConflictNotice,
  HostTransportFailureNotice,
} from "../staticTypes.js";
import type {
  ActiveDispatchInput,
  ActiveStageConfirm,
  ConflictProbeCapture,
  InFlightOpRecord,
  PendingActivationEvent,
  RuntimeBinding,
  SproutCoreModule,
  ViewCallbackBag,
  ViewMutableRefs,
} from "./types.js";

export interface UseViewRefsInit {
  readonly cardIdentityKey: string;
  readonly online: boolean;
  readonly initialSnapshot: StaticTreeSnapshot | null | undefined;
  readonly safeSnapshotProp: ViewerSnapshot | undefined;
  readonly resolvedScheme: "light" | "dark";
  readonly chatContext: string | null;
  readonly hostData: unknown;
  readonly reducedMotion: boolean;
  readonly actor: ActorIdentity;
  readonly initialSlowPaused: boolean;
  readonly initialCallbacks: ViewCallbackBag;
}

export interface ExtendedViewRefs {
  readonly containerRef: MutableRefObject<HTMLDivElement | null>;
  readonly runtimeGenRef: MutableRefObject<number>;
  readonly isUnmountingRef: MutableRefObject<boolean>;
  readonly initialColorSchemeRef: MutableRefObject<"light" | "dark">;
  readonly initialChatContextRef: MutableRefObject<string | null>;
  readonly initialReducedMotionRef: MutableRefObject<boolean>;
  readonly actorRef: MutableRefObject<ActorIdentity>;
  readonly refs: ViewMutableRefs;
}

export function useViewRefs(init: UseViewRefsInit): ExtendedViewRefs {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const runtimeRef = useRef<SproutRuntime | null>(null);
  const syncedRuntimeRef = useRef<SproutRuntime | null>(null);
  const runtimeBindingsRef = useRef<WeakMap<SproutRuntime, RuntimeBinding>>(new WeakMap());
  const runtimeGenRef = useRef(0);
  const tickEpochRef = useRef(0);
  const tickCancelRef = useRef<(() => void) | null>(null);
  const tickSuspendRef = useRef<(() => void) | null>(null);
  const tickArmRef = useRef<(() => void) | null>(null);
  const committedIdentityRef = useRef(init.cardIdentityKey);
  const isUnmountingRef = useRef(false);
  const toStaticSnapshotRef = useRef<SproutCoreModule["toStaticTreeSnapshot"] | null>(null);
  const inViewportRef = useRef(typeof IntersectionObserver === "undefined");
  const evictedNeedsRefreshRef = useRef(false);
  const onlineRef = useRef(init.online);
  const pendingActivationQueueRef = useRef<PendingActivationEvent[]>([]);
  const lastStreamSyncAtRef = useRef(0);
  const moduleResolverCtorRef = useRef<SproutCoreModule["ModuleResolver"] | null>(null);
  const prefetchedSpecsRef = useRef<Set<string>>(new Set());
  const inFlightSpecsRef = useRef<Set<string>>(new Set());
  const prefetchDiagnosticsRef = useRef<Map<string, readonly Diagnostic[]>>(new Map());
  const activeDispatchInputRef = useRef<ActiveDispatchInput | null>(null);
  const activeDispatchEmittedOpsRef = useRef<Map<string, SharedOpRequest> | null>(null);
  const activeDispatchSuppressedOpsRef = useRef<string[] | null>(null);
  const conflictProbeCaptureRef = useRef<ConflictProbeCapture | null>(null);
  const slowPausedRef = useRef(init.initialSlowPaused);
  const inFlightOpsRef = useRef<Map<string, InFlightOpRecord>>(new Map());
  const delayedTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pendingStageConfirmRef = useRef<ActiveStageConfirm | null>(null);
  const conflictNoticesRef = useRef<readonly HostConflictNotice[]>([]);
  const transportFailuresRef = useRef<readonly HostTransportFailureNotice[]>([]);
  const retrySeqRef = useRef(0);
  const lastStaticEmitKeyRef = useRef<string | null>(null);
  const hadFallbackBeforeHydrateRef = useRef(!init.initialSnapshot);
  const didFadeRef = useRef(false);
  const initialSnapshotPropRef = useRef(init.safeSnapshotProp);
  const initialColorSchemeRef = useRef(init.resolvedScheme);
  const initialChatContextRef = useRef(init.chatContext);
  const initialReducedMotionRef = useRef(init.reducedMotion);
  const actorRef = useRef(init.actor);
  const lastSyncedSnapshotRef = useRef<ViewerSnapshot | undefined>(undefined);
  const lastSyncedColorSchemeRef = useRef<"light" | "dark">(init.resolvedScheme);
  const lastSyncedChatContextRef = useRef<string | null>(null);
  const hostDataRef = useRef<unknown>(init.hostData);
  const lastSyncedHostDataRef = useRef<unknown>(undefined);
  const lastSyncedReducedMotionRef = useRef<boolean>(false);
  const rejectedInDispatchRef = useRef(false);
  const computedFallbackRef = useRef<string>("");
  const preDispatchRootRef = useRef<readonly ProtocolVNode[] | undefined>(undefined);
  const lastRenderedRootRef = useRef<readonly ProtocolVNode[] | undefined>(undefined);
  const cbRef = useRef<ViewCallbackBag>(init.initialCallbacks);

  const refs = useMemo<ViewMutableRefs>(
    () => ({
      runtimeRef,
      syncedRuntimeRef,
      runtimeBindingsRef,
      tickEpochRef,
      tickCancelRef,
      tickSuspendRef,
      tickArmRef,
      committedIdentityRef,
      toStaticSnapshotRef,
      inViewportRef,
      evictedNeedsRefreshRef,
      onlineRef,
      pendingActivationQueueRef,
      lastStreamSyncAtRef,
      moduleResolverCtorRef,
      prefetchedSpecsRef,
      inFlightSpecsRef,
      prefetchDiagnosticsRef,
      activeDispatchInputRef,
      activeDispatchEmittedOpsRef,
      activeDispatchSuppressedOpsRef,
      conflictProbeCaptureRef,
      slowPausedRef,
      inFlightOpsRef,
      delayedTimersRef,
      pendingStageConfirmRef,
      conflictNoticesRef,
      transportFailuresRef,
      retrySeqRef,
      lastStaticEmitKeyRef,
      hadFallbackBeforeHydrateRef,
      didFadeRef,
      initialSnapshotPropRef,
      lastSyncedSnapshotRef,
      lastSyncedColorSchemeRef,
      lastSyncedChatContextRef,
      hostDataRef,
      lastSyncedHostDataRef,
      lastSyncedReducedMotionRef,
      rejectedInDispatchRef,
      computedFallbackRef,
      preDispatchRootRef,
      lastRenderedRootRef,
      cbRef,
    }),
    [],
  );

  return {
    containerRef,
    runtimeGenRef,
    isUnmountingRef,
    initialColorSchemeRef,
    initialChatContextRef,
    initialReducedMotionRef,
    actorRef,
    refs,
  };
}

export interface SyncViewRefsParams {
  readonly ext: ExtendedViewRefs;
  readonly cardIdentityKey: string;
  readonly online: boolean;
  readonly effectivePendingStageConfirm: ActiveStageConfirm | null;
  readonly effectiveConflictNotices: readonly HostConflictNotice[];
  readonly effectiveTransportFailures: readonly HostTransportFailureNotice[];
  readonly safeSnapshotProp: ViewerSnapshot | undefined;
  readonly resolvedScheme: "light" | "dark";
  readonly chatContext: string | null;
  readonly hostData: unknown;
  readonly reducedMotion: boolean;
  readonly initialSnapshot: StaticTreeSnapshot | null | undefined;
  readonly actor: ActorIdentity;
  readonly callbacks: ViewCallbackBag;
}

export function useSyncViewRefs(params: SyncViewRefsParams): void {
  const {
    ext,
    cardIdentityKey,
    online,
    effectivePendingStageConfirm,
    effectiveConflictNotices,
    effectiveTransportFailures,
    safeSnapshotProp,
    resolvedScheme,
    chatContext,
    hostData,
    reducedMotion,
    initialSnapshot,
    actor,
    callbacks,
  } = params;
  const {
    isUnmountingRef,
    initialColorSchemeRef,
    initialChatContextRef,
    initialReducedMotionRef,
    actorRef,
    refs,
  } = ext;

  useLayoutEffect(() => {
    isUnmountingRef.current = false;
    return () => {
      isUnmountingRef.current = true;
    };
  }, [isUnmountingRef]);

  useLayoutEffect(() => {
    const prevIdentity = refs.committedIdentityRef.current;
    refs.committedIdentityRef.current = cardIdentityKey;
    refs.onlineRef.current = online;
    refs.pendingStageConfirmRef.current = effectivePendingStageConfirm;
    refs.conflictNoticesRef.current = effectiveConflictNotices;
    refs.transportFailuresRef.current = effectiveTransportFailures;
    refs.initialSnapshotPropRef.current = safeSnapshotProp;
    initialColorSchemeRef.current = resolvedScheme;
    initialChatContextRef.current = chatContext;
    refs.hostDataRef.current = hostData;
    initialReducedMotionRef.current = reducedMotion;
    actorRef.current = actor;
    refs.cbRef.current = callbacks;

    const liveRt = refs.runtimeRef.current;
    if (liveRt) {
      const binding = refs.runtimeBindingsRef.current.get(liveRt);
      if (binding && binding.identityKey === cardIdentityKey) {
        binding.onSharedOp = callbacks.onSharedOp;
        binding.onHostAction = callbacks.onHostAction;
        binding.onDraft = callbacks.onDraft;
        binding.onOpenLink = callbacks.onOpenLink;
        binding.onStaticSnapshot = callbacks.onStaticSnapshot;
        binding.onDiagnostics = callbacks.onDiagnostics;
        binding.onFrame = callbacks.onFrame;
        binding.onLog = callbacks.onLog;
      }
    }

    if (prevIdentity !== cardIdentityKey) {
      refs.tickEpochRef.current += 1;
      refs.tickCancelRef.current?.();
      refs.tickCancelRef.current = null;
      refs.tickSuspendRef.current = null;
      refs.tickArmRef.current = null;
      if (refs.delayedTimersRef.current.size > 0) {
        for (const [opId, timer] of refs.delayedTimersRef.current.entries()) {
          clearTimeout(timer);
          refs.delayedTimersRef.current.delete(opId);
          if (liveRt) {
            const binding = refs.runtimeBindingsRef.current.get(liveRt);
            if (binding && binding.identityKey === prevIdentity) {
              liveRt.undoDelayedRemove(opId);
            }
          }
        }
      }
    }
  });

  const lastResetIdentityRef = useRef(cardIdentityKey);
  useEffect(() => {
    if (lastResetIdentityRef.current === cardIdentityKey) return;
    lastResetIdentityRef.current = cardIdentityKey;
    refs.syncedRuntimeRef.current = null;
    refs.pendingActivationQueueRef.current = [];
    refs.pendingStageConfirmRef.current = null;
    refs.lastStreamSyncAtRef.current = 0;
    refs.conflictNoticesRef.current = [];
    refs.transportFailuresRef.current = [];
    refs.lastStaticEmitKeyRef.current = null;
    refs.lastSyncedSnapshotRef.current = undefined;
    refs.preDispatchRootRef.current = undefined;
    refs.lastRenderedRootRef.current = undefined;
    refs.computedFallbackRef.current = "";
    refs.evictedNeedsRefreshRef.current = false;
    refs.didFadeRef.current = false;
    refs.hadFallbackBeforeHydrateRef.current = !initialSnapshot;
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- reset refs only when card identity changes.
  }, [cardIdentityKey]);
}
