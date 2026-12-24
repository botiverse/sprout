/**
 * `<SproutView>` — V2 lazy-hydrating Sprout card view.
 *
 * Orchestrates Path A (warm static cache) and Path B (cold viewport-gated hydration),
 * card-identity resets, host-owned UX chrome, and delegates runtime lifecycle, op
 * settlement, host actions, source/tick sync, and event dispatch to focused hooks.
 */
import {
  forwardRef,
  useImperativeHandle,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import {
  LIST_REMOVE_UNDO_DELAY_MS,
  OFFLINE_READONLY_DELAY_MS,
  PENDING_INDICATOR_DELAY_MS,
} from "@sprout-build/protocol";
import { computeSourceHash } from "@sprout-build/protocol/vnode";
import type { ViewerSnapshot } from "@sprout-build/protocol";
import type { V2SurfaceFrame } from "@sprout-build/core";
import { VIEW_HOST_COPY } from "../constants.js";
import { isSlowKeyPaused, nextSvgScopePrefix, setSlowKeyPaused } from "../context.js";
import { DefaultHostChrome, deriveHostTransparency, deriveStageBadge } from "../hostState.js";
import { SproutFallbackView } from "../SproutFallbackView.js";
import { SproutStaticView } from "../SproutStaticView.js";
import { EMPTY_COMPONENT_REGISTRY } from "../staticTypes.js";
import type {
  HostChromeRenderProps,
  HostConflictNotice,
  HostWakeLogEntry,
} from "../staticTypes.js";
import {
  isValidWarmCache,
  normalizeSnapshotProp,
  resolveColorScheme,
  safeRenderFallback,
} from "./snapshotHelpers.js";
import { buildHostStatusNode, deriveConflictFieldBindings } from "./statusNode.js";
import type {
  SproutCoreModule,
  SproutViewHandle,
  SproutViewProps,
} from "./types.js";
import { useEventDispatch } from "./useEventDispatch.js";
import { useHostActions } from "./useHostActions.js";
import { useOpSettlement } from "./useOpSettlement.js";
import { useRuntimeLifecycle } from "./useRuntimeLifecycle.js";
import { useSourceAndTickSync } from "./useSourceAndTickSync.js";
import { useSyncViewRefs, useViewRefs } from "./useViewRefs.js";
import { useViewState } from "./useViewState.js";

const defaultLoadCore = (): Promise<SproutCoreModule> => import("@sprout-build/core");
const NOOP_SUB = () => () => {};
const CLIENT_TRUE = () => true;
const CLIENT_FALSE = () => false;
const EMPTY_TRANSPARENCY = {
  visibilityLines: [] as readonly string[],
  anonymityLine: null as string | null,
  wakeLines: [] as readonly string[],
  wakeLogs: [] as readonly HostWakeLogEntry[],
};

function isUnresolvedActorId(actorId: string): boolean {
  const trimmed = actorId.trim();
  return trimmed.length === 0 || trimmed === "anonymous";
}

interface ViewerIdentityState {
  readonly messageId: string;
  readonly resolvedActorId: string | null;
  readonly actorFlags: string;
  readonly sessionEpoch: number;
}

export const SproutView = forwardRef<SproutViewHandle, SproutViewProps>(function SproutView(
  {
    messageId,
    source,
    streaming = false,
    components,
    actor,
    snapshot,
    initialSnapshot,
    declaration: propDeclaration,
    fallbackText,
    pool,
    chatContext = null,
    hostData,
    online = true,
    readOnly = false,
    reducedMotion = false,
    theme,
    locale = "en",
    anonymityMode = "hmac_persistent",
    authorName,
    agentName,
    sourceName,
    sourceIcon,
    wakeLogs,
    label,
    footer,
    maxHeight,
    framed = true,
    nodeIds = false,
    className,
    style,
    confirmIrreversibleStage = true,
    delayedRemoveMs = LIST_REMOVE_UNDO_DELAY_MS,
    pendingDelayMs = PENDING_INDICATOR_DELAY_MS,
    offlineReadOnlyDelayMs = OFFLINE_READONLY_DELAY_MS,
    resolveResource,
    resourcePolicy,
    allowedImageOrigins,
    hydrateMode = "auto",
    renderHostChrome,
    renderInlineRemoved: _renderInlineRemoved,
    renderInlineConflict: _renderInlineConflict,
    loadCore = defaultLoadCore,
    manifest,
    modulePolicy,
    onHostAction,
    onSharedOp,
    onDraft,
    onOpenLink,
    onStaticSnapshot,
    onDiagnostics,
    onFrame,
    onLog,
    slowCardMs,
    slowPaused,
    onSlowCard,
    onSlowResume,
  },
  ref,
): ReactNode {
  const activeComponents = components ?? EMPTY_COMPONENT_REGISTRY;
  const actorFlags = `${actor.isAuthor ? 1 : 0}:${actor.isChannelMember ? 1 : 0}:${actor.isAgent ? 1 : 0}`;
  const currentResolvedActorId = isUnresolvedActorId(actor.actorId) ? null : actor.actorId;
  const [viewerIdentity, setViewerIdentity] = useState<ViewerIdentityState>(() => ({
    messageId,
    resolvedActorId: currentResolvedActorId,
    actorFlags,
    sessionEpoch: 0,
  }));
  let effectiveViewerIdentity = viewerIdentity;
  if (viewerIdentity.messageId !== messageId) {
    effectiveViewerIdentity = {
      messageId,
      resolvedActorId: currentResolvedActorId,
      actorFlags,
      sessionEpoch: 0,
    };
    setViewerIdentity(effectiveViewerIdentity);
  } else if (viewerIdentity.resolvedActorId === null) {
    if (currentResolvedActorId !== null) {
      // Unresolved ("", "anonymous") -> real user id is the same viewer finishing sign-in:
      // preserve sessionEpoch so cardIdentityKey does not reset and queued clicks replay.
      effectiveViewerIdentity = {
        messageId,
        resolvedActorId: currentResolvedActorId,
        actorFlags,
        sessionEpoch: viewerIdentity.sessionEpoch,
      };
      setViewerIdentity(effectiveViewerIdentity);
    } else if (viewerIdentity.actorFlags !== actorFlags) {
      effectiveViewerIdentity = {
        messageId,
        resolvedActorId: null,
        actorFlags,
        sessionEpoch: viewerIdentity.sessionEpoch + 1,
      };
      setViewerIdentity(effectiveViewerIdentity);
    }
  } else if (
    viewerIdentity.resolvedActorId !== currentResolvedActorId ||
    viewerIdentity.actorFlags !== actorFlags
  ) {
    // Switching between two real users, signing out (real -> unresolved), or changing role flags resets.
    effectiveViewerIdentity = {
      messageId,
      resolvedActorId: currentResolvedActorId,
      actorFlags,
      sessionEpoch: viewerIdentity.sessionEpoch + 1,
    };
    setViewerIdentity(effectiveViewerIdentity);
  }
  const actorKey = String(effectiveViewerIdentity.sessionEpoch);
  const cardIdentityKey = `${messageId}\0${actorKey}`;
  const [hostIdBase] = useState(() => nextSvgScopePrefix().replace(/_$/, ""));
  const sourceHash = useMemo(() => computeSourceHash(source), [source]);

  const isClient = useSyncExternalStore(NOOP_SUB, CLIENT_TRUE, CLIENT_FALSE);
  const slowResetKey = `${cardIdentityKey}:${sourceHash}`;
  const isSlowPausedView = slowPaused ?? (isClient && isSlowKeyPaused(slowResetKey));
  const resolvedScheme = resolveColorScheme(theme);
  const componentRulesRef = activeComponents.rules;

  const safeSnapshotProp = useMemo(() => normalizeSnapshotProp(snapshot), [snapshot]);
  const snapshotSig = useMemo(() => {
    if (!safeSnapshotProp) return "";
    try {
      return `${safeSnapshotProp.seq}:${JSON.stringify(safeSnapshotProp.lockedStates)}:${JSON.stringify(safeSnapshotProp.states)}`;
    } catch {
      return String(safeSnapshotProp.seq);
    }
  }, [safeSnapshotProp]);

  const effectiveAllowedImageOrigins = useMemo(() => {
    if (allowedImageOrigins) return allowedImageOrigins;
    if (!resolveResource || !resourcePolicy) return undefined;
    const origins = [...(resourcePolicy.origins ?? []), ...(resourcePolicy.httpOrigins ?? [])];
    return origins.length > 0 ? origins : undefined;
  }, [allowedImageOrigins, resolveResource, resourcePolicy]);
  const allowExternalImages = Boolean(effectiveAllowedImageOrigins?.length);
  const warmCacheValid = useMemo(
    () =>
      isValidWarmCache(
        initialSnapshot,
        activeComponents,
        messageId,
        sourceHash,
        safeSnapshotProp,
        allowExternalImages,
      ),
    [initialSnapshot, activeComponents, messageId, sourceHash, safeSnapshotProp, allowExternalImages],
  );
  const warmCacheStale =
    warmCacheValid &&
    initialSnapshot != null &&
    safeSnapshotProp !== undefined &&
    safeSnapshotProp.seq > initialSnapshot.stateSeq;

  const {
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
  } = useViewState({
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
  });

  const viewCallbacks = {
    loadCore,
    manifest,
    modulePolicy,
    onHostAction,
    onSharedOp,
    onDraft,
    onOpenLink,
    onStaticSnapshot,
    onDiagnostics,
    onFrame,
    onLog,
    locale,
    confirmIrreversibleStage,
    pendingDelayMs,
    delayedRemoveMs,
    resolveResource,
    resourcePolicy,
    effectiveReadOnly,
    streaming,
  };

  const extRefs = useViewRefs({
    cardIdentityKey,
    online,
    initialSnapshot,
    safeSnapshotProp,
    resolvedScheme,
    chatContext,
    hostData,
    reducedMotion,
    actor,
    initialSlowPaused: isSlowPausedView,
    initialCallbacks: viewCallbacks,
  });
  const {
    containerRef,
    runtimeGenRef,
    isUnmountingRef,
    initialColorSchemeRef,
    initialChatContextRef,
    initialReducedMotionRef,
    actorRef,
    refs,
  } = extRefs;

  useSyncViewRefs({
    ext: extRefs,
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
    callbacks: viewCallbacks,
  });

  const settlement = useOpSettlement(refs, setters);
  const actions = useHostActions(refs, setters, settlement);
  const {
    getLiveRuntime,
    settleConfirm,
    settleRuleReject,
    settleTransportFailure,
    applyRuntimeMutationFrame,
    reconcileHostStateWithSnapshot,
  } = settlement;

  useImperativeHandle(
    ref,
    () => ({
      confirmSharedOp: settleConfirm,
      rejectSharedOp: settleRuleReject,
      failSharedOpTransport: settleTransportFailure,
      setViewerSnapshot: (nextSnap: ViewerSnapshot) => {
        const rt = getLiveRuntime();
        const safeSnap = normalizeSnapshotProp(nextSnap);
        if (!rt || !safeSnap) return;
        let next: V2SurfaceFrame | null = null;
        try {
          next = rt.setViewerSnapshot(safeSnap);
        } catch {
          return;
        }
        refs.computedFallbackRef.current = safeRenderFallback(rt);
        applyRuntimeMutationFrame(rt, next);
        reconcileHostStateWithSnapshot(rt, safeSnap);
      },
      getStaticSnapshot: () =>
        getLiveRuntime()?.getStaticSnapshot() ?? effectiveEvictedSnapshot ?? null,
      renderPlainTextFallback: () => safeRenderFallback(getLiveRuntime()) || fallbackText || "",
    }),
    [
      refs,
      getLiveRuntime,
      settleConfirm,
      settleRuleReject,
      settleTransportFailure,
      applyRuntimeMutationFrame,
      reconcileHostStateWithSnapshot,
      effectiveEvictedSnapshot,
      fallbackText,
    ],
  );

  useRuntimeLifecycle({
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
  });

  useSourceAndTickSync({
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
  });

  const isPreHydrationWarmCache = !effectiveFrame && !effectiveEvictedSnapshot && canUseWarmCache;

  const { dispatchEvent, handleLinkClick } = useEventDispatch({
    effectiveReadOnly,
    streaming,
    effectiveStrictFailAfterStream,
    canUseWarmCache,
    initialSnapshot,
    effectiveEvictedSnapshot,
    hydrationFailed,
    effectiveFrame,
    isPreHydrationWarmCache,
    refs,
    setters,
    settlement,
  });

  const addressedConflicts = useMemo<readonly HostConflictNotice[]>(
    () =>
      effectiveConflictNotices.map((c, idx) =>
        c.descriptionId ? c : { ...c, descriptionId: `sp_cf_${hostIdBase}_${idx}` },
      ),
    [effectiveConflictNotices, hostIdBase],
  );
  const { conflictNodeIds, conflictDescribedBy, conflictFields } = useMemo(
    () => deriveConflictFieldBindings(addressedConflicts),
    [addressedConflicts],
  );

  const effectiveDeclaration = effectiveDeclarationState ?? propDeclaration ?? null;
  const matchedLiveRuntime =
    !switchingCards &&
    refs.runtimeRef.current &&
    refs.runtimeBindingsRef.current.get(refs.runtimeRef.current)?.identityKey === cardIdentityKey
      ? refs.runtimeRef.current
      : null;
  const effectiveSnapshot = matchedLiveRuntime?.projectedSnapshot ?? safeSnapshotProp ?? null;
  const stageBadge = useMemo(() => {
    try {
      return deriveStageBadge(effectiveDeclaration, effectiveSnapshot);
    } catch {
      return null;
    }
  }, [effectiveDeclaration, effectiveSnapshot]);
  const transparency = useMemo(() => {
    try {
      return deriveHostTransparency(effectiveDeclaration, {
        locale,
        anonymityMode,
        authorName,
        agentName,
        sourceName,
        wakeLogs,
      });
    } catch {
      return EMPTY_TRANSPARENCY;
    }
  }, [effectiveDeclaration, locale, anonymityMode, authorName, agentName, sourceName, wakeLogs]);

  const overlaySourceName = sourceName ?? authorName ?? agentName;
  const primaryRejection =
    effectiveRuleRejection ??
    effectiveTransportFailures[effectiveTransportFailures.length - 1] ??
    null;

  const chromeProps: HostChromeRenderProps = {
    locale,
    readOnly: effectiveReadOnly,
    sourceName: overlaySourceName,
    sourceIcon,
    rejection: primaryRejection,
    ruleRejection: effectiveRuleRejection,
    transportFailures: effectiveTransportFailures,
    conflict: addressedConflicts[0] ?? null,
    conflicts: addressedConflicts,
    delayedRemoves: effectiveDelayedRemoves,
    pendingStageConfirm: effectivePendingStageConfirm,
    transparency,
    onRetryTransport: actions.handleRetryTransport,
    onDismissRejection: actions.handleDismissRejection,
    onConflictKeepMine: actions.handleConflictKeepMine,
    onConflictUseTheirs: actions.handleConflictUseTheirs,
    onUndoDelayedRemove: actions.handleUndoDelayedRemove,
    onConfirmStage: actions.handleConfirmStage,
    onCancelStage: actions.handleCancelStage,
  };

  const hostChromeNode = renderHostChrome ? (
    renderHostChrome(chromeProps)
  ) : (
    <DefaultHostChrome {...chromeProps} />
  );

  const combinedFooter =
    hostChromeNode || footer ? (
      <>
        {hostChromeNode}
        {footer}
      </>
    ) : undefined;

  if (!effectiveFrame && !effectiveEvictedSnapshot && !canUseWarmCache) {
    if (isSlowPausedView) {
      return (
        <div ref={containerRef}>
          <SproutFallbackView
            fallbackText={fallbackText || refs.computedFallbackRef.current || undefined}
            slowPaused
            onRetrySlow={() => {
              setSlowKeyPaused(slowResetKey, false);
              refs.slowPausedRef.current = false;
              setSlowResumeSeq((s) => s + 1);
              onSlowResume?.();
            }}
            locale={locale}
            label={label}
            stageBadge={stageBadge}
            theme={theme}
            maxHeight={maxHeight}
            framed={framed}
            reducedMotion={reducedMotion}
            footer={combinedFooter}
            className={className}
            style={style}
          />
        </div>
      );
    }
    const unavailableText =
      hydrationFailed || effectiveCompileFailed
        ? fallbackText || refs.computedFallbackRef.current || VIEW_HOST_COPY.unavailable(locale)
        : fallbackText;
    return (
      <div ref={containerRef}>
        <SproutFallbackView
          fallbackText={unavailableText}
          showSkeleton={
            (showColdSkeleton || streaming) && !hydrationFailed && !effectiveCompileFailed
          }
          locale={locale}
          label={label}
          stageBadge={stageBadge}
          theme={theme}
          maxHeight={maxHeight}
          framed={framed}
          reducedMotion={reducedMotion}
          footer={combinedFooter}
          className={className}
          style={style}
        />
      </div>
    );
  }

  const statusNode = buildHostStatusNode({
    locale,
    effectiveHostNotice,
    streaming,
    visiblePendingStates,
    visiblePendingNodeIds,
    visibleStagePendingNodeIds,
  });

  return (
    <div ref={containerRef} onClick={handleLinkClick} onAuxClick={handleLinkClick}>
      <SproutStaticView
        frame={effectiveFrame}
        snapshot={
          effectiveFrame
            ? null
            : (effectiveEvictedSnapshot ?? (canUseWarmCache ? initialSnapshot : null))
        }
        components={activeComponents}
        dispatch={dispatchEvent}
        readOnly={effectiveReadOnly || streaming || effectiveStrictFailAfterStream}
        offlineReadOnly={offlineReadOnly}
        linksHeld={streaming || isPreHydrationWarmCache}
        reducedMotion={reducedMotion}
        allowedImageOrigins={effectiveAllowedImageOrigins}
        sourceName={overlaySourceName}
        sourceIcon={sourceIcon}
        scopeSeed={messageId}
        pendingStates={visiblePendingStates}
        pendingNodeIds={visiblePendingNodeIds}
        activatingNodeIds={effectiveActivatingNodeIds}
        stagePendingNodeIds={visibleStagePendingNodeIds}
        conflictNodeIds={conflictNodeIds}
        conflictDescribedBy={conflictDescribedBy}
        conflictFields={conflictFields}
        onConflictDraftChange={actions.handleConflictDraftChange}
        fallbackText={fallbackText || refs.computedFallbackRef.current || undefined}
        locale={locale}
        label={label}
        stageBadge={stageBadge}
        status={statusNode}
        footer={combinedFooter}
        theme={theme}
        maxHeight={maxHeight}
        framed={framed}
        nodeIds={nodeIds}
        fadeIn={refs.didFadeRef.current}
        errorResetKey={`${cardIdentityKey}:${effectiveFrame?.revision ?? 0}`}
        slowCardMs={slowCardMs}
        slowPaused={slowPaused}
        slowResetKey={slowResetKey}
        onSlowCard={(info) => {
          refs.slowPausedRef.current = true;
          refs.tickCancelRef.current?.();
          setSlowResumeSeq((s) => s + 1);
          onSlowCard?.(info);
        }}
        onSlowResume={() => {
          refs.slowPausedRef.current = false;
          setSlowResumeSeq((s) => s + 1);
          onSlowResume?.();
        }}
        className={className}
        style={style}
      />
    </div>
  );
});
