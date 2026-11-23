/**
 * Pure validated-tree React renderer (`@genui/renderer-react/tree`) with ZERO QuickJS,
 * `@genui/session`, or `@genui/runtime` imports.
 *
 * Used for:
 *  - Tier A 0-JS server-authored `genui.tree/1` cards (`<SproutTree>`)
 *  - Explicit read-only snapshot rendering (`<ReadOnlyTree>`, `renderReadOnlyTree`, `renderReadOnlyNode`)
 */
import { useCallback, useId, useMemo } from "react";
import type { CSSProperties, ReactNode, SyntheticEvent } from "react";
import { PRIMITIVES_VERSION } from "@genui/protocol";
import type { Catalog, PrimitivesVersion, Profile, VNode } from "@genui/protocol";
import { isSafeUrl } from "@genui/validator";
import { SurfaceContext } from "./context";
import type { SproutLinkProps, SproutSurfaceContext } from "./context";
import { REDUCED_MOTION_CSS, renderNode, renderTree } from "./renderTree";
import type { Dispatch, NoticeInfo, RenderContext, RendererMap } from "./renderTree";

export type ReadOnlyRenderContext = Omit<RenderContext, "dispatch" | "linksHeld" | "readOnly" | "holdLink" | "onUndrawable" | "cache"> & {
  onUndrawable?: (info: NoticeInfo) => void;
  cache?: WeakMap<object, ReactNode>;
};

const NOOP_DISPATCH: Dispatch = () => false;
const NOOP_UNDRAWABLE = (): void => {};
const NOOP_REF = (): void => {};
const NOOP_OPEN_LINK = (): void => {};

function heldLinkProps(href: string | undefined): SproutLinkProps {
  return { ...(href !== undefined ? { "data-sprout-link-held": "" as const } : {}), ref: NOOP_REF };
}

function readOnlySurfaceContext(profile: Profile): SproutSurfaceContext {
  return {
    surfaceId: "readonly",
    profile,
    idPrefix: "st-ro-",
    readOnly: true,
    openLink: NOOP_OPEN_LINK,
    linksHeld: true,
    linkProps: heldLinkProps,
  };
}

function toReadOnlyContext(context: ReadOnlyRenderContext): RenderContext {
  return {
    ...context,
    dispatch: NOOP_DISPATCH,
    linksHeld: true,
    readOnly: true,
    onUndrawable: context.onUndrawable ?? NOOP_UNDRAWABLE,
    cache: context.cache ?? new WeakMap(),
  };
}

/** Explicit read-only node render: provides read-only SurfaceContext and strips events, links, interactive controls, and remote fetches. */
export function renderReadOnlyNode(node: VNode, context: ReadOnlyRenderContext): ReactNode {
  return (
    <SurfaceContext.Provider value={readOnlySurfaceContext(context.profile)}>
      {renderNode(node, toReadOnlyContext(context))}
    </SurfaceContext.Provider>
  );
}

/** Explicit read-only tree render: provides read-only SurfaceContext and strips events, links, interactive controls, and remote fetches. */
export function renderReadOnlyTree(tree: readonly VNode[], context: ReadOnlyRenderContext): ReactNode {
  return (
    <SurfaceContext.Provider value={readOnlySurfaceContext(context.profile)}>
      {renderTree(tree, toReadOnlyContext(context))}
    </SurfaceContext.Provider>
  );
}

export interface SproutTreeProps {
  /** Validated `VNode[]` tree to draw (e.g. server-authored `genui.tree/1` payload). */
  tree: readonly VNode[];
  /** Catalog component implementations (e.g. `RAFT_UI_RENDERERS`). */
  components: RendererMap;
  /** Default `"portable/1"`. */
  profile?: Profile;
  /** `"portable/1"` primitives version (default `"portable-primitives/1"`). */
  primitivesVersion?: PrimitivesVersion;
  /** Optional catalog metadata used to map event argument shapes. */
  catalog?: Catalog;
  /** Logical identifier exposed on `SurfaceContext` and `data-sprout-tree-surface`. */
  surfaceId?: string;
  /** Optional deterministic id prefix; falls back to React `useId()`. */
  idPrefix?: string;
  /** Dispatches host-handled events from tree nodes (ignored when `readOnly` is true). */
  dispatch?: Dispatch;
  /** Host link gate (ignored when `readOnly` or `linksHeld` is true). */
  openLink?: (url: string) => void;
  /** Hold all links (no `href` / `target` in DOM). Always true when `readOnly` is true. */
  linksHeld?: boolean;
  /** Explicit read-only contract: disables all controls, drops all handlers, strips links & external media. */
  readOnly?: boolean;
  /** Enforce host reduced-motion layer (`REDUCED_MOTION_CSS`) and skip SVG SMIL nodes. */
  reducedMotion?: boolean;
  /** Custom fallback renderer for `$notice` / undrawable nodes. */
  renderNotice?: (info: NoticeInfo) => ReactNode;
  /** Called when a node has no implementation in `components` or is invalid for `profile`. */
  onUndrawable?: (info: NoticeInfo) => void;
  className?: string;
  style?: CSSProperties;
}

function closestAnchor(target: EventTarget | null, root: Element): Element | null {
  let node: Node | null = target instanceof Node ? target : null;
  while (node && node !== root) {
    if (node instanceof Element) {
      const tag = node.tagName.toLowerCase();
      if (tag === "a" || tag === "area") return node;
    }
    node = node.parentNode;
  }
  return null;
}

/**
 * Pure React tree renderer without QuickJS or `@genui/session`.
 * Supplies `SurfaceContext`, enforces link gating and form-submit blocking, and renders
 * validated `VNode[]` trees directly.
 */
export function SproutTree({
  tree,
  components,
  profile = "portable/1",
  primitivesVersion = PRIMITIVES_VERSION,
  catalog,
  surfaceId = "tree",
  idPrefix: explicitIdPrefix,
  dispatch = NOOP_DISPATCH,
  openLink,
  linksHeld: linksHeldProp = false,
  readOnly = false,
  reducedMotion = false,
  renderNotice,
  onUndrawable = NOOP_UNDRAWABLE,
  className,
  style,
}: SproutTreeProps): ReactNode {
  const autoId = useId();
  const idPrefix = explicitIdPrefix ?? `st-${autoId.replace(/[^a-zA-Z0-9_-]/g, "")}-`;
  const linksHeld = readOnly || linksHeldProp;

  const linkProps = useCallback(
    (href: string | undefined, target?: string): SproutLinkProps => {
      if (linksHeld) {
        return { ...(href !== undefined ? { "data-sprout-link-held": "" as const } : {}), ref: NOOP_REF };
      }
      if (!href || !isSafeUrl(href)) {
        return { ref: NOOP_REF };
      }
      return { href, target: target ?? "_blank", rel: "noopener noreferrer", ref: NOOP_REF };
    },
    [linksHeld],
  );

  const safeOpenLink = useCallback(
    (url: string) => {
      if (linksHeld || !openLink || !isSafeUrl(url)) return;
      openLink(url);
    },
    [linksHeld, openLink],
  );

  const surfaceContext = useMemo<SproutSurfaceContext>(
    () => ({ surfaceId, profile, idPrefix, readOnly, openLink: safeOpenLink, linksHeld, linkProps }),
    [surfaceId, profile, idPrefix, readOnly, safeOpenLink, linksHeld, linkProps],
  );

  const renderContext = useMemo<RenderContext>(
    () => ({
      components,
      profile,
      primitivesVersion,
      catalog,
      linksHeld,
      readOnly,
      dispatch: readOnly ? NOOP_DISPATCH : dispatch,
      onUndrawable,
      reducedMotion,
      cache: new WeakMap(),
      ...(renderNotice ? { renderNotice } : {}),
    }),
    [components, profile, primitivesVersion, catalog, linksHeld, readOnly, dispatch, onUndrawable, reducedMotion, renderNotice],
  );

  const elements = useMemo(() => renderTree(tree, renderContext), [tree, renderContext]);

  const interceptLink = useCallback(
    (event: SyntheticEvent<HTMLDivElement>) => {
      if (readOnly) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const anchor = closestAnchor(event.target, event.currentTarget);
      if (!anchor) return;
      event.preventDefault();
      if (linksHeld) {
        event.stopPropagation();
        return;
      }
      const href = anchor.getAttribute("href");
      if (href && isSafeUrl(href)) openLink?.(href);
    },
    [readOnly, linksHeld, openLink],
  );

  const interceptSubmit = useCallback((event: SyntheticEvent) => {
    event.preventDefault();
    if (readOnly) event.stopPropagation();
  }, [readOnly]);

  const interceptReadOnlyKey = useCallback(
    (event: SyntheticEvent) => {
      if (!readOnly) return;
      event.preventDefault();
      event.stopPropagation();
    },
    [readOnly],
  );

  return (
    <>
      {reducedMotion ? <style data-sprout-host-style="">{REDUCED_MOTION_CSS}</style> : null}
      <div
        className={className}
        data-sprout-tree=""
        data-sprout-tree-surface={surfaceId}
        data-sprout-profile={profile}
        data-sprout-readonly={readOnly ? "" : undefined}
        data-sprout-reduced-motion={reducedMotion ? "" : undefined}
        inert={readOnly ? true : undefined}
        aria-disabled={readOnly ? true : undefined}
        style={{ minWidth: 0, containerType: "inline-size", ...style }}
        onClickCapture={interceptLink}
        onAuxClickCapture={interceptLink}
        onSubmitCapture={interceptSubmit}
        onKeyDownCapture={readOnly ? interceptReadOnlyKey : undefined}
      >
        <SurfaceContext.Provider value={surfaceContext}>{elements}</SurfaceContext.Provider>
      </div>
    </>
  );
}

export type ReadOnlyTreeProps = Omit<SproutTreeProps, "readOnly" | "linksHeld" | "dispatch" | "openLink">;

/**
 * Explicit read-only entry point for frozen/archived/cross-server snapshots.
 * Always forces `readOnly={true}` and `linksHeld={true}`, strips all event handlers and
 * navigable link targets, disables interactive controls, and blocks external resource fetches.
 */
export function ReadOnlyTree(props: ReadOnlyTreeProps): ReactNode {
  return <SproutTree {...props} readOnly linksHeld />;
}
