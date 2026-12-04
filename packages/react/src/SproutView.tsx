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
 * - Host-owned UX timers & status rows (`raft-design#1608`): 1s pending threshold, 5s in-place
 *   `Removed · Undo` list placeholders, modal irreversible stage confirmation with action-named
 *   primary button, inline under-input `ifSeq` conflict resolution, rule vs transport rejection
 *   separation, offline >5s read-only result mode, and unforgeable transparency row.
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
import { computeSourceHash, isSafeHttpUrl, validateVNodeTree } from "@sprout/protocol/vnode";
import type {
  ActorIdentity,
  AnonymityMode,
  LocalPendingOp,
  OpConflictDetail,
  VNode as ProtocolVNode,
  SharedOpRequest,
  SharedStateSpec,
  SproutDeclaration,
  SproutOpRejectCode,
  StageStateSpec,
  StaticTreeSnapshot,
  ViewerSnapshot,
  ViewerStageState,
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
  DefaultInlineConflict,
  DefaultInlineRemoved,
  deriveHostTransparency,
  deriveStageBadge,
  formatRejectCodeMessage,
  formatStageConsequence,
  formatTransportErrorMessage,
} from "./hostState";
import {
  formatStageConfirmTitle,
  resolveStageActionLabel,
} from "./hostText";
import { SproutFallbackView, compareCatalogVersions } from "./SproutFallbackView";
import type { SproutTheme } from "./SproutFrame";
import { SproutStaticView } from "./SproutStaticView";
import type {
  HostChromeRenderProps,
  HostConflictNotice,
  HostDelayedRemoveItem,
  HostPendingStageConfirm,
  HostRuleRejectionNotice,
  HostTransportFailureNotice,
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
  /** Display name of the card's sender/source (used in overlay `sourceFooter` & as transparency fallback). */
  readonly sourceName?: string;
  /** Optional host-drawn app/sender icon rendered in overlay `sourceFooter`. */
  readonly sourceIcon?: ReactNode;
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
  readonly hydrateMode?: "auto" | "eager" | "on-interaction";
  readonly renderHostChrome?: (props: HostChromeRenderProps) => ReactNode;
  /** Optional custom renderer for in-place list `"Removed · Undo"` placeholders. */
  readonly renderInlineRemoved?: (
    item: HostDelayedRemoveItem,
    onUndo: (opId: string) => void,
    locale: SproutLocale,
    readOnly?: boolean,
  ) => ReactNode;
  /** Optional custom renderer for inline under-input `ifSeq` conflict bars. */
  readonly renderInlineConflict?: (
    conflict: HostConflictNotice,
    onUseMine: () => void,
    onUseTheirs: () => void,
    locale: SproutLocale,
    readOnly?: boolean,
  ) => ReactNode;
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

interface RemovedAnchor {
  readonly anchorParentId?: string;
  readonly anchorPrevSiblingId?: string | null;
  readonly anchorNextSiblingId?: string | null;
  readonly anchorIndex?: number;
}

interface ActiveStageConfirm extends HostPendingStageConfirm {
  readonly runtime: SproutRuntime;
}

const defaultLoadCore = (): Promise<SproutCoreModule> => import("@sprout/core");
const INPUT_TAGS = new Set(["Input", "Textarea"]);
const EMPTY_DELAYED_REMOVES: readonly HostDelayedRemoveItem[] = [];
const EMPTY_CONFLICTS: readonly HostConflictNotice[] = [];
const EMPTY_TRANSPORTS: readonly HostTransportFailureNotice[] = [];

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

function resolveColorScheme(theme?: SproutTheme | "light" | "dark"): "light" | "dark" {
  if (theme === "dark") return "dark";
  if (typeof theme === "object" && theme?.mode === "dark") return "dark";
  return "light";
}

function isValidWarmCache(
  initialSnapshot: StaticTreeSnapshot | null | undefined,
  catalog: SproutCatalog,
  messageId: string,
  sourceHash: string,
  snapshot: ViewerSnapshot | undefined,
): initialSnapshot is StaticTreeSnapshot {
  if (!isPlainRecord(initialSnapshot)) return false;
  if (initialSnapshot.protocolVersion !== 2) return false;
  if (typeof initialSnapshot.catalogVersion !== "string") return false;
  if (initialSnapshot.catalogVersion !== catalog.version) return false;
  if (
    initialSnapshot.messageId !== undefined &&
    (typeof initialSnapshot.messageId !== "string" || initialSnapshot.messageId !== messageId)
  ) {
    return false;
  }
  if (
    initialSnapshot.sourceHash !== undefined &&
    (typeof initialSnapshot.sourceHash !== "string" || initialSnapshot.sourceHash !== sourceHash)
  ) {
    return false;
  }
  if (
    typeof initialSnapshot.stateSeq !== "number" ||
    !Number.isSafeInteger(initialSnapshot.stateSeq) ||
    initialSnapshot.stateSeq < 0
  ) {
    return false;
  }
  // Per security review #8: a cached snapshot claiming a future `stateSeq` ahead of the
  // authoritative server `snapshot.seq` is invalid and must never be trusted or rendered.
  if (snapshot !== undefined && initialSnapshot.stateSeq > snapshot.seq) {
    return false;
  }
  if (!isPlainRecord(initialSnapshot.root)) return false;
  return validateVNodeTree(initialSnapshot.root, catalog.policy).ok;
}

function isStageConfirmStillValid(
  rt: SproutRuntime,
  pending: HostPendingStageConfirm,
  overrideSnapshot?: ViewerSnapshot,
): boolean {
  const confirmed = overrideSnapshot ?? rt.confirmedViewerSnapshot;
  if (confirmed.lockedStates.includes(pending.state)) return false;
  const spec = rt.declaration.shared[pending.state];
  if (!spec || spec.kind !== "stage") return false;
  const st = confirmed.states[pending.state] as ViewerStageState | undefined;
  const currentStage = st?.current ?? spec.initial ?? spec.stages[0] ?? "";
  if (currentStage === pending.targetStage) return false;
  const edgeKey = `${currentStage}->${pending.targetStage}`;
  if (!Object.hasOwn(spec.advance, edgeKey)) return false;
  return rt.getPendingOps().some((o) => o.opId === pending.opId);
}

function collectNodeText(node: ProtocolVNode): string {
  if (typeof node === "string") return node;
  if (!node.children) return "";
  return node.children.map(collectNodeText).join("");
}

function extractTriggerLabel(
  nodes: readonly ProtocolVNode[] | undefined,
  nodeId: string | undefined,
): string | null {
  if (!nodes || !nodeId) return null;
  const walk = (list: readonly ProtocolVNode[]): string | null => {
    for (const n of list) {
      if (typeof n === "string") continue;
      if (n.id === nodeId) {
        const raw = collectNodeText(n).replace(/\s+/g, " ").trim();
        return raw ? raw.slice(0, 60) : null;
      }
      if (n.children) {
        const found = walk(n.children);
        if (found) return found;
      }
      if (n.slots) {
        for (const slotNodes of Object.values(n.slots)) {
          const found = walk(slotNodes);
          if (found) return found;
        }
      }
    }
    return null;
  };
  return walk(nodes);
}

function treeContainsId(nodes: readonly ProtocolVNode[] | undefined, id: string | undefined): boolean {
  if (!nodes || !id) return false;
  for (const n of nodes) {
    if (typeof n === "string") continue;
    if (n.id === id) return true;
    if (n.children && treeContainsId(n.children, id)) return true;
    if (n.slots) {
      for (const slotNodes of Object.values(n.slots)) {
        if (treeContainsId(slotNodes, id)) return true;
      }
    }
  }
  return false;
}

function locateRemovedListItemAnchor(
  nodes: readonly ProtocolVNode[] | undefined,
  itemId: string,
  sourceNodeId?: string,
): RemovedAnchor {
  if (!nodes) return {};
  const keySuffix = `:k_${itemId}`;

  let keyMatch: RemovedAnchor | null = null;
  let sourceAncestorMatch: RemovedAnchor | null = null;

  const walk = (list: readonly ProtocolVNode[], parentId?: string): boolean => {
    let subtreeHasSource = false;
    for (let i = 0; i < list.length; i++) {
      const n = list[i]!;
      if (typeof n === "string") continue;
      const isSource = sourceNodeId !== undefined && n.id === sourceNodeId;
      let childHasSource = false;
      if (n.children) childHasSource = walk(n.children, n.id) || childHasSource;
      if (n.slots) {
        for (const slotNodes of Object.values(n.slots)) {
          childHasSource = walk(slotNodes, n.id) || childHasSource;
        }
      }
      const prevEl = i > 0 ? list[i - 1] : undefined;
      const nextEl = i + 1 < list.length ? list[i + 1] : undefined;
      const anchor: RemovedAnchor = {
        anchorParentId: parentId,
        anchorPrevSiblingId: prevEl && typeof prevEl !== "string" ? prevEl.id : null,
        anchorNextSiblingId: nextEl && typeof nextEl !== "string" ? nextEl.id : null,
        anchorIndex: i,
      };
      if (parentId && (n.id.endsWith(keySuffix) || n.id === `k_${itemId}`)) {
        keyMatch = anchor;
      }
      if (parentId && (isSource || childHasSource) && !sourceAncestorMatch) {
        sourceAncestorMatch = anchor;
      }
      if (isSource || childHasSource) subtreeHasSource = true;
    }
    return subtreeHasSource;
  };

  walk(nodes);
  return keyMatch ?? sourceAncestorMatch ?? {};
}

function locateConflictInputAnchor(
  nodes: readonly ProtocolVNode[] | undefined,
  sourceNodeId?: string,
): string | undefined {
  if (!nodes) return sourceNodeId;
  let firstInputId: string | undefined;
  let exactInputId: string | undefined;
  let siblingInputId: string | undefined;

  const walk = (list: readonly ProtocolVNode[]): boolean => {
    let containsSource = false;
    let localInputId: string | undefined;
    for (const n of list) {
      if (typeof n === "string") continue;
      if (INPUT_TAGS.has(n.tag)) {
        if (!firstInputId) firstInputId = n.id;
        if (!localInputId) localInputId = n.id;
        if (sourceNodeId && n.id === sourceNodeId) exactInputId = n.id;
      }
      const isSrc = sourceNodeId !== undefined && n.id === sourceNodeId;
      let childSrc = false;
      if (n.children) childSrc = walk(n.children) || childSrc;
      if (n.slots) {
        for (const slotNodes of Object.values(n.slots)) {
          childSrc = walk(slotNodes) || childSrc;
        }
      }
      if (isSrc || childSrc) containsSource = true;
    }
    if (containsSource && localInputId && !siblingInputId) {
      siblingInputId = localInputId;
    }
    return containsSource;
  };

  walk(nodes);
  return exactInputId ?? siblingInputId ?? firstInputId ?? sourceNodeId;
}

function resolveStageLockerName(
  declaration: SproutDeclaration | null,
  snapshot: ViewerSnapshot | null,
  lockedStateName: string,
): string | null {
  if (!declaration || !snapshot) return null;
  for (const [name, spec] of Object.entries(declaration.shared)) {
    if (spec.kind !== "stage") continue;
    const st = snapshot.states[name] as ViewerStageState | undefined;
    if (!st) continue;
    const locksForCurrent = spec.locks?.[st.current];
    if (locksForCurrent?.includes(lockedStateName) && st.updatedBy) {
      return st.updatedBy;
    }
  }
  return null;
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
    anonymityMode = "hmac_persistent",
    authorName,
    agentName,
    sourceName,
    sourceIcon,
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
    renderInlineRemoved,
    renderInlineConflict,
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
  const actorKey = `${actor.actorId}:${actor.isAuthor ? 1 : 0}:${actor.isChannelMember ? 1 : 0}:${actor.isAgent ? 1 : 0}`;
  const cardIdentityKey = `${messageId}\0${actorKey}\0${catalog.version}`;
  const sourceHash = useMemo(() => computeSourceHash(source), [source]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const runtimeRef = useRef<SproutRuntime | null>(null);
  const latestCardIdentityRef = useRef(cardIdentityKey);
  latestCardIdentityRef.current = cardIdentityKey;
  const runtimeOnSharedOpRef = useRef<{ key: string; fn: SproutViewProps["onSharedOp"] }>({
    key: cardIdentityKey,
    fn: onSharedOp,
  });
  if (runtimeOnSharedOpRef.current.key === cardIdentityKey) {
    runtimeOnSharedOpRef.current.fn = onSharedOp;
  }
  const toStaticSnapshotRef = useRef<SproutCoreModule["toStaticTreeSnapshot"] | null>(null);
  const inViewportRef = useRef(typeof IntersectionObserver === "undefined");
  const evictedNeedsRefreshRef = useRef(false);
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const pendingActivationRef = useRef<PendingActivationClick | null>(null);
  const inFlightOpsRef = useRef<Map<string, InFlightOpRecord>>(new Map());
  const delayedTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pendingStageConfirmRef = useRef<ActiveStageConfirm | null>(null);
  const conflictNoticesRef = useRef<readonly HostConflictNotice[]>([]);
  const transportFailuresRef = useRef<readonly HostTransportFailureNotice[]>([]);
  const retrySeqRef = useRef(0);
  const lastStaticEmitKeyRef = useRef<string | null>(null);
  const hadFallbackBeforeHydrateRef = useRef(!initialSnapshot);
  const didFadeRef = useRef(false);
  const lastSyncedSnapshotRef = useRef<ViewerSnapshot | undefined>(undefined);
  const lastSyncedColorSchemeRef = useRef<"light" | "dark">(resolveColorScheme(theme));
  const lastSyncedChatContextRef = useRef<string | null>(null);
  const lastSyncedReducedMotionRef = useRef<boolean>(false);
  const rejectedInDispatchRef = useRef(false);
  const computedFallbackRef = useRef<string>("");
  const preDispatchRootRef = useRef<readonly ProtocolVNode[] | undefined>(undefined);
  const lastRenderedRootRef = useRef<readonly ProtocolVNode[] | undefined>(undefined);

  const warmCacheValid = useMemo(
    () => isValidWarmCache(initialSnapshot, catalog, messageId, sourceHash, snapshot),
    [initialSnapshot, catalog, messageId, sourceHash, snapshot],
  );
  const warmCacheStale =
    warmCacheValid &&
    initialSnapshot != null &&
    snapshot !== undefined &&
    snapshot.seq > initialSnapshot.stateSeq;

  // Per security review #7: catalogVersion MUST come ONLY from declared metadata,
  // never from a potentially poisoned local `initialSnapshot` cache.
  const preHydrateCatalogVersion =
    typeof declaredCatalogVersion === "string"
      ? declaredCatalogVersion
      : typeof propDeclaration?.catalogVersion === "string"
        ? propDeclaration.catalogVersion
        : undefined;
  const preHydrateCatalogMismatch =
    preHydrateCatalogVersion !== undefined
      ? compareCatalogVersions(preHydrateCatalogVersion, catalog.version)
      : "match";

  const [activeCardKey, setActiveCardKey] = useState(cardIdentityKey);
  const [activeSource, setActiveSource] = useState(source);
  const [inViewport, setInViewport] = useState(typeof IntersectionObserver === "undefined");
  const [interactionRequested, setInteractionRequested] = useState(false);
  const [hydrationAttempt, setHydrationAttempt] = useState(0);
  const [hydrationFailed, setHydrationFailed] = useState(false);
  const [compileFailed, setCompileFailed] = useState(false);
  const [coreLoaded, setCoreLoaded] = useState(false);
  const [frame, setFrame] = useState<V2SurfaceFrame | null>(null);
  const [evictedSnapshot, setEvictedSnapshot] = useState<StaticTreeSnapshot | null>(null);
  const [declaration, setDeclaration] = useState<SproutDeclaration | null>(propDeclaration ?? null);
  const [hostNotice, setHostNotice] = useState<string | null>(null);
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
  const [ruleRejection, setRuleRejection] = useState<HostRuleRejectionNotice | null>(null);
  const [transportFailures, setTransportFailures] = useState<readonly HostTransportFailureNotice[]>(
    [],
  );
  const [conflictNotices, setConflictNotices] = useState<readonly HostConflictNotice[]>([]);
  const [delayedRemoves, setDelayedRemoves] = useState<HostDelayedRemoveItem[]>([]);
  const [pendingStageConfirm, setPendingStageConfirm] = useState<ActiveStageConfirm | null>(null);

  // Per security review #5: when `<SproutView>` is reused across cards without a React `key`,
  // reset all card-scoped state immediately so prior confirm modals/frames never leak into card B.
  if (activeCardKey !== cardIdentityKey) {
    setActiveCardKey(cardIdentityKey);
    setActiveSource(source);
    setInteractionRequested(false);
    setHydrationFailed(false);
    setCompileFailed(false);
    setCoreLoaded(false);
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
  } else if (activeSource !== source) {
    // Per review #9: when `source` updates after a catalogVersion mismatch or compile failure,
    // reset stale extracted declaration & compileFailed so corrected source recovers immediately.
    setActiveSource(source);
    if (compileFailed) setCompileFailed(false);
    if (
      typeof declaration?.catalogVersion === "string" &&
      compareCatalogVersions(declaration.catalogVersion, catalog.version) !== "match"
    ) {
      setDeclaration(propDeclaration ?? null);
    }
  }

  const switchingCards = activeCardKey !== cardIdentityKey;
  const sourceChangedAfterMismatch =
    !switchingCards &&
    activeSource !== source &&
    typeof declaration?.catalogVersion === "string" &&
    compareCatalogVersions(declaration.catalogVersion, catalog.version) !== "match";
  const effectiveFrame = switchingCards ? null : frame;
  const effectiveEvictedSnapshot = switchingCards ? null : evictedSnapshot;
  const effectiveDeclarationState =
    switchingCards || sourceChangedAfterMismatch ? (propDeclaration ?? null) : declaration;
  const effectivePendingStageConfirm = switchingCards ? null : pendingStageConfirm;
  const effectiveDelayedRemoves = switchingCards ? EMPTY_DELAYED_REMOVES : delayedRemoves;
  const effectiveConflictNotices = switchingCards ? EMPTY_CONFLICTS : conflictNotices;
  const effectiveRuleRejection = switchingCards ? null : ruleRejection;
  const effectiveTransportFailures = switchingCards ? EMPTY_TRANSPORTS : transportFailures;
  const effectiveHostNotice = switchingCards ? null : hostNotice;
  const effectiveCompileFailed = switchingCards || activeSource !== source ? false : compileFailed;

  pendingStageConfirmRef.current = effectivePendingStageConfirm;
  conflictNoticesRef.current = effectiveConflictNotices;
  transportFailuresRef.current = effectiveTransportFailures;

  const effectiveReadOnly = readOnly || offlineReadOnly;
  const canUseWarmCache = warmCacheValid && !effectiveCompileFailed;
  const activeCatalogVersion =
    (typeof effectiveDeclarationState?.catalogVersion === "string"
      ? effectiveDeclarationState.catalogVersion
      : undefined) ??
    preHydrateCatalogVersion ??
    catalog.version;
  const activeCatalogMismatch = compareCatalogVersions(activeCatalogVersion, catalog.version);
  const resolvedCatalogMismatch =
    preHydrateCatalogMismatch !== "match" ? preHydrateCatalogMismatch : activeCatalogMismatch;
  const isUnknownCatalogVersion = resolvedCatalogMismatch !== "match";

  const shouldHydrate = useMemo(() => {
    if (isUnknownCatalogVersion) return false;
    if (streaming || hydrateMode === "eager") return true;
    if (interactionRequested) return true;
    if (hydrateMode === "on-interaction") return false;
    if (canUseWarmCache && !warmCacheStale) return false;
    return inViewport;
  }, [
    isUnknownCatalogVersion,
    streaming,
    hydrateMode,
    interactionRequested,
    canUseWarmCache,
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

  useEffect(() => {
    pendingActivationRef.current = null;
    pendingStageConfirmRef.current = null;
    conflictNoticesRef.current = [];
    transportFailuresRef.current = [];
    lastStaticEmitKeyRef.current = null;
    lastSyncedSnapshotRef.current = undefined;
    preDispatchRootRef.current = undefined;
    lastRenderedRootRef.current = undefined;
    computedFallbackRef.current = "";
    evictedNeedsRefreshRef.current = false;
    didFadeRef.current = false;
    hadFallbackBeforeHydrateRef.current = !initialSnapshot;
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- reset refs only when card identity changes.
  }, [cardIdentityKey]);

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

  const hasUnconfirmedHostState = useCallback(
    (rt: SproutRuntime | null, nextFrame: V2SurfaceFrame): boolean => {
      if (cbRef.current.streaming) return true;
      if (nextFrame.pendingStates.length > 0 || nextFrame.pendingNodeIds.length > 0) return true;
      if (rt && (rt.getPendingOps().length > 0 || rt.frameStale)) return true;
      if (inFlightOpsRef.current.size > 0) return true;
      if (delayedTimersRef.current.size > 0) return true;
      if (pendingStageConfirmRef.current !== null) return true;
      return false;
    },
    [],
  );

  const emitStaticSnapshotIfChanged = useCallback(
    (nextFrame: V2SurfaceFrame | null) => {
      if (!nextFrame) return;
      // Per security review #4: NEVER persist unconfirmed optimistic UI or open undo windows
      // under a confirmed `stateSeq`.
      if (hasUnconfirmedHostState(runtimeRef.current, nextFrame)) return;
      const toStatic = toStaticSnapshotRef.current;
      if (!toStatic) return;
      const snap = toStatic(nextFrame);
      if (!snap) return;
      const key = `${snap.catalogVersion}:${snap.stateSeq}:${JSON.stringify(snap.root)}`;
      if (lastStaticEmitKeyRef.current === key) return;
      lastStaticEmitKeyRef.current = key;
      cbRef.current.onStaticSnapshot?.(snap);
    },
    [hasUnconfirmedHostState],
  );

  const applyFrameUpdate = useCallback(
    (nextFrame: V2SurfaceFrame | null) => {
      if (!nextFrame) return;
      if (hadFallbackBeforeHydrateRef.current && !didFadeRef.current) {
        didFadeRef.current = true;
      }
      evictedNeedsRefreshRef.current = false;
      lastRenderedRootRef.current = nextFrame.root;
      setShowColdSkeleton(false);
      setCompileFailed(false);
      setEvictedSnapshot(null);
      setFrame(nextFrame);
      cbRef.current.onFrame?.(nextFrame);
      emitStaticSnapshotIfChanged(nextFrame);
    },
    [emitStaticSnapshotIfChanged],
  );

  /**
   * Applies a runtime mutation result:
   * - If a synchronous re-render threw after a rollback/snapshot change (`rt.renderErrorStale`),
   *   clears the stale optimistic frame so unconfirmed UI never stays on screen.
   * - If the surface was evicted (`nextFrame === null && !rt.hydrated && rt.frameStale`),
   *   immediately refreshes when visible on screen or schedules refresh on next viewport re-entry.
   */
  const applyRuntimeMutationFrame = useCallback(
    (rt: SproutRuntime, nextFrame: V2SurfaceFrame | null) => {
      if (nextFrame) {
        applyFrameUpdate(nextFrame);
        return;
      }
      if (rt.renderErrorStale) {
        setFrame(null);
        setEvictedSnapshot(null);
        setCompileFailed(true);
        return;
      }
      if (!rt.hydrated && rt.frameStale) {
        if (inViewportRef.current) {
          const refreshed = rt.refresh();
          if (refreshed) {
            applyFrameUpdate(refreshed);
            return;
          }
          if (rt.renderErrorStale) {
            setFrame(null);
            setEvictedSnapshot(null);
            setCompileFailed(true);
            return;
          }
        }
        evictedNeedsRefreshRef.current = true;
      }
    },
    [applyFrameUpdate],
  );

  const reconcileHostStateWithSnapshot = useCallback(
    (rt: SproutRuntime, nextSnap: ViewerSnapshot) => {
      // 1. Auto-cancel pending irreversible stage confirmation if target reached or locked.
      const curStage = pendingStageConfirmRef.current;
      if (curStage && curStage.runtime === rt && !isStageConfirmStillValid(rt, curStage, nextSnap)) {
        pendingStageConfirmRef.current = null;
        setPendingStageConfirm(null);
        applyRuntimeMutationFrame(rt, rt.cancelPendingOp(curStage.opId));
      }

      // 2. Preserve open conflict drafts when snapshot moves ahead (update `currentSeq`/`currentValue`).
      if (conflictNoticesRef.current.length > 0) {
        setConflictNotices((prev) => {
          let changed = false;
          const nextList: HostConflictNotice[] = [];
          for (const c of prev) {
            if (nextSnap.lockedStates.includes(c.state)) {
              changed = true;
              continue;
            }
            const st = nextSnap.states[c.state];
            if (st && "seq" in st && typeof st.seq === "number" && st.seq > c.conflict.currentSeq) {
              changed = true;
              nextList.push({
                ...c,
                conflict: {
                  currentSeq: st.seq,
                  currentValue: "value" in st ? st.value : c.conflict.currentValue,
                  updatedBy:
                    "updatedBy" in st && typeof st.updatedBy === "string"
                      ? st.updatedBy
                      : c.conflict.updatedBy,
                },
              });
            } else {
              nextList.push(c);
            }
          }
          return changed ? nextList : prev;
        });
      }
    },
    [applyRuntimeMutationFrame],
  );

  const isKnownOpOnCurrentCard = useCallback((opId: string, rt: SproutRuntime | null): boolean => {
    if (inFlightOpsRef.current.has(opId)) return true;
    if (rt && rt.getPendingOps().some((o) => o.opId === opId)) return true;
    if (transportFailuresRef.current.some((t) => t.retryOp.opId === opId)) return true;
    return false;
  }, []);

  const settleConfirm = useCallback(
    (opId: string, nextConfirmedSnapshot?: ViewerSnapshot) => {
      const rt = runtimeRef.current;
      // Per security review #3: strictly ignore imperative late acks for ops belonging to another card.
      if (!rt || !isKnownOpOnCurrentCard(opId, rt)) return;
      clearInFlightOp(opId);
      // Per review #16: a late ack clears any lingering transport retry bar for this `opId`.
      if (transportFailuresRef.current.some((t) => t.retryOp.opId === opId)) {
        transportFailuresRef.current = transportFailuresRef.current.filter(
          (t) => t.retryOp.opId !== opId,
        );
        setTransportFailures(transportFailuresRef.current);
      }
      const next = rt.confirmSharedOp(opId, nextConfirmedSnapshot);
      applyRuntimeMutationFrame(rt, next);
      if (nextConfirmedSnapshot) {
        reconcileHostStateWithSnapshot(rt, nextConfirmedSnapshot);
      }
    },
    [isKnownOpOnCurrentCard, clearInFlightOp, applyRuntimeMutationFrame, reconcileHostStateWithSnapshot],
  );

  const buildRuleRejectionMessage = useCallback(
    (code: SproutOpRejectCode, stateName: string): string => {
      const rt = runtimeRef.current;
      const decl = rt?.declaration ?? null;
      const snap = rt?.projectedSnapshot ?? null;
      const spec = decl?.shared[stateName];
      const closedBy =
        code === "stage_locked" ? resolveStageLockerName(decl, snap, stateName) : null;
      return formatRejectCodeMessage(code, cbRef.current.locale, {
        closedBy,
        isPoll: spec?.kind === "perUser",
      });
    },
    [],
  );

  const settleRuleReject = useCallback(
    (
      opId: string,
      code: SproutOpRejectCode,
      _message?: string,
      conflict?: OpConflictDetail,
    ) => {
      const rt = runtimeRef.current;
      // Per security review #3: strictly ignore imperative late rejections for ops belonging to another card.
      if (!rt || !isKnownOpOnCurrentCard(opId, rt)) return;
      const rec = clearInFlightOp(opId);
      const pendingBefore = rt.getPendingOps().find((o) => o.opId === opId);
      if (transportFailuresRef.current.some((t) => t.retryOp.opId === opId)) {
        transportFailuresRef.current = transportFailuresRef.current.filter(
          (t) => t.retryOp.opId !== opId,
        );
        setTransportFailures(transportFailuresRef.current);
      }
      const next = rt.rejectSharedOp(opId, code, _message, conflict);
      applyRuntimeMutationFrame(rt, next);
      const stateName = rec?.state ?? pendingBefore?.state ?? "";
      // Per raft-design#1608: `conflict` NEVER goes into the rejection row; it anchors inline under the input,
      // and multiple fields can hold independent conflict drafts simultaneously.
      if (code === "conflict") {
        setRuleRejection(null);
        if (rec) {
          const curState = rt.projectedSnapshot.states[stateName];
          const fallbackConflict: OpConflictDetail = conflict ?? {
            currentSeq: curState && "seq" in curState ? curState.seq : 0,
            currentValue: curState && "value" in curState ? curState.value : null,
            updatedBy: curState && "updatedBy" in curState ? curState.updatedBy : null,
          };
          const anchorNodeId = locateConflictInputAnchor(
            lastRenderedRootRef.current ?? preDispatchRootRef.current,
            rec.sourceNodeId,
          );
          const entry: HostConflictNotice = {
            state: stateName,
            conflict: fallbackConflict,
            originalOp: rec.wireOp,
            sourceNodeId: rec.sourceNodeId,
            anchorNodeId,
          };
          const nextConflicts = [
            ...conflictNoticesRef.current.filter((c) => c.state !== stateName),
            entry,
          ];
          conflictNoticesRef.current = nextConflicts;
          setConflictNotices(nextConflicts);
        }
        return;
      }
      // Never wipe unrelated open conflict drafts on a non-conflict rule rejection.
      setRuleRejection({
        kind: "rule",
        code,
        state: stateName,
        message: buildRuleRejectionMessage(code, stateName),
      });
    },
    [isKnownOpOnCurrentCard, clearInFlightOp, applyRuntimeMutationFrame, buildRuleRejectionMessage],
  );

  const settleTransportFailure = useCallback(
    (opId: string, _message?: string) => {
      const rt = runtimeRef.current;
      if (
        !rt ||
        (!inFlightOpsRef.current.has(opId) && !rt.getPendingOps().some((o) => o.opId === opId))
      ) {
        return;
      }
      const rec = clearInFlightOp(opId);
      // Clean rollback WITHOUT recording a bogus rule rejection in `lastErrors`.
      const next = rt.cancelPendingOp(opId);
      applyRuntimeMutationFrame(rt, next);
      if (!rec) return;
      // Never wipe open conflict drafts or prior failed transport ops (preserve each independently).
      const entry: HostTransportFailureNotice = {
        kind: "transport",
        state: rec.state,
        message: formatTransportErrorMessage(cbRef.current.locale),
        retryOp: rec.wireOp,
        sourceNodeId: rec.sourceNodeId,
      };
      const nextTransports = [
        ...transportFailuresRef.current.filter((t) => t.retryOp.opId !== opId),
        entry,
      ];
      transportFailuresRef.current = nextTransports;
      setTransportFailures(nextTransports);
    },
    [clearInFlightOp, applyRuntimeMutationFrame],
  );

  const dispatchWireOpToHost = useCallback(
    (
      wireOp: SharedOpRequest,
      meta: LocalOpMeta,
      unmountOnSharedOp?: SproutViewProps["onSharedOp"],
    ) => {
      const rt = runtimeRef.current;
      // If the runtime is already tearing down (genuine unmount flush of delayed remove),
      // emit via the callback bound to THAT card/actor without arming any orphan UI timers.
      if (!rt) {
        (unmountOnSharedOp ?? cbRef.current.onSharedOp)?.(wireOp, meta);
        return;
      }
      const spec = rt.declaration.shared[wireOp.state];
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

  useImperativeHandle(
    ref,
    () => ({
      confirmSharedOp: settleConfirm,
      rejectSharedOp: settleRuleReject,
      failSharedOpTransport: settleTransportFailure,
      setViewerSnapshot: (nextSnap: ViewerSnapshot) => {
        const rt = runtimeRef.current;
        if (!rt) return;
        const next = rt.setViewerSnapshot(nextSnap);
        computedFallbackRef.current = rt.renderPlainTextFallback();
        applyRuntimeMutationFrame(rt, next);
        reconcileHostStateWithSnapshot(rt, nextSnap);
      },
      getStaticSnapshot: () =>
        runtimeRef.current?.getStaticSnapshot() ?? effectiveEvictedSnapshot ?? null,
      renderPlainTextFallback: () =>
        runtimeRef.current?.renderPlainTextFallback() ?? fallbackText ?? "",
    }),
    [
      settleConfirm,
      settleRuleReject,
      settleTransportFailure,
      applyRuntimeMutationFrame,
      reconcileHostStateWithSnapshot,
      effectiveEvictedSnapshot,
      fallbackText,
    ],
  );

  // Offline > 5s -> controls switch to read-only result view (first 5s unchanged; no duplicate reconnect banner)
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

  // Auto-retry a previously failed hydration once network connectivity recovers.
  const prevOnlineRef = useRef(online);
  useEffect(() => {
    const wasOnline = prevOnlineRef.current;
    prevOnlineRef.current = online;
    if (!wasOnline && online && hydrationFailed && shouldHydrate) {
      setHydrationFailed(false);
      setHydrationAttempt((n) => n + 1);
    }
  }, [online, hydrationFailed, shouldHydrate]);

  // Per review #15 & Kirby r2 #2: once read-only / offline >5s engages, cancel any unsent 5s delete
  // timers AND close/cancel any open irreversible confirmation dialog (no queued offline mutations).
  useEffect(() => {
    if (!effectiveReadOnly) return;
    const rt = runtimeRef.current;
    if (delayedTimersRef.current.size > 0) {
      for (const [opId, timer] of delayedTimersRef.current.entries()) {
        clearTimeout(timer);
        delayedTimersRef.current.delete(opId);
        if (rt) {
          applyRuntimeMutationFrame(rt, rt.undoDelayedRemove(opId));
        }
      }
      setDelayedRemoves([]);
    }
    const curStage = pendingStageConfirmRef.current;
    if (curStage) {
      pendingStageConfirmRef.current = null;
      setPendingStageConfirm(null);
      if (rt && curStage.runtime === rt) {
        applyRuntimeMutationFrame(rt, rt.cancelPendingOp(curStage.opId));
      }
    }
  }, [effectiveReadOnly, applyRuntimeMutationFrame]);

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
      if (visible) {
        setInViewport(true);
        const rt = runtimeRef.current;
        if (evictedNeedsRefreshRef.current && rt && !rt.hydrated) {
          const refreshed = rt.refresh();
          if (refreshed) {
            applyFrameUpdate(refreshed);
          }
        }
      }
    });
    io.observe(el);
    return () => io.disconnect();
  }, [applyFrameUpdate]);

  useEffect(() => {
    if (
      !shouldHydrate ||
      effectiveFrame !== null ||
      canUseWarmCache ||
      isUnknownCatalogVersion ||
      hydrationFailed ||
      effectiveCompileFailed
    ) {
      setShowColdSkeleton(false);
      return;
    }
    const timer = setTimeout(() => {
      setShowColdSkeleton(true);
    }, Math.max(0, pendingDelayMs));
    return () => clearTimeout(timer);
  }, [
    shouldHydrate,
    effectiveFrame,
    canUseWarmCache,
    isUnknownCatalogVersion,
    hydrationFailed,
    effectiveCompileFailed,
    pendingDelayMs,
  ]);

  const initialSnapshotPropRef = useRef(snapshot);
  initialSnapshotPropRef.current = snapshot;
  const initialColorSchemeRef = useRef(resolveColorScheme(theme));
  initialColorSchemeRef.current = resolveColorScheme(theme);
  const initialChatContextRef = useRef(chatContext);
  initialChatContextRef.current = chatContext;
  const initialReducedMotionRef = useRef(reducedMotion);
  initialReducedMotionRef.current = reducedMotion;
  const actorRef = useRef(actor);
  actorRef.current = actor;
  const catalogVersionKey = catalog.version;
  const catalogPolicyRef = catalog.policy;

  useEffect(() => {
    if (!shouldHydrate) return;
    let cancelled = false;
    let createdRuntime: SproutRuntime | null = null;
    const activeInFlight = inFlightOpsRef.current;
    const activeDelayed = delayedTimersRef.current;
    const capturedIdentityKey = cardIdentityKey;
    const boundOnSharedOp = { key: capturedIdentityKey, fn: cbRef.current.onSharedOp };
    runtimeOnSharedOpRef.current = boundOnSharedOp;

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
          catalog: catalogPolicyRef,
          catalogVersion: catalogVersionKey,
          actor: actorRef.current,
          snapshot: initialSnapshotPropRef.current,
          pool,
          chatContext: initialChatContextRef.current,
          reducedMotion: initialReducedMotionRef.current,
          colorScheme: initialColorSchemeRef.current,
          delayedRemoveMs: cbRef.current.delayedRemoveMs,
          callbacks: {
            onSharedOp: (wireOp, meta) => {
              if (meta.isIrreversibleStageTransition && cbRef.current.confirmIrreversibleStage) {
                // Per review #13: cancel any superseded unconfirmed stage op before opening the new modal.
                const prevConfirm = pendingStageConfirmRef.current;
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
                const triggerLabel = extractTriggerLabel(
                  preDispatchRootRef.current ?? lastRenderedRootRef.current,
                  meta.localOp.sourceNodeId,
                );
                // Per security review #4 & Kirby msg=483b3d9a: host ALWAYS generates confirm title;
                // primary button uses card trigger only when sanitized, <= 20 chars, and non-colliding.
                const title = formatStageConfirmTitle(targetStage, cbRef.current.locale);
                const actionLabel = resolveStageActionLabel(
                  triggerLabel,
                  targetStage,
                  cbRef.current.locale,
                );
                const consequence = formatStageConsequence(lockedKinds, cbRef.current.locale);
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
                pendingStageConfirmRef.current = nextConfirm;
                setPendingStageConfirm(nextConfirm);
                return;
              }
              dispatchWireOpToHost(wireOp, meta, boundOnSharedOp.fn);
            },
            onLocalOpRejected: (rej, sourceNodeId) => {
              rejectedInDispatchRef.current = true;
              if (rej.code === "conflict") {
                setRuleRejection(null);
                return;
              }
              // Never clear open conflict drafts or transport failures on an unrelated rule rejection.
              setRuleRejection({
                kind: "rule",
                code: rej.code,
                state: rej.state,
                message: buildRuleRejectionMessage(rej.code, rej.state),
              });
              void sourceNodeId;
            },
            onDelayedRemoveQueued: (localOp: LocalPendingOp) => {
              const itemId =
                localOp.op.type === "remove" && "id" in localOp.op ? localOp.op.id : "";
              const delay = Math.max(0, cbRef.current.delayedRemoveMs);
              const anchor = locateRemovedListItemAnchor(
                preDispatchRootRef.current ?? lastRenderedRootRef.current,
                itemId,
                localOp.sourceNodeId,
              );
              const entry: HostDelayedRemoveItem = {
                opId: localOp.opId,
                state: localOp.state,
                itemId,
                enqueuedAt: localOp.enqueuedAt,
                expiresAt: localOp.enqueuedAt + delay,
                ...anchor,
              };
              setDelayedRemoves((prev) => [...prev.filter((d) => d.opId !== localOp.opId), entry]);
              const timer = setTimeout(() => {
                activeDelayed.delete(localOp.opId);
                setDelayedRemoves((prev) => prev.filter((d) => d.opId !== localOp.opId));
                // Per review #15: NEVER emit delayed remove while offline or read-only.
                if (!onlineRef.current || cbRef.current.effectiveReadOnly) {
                  applyRuntimeMutationFrame(rt, rt.undoDelayedRemove(localOp.opId));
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
              setDelayedRemoves((prev) => prev.filter((d) => d.opId !== localOp.opId));
            },
            onDraft: (text) => cbRef.current.onDraft?.(text),
            onOpenLink: (url) => cbRef.current.onOpenLink?.(url),
            onLog: (level, msg) => cbRef.current.onLog?.(level, msg),
            onEvict: (lastFrame) => {
              if (!lastFrame) return;
              // Never cache an evicted frame that contains unconfirmed optimistic state.
              if (hasUnconfirmedHostState(rt, lastFrame)) return;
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
        lastSyncedColorSchemeRef.current = initialColorSchemeRef.current;
        lastSyncedChatContextRef.current = initialChatContextRef.current;
        lastSyncedReducedMotionRef.current = initialReducedMotionRef.current;
        setHydrationFailed(false);
        setCoreLoaded(true);
      } catch (err) {
        if (!cancelled) {
          pendingActivationRef.current = null;
          setShowColdSkeleton(false);
          setHydrationFailed(true);
          // Per review #6 & #10: never leak raw load errors into host chrome; emit to `onDiagnostics`.
          cbRef.current.onDiagnostics?.([
            {
              code: "RUNTIME_ERROR",
              message: err instanceof Error ? err.message : String(err),
            },
          ]);
        }
      }
    })();

    return () => {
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
      pendingStageConfirmRef.current = null;
      if (createdRuntime) {
        // Detach `runtimeRef` BEFORE `dispose()` so any genuine unmount flush of delayed removes
        // emits without arming orphan pending-indicator timers, and clear `pendingActivationRef`
        // only when tearing down an actual runtime (never when retrying a failed loadCore).
        pendingActivationRef.current = null;
        if (runtimeRef.current === createdRuntime) runtimeRef.current = null;
        // Per security review #2: on card/actor/catalog identity switch (or offline/read-only),
        // cancel held 5s delayed removes via `undoDelayedRemove` instead of flushing them across
        // identities or via the new card's callback; only genuine unmount while online flushes.
        const identityChanged = latestCardIdentityRef.current !== capturedIdentityKey;
        if (identityChanged || !onlineRef.current || cbRef.current.effectiveReadOnly) {
          for (const opId of heldOpIds) {
            createdRuntime.undoDelayedRemove(opId);
          }
        }
        createdRuntime.dispose();
        for (const rec of activeInFlight.values()) {
          if (rec.timerId !== null) clearTimeout(rec.timerId);
        }
        activeInFlight.clear();
      }
      setPendingStageConfirm(null);
      setDelayedRemoves([]);
      setConflictNotices([]);
      setRuleRejection(null);
      setTransportFailures([]);
      setVisiblePendingStates(new Set());
      setVisiblePendingNodeIds(new Set());
      setVisibleStagePendingNodeIds(new Set());
      setCoreLoaded(false);
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- dynamic values sync via dedicated effects below; keyed on policy/version (not catalog wrapper identity).
  }, [shouldHydrate, messageId, catalogVersionKey, catalogPolicyRef, actorKey, pool, hydrationAttempt]);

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
      setShowColdSkeleton(false);
      if (!res.frame) {
        setCompileFailed(true);
      } else {
        setHostNotice(
          cbRef.current.locale === "zh"
            ? "这张卡片暂时无法更新。"
            : "This card couldn't update right now.",
        );
      }
    } else if (!res.error) {
      setCompileFailed(false);
      setHostNotice(null);
    }
    if (res.diagnostics.length > 0) cbRef.current.onDiagnostics?.(res.diagnostics);

    const pendingClick = pendingActivationRef.current;
    if (pendingClick) {
      pendingActivationRef.current = null;
      if (res.frame && !res.error) {
        const sameSeq = res.frame.stateSeq === pendingClick.seenSeq;
        const sameTree = JSON.stringify(res.frame.root) === pendingClick.seenRootJson;
        if (sameSeq && sameTree && !cbRef.current.effectiveReadOnly && !streaming) {
          preDispatchRootRef.current = res.frame.root;
          const disp = rt.dispatch(pendingClick.handlerId, pendingClick.args, {
            expectedRevision: res.frame.revision,
          });
          if (disp.frame) applyFrameUpdate(disp.frame);
          if (disp.diagnostics.length > 0) cbRef.current.onDiagnostics?.(disp.diagnostics);
          if (disp.error) {
            setHostNotice(
              cbRef.current.locale === "zh"
                ? "刚才的操作未能完成。"
                : "Couldn't complete that action.",
            );
          }
        }
      }
    }
  }, [coreLoaded, source, streaming, applyFrameUpdate]);

  useEffect(() => {
    const rt = runtimeRef.current;
    if (!coreLoaded || !rt || !snapshot) return;
    if (lastSyncedSnapshotRef.current === snapshot) return;
    lastSyncedSnapshotRef.current = snapshot;
    const next = rt.setViewerSnapshot(snapshot);
    computedFallbackRef.current = rt.renderPlainTextFallback();
    applyRuntimeMutationFrame(rt, next);
    reconcileHostStateWithSnapshot(rt, snapshot);
  }, [coreLoaded, snapshot, applyRuntimeMutationFrame, reconcileHostStateWithSnapshot]);

  const resolvedScheme = resolveColorScheme(theme);
  useEffect(() => {
    const rt = runtimeRef.current;
    if (!coreLoaded || !rt) return;
    if (lastSyncedColorSchemeRef.current === resolvedScheme) return;
    lastSyncedColorSchemeRef.current = resolvedScheme;
    const next = rt.setColorScheme(resolvedScheme);
    applyRuntimeMutationFrame(rt, next);
  }, [coreLoaded, resolvedScheme, applyRuntimeMutationFrame]);

  useEffect(() => {
    const rt = runtimeRef.current;
    if (!coreLoaded || !rt) return;
    const normalized = chatContext ?? null;
    if (lastSyncedChatContextRef.current === normalized) return;
    lastSyncedChatContextRef.current = normalized;
    const next = rt.setChatContext(normalized);
    applyRuntimeMutationFrame(rt, next);
  }, [coreLoaded, chatContext, applyRuntimeMutationFrame]);

  useEffect(() => {
    const rt = runtimeRef.current;
    if (!coreLoaded || !rt) return;
    if (lastSyncedReducedMotionRef.current === reducedMotion) return;
    lastSyncedReducedMotionRef.current = reducedMotion;
    const next = rt.setReducedMotion(reducedMotion);
    applyRuntimeMutationFrame(rt, next);
  }, [coreLoaded, reducedMotion, applyRuntimeMutationFrame]);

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
  }, [coreLoaded, effectiveFrame, effectiveReadOnly, applyFrameUpdate]);

  const dispatchEvent = useCallback(
    (handlerId: string, args: readonly unknown[], sourceNodeId: string): boolean => {
      if (effectiveReadOnly || streaming) return false;

      // Per Kirby's Rule 4 & review #16: clear rule rejection & transient host notice on next action,
      // while preserving unsent transport retry bars and open conflict drafts.
      setRuleRejection(null);
      setHostNotice(null);

      const rt = runtimeRef.current;
      if (!rt) {
        const seenRoot =
          effectiveFrame?.root ??
          (effectiveEvictedSnapshot
            ? [effectiveEvictedSnapshot.root]
            : canUseWarmCache && initialSnapshot
              ? [initialSnapshot.root]
              : null);
        const seenSeq =
          effectiveFrame?.stateSeq ??
          effectiveEvictedSnapshot?.stateSeq ??
          (canUseWarmCache && initialSnapshot ? initialSnapshot.stateSeq : null);
        if (seenRoot !== null && seenSeq !== null) {
          pendingActivationRef.current = {
            handlerId,
            args,
            sourceNodeId,
            seenRootJson: JSON.stringify(seenRoot),
            seenSeq,
          };
          setInteractionRequested(true);
          // Per review #10: only retry when a prior hydration attempt actually failed
          // (never cancel an already in-flight `loadCore()` on rapid multi-clicks).
          if (hydrationFailed) {
            setHydrationFailed(false);
            setHydrationAttempt((n) => n + 1);
          }
          return true;
        }
        return false;
      }

      preDispatchRootRef.current = effectiveFrame?.root ?? lastRenderedRootRef.current;
      rejectedInDispatchRef.current = false;
      const res = rt.dispatch(handlerId, args, {
        expectedRevision: effectiveFrame?.revision,
      });
      if (res.frame) applyFrameUpdate(res.frame);
      if (res.diagnostics.length > 0) cbRef.current.onDiagnostics?.(res.diagnostics);
      if (res.error) {
        // Per review #6: fixed host copy only; NEVER render card-thrown `Error.message` in host chrome.
        setHostNotice(
          cbRef.current.locale === "zh"
            ? "刚才的操作未能完成。"
            : "Couldn't complete that action.",
        );
        return false;
      }
      // Per review #3: when an evicted/stale surface refused replay and refreshed instead,
      // give clear neutral host feedback and return `false` so input guards retain unsent text.
      if (res.replayed === false || res.staleFrame === true) {
        setHostNotice(
          cbRef.current.locale === "zh"
            ? "卡片刚刚更新了，请再试一次。"
            : "This card just updated — please try again.",
        );
        return false;
      }
      return !rejectedInDispatchRef.current;
    },
    [
      effectiveReadOnly,
      streaming,
      canUseWarmCache,
      initialSnapshot,
      effectiveEvictedSnapshot,
      hydrationFailed,
      effectiveFrame,
      applyFrameUpdate,
    ],
  );

  const handleRetryTransport = useCallback(
    (targetOpId?: string) => {
      if (cbRef.current.effectiveReadOnly || !onlineRef.current) return;
      const list = transportFailuresRef.current;
      const notice = targetOpId
        ? list.find((t) => t.retryOp.opId === targetOpId)
        : list[list.length - 1];
      if (!notice) return;
      // Synchronously remove from ref first so duplicate same-tick calls cannot double-emit.
      const remaining = list.filter((t) => t.retryOp.opId !== notice.retryOp.opId);
      transportFailuresRef.current = remaining;
      setTransportFailures(remaining);
      const rt = runtimeRef.current;
      if (!rt) return;
      const res = rt.submitHostOp(notice.retryOp, {
        sourceNodeId: notice.sourceNodeId,
        opId: notice.retryOp.opId,
      });
      if (res.ok) {
        applyRuntimeMutationFrame(rt, res.frame);
        dispatchWireOpToHost(res.wireOp, res.meta);
      } else {
        applyRuntimeMutationFrame(rt, res.frame);
        if (res.rejection.code === "conflict") {
          // Per review #10: never silently drop the user's draft if a retry hits a newer seq;
          // restore an inline conflict bar so the user can still choose "Use mine" or "Use theirs".
          const latest = rt.confirmedViewerSnapshot.states[notice.state];
          const anchorNodeId = locateConflictInputAnchor(
            lastRenderedRootRef.current ?? preDispatchRootRef.current,
            notice.sourceNodeId,
          );
          const restored: HostConflictNotice = {
            state: notice.state,
            conflict: {
              currentSeq: latest && "seq" in latest && typeof latest.seq === "number" ? latest.seq : 0,
              currentValue: latest && "value" in latest ? latest.value : null,
              updatedBy:
                latest && "updatedBy" in latest && typeof latest.updatedBy === "string"
                  ? latest.updatedBy
                  : null,
            },
            originalOp: notice.retryOp,
            sourceNodeId: notice.sourceNodeId,
            anchorNodeId,
          };
          const nextConflicts = [
            ...conflictNoticesRef.current.filter((item) => item.state !== notice.state),
            restored,
          ];
          conflictNoticesRef.current = nextConflicts;
          setConflictNotices(nextConflicts);
        } else {
          setRuleRejection({
            kind: "rule",
            code: res.rejection.code,
            state: res.rejection.state,
            message: buildRuleRejectionMessage(res.rejection.code, res.rejection.state),
          });
        }
      }
    },
    [applyRuntimeMutationFrame, dispatchWireOpToHost, buildRuleRejectionMessage],
  );

  const handleDismissRejection = useCallback((opId?: string) => {
    if (opId) {
      transportFailuresRef.current = transportFailuresRef.current.filter(
        (t) => t.retryOp.opId !== opId,
      );
      setTransportFailures(transportFailuresRef.current);
    } else {
      setRuleRejection(null);
      transportFailuresRef.current = [];
      setTransportFailures([]);
    }
  }, []);

  const handleConflictKeepMine = useCallback(
    (targetState?: string) => {
      if (cbRef.current.effectiveReadOnly || !onlineRef.current) return;
      const list = conflictNoticesRef.current;
      const c = targetState ? list.find((item) => item.state === targetState) : list[0];
      if (!c) return;
      const rt = runtimeRef.current;
      if (!rt) return;
      // Synchronously remove from ref first so same-tick double clicks cannot emit two ops.
      const remaining = list.filter((item) => item.state !== c.state);
      conflictNoticesRef.current = remaining;
      const freshOpId = `${c.originalOp.opId}_r${++retrySeqRef.current}`;
      const res = rt.submitHostOp(
        { ...c.originalOp, opId: freshOpId, ifSeq: c.conflict.currentSeq },
        { sourceNodeId: c.sourceNodeId, opId: freshOpId },
      );
      if (res.ok) {
        setConflictNotices(remaining);
        applyRuntimeMutationFrame(rt, res.frame);
        dispatchWireOpToHost(res.wireOp, res.meta);
      } else {
        applyRuntimeMutationFrame(rt, res.frame);
        if (res.rejection.code === "conflict") {
          // Preserve user's draft and refresh the conflict detail against the latest confirmed state.
          const latest = rt.confirmedViewerSnapshot.states[c.state];
          const refreshed: HostConflictNotice = {
            ...c,
            conflict: {
              currentSeq:
                latest && "seq" in latest && typeof latest.seq === "number"
                  ? latest.seq
                  : c.conflict.currentSeq,
              currentValue: latest && "value" in latest ? latest.value : c.conflict.currentValue,
              updatedBy:
                latest && "updatedBy" in latest && typeof latest.updatedBy === "string"
                  ? latest.updatedBy
                  : c.conflict.updatedBy,
            },
          };
          const restored = [...remaining, refreshed];
          conflictNoticesRef.current = restored;
          setConflictNotices(restored);
        } else {
          setConflictNotices(remaining);
          setRuleRejection({
            kind: "rule",
            code: res.rejection.code,
            state: res.rejection.state,
            message: buildRuleRejectionMessage(res.rejection.code, res.rejection.state),
          });
        }
      }
    },
    [applyRuntimeMutationFrame, dispatchWireOpToHost, buildRuleRejectionMessage],
  );

  const handleConflictUseTheirs = useCallback(
    (targetState?: string) => {
      const list = conflictNoticesRef.current;
      const c = targetState ? list.find((item) => item.state === targetState) : list[0];
      if (!c) return;
      const remaining = list.filter((item) => item.state !== c.state);
      conflictNoticesRef.current = remaining;
      setConflictNotices(remaining);
      const rt = runtimeRef.current;
      if (!rt) return;
      applyRuntimeMutationFrame(rt, rt.clearStateFeedback(c.state));
    },
    [applyRuntimeMutationFrame],
  );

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
      applyRuntimeMutationFrame(rt, rt.undoDelayedRemove(opId));
    },
    [applyRuntimeMutationFrame],
  );

  const handleConfirmStage = useCallback(() => {
    if (cbRef.current.effectiveReadOnly || !onlineRef.current) return;
    const pending = pendingStageConfirmRef.current;
    if (!pending) return;
    pendingStageConfirmRef.current = null;
    setPendingStageConfirm(null);
    const rt = runtimeRef.current;
    // Per review #5 & #14: verify the confirmation belongs to this live runtime AND is still valid.
    if (!rt || pending.runtime !== rt) return;
    if (!isStageConfirmStillValid(rt, pending)) {
      applyRuntimeMutationFrame(rt, rt.cancelPendingOp(pending.opId));
      return;
    }
    const localOp = rt.getPendingOps().find((o) => o.opId === pending.opId);
    const meta: LocalOpMeta = {
      localOp: localOp ?? {
        ...pending.wireOp,
        enqueuedAt: Date.now(),
      },
      isIrreversibleStageTransition: true,
      delayedRemove: false,
    };
    dispatchWireOpToHost(pending.wireOp, meta);
  }, [applyRuntimeMutationFrame, dispatchWireOpToHost]);

  const handleCancelStage = useCallback(() => {
    const pending = pendingStageConfirmRef.current;
    if (!pending) return;
    pendingStageConfirmRef.current = null;
    setPendingStageConfirm(null);
    const rt = runtimeRef.current;
    if (!rt || pending.runtime !== rt) return;
    applyRuntimeMutationFrame(rt, rt.cancelPendingOp(pending.opId));
  }, [applyRuntimeMutationFrame]);

  const isPreHydrationWarmCache = !effectiveFrame && !effectiveEvictedSnapshot && canUseWarmCache;

  const handleLinkClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      // Intercept primary click AND middle-click (`auxclick` button === 1) so links cannot bypass `onOpenLink`.
      if (event.type === "auxclick" && event.button !== 1) return;
      const anchor = (event.target as Element | null)?.closest?.("a[href]");
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (!href || href.startsWith("#")) return;
      event.preventDefault();
      // Per review #8: never open links from an unreconciled pre-hydration warm cache.
      if (!streaming && !effectiveReadOnly && !isPreHydrationWarmCache && isSafeHttpUrl(href)) {
        cbRef.current.onOpenLink?.(href);
      }
    },
    [streaming, effectiveReadOnly, isPreHydrationWarmCache],
  );

  // Split inline-anchored items (rendered in place inside the tree) from unanchored fallbacks
  const activeRootNodes = useMemo<readonly ProtocolVNode[] | undefined>(
    () =>
      effectiveFrame?.root ??
      (effectiveEvictedSnapshot
        ? [effectiveEvictedSnapshot.root]
        : canUseWarmCache && initialSnapshot
          ? [initialSnapshot.root]
          : undefined),
    [effectiveFrame, effectiveEvictedSnapshot, canUseWarmCache, initialSnapshot],
  );

  const inlineDelayedRemoves = useMemo(
    () => effectiveDelayedRemoves.filter((d) => treeContainsId(activeRootNodes, d.anchorParentId)),
    [effectiveDelayedRemoves, activeRootNodes],
  );
  const unanchoredDelayedRemoves = useMemo(
    () => effectiveDelayedRemoves.filter((d) => !treeContainsId(activeRootNodes, d.anchorParentId)),
    [effectiveDelayedRemoves, activeRootNodes],
  );

  const inlineConflicts = useMemo(
    () => effectiveConflictNotices.filter((c) => treeContainsId(activeRootNodes, c.anchorNodeId)),
    [effectiveConflictNotices, activeRootNodes],
  );
  const unanchoredConflicts = useMemo(
    () => effectiveConflictNotices.filter((c) => !treeContainsId(activeRootNodes, c.anchorNodeId)),
    [effectiveConflictNotices, activeRootNodes],
  );

  const effectiveDeclaration = effectiveDeclarationState ?? propDeclaration ?? null;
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
        sourceName,
        wakeLogs,
      }),
    [effectiveDeclaration, locale, anonymityMode, authorName, agentName, sourceName, wakeLogs],
  );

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
    conflict: unanchoredConflicts[0] ?? null,
    conflicts: unanchoredConflicts,
    delayedRemoves: unanchoredDelayedRemoves,
    pendingStageConfirm: effectivePendingStageConfirm,
    transparency,
    onRetryTransport: handleRetryTransport,
    onDismissRejection: handleDismissRejection,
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

  const renderRemovedNode = useCallback(
    (item: HostDelayedRemoveItem) =>
      renderInlineRemoved ? (
        renderInlineRemoved(item, handleUndoDelayedRemove, locale, effectiveReadOnly)
      ) : (
        <DefaultInlineRemoved
          key={`rm_${item.opId}`}
          item={item}
          locale={locale}
          readOnly={effectiveReadOnly}
          onUndo={handleUndoDelayedRemove}
        />
      ),
    [renderInlineRemoved, handleUndoDelayedRemove, locale, effectiveReadOnly],
  );

  const renderConflictNode = useCallback(
    (c: HostConflictNotice) =>
      renderInlineConflict ? (
        renderInlineConflict(
          c,
          () => handleConflictKeepMine(c.state),
          () => handleConflictUseTheirs(c.state),
          locale,
          effectiveReadOnly,
        )
      ) : (
        <DefaultInlineConflict
          key={`cf_${c.state}`}
          conflict={c}
          locale={locale}
          readOnly={effectiveReadOnly}
          onUseMine={() => handleConflictKeepMine(c.state)}
          onUseTheirs={() => handleConflictUseTheirs(c.state)}
        />
      ),
    [
      renderInlineConflict,
      handleConflictKeepMine,
      handleConflictUseTheirs,
      locale,
      effectiveReadOnly,
    ],
  );

  if (isUnknownCatalogVersion) {
    return (
      <div ref={containerRef}>
        <SproutFallbackView
          fallbackText={fallbackText || computedFallbackRef.current || undefined}
          unknownCatalogVersion
          catalogMismatchKind={resolvedCatalogMismatch}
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

  if (!effectiveFrame && !effectiveEvictedSnapshot && !canUseWarmCache) {
    const unavailableText =
      hydrationFailed || effectiveCompileFailed
        ? fallbackText ||
          computedFallbackRef.current ||
          (locale === "zh"
            ? "这张互动卡片暂时无法显示。"
            : "This interactive card can't be displayed right now.")
        : fallbackText;
    return (
      <div ref={containerRef}>
        <SproutFallbackView
          fallbackText={unavailableText}
          showSkeleton={showColdSkeleton && !hydrationFailed && !effectiveCompileFailed}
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

  const statusNode = effectiveHostNotice
    ? effectiveHostNotice
    : streaming
      ? locale === "zh"
        ? "生成预览中…"
        : "Streaming preview…"
      : null;

  return (
    <div ref={containerRef} onClick={handleLinkClick} onAuxClick={handleLinkClick}>
      <SproutStaticView
        frame={effectiveFrame}
        snapshot={
          effectiveFrame
            ? null
            : (effectiveEvictedSnapshot ?? (canUseWarmCache ? initialSnapshot : null))
        }
        catalog={catalog}
        dispatch={dispatchEvent}
        readOnly={effectiveReadOnly || streaming}
        offlineReadOnly={offlineReadOnly}
        linksHeld={streaming || isPreHydrationWarmCache}
        reducedMotion={reducedMotion}
        sourceName={overlaySourceName}
        sourceIcon={sourceIcon}
        pendingStates={visiblePendingStates}
        pendingNodeIds={visiblePendingNodeIds}
        stagePendingNodeIds={visibleStagePendingNodeIds}
        inlineDelayedRemoves={inlineDelayedRemoves}
        renderInlineRemoved={renderRemovedNode}
        inlineConflict={inlineConflicts[0] ?? null}
        inlineConflicts={inlineConflicts}
        renderInlineConflict={renderConflictNode}
        fallbackText={fallbackText || computedFallbackRef.current || undefined}
        onUpdateApp={onUpdateApp}
        locale={locale}
        label={label}
        stageBadge={stageBadge}
        status={statusNode}
        footer={combinedFooter}
        theme={theme}
        maxHeight={maxHeight}
        fadeIn={didFadeRef.current}
        errorResetKey={`${cardIdentityKey}:${effectiveFrame?.revision ?? 0}`}
        className={className}
        style={style}
      />
    </div>
  );
});
