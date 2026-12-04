/**
 * Zero-QuickJS static renderer (`<SproutStaticView>`) for Path A cached snapshots,
 * historical cards, and read-only previews. Never imports `@sprout/core` or QuickJS.
 */
import { useId, useMemo } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent, ReactNode } from "react";
import { isPlainObject as isPlainRecord, isSafeHttpUrl } from "@sprout/protocol/vnode";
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
  /** Optional explicit host allowlist of `http(s)://origin` strings permitted on `<img src>`. */
  readonly allowedImageOrigins?: readonly string[];
  /** Host-owned card sender/app name displayed in card overlay `sourceFooter`. */
  readonly sourceName?: string;
  /** Optional host-owned app icon displayed in card overlay `sourceFooter`. */
  readonly sourceIcon?: ReactNode;
  readonly pendingStates?: ReadonlySet<string>;
  readonly pendingNodeIds?: ReadonlySet<string>;
  readonly stagePendingNodeIds?: ReadonlySet<string>;
  readonly conflictNodeIds?: ReadonlySet<string>;
  readonly conflictDescribedBy?: Readonly<Record<string, string>>;
  readonly lockedStates?: ReadonlySet<string>;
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

function readOwnData(obj: object | null, key: PropertyKey): unknown {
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
  return (
    <div
      className={options.scopePrefix ? `${options.scopePrefix}root` : undefined}
      data-sprout-hydrated-fade={fadeIn ? "" : undefined}
      onKeyDown={(ev: KeyboardEvent<HTMLDivElement>) => {
        const t = ev.target as Element | null;
        if (ev.key === "Enter" && t?.tagName === "INPUT" && !t.closest("[data-sprout-content] form")) {
          ev.preventDefault();
        }
      }}
      onClick={(ev: MouseEvent<HTMLDivElement>) => {
        const href = (ev.target as Element | null)?.closest?.("a[href]")?.getAttribute("href");
        if (!href?.startsWith("#")) return;
        ev.preventDefault();
        const id = href.slice(1);
        if (id) ev.currentTarget.querySelector(`[id="${id.replace(/["\\]/g, "\\$&")}"]`)?.scrollIntoView?.({ block: "nearest" });
      }}
    >
      {renderStaticTree(rootNodes, options)}
    </div>
  );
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
  allowedImageOrigins,
  sourceName,
  sourceIcon,
  pendingStates = EMPTY_SET,
  pendingNodeIds = EMPTY_SET,
  stagePendingNodeIds = EMPTY_SET,
  conflictNodeIds,
  conflictDescribedBy,
  lockedStates,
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
  const scopePrefix = `sp_${useId().replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "") || "0"}_`;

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
    const out = new Set<string>();
    try {
      if (!Array.isArray(rawLocked)) return EMPTY_SET;
      for (let i = 0, lim = Math.min(rawLocked.length, 256); i < lim; i++) {
        const v = readOwnData(rawLocked, i);
        if (typeof v === "string") out.add(v);
      }
    } catch {
      // Ignore hostile proxy traps on untrusted array length/indices.
    }
    return out.size > 0 ? out : EMPTY_SET;
  }, [lockedStates, rawLocked]);

  const ctxValue = useMemo(
    () => ({
      locale,
      readOnly: effectiveReadOnly,
      offlineReadOnly,
      reducedMotion,
      scopeClass: `${scopePrefix}root`,
      sourceName,
      sourceIcon,
      pendingStates,
      pendingNodeIds,
      stagePendingNodeIds,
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
      scopePrefix,
      sourceName,
      sourceIcon,
      pendingStates,
      pendingNodeIds,
      stagePendingNodeIds,
      resolvedLocked,
      linksHeld,
    ],
  );

  // Unknown or malformed catalog version downgrade: NEVER render broken partial UI; fall back cleanly.
  const catalogCmp =
    catalogVersion !== undefined ? compareCatalogVersions(catalogVersion, catalog.version) : "match";
  if (malformedCatalogVersion || catalogCmp !== "match") {
    return (
      <SproutFallbackView
        {...frameProps}
        fallbackText={fallbackText}
        unknownCatalogVersion={!malformedCatalogVersion}
        catalogMismatchKind={catalogCmp === "match" ? undefined : catalogCmp}
        onUpdateApp={malformedCatalogVersion ? undefined : onUpdateApp}
        locale={locale}
        reducedMotion={reducedMotion}
        framed={framed}
      />
    );
  }

  const frameRoot = readOwnData(safeFrame, "root");
  const snapshotRoot = readOwnData(safeSnapshot, "root");
  let rootNodes: readonly ProtocolVNode[] = [];
  try {
    if (safeFrame) {
      if (Array.isArray(frameRoot)) rootNodes = frameRoot as readonly ProtocolVNode[];
    } else if (safeSnapshot && (typeof snapshotRoot === "string" || isPlainRecord(snapshotRoot))) {
      rootNodes = [snapshotRoot as ProtocolVNode];
    }
  } catch {
    rootNodes = [];
  }

  const treeOptions: RenderStaticTreeOptions = {
    catalog,
    dispatch,
    readOnly: effectiveReadOnly,
    linksHeld,
    scopePrefix,
    allowedImageOrigins,
    pendingNodeIds,
    stagePendingNodeIds,
    conflictNodeIds,
    conflictDescribedBy,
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
