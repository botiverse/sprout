/**
 * Zero-QuickJS static renderer (`<SproutStaticView>`) for Path A cached snapshots,
 * historical cards, and read-only previews. Never imports `@sprout/core` or QuickJS.
 */
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent, ReactNode } from "react";
import { inspectStaticFrameInput, isSafeHttpUrl } from "@sprout/protocol/vnode";
import type {
  VNode as ProtocolVNode,
  StaticTreeSnapshot,
} from "@sprout/protocol";
import { SproutViewContext, nextSvgScopePrefix } from "./context";
import { renderStaticTree } from "./renderStaticTree";
import type { RenderStaticTreeOptions } from "./renderStaticTree";
import { SproutFallbackView, compareCatalogVersions } from "./SproutFallbackView";
import { REDUCED_MOTION_CSS, SproutErrorBoundary, SproutFrame } from "./SproutFrame";
import type { SproutTheme } from "./SproutFrame";
import type {
  ConflictFieldMeta,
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
  /** Optional deterministic per-card scope seed (e.g. `messageId`) to prevent multi-root SSR ID/CSS collisions. */
  readonly scopeSeed?: string;
  readonly pendingStates?: ReadonlySet<string>;
  readonly pendingNodeIds?: ReadonlySet<string>;
  readonly stagePendingNodeIds?: ReadonlySet<string>;
  readonly conflictNodeIds?: ReadonlySet<string>;
  readonly conflictDescribedBy?: Readonly<Record<string, string>>;
  readonly conflictFields?: Readonly<Record<string, ConflictFieldMeta>>;
  readonly onConflictDraftChange?: (nodeId: string, nextValue: string) => void;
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
const useIsoLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : () => {};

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
  const rootRef = useRef<HTMLDivElement>(null);
  useIsoLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const stop = (e: Event) => e.preventDefault();
    el.addEventListener("submit", stop, true);
    return () => el.removeEventListener("submit", stop, true);
  }, []);
  const onAnchor = (ev: MouseEvent<HTMLDivElement>) => {
    const href = (ev.target as Element | null)?.closest?.("a[href]")?.getAttribute("href");
    if (!href?.startsWith("#")) return;
    if (ev.type === "auxclick") {
      if (ev.button === 1) ev.preventDefault();
      return;
    }
    ev.preventDefault();
    const id = href.slice(1);
    if (id) ev.currentTarget.querySelector(`[id="${id.replace(/["\\]/g, "\\$&")}"]`)?.scrollIntoView?.({ block: "nearest" });
  };
  return (
    <div
      ref={rootRef}
      data-sprout-root=""
      className={options.scopePrefix ? `${options.scopePrefix}root` : undefined}
      data-sprout-hydrated-fade={fadeIn ? "" : undefined}
      onKeyDown={(ev: KeyboardEvent<HTMLDivElement>) => {
        const t = ev.target as Element | null;
        if (ev.key === "Enter" && t?.tagName === "INPUT" && !t.closest("[data-sprout-root] form")) {
          ev.preventDefault();
        }
      }}
      onClick={onAnchor}
      onAuxClick={onAnchor}
    >
      {renderStaticTree(rootNodes, options)}
    </div>
  );
}

export function SproutStaticView(props: SproutStaticViewProps): ReactNode {
  const {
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
    scopeSeed,
    pendingStates = EMPTY_SET,
    pendingNodeIds = EMPTY_SET,
    stagePendingNodeIds = EMPTY_SET,
    onConflictDraftChange,
    lockedStates,
    fallbackText,
    onUpdateApp,
    locale = "en",
    framed = true,
    fadeIn = false,
    errorResetKey,
    status,
    ...frameProps
  } = props;
  const effectiveReadOnly = (readOnly ?? !dispatch) || offlineReadOnly;
  const reactId = useId();
  const inspected = useMemo(
    () => inspectStaticFrameInput(frame, snapshot, reactId, scopeSeed),
    [frame, snapshot, reactId, scopeSeed],
  );
  const { rootNodes, catalogVersion, malformedCatalogVersion, baseScopePrefix } = inspected;

  const [dedupPrefix, setDedupPrefix] = useState("");
  const scopePrefix = dedupPrefix || baseScopePrefix;
  const resolvedLocked = lockedStates ?? inspected.lockedStates;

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
      onConflictDraftChange,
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
      onConflictDraftChange,
      linksHeld,
    ],
  );

  useIsoLayoutEffect(() => {
    if (!dedupPrefix && document.querySelectorAll(`.${baseScopePrefix}root`).length > 1) {
      setDedupPrefix(nextSvgScopePrefix());
    }
  }, [baseScopePrefix, dedupPrefix]);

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

  const resetKey = errorResetKey ?? frame ?? snapshot;
  const body = (
    <SproutViewContext.Provider value={ctxValue}>
      <StaticTreeBody
        rootNodes={rootNodes}
        options={{ ...props, readOnly: effectiveReadOnly, linksHeld, scopePrefix }}
        fadeIn={fadeIn}
      />
    </SproutViewContext.Provider>
  );

  if (!framed) {
    const inner = (
      <SproutErrorBoundary fallbackText={fallbackText} locale={locale} resetKey={resetKey}>
        {body}
      </SproutErrorBoundary>
    );
    return reducedMotion ? (
      <div data-sprout-reduced-motion="">
        <style>{REDUCED_MOTION_CSS}</style>
        {inner}
      </div>
    ) : (
      inner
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
