/**
 * <Sprout> — Interactive sandboxed React surface component.
 * Compiles JSX (streaming or complete), runs QuickJS mini-React, sanitizes arbitrary
 * HTML/CSS/SVG + host components, renders natively, and hosts timer ticks + link/send gates.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent, ReactNode } from "react";
import { SproutSurface, getEngine, initEngine, isSafeHttpUrl } from "@sprout/core";
import type {
  ChatSendPayload,
  Diagnostic,
  JsonValue,
  ResolveResource,
  ResourcePolicy,
  SurfaceFrame,
} from "@sprout/core";
import { SproutSurfaceContext } from "./context";
import { REDUCED_MOTION_CSS, renderTree } from "./renderTree";
import type { ComponentMap } from "./renderTree";
import { SproutFrame } from "./SproutFrame";
import type { SproutTheme } from "./SproutFrame";

export interface SproutProps {
  /** React/JSX source code authored by an agent or user. */
  source: string;
  /** Set true while tokens are streaming in for tolerant incremental rendering. */
  streaming?: boolean;
  /** Host-registered React components exposed as globals in the sandbox. */
  components?: ComponentMap;
  /** Optional host class allowlist. */
  publicClasses?: Readonly<Record<string, string>>;
  /** Optional resolver for remote http(s) images/media. */
  resolveResource?: ResolveResource;
  resourcePolicy?: ResourcePolicy;
  /** Shared state object owned by the host (synced into `useSharedState`). */
  sharedState?: Record<string, JsonValue>;
  /** Called when user interaction updates `useSharedState`. */
  onSharedStateChange?(state: Record<string, JsonValue>): void;
  /** Called by `host.chat.draft(text)` inside a user event handler. */
  onDraft?(text: string): void;
  /** Called by `host.chat.send({ text?, action?, data? })` after optional confirmation. */
  onSend?(payload: ChatSendPayload): void;
  /**
   * Show an explicit out-of-sandbox confirmation bar before forwarding `host.chat.send`
   * to `onSend` (default true). Set false only in trusted local demos.
   */
  confirmSend?: boolean;
  /** Called when user clicks a link or triggers `host.openLink(url)`. */
  onOpenLink?(url: string): void;
  /** Opt-in bounded read-only text exposed via `useChatContext()` (default null). */
  chatContext?: string | null;
  /** Disable interactions and display read-only view. */
  readOnly?: boolean;
  /** Reduce motion (pauses rAF callbacks, disables CSS transitions/animations & SMIL). */
  reducedMotion?: boolean;
  /** Reactive light/dark theme tokens (CSS custom properties, zero QuickJS reruns). */
  theme?: SproutTheme | "light" | "dark";
  /** Header label inside trusted SproutFrame (pass `null` to hide header). */
  label?: ReactNode;
  /** Footer slot outside the sandbox wall. */
  footer?: ReactNode;
  maxHeight?: string | number;
  className?: string;
  /** Receive diagnostics and compile/runtime errors. */
  onDiagnostics?(diagnostics: readonly Diagnostic[]): void;
  /** Receive sanitized frames (useful for persisting static read-only snapshots). */
  onFrame?(frame: SurfaceFrame): void;
  /** Receive console logs from inside the sandbox. */
  onLog?(level: string, message: string): void;
}

const CONFIRM_BAR_STYLE = {
  display: "flex",
  flexWrap: "wrap" as const,
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  padding: "8px 12px",
  fontSize: 12.5,
  backgroundColor: "var(--sprout-bg-raised, rgba(37, 99, 235, 0.08))",
  borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.25))",
};

const CONFIRM_BTN_STYLE = {
  padding: "4px 10px",
  borderRadius: 6,
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  border: "1px solid var(--sprout-border, rgba(128,128,128,0.35))",
  backgroundColor: "var(--sprout-accent, #2563eb)",
  color: "var(--sprout-accent-fg, #ffffff)",
};

const CANCEL_BTN_STYLE = {
  ...CONFIRM_BTN_STYLE,
  backgroundColor: "transparent",
  color: "var(--sprout-fg, inherit)",
};

export function Sprout({
  source,
  streaming = false,
  components,
  publicClasses,
  resolveResource,
  resourcePolicy,
  sharedState,
  onSharedStateChange,
  onDraft,
  onSend,
  confirmSend = true,
  onOpenLink,
  chatContext = null,
  readOnly = false,
  reducedMotion = false,
  theme,
  label,
  footer,
  maxHeight,
  className,
  onDiagnostics,
  onFrame,
  onLog,
}: SproutProps): ReactNode {
  const [ready, setReady] = useState(() => getEngine() !== null);
  const [frame, setFrame] = useState<SurfaceFrame | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingSend, setPendingSend] = useState<ChatSendPayload | null>(null);
  const surfaceRef = useRef<SproutSurface | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const visibleRef = useRef(true);

  const cbRef = useRef({ onDraft, onSend, onOpenLink, onSharedStateChange, onDiagnostics, onFrame, onLog, confirmSend });
  cbRef.current = { onDraft, onSend, onOpenLink, onSharedStateChange, onDiagnostics, onFrame, onLog, confirmSend };

  const componentNamesKey = useMemo(() => (components ? Object.keys(components).sort().join(",") : ""), [components]);

  useEffect(() => {
    if (ready) return;
    let active = true;
    void initEngine().then(
      () => { if (active) setReady(true); },
      (err: unknown) => { if (active) setErrorMsg(err instanceof Error ? err.message : String(err)); },
    );
    return () => { active = false; };
  }, [ready]);

  // Create surface once engine is ready (recreated only if component list changes).
  useEffect(() => {
    if (!ready) return;
    const names = componentNamesKey ? componentNamesKey.split(",") : [];
    const surface = new SproutSurface({
      components: names,
      publicClasses,
      resolveResource,
      resourcePolicy,
      chatContext,
      sharedState,
      reducedMotion,
      callbacks: {
        onDraft: (text) => cbRef.current.onDraft?.(text),
        onSend: (payload) => {
          if (cbRef.current.confirmSend) setPendingSend(payload);
          else cbRef.current.onSend?.(payload);
        },
        onOpenLink: (url) => cbRef.current.onOpenLink?.(url),
        onSharedStateChange: (state) => cbRef.current.onSharedStateChange?.(state),
        onLog: (level, msg) => cbRef.current.onLog?.(level, msg),
      },
    });
    surfaceRef.current = surface;
    return () => {
      surface.dispose();
      if (surfaceRef.current === surface) surfaceRef.current = null;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- dynamic values sync via dedicated effects below.
  }, [ready, componentNamesKey]);

  // Sync source updates (streaming or complete)
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const res = surface.updateSource(source, { streaming });
    if (res.frame) {
      setFrame(res.frame);
      cbRef.current.onFrame?.(res.frame);
    }
    if (res.error && !streaming) {
      setErrorMsg(res.error.line ? `${res.error.message} (line ${res.error.line})` : res.error.message);
    } else if (!res.error) {
      setErrorMsg(null);
    }
    if (res.diagnostics.length > 0) cbRef.current.onDiagnostics?.(res.diagnostics);
  }, [ready, componentNamesKey, source, streaming]);

  // Sync external sharedState without rebuilding sandbox
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || !sharedState) return;
    const next = surface.setSharedState(sharedState);
    if (next) {
      setFrame(next);
      cbRef.current.onFrame?.(next);
    }
  }, [sharedState]);

  // Sync chatContext without rebuilding sandbox
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const next = surface.setChatContext(chatContext ?? null);
    if (next) {
      setFrame(next);
      cbRef.current.onFrame?.(next);
    }
  }, [chatContext]);

  // Sync reducedMotion without rebuilding sandbox
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const next = surface.setReducedMotion(reducedMotion);
    if (next) {
      setFrame(next);
      cbRef.current.onFrame?.(next);
    }
  }, [reducedMotion]);

  // Pause timers when offscreen or tab hidden
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => {
      visibleRef.current = entries[0]?.isIntersecting !== false;
    });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // Host-owned timer & rAF scheduler
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || readOnly) return;
    let rafId = 0;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const arm = () => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.hidden) return;
      if (!visibleRef.current) return;
      const sched = surface.schedule();
      if (sched.raf) {
        rafId = requestAnimationFrame(() => {
          if (cancelled) return;
          const out = surface.tick(performance.now());
          if (out.frame) {
            setFrame(out.frame);
            cbRef.current.onFrame?.(out.frame);
          }
          arm();
        });
      } else if (sched.nextAt !== null) {
        const delay = Math.max(4, sched.nextAt - performance.now());
        timerId = setTimeout(() => {
          if (cancelled) return;
          const out = surface.tick(performance.now());
          if (out.frame) {
            setFrame(out.frame);
            cbRef.current.onFrame?.(out.frame);
          }
          arm();
        }, delay);
      }
    };

    arm();
    const onVisibility = () => { if (!document.hidden) arm(); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
      if (timerId !== null) clearTimeout(timerId);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [frame, readOnly]);

  const dispatch = useCallback((handlerId: number, args: readonly unknown[]) => {
    const surface = surfaceRef.current;
    if (!surface || readOnly) return false;
    const res = surface.dispatch(handlerId, args);
    if (res.frame) {
      setFrame(res.frame);
      cbRef.current.onFrame?.(res.frame);
    }
    if (res.diagnostics.length > 0) cbRef.current.onDiagnostics?.(res.diagnostics);
    if (res.error) {
      setErrorMsg(res.error.message);
      return false;
    }
    return true;
  }, [readOnly]);

  const handleLinkClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as Element | null)?.closest?.("a[href]");
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (!href || href.startsWith("#")) return;
    event.preventDefault();
    if (!streaming && !readOnly && isSafeHttpUrl(href)) {
      cbRef.current.onOpenLink?.(href);
    }
  }, [streaming, readOnly]);

  const ctxValue = useMemo(
    () => ({
      readOnly: readOnly || streaming,
      linkProps: (href: string, target = "_blank") =>
        readOnly || streaming ? {} : { href, target, rel: "noopener noreferrer" },
    }),
    [readOnly, streaming],
  );

  const scopeClass = surfaceRef.current?.scopeClass;
  const statusNode = errorMsg
    ? `Error: ${errorMsg}`
    : streaming
      ? "Streaming preview…"
      : !ready
        ? "Loading sandbox…"
        : null;

  const confirmBar = pendingSend ? (
    <div data-sprout-confirm="" style={CONFIRM_BAR_STYLE}>
      <span>
        {pendingSend.text
          ? `Send message: "${pendingSend.text.slice(0, 120)}${pendingSend.text.length > 120 ? "…" : ""}"`
          : `Submit action "${pendingSend.action}"`}
      </span>
      <span style={{ display: "inline-flex", gap: 6 }}>
        <button type="button" style={CANCEL_BTN_STYLE} onClick={() => setPendingSend(null)}>
          Cancel
        </button>
        <button
          type="button"
          style={CONFIRM_BTN_STYLE}
          onClick={() => {
            const payload = pendingSend;
            setPendingSend(null);
            cbRef.current.onSend?.(payload);
          }}
        >
          Confirm
        </button>
      </span>
    </div>
  ) : null;

  return (
    <div ref={containerRef}>
      <SproutFrame
        label={label}
        theme={theme}
        maxHeight={maxHeight}
        reducedMotion={reducedMotion}
        className={className}
        status={statusNode}
        footer={
          confirmBar || footer ? (
            <>
              {confirmBar}
              {footer}
            </>
          ) : undefined
        }
      >
        <SproutSurfaceContext.Provider value={ctxValue}>
          {reducedMotion ? <style>{REDUCED_MOTION_CSS}</style> : null}
          <div className={scopeClass} onClick={handleLinkClick}>
            {frame ? renderTree(frame, { components, dispatch, readOnly, linksHeld: streaming, reducedMotion }) : null}
          </div>
        </SproutSurfaceContext.Provider>
      </SproutFrame>
    </div>
  );
}
