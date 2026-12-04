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
import { SproutFallbackView } from "./SproutFallbackView";
import { SproutFrame } from "./SproutFrame";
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
  readonly pendingStates?: ReadonlySet<string>;
  readonly pendingNodeIds?: ReadonlySet<string>;
  readonly stagePendingNodeIds?: ReadonlySet<string>;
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
  readonly className?: string;
  readonly style?: CSSProperties;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

export function SproutStaticView({
  snapshot,
  frame,
  catalog,
  dispatch,
  readOnly,
  offlineReadOnly = false,
  linksHeld = false,
  reducedMotion = false,
  pendingStates,
  pendingNodeIds,
  stagePendingNodeIds,
  lockedStates,
  fallbackText,
  onUpdateApp,
  locale = "en",
  framed = true,
  fadeIn = false,
  status,
  ...frameProps
}: SproutStaticViewProps): ReactNode {
  const effectiveReadOnly = (readOnly ?? !dispatch) || offlineReadOnly;
  const catalogVersion = frame?.catalogVersion ?? snapshot?.catalogVersion;

  const frameLockedStates = frame?.lockedStates;
  const resolvedLocked = useMemo(
    () => lockedStates ?? (frameLockedStates ? new Set(frameLockedStates) : EMPTY_SET),
    [lockedStates, frameLockedStates],
  );
  const resolvedPendingStates = pendingStates ?? EMPTY_SET;
  const resolvedPendingNodes = pendingNodeIds ?? EMPTY_SET;
  const resolvedStagePendingNodes = stagePendingNodeIds ?? EMPTY_SET;

  const ctxValue = useMemo(
    () => ({
      readOnly: effectiveReadOnly,
      offlineReadOnly,
      reducedMotion,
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
      effectiveReadOnly,
      offlineReadOnly,
      reducedMotion,
      resolvedPendingStates,
      resolvedPendingNodes,
      resolvedStagePendingNodes,
      resolvedLocked,
      linksHeld,
    ],
  );

  // Unknown catalog version downgrade: NEVER render broken partial UI; fall back cleanly.
  if (catalogVersion !== undefined && catalogVersion !== catalog.version) {
    return (
      <SproutFallbackView
        {...frameProps}
        fallbackText={fallbackText}
        unknownCatalogVersion
        requiredCatalogVersion={catalogVersion}
        onUpdateApp={onUpdateApp}
        locale={locale}
        reducedMotion={reducedMotion}
        framed={framed}
      />
    );
  }

  const rootNodes: readonly ProtocolVNode[] = frame
    ? frame.root
    : snapshot?.root
      ? [snapshot.root]
      : [];

  const elements = renderStaticTree(rootNodes, {
    catalog,
    dispatch,
    readOnly: effectiveReadOnly,
    linksHeld,
    pendingNodeIds: resolvedPendingNodes,
    stagePendingNodeIds: resolvedStagePendingNodes,
  });

  const body = (
    <SproutViewContext.Provider value={ctxValue}>
      <div data-sprout-hydrated-fade={fadeIn ? "" : undefined}>{elements}</div>
    </SproutViewContext.Provider>
  );

  if (!framed) return body;
  return (
    <SproutFrame {...frameProps} status={status} reducedMotion={reducedMotion}>
      {body}
    </SproutFrame>
  );
}
