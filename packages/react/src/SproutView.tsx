/**
 * `<SproutView>` — V2 lazy-hydrating Sprout card view.
 *
 * Zero-JS first paint & lazy hydration architecture:
 * - Path A (warm cache): renders `initialSnapshot` via `<SproutStaticView>` with ZERO
 *   `@sprout/core` / QuickJS loaded. On first interaction, dynamically imports `@sprout/core`,
 *   hydrates `SproutRuntime`, verifies exact tree + `stateSeq` parity, and safely replays the click.
 * - Path B (cold cache): renders `<SproutFallbackView>` plain text (no premature spinner),
 *   hydrates only when intersecting the viewport, shows a subtle skeleton only if cold start > 1s,
 *   then fades in live UI once and emits `onStaticSnapshot` for local caching.
 * - Host-owned UX timers & status rows (1s pending threshold, 5s delayed `list.remove` undo,
 *   irreversible `stage.advance` confirmation, rule vs transport rejection separation,
 *   `ifSeq` conflict resolution, offline >5s read-only, and unforgeable transparency row)
 *   live 100% outside the QuickJS sandbox.
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import {
  LIST_REMOVE_UNDO_DELAY_MS,
  OFFLINE_READONLY_DELAY_MS,
  PENDING_INDICATOR_DELAY_MS,
} from "@sprout/protocol";
import { isSafeHttpUrl, validateVNodeTree } from "@sprout/protocol/vnode";
import type {
  ActorIdentity,
  AnonymityMode,
  LocalPendingOp,
  OpConflictDetail,
  SharedOpRequest,
  SproutDeclaration,
  SproutOpRejectCode,
  StageStateSpec,
  StaticTreeSnapshot,
  ViewerSnapshot,
} from "@sprout/protocol";
import type {
  Diagnostic,
  LocalOpMeta,
  SandboxPool,
  SproutRuntime,
  V2SurfaceFrame,
} from "@sprout/core";
import {
  DefaultHostChrome,
  deriveHostTransparency,
  deriveStageBadge,
  formatRejectCodeMessage,
  formatTransportErrorMessage,
} from "./hostState";
import { SproutFallbackView } from "./SproutFallbackView";
import type { SproutTheme } from "./SproutFrame";
import { SproutStaticView } from "./SproutStaticView";
import type {
  HostChromeRenderProps,
  HostConflictNotice,
  HostDelayedRemoveItem,
  HostPendingStageConfirm,
  HostRejectionNotice,
  HostWakeLogEntry,
  SharedOpAck,
  SproutCatalog,
  SproutLocale,
} from "./staticTypes";

export interface SproutCoreModule {
  readonly initEngine: typeof import("@sprout/core").initEngine;
  readonly getEngine: typeof import("@sprout/core").getEngine;
  readonly SproutRuntime: typeof import("@sprout/core").SproutRuntime;
  readonly toStaticTreeSnapshot: typeof import("@sprout/core").toStaticTreeSnapshot;
}

export interface SproutViewHandle {
  confirmSharedOp(opId: string, nextConfirmedSnapshot?: ViewerSnapshot): void;
  rejectSharedOp(
    opId: string,
    code: SproutOpRejectCode,
    message?: string,
    conflict?: OpConflictDetail,
  ): void;
  failSharedOpTransport(opId: string, message?: string): void;
  setViewerSnapshot(snapshot: ViewerSnapshot): void;
  getStaticSnapshot(): StaticTreeSnapshot | null;
  renderPlainTextFallback(): string;
}

export interface SproutViewProps {
  readonly messageId: string;
  readonly source: string;
  readonly streaming?: boolean;
  readonly catalog: SproutCatalog;
  readonly actor: ActorIdentity;
  readonly snapshot?: ViewerSnapshot;
  /** Optional local/server cached static tree for Path A zero-JS first paint. */
  readonly initialSnapshot?: StaticTreeSnapshot | null;
  /** Optional pre-extracted static declaration (enables Path A/B header badge & transparency pre-hydration). */
  readonly declaration?: SproutDeclaration | null;
  /** Optional declared catalog version for pre-hydration version downgrade checks. */
  readonly declaredCatalogVersion?: string;
  /** Deterministic plain-text fallback for Path B cold first paint & unknown version downgrade. */
  readonly fallbackText?: string;
  readonly pool?: SandboxPool | null;
  readonly chatContext?: string | null;
  readonly online?: boolean;
  readonly readOnly?: boolean;
  readonly reducedMotion?: boolean;
  readonly theme?: SproutTheme | "light" | "dark";
  readonly locale?: SproutLocale;
  readonly anonymityMode?: AnonymityMode;
  readonly authorName?: string;
  readonly agentName?: string;
  readonly wakeLogs?: readonly HostWakeLogEntry[];
  readonly label?: ReactNode;
  readonly footer?: ReactNode;
  readonly maxHeight?: string | number;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly confirmIrreversibleStage?: boolean;
  readonly delayedRemoveMs?: number;
  readonly pendingDelayMs?: number;
  readonly offlineReadOnlyDelayMs?: number;
  /**
   * Controls when QuickJS loads:
   * - `"auto"` (default): Path A warm cache waits for first interaction (or newer server snapshot);
   *   Path B cold cache hydrates when intersecting viewport; streaming hydrates eagerly.
   * - `"eager"`: hydrates immediately on mount.
   * - `"on-interaction"`: waits for first user interaction even without `initialSnapshot`.
   */
  readonly hydrateMode?: "auto" | "eager" | "on-interaction";
  readonly renderHostChrome?: (props: HostChromeRenderProps) => ReactNode;
  readonly loadCore?: () => Promise<SproutCoreModule>;
  readonly onSharedOp?: (
    wireOp: SharedOpRequest,
    meta: LocalOpMeta,
  ) => void | Promise<SharedOpAck>;
  readonly onDraft?: (text: string) => void;
  readonly onOpenLink?: (url: string) => void;
  readonly onStaticSnapshot?: (snapshot: StaticTreeSnapshot) => void;
  readonly onDiagnostics?: (diagnostics: readonly Diagnostic[]) => void;
  readonly onFrame?: (frame: V2SurfaceFrame) => void;
  readonly onLog?: (level: string, message: string) => void;
  readonly onUpdateApp?: () => void;
}

interface InFlightOpRecord {
  readonly opId: string;
  readonly state: string;
  readonly wireOp: SharedOpRequest;
  readonly sourceNodeId?: string;
  readonly isStage: boolean;
  readonly trackPending: boolean;
  visible: boolean;
  timerId: ReturnType<typeof setTimeout> | null;
}

interface PendingActivationClick {
  readonly handlerId: string;
  readonly args: readonly unknown[];
  readonly sourceNodeId: string;
  readonly seenRootJson: string;
  readonly seenSeq: number;
}

const defaultLoadCore = (): Promise<SproutCoreModule> => import("@sprout/core");

function resolveColorScheme(theme?: SproutTheme | "light" | "dark"): "light" | "dark" {
  if (theme === "dark") return "dark";
  if (typeof theme === "object" && theme?.mode === "dark") return "dark";
  return "light";
}

function isValidWarmCache(
  initialSnapshot: StaticTreeSnapshot | null | undefined,
  catalog: SproutCatalog,
): initialSnapshot is StaticTreeSnapshot {
  if (!initialSnapshot) return false;
  if (initialSnapshot.protocolVersion !== 2) return false;
  if (initialSnapshot.catalogVersion !== catalog.version) return false;
  return validateVNodeTree(initialSnapshot.root, catalog.policy).ok;
}

export const SproutView = forwardRef<SproutViewHandle, SproutViewProps>(function SproutView(
  {
    messageId,
    source,
    streaming = false,
    catalog,
    actor,
    snapshot,
    initialSnapshot,
    declaration: propDeclaration,
    declaredCatalogVersion,
    fallbackText,
    pool,
    chatContext = null,
    online = true,
    readOnly = false,
    reducedMotion = false,
    theme,
    locale = "en",
    anonymityMode = "hmac_until_lock",
    authorName,
    agentName,
    wakeLogs,
    label,
    footer,
    maxHeight,
    className,
    style,
    confirmIrreversibleStage = true,
    delayedRemoveMs = LIST_REMOVE_UNDO_DELAY_MS,
    pendingDelayMs = PENDING_INDICATOR_DELAY_MS,
    offlineReadOnlyDelayMs = OFFLINE_READONLY_DELAY_MS,
    hydrateMode = "auto",
    renderHostChrome,
    loadCore = defaultLoadCore,
    onSharedOp,
    onDraft,
    onOpenLink,
    onStaticSnapshot,
    onDiagnostics,
    onFrame,
    onLog,
    onUpdateApp,
  },
  ref,
): ReactNode {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const runtimeRef = useRef<SproutRuntime | null>(null);
  const toStaticSnapshotRef = useRef<SproutCoreModule["toStaticTreeSnapshot"] | null>(null);
  const inViewportRef = useRef(typeof IntersectionObserver === "undefined");
  const pendingActivationRef = useRef<PendingActivationClick | null>(null);
  const inFlightOpsRef = useRef<Map<string, InFlightOpRecord>>(new Map());
  const delayedTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const retrySeqRef = useRef(0);
  const lastStaticEmitKeyRef = useRef<string | null>(null);
  const hadFallbackBeforeHydrateRef = useRef(!initialSnapshot);
  const didFadeRef = useRef(false);
  const lastSyncedSnapshotRef = useRef<ViewerSnapshot | undefined>(undefined);
  const lastSyncedChatContextRef = useRef<string | null>(null);
  const lastSyncedReducedMotionRef = useRef<boolean>(false);
  const rejectedInDispatchRef = useRef(false);
  const computedFallbackRef = useRef<string>("");

  const warmCacheValid = useMemo(
    () => isValidWarmCache(initialSnapshot, catalog),
    [initialSnapshot, catalog],
  );
  const warmCacheStale =
    warmCacheValid &&
    initialSnapshot != null &&
    snapshot !== undefined &&
    snapshot.seq > initialSnapshot.stateSeq;

  const preHydrateCatalogVersion =
    declaredCatalogVersion ?? initialSnapshot?.catalogVersion ?? propDeclaration?.catalogVersion;
  const preHydrateUnknownCatalog =
    preHydrateCatalogVersion !== undefined && preHydrateCatalogVersion !== catalog.version;

  const [inViewport, setInViewport] = useState(typeof IntersectionObserver === "undefined");
  const [interactionRequested, setInteractionRequested] = useState(false);
  const [coreLoaded, setCoreLoaded] = useState(false);
  const [frame, setFrame] = useState<V2SurfaceFrame | null>(null);
  const [evictedSnapshot, setEvictedSnapshot] = useState<StaticTreeSnapshot | null>(null);
  const [declaration, setDeclaration] = useState<SproutDeclaration | null>(propDeclaration ?? null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [showColdSkeleton, setShowColdSkeleton] = useState(false);

  // Host-owned UX state (outside sandbox)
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
  const [rejectionNotice, setRejectionNotice] = useState<HostRejectionNotice | null>(null);
  const [conflictNotice, setConflictNotice] = useState<HostConflictNotice | null>(null);
  const [delayedRemoves, setDelayedRemoves] = useState<HostDelayedRemoveItem[]>([]);
  const [pendingStageConfirm, setPendingStageConfirm] = useState<HostPendingStageConfirm | null>(
    null,
  );

  const effectiveReadOnly = readOnly || offlineReadOnly;
  const activeCatalogVersion =
    declaration?.catalogVersion ?? preHydrateCatalogVersion ?? catalog.version;
  const isUnknownCatalogVersion =
    preHydrateUnknownCatalog || activeCatalogVersion !== catalog.version;

  const shouldHydrate = useMemo(() => {
    if (isUnknownCatalogVersion) return false;
    if (streaming || hydrateMode === "eager") return true;
    if (interactionRequested) return true;
    if (hydrateMode === "on-interaction") return false;
    if (warmCacheValid && !warmCacheStale) return false;
    return inViewport;
  }, [
    isUnknownCatalogVersion,
    streaming,
    hydrateMode,
    interactionRequested,
    warmCacheValid,
    warmCacheStale,
    inViewport,
  ]);

  const cbRef = useRef({
    loadCore,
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
    effectiveReadOnly,
    streaming,
  });
  cbRef.current = {
    loadCore,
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
    effectiveReadOnly,
    streaming,
  };

  const syncVisiblePendingSets = useCallback(() => {
    const states = new Set<string>();
    const nodes = new Set<string>();
    const stageNodes = new Set<string>();
    for (const rec of inFlightOpsRef.current.values()) {
      if (!rec.visible) continue;
      if (rec.isStage) {
        states.add(rec.state);
        if (rec.sourceNodeId) stageNodes.add(rec.sourceNodeId);
      } else if (rec.trackPending) {
        states.add(rec.state);
        if (rec.sourceNodeId) nodes.add(rec.sourceNodeId);
      }
    }
    setVisiblePendingStates(states);
    setVisiblePendingNodeIds(nodes);
    setVisibleStagePendingNodeIds(stageNodes);
  }, []);

  const clearInFlightOp = useCallback(
    (opId: string): InFlightOpRecord | undefined => {
      const rec = inFlightOpsRef.current.get(opId);
      if (!rec) return undefined;
      if (rec.timerId !== null) clearTimeout(rec.timerId);
      inFlightOpsRef.current.delete(opId);
      syncVisiblePendingSets();
      return rec;
    },
    [syncVisiblePendingSets],
  );

  const emitStaticSnapshotIfChanged = useCallback((nextFrame: V2SurfaceFrame | null) => {
    if (!nextFrame || cbRef.current.streaming) return;
    const toStatic = toStaticSnapshotRef.current;
    if (!toStatic) return;
    const snap = toStatic(nextFrame);
    if (!snap) return;
    const key = `${snap.catalogVersion}:${snap.stateSeq}:${JSON.stringify(snap.root)}`;
    if (lastStaticEmitKeyRef.current === key) return;
    lastStaticEmitKeyRef.current = key;
    cbRef.current.onStaticSnapshot?.(snap);
  }, []);

  const applyFrameUpdate = useCallback(
    (nextFrame: V2SurfaceFrame | null) => {
      if (!nextFrame) return;
      if (hadFallbackBeforeHydrateRef.current && !didFadeRef.current) {
        didFadeRef.current = true;
      }
      setShowColdSkeleton(false);
      setEvictedSnapshot(null);
      setFrame(nextFrame);
      cbRef.current.onFrame?.(nextFrame);
      emitStaticSnapshotIfChanged(nextFrame);
    },
    [emitStaticSnapshotIfChanged],
  );

  const settleConfirm = useCallback(
    (opId: string, nextConfirmedSnapshot?: ViewerSnapshot) => {
      clearInFlightOp(opId);
      const rt = runtimeRef.current;
      if (!rt) return;
      const next = rt.confirmSharedOp(opId, nextConfirmedSnapshot);
      applyFrameUpdate(next);
    },
    [clearInFlightOp, applyFrameUpdate],
  );

  const settleRuleReject = useCallback(
    (
      opId: string,
      code: SproutOpRejectCode,
      _message?: string,
      conflict?: OpConflictDetail,
    ) => {
      const rec = clearInFlightOp(opId);
      const rt = runtimeRef.current;
      if (rt) {
        const next = rt.rejectSharedOp(opId, code, _message, conflict);
        applyFrameUpdate(next);
      }
      const stateName = rec?.state ?? "";
      if (code === "conflict" && conflict && rec) {
        setRejectionNotice(null);
        setConflictNotice({
          state: stateName,
          conflict,
          originalOp: rec.wireOp,
          sourceNodeId: rec.sourceNodeId,
        });
      } else {
        setConflictNotice(null);
        setRejectionNotice({
          kind: "rule",
          code,
          state: stateName,
          message: formatRejectCodeMessage(code, cbRef.current.locale),
        });
      }
    },
    [clearInFlightOp, applyFrameUpdate],
  );

  const settleTransportFailure = useCallback(
    (opId: string, _message?: string) => {
      const rec = clearInFlightOp(opId);
      const rt = runtimeRef.current;
      if (rt) {
        // Clean rollback WITHOUT recording a bogus rule rejection in `lastErrors`.
        const next = rt.cancelPendingOp(opId);
        applyFrameUpdate(next);
      }
      if (!rec) return;
      setConflictNotice(null);
      setRejectionNotice({
        kind: "transport",
        state: rec.state,
        message: formatTransportErrorMessage(cbRef.current.locale),
        retryOp: rec.wireOp,
        sourceNodeId: rec.sourceNodeId,
      });
    },
    [clearInFlightOp, applyFrameUpdate],
  );

  const dispatchWireOpToHost = useCallback(
    (wireOp: SharedOpRequest, meta: LocalOpMeta) => {
      const rt = runtimeRef.current;
      const spec = rt?.declaration.shared[wireOp.state];
      const isStage = spec?.kind === "stage";
      // Per Kirby's UI spec: `counter` ops do NOT show "Saving..." (tiny number); `stage` shows immediately.
      const trackPending = spec?.kind !== "counter";

      const rec: InFlightOpRecord = {
        opId: wireOp.opId,
        state: wireOp.state,
        wireOp,
        sourceNodeId: meta.localOp.sourceNodeId,
        isStage,
        trackPending,
        visible: isStage,
        timerId: null,
      };

      if (!isStage && trackPending) {
        const delay = Math.max(0, cbRef.current.pendingDelayMs);
        rec.timerId = setTimeout(() => {
          const current = inFlightOpsRef.current.get(wireOp.opId);
          if (!current) return;
          current.visible = true;
          current.timerId = null;
          syncVisiblePendingSets();
        }, delay);
      }

      inFlightOpsRef.current.set(wireOp.opId, rec);
      if (isStage) syncVisiblePendingSets();

      const res = cbRef.current.onSharedOp?.(wireOp, meta);
      if (res && typeof (res as Promise<SharedOpAck>).then === "function") {
        void (res as Promise<SharedOpAck>).then(
          (ack) => {
            if (!ack || runtimeRef.current !== rt) return;
            if (ack.ok) {
              settleConfirm(wireOp.opId, ack.snapshot);
            } else if (ack.kind === "rule") {
              settleRuleReject(wireOp.opId, ack.code, ack.message, ack.conflict);
            } else {
              settleTransportFailure(wireOp.opId, ack.message);
            }
          },
          () => {
            if (runtimeRef.current !== rt) return;
            settleTransportFailure(wireOp.opId);
          },
        );
      }
    },
    [syncVisiblePendingSets, settleConfirm, settleRuleReject, settleTransportFailure],
  );

  // Imperative host API (WebSocket / event-bus hosts such as Raft Web)
  useImperativeHandle(
    ref,
    () => ({
      confirmSharedOp: settleConfirm,
      rejectSharedOp: settleRuleReject,
      failSharedOpTransport: settleTransportFailure,
      setViewerSnapshot: (nextSnap: ViewerSnapshot) => {
        const rt = runtimeRef.current;
        if (!rt) return;
        applyFrameUpdate(rt.setViewerSnapshot(nextSnap));
      },
      getStaticSnapshot: () => runtimeRef.current?.getStaticSnapshot() ?? evictedSnapshot ?? null,
      renderPlainTextFallback: () =>
        runtimeRef.current?.renderPlainTextFallback() ?? fallbackText ?? "",
    }),
    [settleConfirm, settleRuleReject, settleTransportFailure, applyFrameUpdate, evictedSnapshot, fallbackText],
  );

  // Offline > 5s -> controls turn read-only (first 5s unchanged; no duplicate reconnect banner)
  useEffect(() => {
    if (online) {
      setOfflineReadOnly(false);
      return;
    }
    const timer = setTimeout(() => {
      setOfflineReadOnly(true);
    }, Math.max(0, offlineReadOnlyDelayMs));
    return () => clearTimeout(timer);
  }, [online, offlineReadOnlyDelayMs]);

  // Viewport observer for Path B lazy cold hydration & offscreen timer pausing
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      inViewportRef.current = true;
      setInViewport(true);
      return;
    }
    const io = new IntersectionObserver((entries) => {
      const visible = entries[0]?.isIntersecting !== false;
      inViewportRef.current = visible;
      if (visible) setInViewport(true);
    });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // Path B cold-start > 1s skeleton timer (never shown prematurely)
  useEffect(() => {
    if (!shouldHydrate || frame !== null || warmCacheValid || isUnknownCatalogVersion) {
      setShowColdSkeleton(false);
      return;
    }
    const timer = setTimeout(() => {
      setShowColdSkeleton(true);
    }, Math.max(0, pendingDelayMs));
    return () => clearTimeout(timer);
  }, [shouldHydrate, frame, warmCacheValid, isUnknownCatalogVersion, pendingDelayMs]);

  // Dynamic import of `@sprout/core` + `SproutRuntime` lifecycle (ONLY when `shouldHydrate` is true)
  const actorKey = `${actor.actorId}:${actor.isAuthor ? 1 : 0}:${actor.isChannelMember ? 1 : 0}:${actor.isAgent ? 1 : 0}`;
  const initialSnapshotPropRef = useRef(snapshot);
  initialSnapshotPropRef.current = snapshot;
  const initialColorSchemeRef = useRef(resolveColorScheme(theme));
  initialColorSchemeRef.current = resolveColorScheme(theme);
  const initialChatContextRef = useRef(chatContext);
  initialChatContextRef.current = chatContext;
  const initialReducedMotionRef = useRef(reducedMotion);
  initialReducedMotionRef.current = reducedMotion;

  useEffect(() => {
    if (!shouldHydrate) return;
    let cancelled = false;
    let createdRuntime: SproutRuntime | null = null;
    const activeInFlight = inFlightOpsRef.current;
    const activeDelayed = delayedTimersRef.current;

    void (async () => {
      try {
        const mod = await cbRef.current.loadCore();
        if (cancelled) return;
        toStaticSnapshotRef.current = mod.toStaticTreeSnapshot;
        if (!mod.getEngine()) {
          await mod.initEngine();
        }
        if (cancelled) return;

        const rt = new mod.SproutRuntime({
          messageId,
          catalog: catalog.policy,
          catalogVersion: catalog.version,
          actor,
          snapshot: initialSnapshotPropRef.current,
          pool,
          chatContext: initialChatContextRef.current,
          reducedMotion: initialReducedMotionRef.current,
          colorScheme: initialColorSchemeRef.current,
          delayedRemoveMs: cbRef.current.delayedRemoveMs,
          callbacks: {
            onSharedOp: (wireOp, meta) => {
              if (meta.isIrreversibleStageTransition && cbRef.current.confirmIrreversibleStage) {
                const stSpec = rt.declaration.shared[wireOp.state] as StageStateSpec | undefined;
                const targetStage = wireOp.op.type === "advance" ? wireOp.op.to : "";
                const locksStates = stSpec?.locks?.[targetStage] ?? [];
                setPendingStageConfirm({
                  opId: wireOp.opId,
                  state: wireOp.state,
                  targetStage,
                  wireOp,
                  locksStates,
                });
                return;
              }
              dispatchWireOpToHost(wireOp, meta);
            },
            onLocalOpRejected: (rej) => {
              rejectedInDispatchRef.current = true;
              setConflictNotice(null);
              setRejectionNotice({
                kind: "rule",
                code: rej.code,
                state: rej.state,
                message: formatRejectCodeMessage(rej.code, cbRef.current.locale),
              });
            },
            onDelayedRemoveQueued: (localOp: LocalPendingOp) => {
              const itemId =
                localOp.op.type === "remove" && "id" in localOp.op ? localOp.op.id : "";
              const delay = Math.max(0, cbRef.current.delayedRemoveMs);
              const entry: HostDelayedRemoveItem = {
                opId: localOp.opId,
                state: localOp.state,
                itemId,
                enqueuedAt: localOp.enqueuedAt,
                expiresAt: localOp.enqueuedAt + delay,
              };
              setDelayedRemoves((prev) => [...prev.filter((d) => d.opId !== localOp.opId), entry]);
              const timer = setTimeout(() => {
                activeDelayed.delete(localOp.opId);
                setDelayedRemoves((prev) => prev.filter((d) => d.opId !== localOp.opId));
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
              setDelayedRemoves((prev) => prev.filter((d) => d.opId !== localOp.opId));
            },
            onDraft: (text) => cbRef.current.onDraft?.(text),
            onOpenLink: (url) => cbRef.current.onOpenLink?.(url),
            onLog: (level, msg) => cbRef.current.onLog?.(level, msg),
            onEvict: (lastFrame) => {
              if (!lastFrame) return;
              const snap = mod.toStaticTreeSnapshot(lastFrame);
              if (snap) {
                setEvictedSnapshot(snap);
                emitStaticSnapshotIfChanged(lastFrame);
              }
            },
          },
        });
        createdRuntime = rt;
        runtimeRef.current = rt;
        lastSyncedSnapshotRef.current = initialSnapshotPropRef.current;
        lastSyncedChatContextRef.current = initialChatContextRef.current;
        lastSyncedReducedMotionRef.current = initialReducedMotionRef.current;
        setCoreLoaded(true);
      } catch (err) {
        if (!cancelled) {
          setRuntimeError(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    return () => {
      cancelled = true;
      for (const rec of activeInFlight.values()) {
        if (rec.timerId !== null) clearTimeout(rec.timerId);
      }
      activeInFlight.clear();
      for (const timer of activeDelayed.values()) {
        clearTimeout(timer);
      }
      activeDelayed.clear();
      if (createdRuntime) {
        createdRuntime.dispose();
        if (runtimeRef.current === createdRuntime) runtimeRef.current = null;
      }
      setCoreLoaded(false);
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- dynamic values sync via dedicated effects below.
  }, [shouldHydrate, messageId, catalog, actorKey, pool]);

  // Compile & render source once runtime is ready (+ safe Path A click replay!)
  useEffect(() => {
    const rt = runtimeRef.current;
    if (!coreLoaded || !rt) return;

    const res = rt.updateSource(source, { streaming });
    setDeclaration(res.declaration);
    computedFallbackRef.current = rt.renderPlainTextFallback();
    if (res.frame) {
      applyFrameUpdate(res.frame);
    }
    if (res.error && !streaming) {
      setRuntimeError(res.error.line ? `${res.error.message} (line ${res.error.line})` : res.error.message);
    } else if (!res.error) {
      setRuntimeError(null);
    }
    if (res.diagnostics.length > 0) cbRef.current.onDiagnostics?.(res.diagnostics);

    // Path A safe click replay: always consume the captured activation click on first updateSource,
    // and replay ONLY if hydrated tree + stateSeq match what the user clicked!
    const pendingClick = pendingActivationRef.current;
    if (pendingClick) {
      pendingActivationRef.current = null;
      if (res.frame && !res.error) {
        const sameSeq = res.frame.stateSeq === pendingClick.seenSeq;
        const sameTree = JSON.stringify(res.frame.root) === pendingClick.seenRootJson;
        if (sameSeq && sameTree && !cbRef.current.effectiveReadOnly && !streaming) {
          const disp = rt.dispatch(pendingClick.handlerId, pendingClick.args, {
            expectedRevision: res.frame.revision,
          });
          if (disp.frame) applyFrameUpdate(disp.frame);
          if (disp.diagnostics.length > 0) cbRef.current.onDiagnostics?.(disp.diagnostics);
        }
      }
    }
  }, [coreLoaded, source, streaming, applyFrameUpdate]);

  // Sync authoritative server snapshot (skip redundant initial pass already supplied to constructor)
  useEffect(() => {
    const rt = runtimeRef.current;
    if (!coreLoaded || !rt || !snapshot) return;
    if (lastSyncedSnapshotRef.current === snapshot) return;
    lastSyncedSnapshotRef.current = snapshot;
    const next = rt.setViewerSnapshot(snapshot);
    computedFallbackRef.current = rt.renderPlainTextFallback();
    applyFrameUpdate(next);
    setPendingStageConfirm((cur) => {
      if (!cur) return null;
      const st = snapshot.states[cur.state];
      const alreadyAtTarget = st?.kind === "stage" && st.current === cur.targetStage;
      const locked = snapshot.lockedStates.includes(cur.state);
      if (alreadyAtTarget || locked) {
        const cleaned = rt.cancelPendingOp(cur.opId);
        applyFrameUpdate(cleaned);
        return null;
      }
      return cur;
    });
  }, [coreLoaded, snapshot, applyFrameUpdate]);

  // Zero-rerun theme sync (SproutRuntime executes 0 QuickJS calls unless component called `useColorScheme()`)
  const resolvedScheme = resolveColorScheme(theme);
  useEffect(() => {
    const rt = runtimeRef.current;
    if (!coreLoaded || !rt) return;
    const next = rt.setColorScheme(resolvedScheme);
    applyFrameUpdate(next);
  }, [coreLoaded, resolvedScheme, applyFrameUpdate]);

  // Sync chatContext & reducedMotion without recreating runtime (skip unchanged initial values)
  useEffect(() => {
    const rt = runtimeRef.current;
    if (!coreLoaded || !rt) return;
    const normalized = chatContext ?? null;
    if (lastSyncedChatContextRef.current === normalized) return;
    lastSyncedChatContextRef.current = normalized;
    const next = rt.setChatContext(normalized);
    applyFrameUpdate(next);
  }, [coreLoaded, chatContext, applyFrameUpdate]);

  useEffect(() => {
    const rt = runtimeRef.current;
    if (!coreLoaded || !rt) return;
    if (lastSyncedReducedMotionRef.current === reducedMotion) return;
    lastSyncedReducedMotionRef.current = reducedMotion;
    const next = rt.setReducedMotion(reducedMotion);
    applyFrameUpdate(next);
  }, [coreLoaded, reducedMotion, applyFrameUpdate]);

  // Host-owned timer & rAF scheduler (paused when hidden, offscreen, or readOnly)
  useEffect(() => {
    const rt = runtimeRef.current;
    if (!coreLoaded || !rt || effectiveReadOnly) return;
    let rafId = 0;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const arm = () => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.hidden) return;
      if (!inViewportRef.current) return;
      const sched = rt.schedule();
      if (sched.raf) {
        rafId = requestAnimationFrame(() => {
          if (cancelled) return;
          const out = rt.tick(performance.now());
          if (out.frame) applyFrameUpdate(out.frame);
          arm();
        });
      } else if (sched.nextAt !== null) {
        const delay = Math.max(4, sched.nextAt - performance.now());
        timerId = setTimeout(() => {
          if (cancelled) return;
          const out = rt.tick(performance.now());
          if (out.frame) applyFrameUpdate(out.frame);
          arm();
        }, delay);
      }
    };

    arm();
    const onVisibility = () => {
      if (!document.hidden) arm();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
      if (timerId !== null) clearTimeout(timerId);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [coreLoaded, frame, effectiveReadOnly, applyFrameUpdate]);

  // Interactive event dispatcher (both live runtime & Path A lazy-hydration activation)
  const dispatchEvent = useCallback(
    (handlerId: string, args: readonly unknown[], sourceNodeId: string): boolean => {
      if (effectiveReadOnly || streaming) return false;

      // Per Kirby's Rule 4: clear prior rejection notice on the next action on this card.
      setRejectionNotice(null);

      const rt = runtimeRef.current;
      if (!rt) {
        // Path A warm cache click: capture exact clicked snapshot & lazily hydrate!
        if (warmCacheValid && initialSnapshot) {
          pendingActivationRef.current = {
            handlerId,
            args,
            sourceNodeId,
            seenRootJson: JSON.stringify([initialSnapshot.root]),
            seenSeq: initialSnapshot.stateSeq,
          };
          setInteractionRequested(true);
          return true;
        }
        return false;
      }

      rejectedInDispatchRef.current = false;
      const res = rt.dispatch(handlerId, args, {
        expectedRevision: frame?.revision,
      });
      if (res.frame) applyFrameUpdate(res.frame);
      if (res.diagnostics.length > 0) cbRef.current.onDiagnostics?.(res.diagnostics);
      if (res.error) {
        setRuntimeError(res.error.message);
        return false;
      }
      return !rejectedInDispatchRef.current;
    },
    [effectiveReadOnly, streaming, warmCacheValid, initialSnapshot, frame?.revision, applyFrameUpdate],
  );

  // Host chrome action handlers
  const handleRetryTransport = useCallback(() => {
    const notice = rejectionNotice;
    if (!notice || notice.kind !== "transport") return;
    setRejectionNotice(null);
    const rt = runtimeRef.current;
    if (!rt) return;
    const res = rt.submitHostOp(notice.retryOp, {
      sourceNodeId: notice.sourceNodeId,
      opId: notice.retryOp.opId, // Preserve exact opId for server idempotency!
    });
    if (res.ok) {
      applyFrameUpdate(res.frame);
      dispatchWireOpToHost(res.wireOp, res.meta);
    } else {
      applyFrameUpdate(res.frame);
      setRejectionNotice({
        kind: "rule",
        code: res.rejection.code,
        state: res.rejection.state,
        message: formatRejectCodeMessage(res.rejection.code, cbRef.current.locale),
      });
    }
  }, [rejectionNotice, applyFrameUpdate, dispatchWireOpToHost]);

  const handleConflictKeepMine = useCallback(() => {
    const c = conflictNotice;
    if (!c) return;
    setConflictNotice(null);
    const rt = runtimeRef.current;
    if (!rt) return;
    const freshOpId = `${c.originalOp.opId}_r${++retrySeqRef.current}`;
    const res = rt.submitHostOp(
      { ...c.originalOp, opId: freshOpId, ifSeq: c.conflict.currentSeq },
      { sourceNodeId: c.sourceNodeId, opId: freshOpId },
    );
    if (res.ok) {
      applyFrameUpdate(res.frame);
      dispatchWireOpToHost(res.wireOp, res.meta);
    } else {
      applyFrameUpdate(res.frame);
      setRejectionNotice({
        kind: "rule",
        code: res.rejection.code,
        state: res.rejection.state,
        message: formatRejectCodeMessage(res.rejection.code, cbRef.current.locale),
      });
    }
  }, [conflictNotice, applyFrameUpdate, dispatchWireOpToHost]);

  const handleConflictUseTheirs = useCallback(() => {
    const c = conflictNotice;
    if (!c) return;
    setConflictNotice(null);
    const rt = runtimeRef.current;
    if (!rt) return;
    applyFrameUpdate(rt.clearStateFeedback(c.state));
  }, [conflictNotice, applyFrameUpdate]);

  const handleUndoDelayedRemove = useCallback(
    (opId: string) => {
      const timer = delayedTimersRef.current.get(opId);
      if (timer !== undefined) {
        clearTimeout(timer);
        delayedTimersRef.current.delete(opId);
      }
      setDelayedRemoves((prev) => prev.filter((d) => d.opId !== opId));
      const rt = runtimeRef.current;
      if (!rt) return;
      applyFrameUpdate(rt.undoDelayedRemove(opId));
    },
    [applyFrameUpdate],
  );

  const handleConfirmStage = useCallback(() => {
    const pending = pendingStageConfirm;
    if (!pending) return;
    setPendingStageConfirm(null);
    const rt = runtimeRef.current;
    const localOp = rt?.getPendingOps().find((o) => o.opId === pending.opId);
    const meta: LocalOpMeta = {
      localOp: localOp ?? {
        ...pending.wireOp,
        enqueuedAt: Date.now(),
      },
      isIrreversibleStageTransition: true,
      delayedRemove: false,
    };
    dispatchWireOpToHost(pending.wireOp, meta);
  }, [pendingStageConfirm, dispatchWireOpToHost]);

  const handleCancelStage = useCallback(() => {
    const pending = pendingStageConfirm;
    if (!pending) return;
    setPendingStageConfirm(null);
    const rt = runtimeRef.current;
    if (!rt) return;
    applyFrameUpdate(rt.cancelPendingOp(pending.opId));
  }, [pendingStageConfirm, applyFrameUpdate]);

  const handleLinkClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      const anchor = (event.target as Element | null)?.closest?.("a[href]");
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (!href || href.startsWith("#")) return;
      event.preventDefault();
      if (!streaming && !effectiveReadOnly && isSafeHttpUrl(href)) {
        cbRef.current.onOpenLink?.(href);
      }
    },
    [streaming, effectiveReadOnly],
  );

  // Derived unforgeable host metadata (stage badge + transparency row)
  const effectiveDeclaration = declaration ?? propDeclaration ?? null;
  const effectiveSnapshot = runtimeRef.current?.projectedSnapshot ?? snapshot ?? null;
  const stageBadge = useMemo(
    () => deriveStageBadge(effectiveDeclaration, effectiveSnapshot),
    [effectiveDeclaration, effectiveSnapshot],
  );
  const transparency = useMemo(
    () =>
      deriveHostTransparency(effectiveDeclaration, {
        locale,
        anonymityMode,
        authorName,
        agentName,
        wakeLogs,
      }),
    [effectiveDeclaration, locale, anonymityMode, authorName, agentName, wakeLogs],
  );

  const chromeProps: HostChromeRenderProps = {
    locale,
    rejection: rejectionNotice,
    conflict: conflictNotice,
    delayedRemoves,
    pendingStageConfirm,
    transparency,
    onRetryTransport: handleRetryTransport,
    onDismissRejection: () => setRejectionNotice(null),
    onConflictKeepMine: handleConflictKeepMine,
    onConflictUseTheirs: handleConflictUseTheirs,
    onUndoDelayedRemove: handleUndoDelayedRemove,
    onConfirmStage: handleConfirmStage,
    onCancelStage: handleCancelStage,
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

  // Unknown catalog version downgrade (NEVER loads QuickJS or shows broken partial UI)
  if (isUnknownCatalogVersion) {
    return (
      <div ref={containerRef}>
        <SproutFallbackView
          fallbackText={fallbackText || computedFallbackRef.current || undefined}
          unknownCatalogVersion
          requiredCatalogVersion={activeCatalogVersion}
          onUpdateApp={onUpdateApp}
          locale={locale}
          label={label}
          stageBadge={stageBadge}
          theme={theme}
          maxHeight={maxHeight}
          reducedMotion={reducedMotion}
          footer={combinedFooter}
          className={className}
          style={style}
        />
      </div>
    );
  }

  // Path B: cold cache fallback until first hydrated frame arrives
  if (!frame && !evictedSnapshot && !warmCacheValid) {
    return (
      <div ref={containerRef}>
        <SproutFallbackView
          fallbackText={fallbackText}
          showSkeleton={showColdSkeleton}
          locale={locale}
          label={label}
          stageBadge={stageBadge}
          theme={theme}
          maxHeight={maxHeight}
          reducedMotion={reducedMotion}
          footer={combinedFooter}
          className={className}
          style={style}
        />
      </div>
    );
  }

  const statusNode = runtimeError
    ? `Error: ${runtimeError}`
    : streaming
      ? locale === "zh"
        ? "生成预览中…"
        : "Streaming preview…"
      : null;

  return (
    <div ref={containerRef} onClick={handleLinkClick}>
      <SproutStaticView
        frame={frame}
        snapshot={frame ? null : (evictedSnapshot ?? initialSnapshot)}
        catalog={catalog}
        dispatch={dispatchEvent}
        readOnly={effectiveReadOnly || streaming}
        offlineReadOnly={offlineReadOnly}
        linksHeld={streaming}
        reducedMotion={reducedMotion}
        pendingStates={visiblePendingStates}
        pendingNodeIds={visiblePendingNodeIds}
        stagePendingNodeIds={visibleStagePendingNodeIds}
        fallbackText={fallbackText}
        onUpdateApp={onUpdateApp}
        locale={locale}
        label={label}
        stageBadge={stageBadge}
        status={statusNode}
        footer={combinedFooter}
        theme={theme}
        maxHeight={maxHeight}
        fadeIn={didFadeRef.current}
        className={className}
        style={style}
      />
    </div>
  );
});
