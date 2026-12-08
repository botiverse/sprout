/**
 * Zero-QuickJS static renderer (`<SproutStaticView>`) for Path A cached snapshots,
 * historical cards, and read-only previews. Never imports `@sprout/core` or QuickJS.
 */
import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { inspectStaticFrameInput, isSafeHttpUrl } from "@sprout/protocol/vnode";
import type {
  VNode as ProtocolVNode,
  StaticTreeSnapshot,
} from "@sprout/protocol";
import {
  SproutViewContext,
  enqueueSlowVerify,
  isEngineBooting,
  isSlowKeyPaused,
  nextSvgScopePrefix,
  setSlowKeyPaused,
} from "./context";
import { renderStaticTree } from "./renderStaticTree";
import type { RenderStaticTreeOptions } from "./renderStaticTree";
import { isIme } from "./textInput";
import { SproutFallbackView, compareCatalogVersions } from "./SproutFallbackView";
import { REDUCED_MOTION_CSS, SproutErrorBoundary, SproutFrame, sproutThemeStyle } from "./SproutFrame";
import type { SproutTheme } from "./SproutFrame";
import type {
  ConflictFieldMeta,
  HostStageHeaderBadge,
  SproutCatalog,
  SproutLocale,
  V2EventDispatcher,
} from "./staticTypes";

export interface SlowCardEvent {
  readonly durationMs: number;
  readonly phase: "render" | "paint";
}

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
  readonly activatingNodeIds?: ReadonlySet<string>;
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
  /** Render built-in card border/header/status/footer chrome (default `true`). When `false`, out-of-box host notices (`[data-sprout-notice]`) render as unstyled sibling `<div>`s after `[data-sprout-root]` so custom-framed hosts should style them as host rows outside the card content box. */
  readonly framed?: boolean;
  readonly fadeIn?: boolean;
  readonly errorResetKey?: unknown;
  /** Host slow-card threshold in ms (default `1500`; `<= 0` disables). Trips fallback only after isolated per-card verification confirms render or visible paint exceeds it. */
  readonly slowCardMs?: number;
  /** Optional controlled slow-card pause override (when omitted, pauses persist in-memory per session keyed by `slowResetKey`). */
  readonly slowPaused?: boolean;
  /** Resets a tripped slow-card pause when card identity/source changes (defaults to `scopeSeed ?? frame ?? snapshot`). */
  readonly slowResetKey?: unknown;
  /** Invoked when the host slow-card circuit breaker pauses rendering. */
  readonly onSlowCard?: (info: SlowCardEvent) => void;
  /** Invoked when the user clicks Retry on a paused slow card. */
  readonly onSlowResume?: () => void;
  readonly className?: string;
  readonly style?: CSSProperties;
}

const EMPTY_SET: ReadonlySet<string> = new Set();
const NOOP = () => {};
const useIsoLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : NOOP;
const SUB = () => NOOP;
const T = () => true;
const F = () => false;
const DEFAULT_SLOW_CARD_MS = 1_500;
const isVis = (d: Document): boolean => d.visibilityState === "visible";
const isRealSlow = (dt: number, lim: number): boolean =>
  lim > 0 && !isEngineBooting() && dt >= lim && dt <= Math.max(10_000, lim * 6);

function waitVisiblePaint(doc: Document, onDone: () => void, onAbort?: () => void): () => void {
  let alive = true;
  let raf = 0;
  let tid: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    alive = false;
    doc.removeEventListener("visibilitychange", onVis);
    if (raf) globalThis.cancelAnimationFrame?.(raf);
    if (tid !== undefined) clearTimeout(tid);
  };
  const onVis = () => {
    if (alive && !isVis(doc)) {
      clear();
      onAbort?.();
    }
  };
  doc.addEventListener("visibilitychange", onVis);
  const run = () => {
    if (!alive) return;
    clear();
    if (isVis(doc)) onDone();
    else onAbort?.();
  };
  const rAF = globalThis.requestAnimationFrame;
  if (rAF) raf = rAF(() => { raf = 0; if (alive) tid = setTimeout(run, 0); });
  else tid = setTimeout(run, 0);
  return () => {
    if (alive) {
      clear();
      onAbort?.();
    }
  };
}

interface ActiveSlowProbe {
  readonly host: HTMLDivElement;
  readonly container: Element | ShadowRoot;
  readonly close: (clearState: boolean) => void;
}

/** Mounted INSIDE `<SproutErrorBoundary>` so any walker/renderer error stays strictly isolated from host siblings. */
function StaticTreeBody({
  rootNodes,
  options,
  fadeIn,
  slowCardMs,
  rootRef,
  onSuspect,
}: {
  readonly rootNodes: readonly ProtocolVNode[];
  readonly options: RenderStaticTreeOptions;
  readonly fadeIn: boolean;
  readonly slowCardMs: number;
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly onSuspect: () => void;
}): ReactNode {
  const suspectRef = useRef(onSuspect);
  suspectRef.current = onSuspect;
  const perf = typeof performance !== "undefined" ? performance : undefined;
  const startRef = useRef(0);
  const rendered = useMemo(() => {
    startRef.current = slowCardMs > 0 && perf ? perf.now() : 0;
    return renderStaticTree(rootNodes, options);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Memoize strictly on tree/render inputs, skipping frame chrome props.
  }, [
    rootNodes,
    options.catalog,
    options.dispatch,
    options.readOnly,
    options.linksHeld,
    options.scopePrefix,
    options.dropAuthorStyle,
    options.allowedImageOrigins,
    options.pendingNodeIds,
    options.stagePendingNodeIds,
    options.activatingNodeIds,
    options.conflictNodeIds,
    options.conflictDescribedBy,
    options.conflictFields,
  ]);
  const t0 = startRef.current;

  useIsoLayoutEffect(() => {
    const el = rootRef.current;
    const stop = (e: Event) => e.preventDefault();
    el?.addEventListener("submit", stop, true);
    let alive = true;
    let stopInitial: (() => void) | null = null;
    const doc = document;
    if (slowCardMs > 0 && perf && isVis(doc) && !isEngineBooting()) {
      const start = t0 || perf.now();
      const dt0 = perf.now() - start;
      if (isRealSlow(dt0, slowCardMs)) {
        suspectRef.current();
      } else if (dt0 < slowCardMs) {
        stopInitial = waitVisiblePaint(doc, () => {
          if (alive && isRealSlow(perf.now() - start, slowCardMs)) suspectRef.current();
        });
      }
    }
    return () => {
      el?.removeEventListener("submit", stop, true);
      alive = false;
      stopInitial?.();
    };
  }, [rootNodes, slowCardMs]);

  const onAnchor = (ev: MouseEvent<HTMLDivElement>) => {
    const href = (ev.target as Element | null)?.closest?.("a[href]")?.getAttribute("href");
    if (!href?.startsWith("#")) return;
    if (ev.type === "auxclick") {
      if (ev.button === 1) ev.preventDefault();
      return;
    }
    ev.preventDefault();
    const targetId = href.length > 1 ? href.slice(1) : "";
    const t = targetId ? document.getElementById(targetId) : null;
    if (
      t &&
      (ev.currentTarget.contains(t) ||
        (options.scopePrefix && targetId.startsWith(options.scopePrefix)))
    ) {
      t.scrollIntoView?.({ block: "nearest" });
    }
  };
  return (
    <div
      ref={rootRef}
      data-sprout-root=""
      className={options.scopePrefix ? `${options.scopePrefix}root` : undefined}
      data-sprout-hydrated-fade={fadeIn ? "" : undefined}
      onKeyDown={(ev: KeyboardEvent<HTMLDivElement>) => {
        const t = ev.target as Element | null;
        if (
          ev.key === "Enter" &&
          !isIme(ev) &&
          t?.tagName === "INPUT" &&
          !t.closest("[data-sprout-root] form")
        ) {
          ev.preventDefault();
        }
      }}
      onClick={onAnchor}
      onAuxClick={onAnchor}
    >
      {rendered}
    </div>
  );
}

/**
 * Isolated Stage-2 single-card verifier rendered as a sibling of `<StaticTreeBody>` so verifying
 * a suspect card NEVER re-renders, unmounts, or flashes the live card DOM or disrupts focus/IME.
 * Renders the card once into an invisible (`opacity:.001;contain:strict`) closed ShadowRoot via
 * `createPortal` so both React/JS render cost and browser Style+Layout+Paint cost are attributed
 * strictly to this card alone.
 */
function SlowVerifyProbe({
  rootRef,
  rootNodes,
  options,
  slowCardMs,
  triggerRef,
  onTripSlow,
}: {
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly rootNodes: readonly ProtocolVNode[];
  readonly options: RenderStaticTreeOptions;
  readonly slowCardMs: number;
  readonly triggerRef: RefObject<(() => void) | null>;
  readonly onTripSlow: (durationMs: number, phase: "render" | "paint") => void;
}): ReactNode {
  const [probe, setProbe] = useState<ActiveSlowProbe | null>(null);
  const perf = typeof performance !== "undefined" ? performance : undefined;
  const st = useRef<{
    m: boolean;
    t: number;
    q: (() => void) | null;
    c: ((clear: boolean) => void) | null;
    live: { rootNodes: readonly ProtocolVNode[]; options: RenderStaticTreeOptions; slowCardMs: number; onTripSlow: (d: number, p: "render" | "paint") => void };
  }>({ m: true, t: 0, q: null, c: null, live: { rootNodes, options, slowCardMs, onTripSlow } });
  st.current.live = { rootNodes, options, slowCardMs, onTripSlow };

  const dropPending = (clear: boolean) => {
    st.current.q?.();
    st.current.q = null;
    st.current.c?.(clear);
  };

  triggerRef.current = () => {
    const s = st.current;
    if (!s.m || !perf || !isVis(document) || s.q || s.c) return;
    s.q = enqueueSlowVerify((finish) => {
      s.q = null;
      const hostEl = rootRef.current;
      const parent = hostEl?.parentElement;
      if (!s.m || !hostEl || !parent || !isVis(document)) return finish();
      const r = hostEl.getBoundingClientRect();
      const host = document.createElement("div");
      host.setAttribute("aria-hidden", "true");
      host.style.cssText = `position:fixed;inset:0 auto auto 0;width:${Math.max(1, Math.round(r.width || parent.clientWidth || 300))}px;height:${Math.max(1, Math.round(r.height || 160))}px;opacity:.001;pointer-events:none;contain:strict;z-index:-1`;
      const container: Element | ShadowRoot = host.attachShadow ? host.attachShadow({ mode: "closed" }) : host;
      parent.appendChild(host);
      let closed = false;
      const close = (clearState: boolean) => {
        if (closed) return;
        closed = true;
        s.c = null;
        host.remove();
        if (clearState && s.m) setProbe(null);
        finish();
      };
      s.c = close;
      setProbe({ host, container, close });
    });
  };

  useIsoLayoutEffect(() => {
    st.current.m = true;
    return () => {
      st.current.m = false;
      dropPending(false);
    };
  }, []);

  useIsoLayoutEffect(() => () => dropPending(true), [rootNodes, slowCardMs]);

  useIsoLayoutEffect(() => {
    if (!probe) return;
    const s = st.current;
    const { slowCardMs: lim, onTripSlow: trip } = s.live;
    const dt0 = perf && s.t ? perf.now() - s.t : 0;
    if (isRealSlow(dt0, lim)) {
      probe.close(true);
      trip(Math.round(dt0), "render");
      return;
    }
    let alive = true;
    const stopPaint = waitVisiblePaint(
      document,
      () => {
        const dt = perf && s.t ? perf.now() - s.t : 0;
        probe.close(true);
        if (alive && s.m && isRealSlow(dt, lim)) trip(Math.round(dt), "paint");
      },
      () => alive && probe.close(true),
    );
    return () => {
      alive = false;
      stopPaint();
      probe.close(false);
    };
  }, [probe]);

  if (!probe) return null;
  st.current.t = perf ? perf.now() : 0;
  let tree: ReactNode = null;
  try {
    tree = renderStaticTree(rootNodes, { ...options, readOnly: true, dispatch: undefined });
  } catch {
    tree = null;
  }
  return createPortal(
    <div
      data-sprout-probe=""
      className={options.scopePrefix ? `${options.scopePrefix}root` : undefined}
    >
      {tree}
    </div>,
    probe.container,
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
    locale = "en",
    framed = true,
    fadeIn = false,
  } = props;
  const effectiveReadOnly = (readOnly ?? !dispatch) || offlineReadOnly;
  const isClient = useSyncExternalStore(SUB, T, F);
  const reactId = useId();
  const inspected = useMemo(
    () => inspectStaticFrameInput(frame, snapshot, reactId, props.scopeSeed, catalog),
    [frame, snapshot, reactId, props.scopeSeed, catalog],
  );
  const { rootNodes, catalogVersion, malformedCatalogVersion, hasScopeSeed, baseScopePrefix, hasUnsupportedComponent } = inspected;

  const [clientPrefix] = useState(nextSvgScopePrefix);
  const [dedup, setDedup] = useState(false);
  const scopePrefix = !isClient || (hasScopeSeed && !dedup) ? baseScopePrefix : clientPrefix;
  const dropAuthorStyle = !hasScopeSeed && !isClient;
  const resolvedLocked = props.lockedStates ?? inspected.lockedStates;
  const pStates = props.pendingStates ?? EMPTY_SET;
  const pNodes = props.pendingNodeIds ?? EMPTY_SET;
  const spNodes = props.stagePendingNodeIds ?? EMPTY_SET;

  let snapshotKey: string | undefined;
  try {
    if (snapshot && typeof snapshot.messageId === "string" && snapshot.messageId.length > 0) {
      snapshotKey = `${snapshot.messageId}:${typeof snapshot.sourceHash === "string" ? snapshot.sourceHash : ""}`;
    }
  } catch {
    snapshotKey = undefined;
  }
  const slowResetKey = props.slowResetKey ?? snapshotKey ?? props.scopeSeed ?? frame ?? snapshot;
  const [, bumpSlow] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerVerifyRef = useRef<(() => void) | null>(null);
  const isSlowPaused = props.slowPaused ?? (isClient && isSlowKeyPaused(slowResetKey));
  const slowCardMs = props.slowCardMs ?? DEFAULT_SLOW_CARD_MS;
  const tripSlow = (durationMs: number, phase: "render" | "paint") => {
    setSlowKeyPaused(slowResetKey, true);
    bumpSlow((n) => n + 1);
    props.onSlowCard?.({ durationMs, phase });
  };

  const sc = dropAuthorStyle ? "" : scopePrefix;
  const ctxValue = {
    locale,
    readOnly: effectiveReadOnly,
    offlineReadOnly,
    reducedMotion,
    scopeClass: sc ? `${sc}root` : "",
    scopePrefix: sc,
    themeStyle: props.theme ? sproutThemeStyle(props.theme) : undefined,
    activatingNodeIds: props.activatingNodeIds,
    sourceName: props.sourceName,
    sourceIcon: props.sourceIcon,
    pendingStates: pStates,
    pendingNodeIds: pNodes,
    stagePendingNodeIds: spNodes,
    lockedStates: resolvedLocked,
    onConflictDraftChange: props.onConflictDraftChange,
    linkProps: (href: string, target = "_blank") =>
      effectiveReadOnly || linksHeld || !isSafeHttpUrl(href)
        ? {}
        : { href, target, rel: "noopener noreferrer" },
  };
  const renderOpts: RenderStaticTreeOptions = {
    ...props,
    readOnly: effectiveReadOnly,
    linksHeld,
    scopePrefix,
    dropAuthorStyle,
  };

  useIsoLayoutEffect(() => {
    if (hasScopeSeed && !dedup && document.querySelectorAll(`.${baseScopePrefix}root`).length > 1) {
      setDedup(true);
    }
  }, [hasScopeSeed, baseScopePrefix, dedup]);

  const catalogCmp =
    catalogVersion !== undefined ? compareCatalogVersions(catalogVersion, catalog.version) : "match";
  if (malformedCatalogVersion || catalogCmp !== "match" || isSlowPaused) {
    return (
      <SproutFallbackView
        {...props}
        unknownCatalogVersion={!isSlowPaused && !malformedCatalogVersion}
        catalogMismatchKind={isSlowPaused || catalogCmp === "match" ? undefined : catalogCmp}
        onUpdateApp={isSlowPaused || malformedCatalogVersion ? undefined : props.onUpdateApp}
        slowPaused={isSlowPaused}
        onRetrySlow={
          isSlowPaused
            ? () => {
                setSlowKeyPaused(slowResetKey, false);
                bumpSlow((n) => n + 1);
                props.onSlowResume?.();
              }
            : undefined
        }
        locale={locale}
        reducedMotion={reducedMotion}
        framed={framed}
      />
    );
  }

  const resetKey = props.errorResetKey ?? frame ?? snapshot;
  const unsupportedRow = hasUnsupportedComponent ? (
    <div data-sprout-notice="" data-code="UNSUPPORTED_COMPONENT">
      {locale === "zh" ? "这张卡片有一部分在这里显示不了。" : "Part of this card can't be shown here."}
    </div>
  ) : null;
  const statusNode =
    props.status && unsupportedRow ? (
      <>
        {props.status}
        {unsupportedRow}
      </>
    ) : (
      props.status ?? unsupportedRow
    );
  const body = (
    <SproutViewContext.Provider value={ctxValue}>
      <StaticTreeBody
        rootNodes={rootNodes}
        options={renderOpts}
        fadeIn={fadeIn}
        slowCardMs={slowCardMs}
        rootRef={rootRef}
        onSuspect={() => triggerVerifyRef.current?.()}
      />
      <SlowVerifyProbe
        rootRef={rootRef}
        rootNodes={rootNodes}
        options={renderOpts}
        slowCardMs={slowCardMs}
        triggerRef={triggerVerifyRef}
        onTripSlow={tripSlow}
      />
    </SproutViewContext.Provider>
  );

  if (!framed) {
    const inner = (
      <>
        <SproutErrorBoundary fallbackText={props.fallbackText} locale={locale} resetKey={resetKey}>
          {body}
        </SproutErrorBoundary>
        {unsupportedRow}
      </>
    );
    return reducedMotion ? (
      <div data-sprout-reduced-motion="">
        <style href="sp-rm" precedence="sprout">{REDUCED_MOTION_CSS}</style>
        {inner}
      </div>
    ) : (
      inner
    );
  }
  return (
    <SproutFrame {...props} status={statusNode} reducedMotion={reducedMotion} locale={locale} errorResetKey={resetKey}>
      {body}
    </SproutFrame>
  );
}
