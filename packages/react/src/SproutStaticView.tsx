/**
 * Zero-QuickJS static renderer (`<SproutStaticView>`) for Path A cached snapshots,
 * historical cards, and read-only previews. Never imports `@sprout/core` or QuickJS.
 */
import { useMemo } from "react";
import type { CSSProperties, ReactNode } from "react";
import { isSafeHttpUrl } from "@sprout/protocol/vnode";
import type {
  VNode as ProtocolVNode,
  StaticTreeSnapshot,
} from "@sprout/protocol";
import { SproutViewContext } from "./context";
import { renderStaticTree } from "./renderStaticTree";
import type { RenderStaticTreeOptions } from "./renderStaticTree";
import { SproutFallbackView, compareCatalogVersions } from "./SproutFallbackView";
import { SproutErrorBoundary, SproutFrame } from "./SproutFrame";
import type { SproutTheme } from "./SproutFrame";
import type {
  HostConflictNotice,
  HostDelayedRemoveItem,
  HostStageHeaderBadge,
  SproutCatalog,
  SproutLocale,
  V2EventDispatcher,
} from "./staticTypes";

export interface StaticRenderableFrame {
  readonly protocolVersion: 2;
  readonly catalogVersion: string;
  readonly stateSeq: number;
  readonly root: readonly ProtocolVNode[];
  readonly pendingStates?: readonly string[];
  readonly pendingNodeIds?: readonly string[];
  readonly lockedStates?: readonly string[];
}

export interface SproutStaticViewProps {
  /** Pre-computed V2 `StaticTreeSnapshot` (from local cache or server) or `V2SurfaceFrame`. */
  readonly snapshot?: StaticTreeSnapshot | null;
  readonly frame?: StaticRenderableFrame | null;
  /** Active host Tier 1 catalog (`version` + `policy` + `components`). */
  readonly catalog: SproutCatalog;
  /** Optional interactive event handler (e.g. Path A lazy-hydration click capture). */
  readonly dispatch?: V2EventDispatcher;
  /** Disable controls & links (defaults to `true` when `dispatch` is omitted). */
  readonly readOnly?: boolean;
  readonly offlineReadOnly?: boolean;
  readonly linksHeld?: boolean;
  readonly reducedMotion?: boolean;
  /** Host-owned card sender/app name displayed in card overlay `sourceFooter`. */
  readonly sourceName?: string;
  /** Optional host-owned app icon displayed in card overlay `sourceFooter`. */
  readonly sourceIcon?: ReactNode;
  readonly pendingStates?: ReadonlySet<string>;
  readonly pendingNodeIds?: ReadonlySet<string>;
  readonly stagePendingNodeIds?: ReadonlySet<string>;
  readonly lockedStates?: ReadonlySet<string>;
  readonly inlineDelayedRemoves?: readonly HostDelayedRemoveItem[];
  readonly renderInlineRemoved?: (item: HostDelayedRemoveItem) => ReactNode;
  readonly inlineConflict?: HostConflictNotice | null;
  readonly inlineConflicts?: readonly HostConflictNotice[];
  readonly renderInlineConflict?: (conflict: HostConflictNotice) => ReactNode;
  readonly fallbackText?: string;
  readonly onUpdateApp?: () => void;
  readonly locale?: SproutLocale;
  readonly label?: ReactNode;
  readonly stageBadge?: HostStageHeaderBadge | null;
  readonly status?: ReactNode;
  readonly footer?: ReactNode;
  readonly transparency?: ReactNode;
  readonly theme?: SproutTheme | "light" | "dark";
  readonly maxHeight?: string | number;
  readonly framed?: boolean;
  readonly fadeIn?: boolean;
  readonly errorResetKey?: unknown;
  readonly className?: string;
  readonly style?: CSSProperties;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  try {
    const p = Object.getPrototypeOf(v);
    return p === Object.prototype || p === null;
  } catch {
    return false;
  }
}

function readOwnData(obj: Record<string, unknown> | null, key: string): unknown {
  if (!obj) return undefined;
  try {
    const d = Object.getOwnPropertyDescriptor(obj, key);
    return d && "value" in d ? d.value : undefined;
  } catch {
    return undefined;
  }
}

/** Mounted INSIDE `<SproutErrorBoundary>` so any walker/renderer error stays strictly isolated from host siblings. */
function StaticTreeBody({
  rootNodes,
  options,
  fadeIn,
}: {
  readonly rootNodes: readonly ProtocolVNode[];
  readonly options: RenderStaticTreeOptions;
  readonly fadeIn: boolean;
}): ReactNode {
  const elements = renderStaticTree(rootNodes, options);
  return <div data-sprout-hydrated-fade={fadeIn ? "" : undefined}>{elements}</div>;
}

export function SproutStaticView({
  snapshot,
  frame,
  catalog,
  dispatch,
  readOnly,
  offlineReadOnly = false,
  linksHeld = false,
  reducedMotion = false,
  sourceName,
  sourceIcon,
  pendingStates,
  pendingNodeIds,
  stagePendingNodeIds,
  lockedStates,
  inlineDelayedRemoves,
  renderInlineRemoved,
  inlineConflict,
  inlineConflicts,
  renderInlineConflict,
  fallbackText,
  onUpdateApp,
  locale = "en",
  framed = true,
  fadeIn = false,
  errorResetKey,
  status,
  ...frameProps
}: SproutStaticViewProps): ReactNode {
  const effectiveReadOnly = (readOnly ?? !dispatch) || offlineReadOnly;

  // Defensively validate outer frame/snapshot shapes via data-only reads (malformed/getter input never crashes host).
  const safeFrame = isPlainRecord(frame) ? (frame as Record<string, unknown>) : null;
  const safeSnapshot = isPlainRecord(snapshot) ? (snapshot as Record<string, unknown>) : null;
  const rawCatalogVersion =
    readOwnData(safeFrame, "catalogVersion") ?? readOwnData(safeSnapshot, "catalogVersion");
  const malformedCatalogVersion =
    rawCatalogVersion !== undefined && typeof rawCatalogVersion !== "string";
  const catalogVersion = typeof rawCatalogVersion === "string" ? rawCatalogVersion : undefined;

  const rawLocked = readOwnData(safeFrame, "lockedStates");
  const resolvedLocked = useMemo(() => {
    if (lockedStates) return lockedStates;
    if (!Array.isArray(rawLocked)) return EMPTY_SET;
    const lim = Math.min(rawLocked.length, 256);
    const out = new Set<string>();
    for (let i = 0; i < lim; i++) {
      try {
        const d = Object.getOwnPropertyDescriptor(rawLocked, i);
        if (d && "value" in d && typeof d.value === "string") {
          out.add(d.value);
        }
      } catch {
        // Ignore hostile proxy traps on untrusted array indices.
      }
    }
    return out.size > 0 ? out : EMPTY_SET;
  }, [lockedStates, rawLocked]);
  const resolvedPendingStates = pendingStates ?? EMPTY_SET;
  const resolvedPendingNodes = pendingNodeIds ?? EMPTY_SET;
  const resolvedStagePendingNodes = stagePendingNodeIds ?? EMPTY_SET;

  const ctxValue = useMemo(
    () => ({
      locale,
      readOnly: effectiveReadOnly,
      offlineReadOnly,
      reducedMotion,
      sourceName,
      sourceIcon,
      pendingStates: resolvedPendingStates,
      pendingNodeIds: resolvedPendingNodes,
      stagePendingNodeIds: resolvedStagePendingNodes,
      lockedStates: resolvedLocked,
      linkProps: (href: string, target = "_blank") =>
        effectiveReadOnly || linksHeld || !isSafeHttpUrl(href)
          ? {}
          : { href, target, rel: "noopener noreferrer" },
    }),
    [
      locale,
      effectiveReadOnly,
      offlineReadOnly,
      reducedMotion,
      sourceName,
      sourceIcon,
      resolvedPendingStates,
      resolvedPendingNodes,
      resolvedStagePendingNodes,
      resolvedLocked,
      linksHeld,
    ],
  );

  if (malformedCatalogVersion) {
    return (
      <SproutFallbackView
        {...frameProps}
        fallbackText={fallbackText}
        locale={locale}
        reducedMotion={reducedMotion}
        framed={framed}
      />
    );
  }

  // Unknown catalog version downgrade: NEVER render broken partial UI; fall back cleanly.
  const catalogCmp =
    catalogVersion !== undefined ? compareCatalogVersions(catalogVersion, catalog.version) : "match";
  if (catalogCmp !== "match") {
    return (
      <SproutFallbackView
        {...frameProps}
        fallbackText={fallbackText}
        unknownCatalogVersion
        catalogMismatchKind={catalogCmp}
        onUpdateApp={onUpdateApp}
        locale={locale}
        reducedMotion={reducedMotion}
        framed={framed}
      />
    );
  }

  const frameRoot = readOwnData(safeFrame, "root");
  const snapshotRoot = readOwnData(safeSnapshot, "root");
  const rootNodes: readonly ProtocolVNode[] = safeFrame
    ? Array.isArray(frameRoot)
      ? (frameRoot as readonly ProtocolVNode[])
      : []
    : safeSnapshot && (typeof snapshotRoot === "string" || isPlainRecord(snapshotRoot))
      ? [snapshotRoot as ProtocolVNode]
      : [];

  const treeOptions: RenderStaticTreeOptions = {
    catalog,
    dispatch,
    readOnly: effectiveReadOnly,
    linksHeld,
    pendingNodeIds: resolvedPendingNodes,
    stagePendingNodeIds: resolvedStagePendingNodes,
    inlineDelayedRemoves,
    renderInlineRemoved,
    inlineConflict,
    inlineConflicts,
    renderInlineConflict,
  };

  const resetKey = errorResetKey ?? safeFrame ?? safeSnapshot;
  const body = (
    <SproutViewContext.Provider value={ctxValue}>
      <StaticTreeBody rootNodes={rootNodes} options={treeOptions} fadeIn={fadeIn} />
    </SproutViewContext.Provider>
  );

  if (!framed) {
    return (
      <SproutErrorBoundary fallbackText={fallbackText} locale={locale} resetKey={resetKey}>
        {body}
      </SproutErrorBoundary>
    );
  }
  return (
    <SproutFrame
      {...frameProps}
      status={status}
      reducedMotion={reducedMotion}
      fallbackText={fallbackText}
      locale={locale}
      errorResetKey={resetKey}
    >
      {body}
    </SproutFrame>
  );
}
