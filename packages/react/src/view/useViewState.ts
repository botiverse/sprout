/**
 * Card-scoped React state, synchronous identity-switch reset, derived effective
 * view values, and stable `ViewStateSetters` bag for `<SproutView>`.
 */
import { useMemo, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { SproutDeclaration, StaticTreeSnapshot } from "@sprout-build/protocol";
import type { V2SurfaceFrame } from "@sprout-build/core";
import type {
  HostConflictNotice,
  HostDelayedRemoveItem,
  HostRuleRejectionNotice,
  HostTransportFailureNotice,
} from "../staticTypes.js";
import type { ActiveStageConfirm, ViewStateSetters } from "./types.js";

const EMPTY_DELAYED_REMOVES: readonly HostDelayedRemoveItem[] = [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_CONFLICTS: readonly HostConflictNotice[] = [];
const EMPTY_TRANSPORTS: readonly HostTransportFailureNotice[] = [];

export interface UseViewStateParams {
  readonly cardIdentityKey: string;
  readonly source: string;
  readonly snapshotSig: string;
  readonly streaming: boolean;
  readonly propDeclaration: SproutDeclaration | null | undefined;
  readonly readOnly: boolean;
  readonly warmCacheValid: boolean;
  readonly warmCacheStale: boolean;
  readonly isSlowPausedView: boolean;
  readonly hydrateMode: "auto" | "eager" | "on-interaction";
}

export interface ViewStateResult {
  readonly switchingCards: boolean;
  readonly effectiveFrame: V2SurfaceFrame | null;
  readonly effectiveEvictedSnapshot: StaticTreeSnapshot | null;
  readonly effectiveDeclarationState: SproutDeclaration | null;
  readonly effectivePendingStageConfirm: ActiveStageConfirm | null;
  readonly effectiveDelayedRemoves: readonly HostDelayedRemoveItem[];
  readonly effectiveConflictNotices: readonly HostConflictNotice[];
  readonly effectiveRuleRejection: HostRuleRejectionNotice | null;
  readonly effectiveTransportFailures: readonly HostTransportFailureNotice[];
  readonly effectiveHostNotice: string | null;
  readonly effectiveCompileFailed: boolean;
  readonly effectiveStrictFailAfterStream: boolean;
  readonly effectiveActivatingNodeIds: ReadonlySet<string>;
  readonly effectiveReadOnly: boolean;
  readonly offlineReadOnly: boolean;
  readonly canUseWarmCache: boolean;
  readonly shouldHydrate: boolean;
  readonly hydrationAttempt: number;
  readonly hydrationFailed: boolean;
  readonly runtimeGen: number;
  readonly moduleSyncGen: number;
  readonly slowResumeSeq: number;
  readonly showColdSkeleton: boolean;
  readonly visiblePendingStates: ReadonlySet<string>;
  readonly visiblePendingNodeIds: ReadonlySet<string>;
  readonly visibleStagePendingNodeIds: ReadonlySet<string>;
  readonly setOfflineReadOnly: Dispatch<SetStateAction<boolean>>;
  readonly setInViewport: Dispatch<SetStateAction<boolean>>;
  readonly setRuntimeGen: Dispatch<SetStateAction<number>>;
  readonly setSlowResumeSeq: Dispatch<SetStateAction<number>>;
  readonly setters: ViewStateSetters;
}

export function useViewState(params: UseViewStateParams): ViewStateResult {
  const {
    cardIdentityKey,
    source,
    snapshotSig,
    streaming,
    propDeclaration,
    readOnly,
    warmCacheValid,
    warmCacheStale,
    isSlowPausedView,
    hydrateMode,
  } = params;

  const [activeCardKey, setActiveCardKey] = useState(cardIdentityKey);
  const [activeSource, setActiveSource] = useState(source);
  const [activeSnapshotSig, setActiveSnapshotSig] = useState(snapshotSig);
  const [inViewport, setInViewport] = useState(typeof IntersectionObserver === "undefined");
  const [interactionRequested, setInteractionRequested] = useState(false);
  const [needsSourceSync, setNeedsSourceSync] = useState(streaming);
  const [hydrationAttempt, setHydrationAttempt] = useState(0);
  const [hydrationFailed, setHydrationFailed] = useState(false);
  const [compileFailed, setCompileFailed] = useState(false);
  const [strictFailAfterStream, setStrictFailAfterStream] = useState(false);
  const [activatingNodeIds, setActivatingNodeIds] = useState<ReadonlySet<string>>(() => new Set());
  const [runtimeGen, setRuntimeGen] = useState(0);
  const [moduleSyncGen, setModuleSyncGen] = useState(0);
  const [slowResumeSeq, setSlowResumeSeq] = useState(0);
  const [frame, setFrame] = useState<{
    readonly identityKey: string;
    readonly frame: V2SurfaceFrame;
  } | null>(null);
  const [evictedSnapshot, setEvictedSnapshot] = useState<{
    readonly identityKey: string;
    readonly snapshot: StaticTreeSnapshot;
  } | null>(null);
  const [declaration, setDeclaration] = useState<SproutDeclaration | null>(propDeclaration ?? null);
  const [hostNotice, setHostNotice] = useState<string | null>(null);
  const [showColdSkeleton, setShowColdSkeleton] = useState(false);
  const [offlineReadOnly, setOfflineReadOnly] = useState(false);
  const [visiblePendingStates, setVisiblePendingStates] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [visiblePendingNodeIds, setVisiblePendingNodeIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [visibleStagePendingNodeIds, setVisibleStagePendingNodeIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [ruleRejection, setRuleRejection] = useState<HostRuleRejectionNotice | null>(null);
  const [transportFailures, setTransportFailures] = useState<readonly HostTransportFailureNotice[]>(
    [],
  );
  const [conflictNotices, setConflictNotices] = useState<readonly HostConflictNotice[]>([]);
  const [delayedRemoves, setDelayedRemoves] = useState<HostDelayedRemoveItem[]>([]);
  const [pendingStageConfirm, setPendingStageConfirm] = useState<ActiveStageConfirm | null>(null);

  if (activeCardKey !== cardIdentityKey) {
    setActiveCardKey(cardIdentityKey);
    setActiveSource(source);
    setActiveSnapshotSig(snapshotSig);
    setInteractionRequested(false);
    setNeedsSourceSync(streaming);
    setHydrationFailed(false);
    setCompileFailed(false);
    setStrictFailAfterStream(false);
    setActivatingNodeIds(new Set());
    setRuntimeGen(0);
    setFrame(null);
    setEvictedSnapshot(null);
    setDeclaration(propDeclaration ?? null);
    setHostNotice(null);
    setShowColdSkeleton(false);
    setVisiblePendingStates(new Set());
    setVisiblePendingNodeIds(new Set());
    setVisibleStagePendingNodeIds(new Set());
    setRuleRejection(null);
    setTransportFailures([]);
    setConflictNotices([]);
    setDelayedRemoves([]);
    setPendingStageConfirm(null);
  } else {
    if (streaming && !needsSourceSync) setNeedsSourceSync(true);
    if (streaming && strictFailAfterStream) setStrictFailAfterStream(false);
    if (activeSource !== source) {
      setActiveSource(source);
      if (compileFailed) setCompileFailed(false);
      if (strictFailAfterStream) setStrictFailAfterStream(false);
      if ((frame !== null || compileFailed || evictedSnapshot !== null) && !needsSourceSync) {
        setNeedsSourceSync(true);
      }
    }
    if (activeSnapshotSig !== snapshotSig) {
      setActiveSnapshotSig(snapshotSig);
      if ((frame !== null || evictedSnapshot !== null) && !needsSourceSync) {
        setNeedsSourceSync(true);
      }
    }
  }

  const switchingCards = activeCardKey !== cardIdentityKey;
  const effectiveFrame =
    !switchingCards && frame && frame.identityKey === cardIdentityKey ? frame.frame : null;
  const effectiveEvictedSnapshot =
    !switchingCards && evictedSnapshot && evictedSnapshot.identityKey === cardIdentityKey
      ? evictedSnapshot.snapshot
      : null;
  const effectiveDeclarationState = switchingCards ? (propDeclaration ?? null) : declaration;
  const effectivePendingStageConfirm = switchingCards ? null : pendingStageConfirm;
  const effectiveDelayedRemoves = switchingCards ? EMPTY_DELAYED_REMOVES : delayedRemoves;
  const effectiveConflictNotices = switchingCards ? EMPTY_CONFLICTS : conflictNotices;
  const effectiveRuleRejection = switchingCards ? null : ruleRejection;
  const effectiveTransportFailures = switchingCards ? EMPTY_TRANSPORTS : transportFailures;
  const effectiveHostNotice = switchingCards ? null : hostNotice;
  const effectiveCompileFailed = switchingCards || activeSource !== source ? false : compileFailed;
  const effectiveStrictFailAfterStream =
    switchingCards || activeSource !== source || streaming ? false : strictFailAfterStream;
  const effectiveActivatingNodeIds = switchingCards ? EMPTY_STRING_SET : activatingNodeIds;
  const effectiveNeedsSourceSync = switchingCards ? streaming : needsSourceSync;
  const effectiveReadOnly = readOnly || offlineReadOnly;
  const canUseWarmCache = warmCacheValid && !effectiveCompileFailed;

  const shouldHydrate = useMemo(() => {
    if (isSlowPausedView) return false;
    if (streaming || effectiveNeedsSourceSync || hydrateMode === "eager") return true;
    if (interactionRequested) return true;
    if (hydrateMode === "on-interaction") return false;
    if (canUseWarmCache && !warmCacheStale) return false;
    return inViewport;
  }, [
    isSlowPausedView,
    streaming,
    effectiveNeedsSourceSync,
    hydrateMode,
    interactionRequested,
    canUseWarmCache,
    warmCacheStale,
    inViewport,
  ]);

  const setters = useMemo<ViewStateSetters>(
    () => ({
      setFrame,
      setEvictedSnapshot,
      setDeclaration,
      setHostNotice,
      setShowColdSkeleton,
      setCompileFailed,
      setStrictFailAfterStream,
      setNeedsSourceSync,
      setActivatingNodeIds,
      setInteractionRequested,
      setHydrationFailed,
      setHydrationAttempt,
      setModuleSyncGen,
      setSlowResumeSeq,
      setVisiblePendingStates,
      setVisiblePendingNodeIds,
      setVisibleStagePendingNodeIds,
      setRuleRejection,
      setTransportFailures,
      setConflictNotices,
      setDelayedRemoves,
      setPendingStageConfirm,
    }),
    [],
  );

  return {
    switchingCards,
    effectiveFrame,
    effectiveEvictedSnapshot,
    effectiveDeclarationState,
    effectivePendingStageConfirm,
    effectiveDelayedRemoves,
    effectiveConflictNotices,
    effectiveRuleRejection,
    effectiveTransportFailures,
    effectiveHostNotice,
    effectiveCompileFailed,
    effectiveStrictFailAfterStream,
    effectiveActivatingNodeIds,
    effectiveReadOnly,
    offlineReadOnly,
    canUseWarmCache,
    shouldHydrate,
    hydrationAttempt,
    hydrationFailed,
    runtimeGen,
    moduleSyncGen,
    slowResumeSeq,
    showColdSkeleton,
    visiblePendingStates,
    visiblePendingNodeIds,
    visibleStagePendingNodeIds,
    setOfflineReadOnly,
    setInViewport,
    setRuntimeGen,
    setSlowResumeSeq,
    setters,
  };
}
