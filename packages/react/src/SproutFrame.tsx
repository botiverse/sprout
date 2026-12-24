/**
 * Trusted host frame & reactive CSS theme variables.
 * - Declares `container-type: inline-size` (`sprout-card`) so card layouts respond to card width, not viewport.
 * - Theme changes resolve purely via CSS custom properties — zero QuickJS reruns.
 */
import { Component } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { HostStageHeaderBadge, SproutLocale } from "./staticTypes.js";

export interface SproutTheme {
  mode?: "light" | "dark";
  fg?: string;
  fgMuted?: string;
  bg?: string;
  bgRaised?: string;
  border?: string;
  accent?: string;
  /** High-contrast text color placed on top of `--sprout-accent` fills (WCAG AA >= 4.5:1 in both themes). */
  accentFg?: string;
  success?: string;
  warning?: string;
  danger?: string;
  radius?: string;
}

const THEME_KEYS = "mode fg fgMuted bg bgRaised border accent accentFg success warning danger radius".split(" ");
const mkTheme = (vals: string): Required<SproutTheme> =>
  Object.fromEntries(vals.split(" ").map((v, i) => [THEME_KEYS[i]!, v])) as Required<SproutTheme>;

export const LIGHT_THEME = mkTheme("light #0f172a #475569 #ffffff #f8fafc #e2e8f0 #2563eb #ffffff #047857 #b45309 #dc2626 10px");
export const DARK_THEME = mkTheme("dark #f1f5f9 #94a3b8 #0f172a #1e293b #334155 #60a5fa #0f172a #34d399 #fbbf24 #f87171 10px");

export function sproutThemeStyle(theme?: SproutTheme | "light" | "dark"): CSSProperties {
  const dark = theme === "dark" || (typeof theme === "object" && theme?.mode === "dark");
  const base = dark ? DARK_THEME : LIGHT_THEME;
  const m = typeof theme === "object" && theme ? { ...base, ...theme } : base;
  const out: Record<string, string> = {
    colorScheme: m.mode,
    color: "var(--sprout-fg)",
    backgroundColor: "var(--sprout-bg)",
  };
  for (const [k, v] of Object.entries(m)) {
    if (k !== "mode") out[`--sprout-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`] = v;
  }
  return out as CSSProperties;
}

export interface SproutErrorBoundaryProps {
  readonly fallbackText?: string;
  readonly locale?: SproutLocale;
  readonly resetKey?: unknown;
  readonly children?: ReactNode;
}

interface SproutErrorBoundaryState {
  readonly crashed: boolean;
  readonly prevKey: unknown;
}

/**
 * Isolates card rendering errors strictly inside the card frame so a malformed or throwing
 * card component can NEVER unmount sibling host UI or leak raw error text.
 */
export class SproutErrorBoundary extends Component<
  SproutErrorBoundaryProps,
  SproutErrorBoundaryState
> {
  state: SproutErrorBoundaryState = { crashed: false, prevKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<SproutErrorBoundaryState> {
    return { crashed: true };
  }

  static getDerivedStateFromProps(
    props: SproutErrorBoundaryProps,
    state: SproutErrorBoundaryState,
  ): SproutErrorBoundaryState | null {
    if (props.resetKey !== state.prevKey) {
      return { crashed: false, prevKey: props.resetKey };
    }
    return null;
  }

  render(): ReactNode {
    if (this.state.crashed) {
      const text =
        this.props.fallbackText ||
        (this.props.locale === "zh"
          ? "这张互动卡片暂时无法显示。"
          : "This interactive card can't be displayed right now.");
      return (
        <div data-sprout-fallback="" data-sprout-error-fallback="">
          <p>{text}</p>
        </div>
      );
    }
    return this.props.children;
  }
}

export interface SproutFrameProps {
  label?: ReactNode;
  /** Trusted host-drawn stage status badge in header (neutral by default; success only for successStages). */
  stageBadge?: HostStageHeaderBadge | null;
  status?: ReactNode;
  footer?: ReactNode;
  /** Unforgeable host transparency declaration row rendered outside the sandbox wall. */
  transparency?: ReactNode;
  fallbackText?: string;
  locale?: SproutLocale;
  /** Resets the card error boundary whenever the underlying card/frame identity changes. */
  errorResetKey?: unknown;
  maxHeight?: string | number;
  theme?: SproutTheme | "light" | "dark";
  /**
   * Render the card chrome (border, label header, padded body, styled status/footer rows; default
   * `true`). When `false`, renders only a themed `[data-sprout-unframed]` box holding the contained
   * `[data-sprout-content]` wall, followed by any `status` / `footer` / `transparency` nodes as
   * unstyled siblings, so hosts can draw their own card chrome.
   */
  framed?: boolean;
  className?: string;
  style?: CSSProperties;
  reducedMotion?: boolean;
  children?: ReactNode;
}

export const FRAME_WALL: CSSProperties = {
  contain: "layout style paint",
  containerType: "inline-size",
  containerName: "sprout-card",
  isolation: "isolate",
  overflow: "clip",
  overflowClipMargin: "6px",
  position: "relative",
  minWidth: 0,
};

// Declare only `sprout-host` in the `<head>`-hoisted stylesheet so `sprout-guest` is first
// registered when a card's scoped `<style>` mounts in the body (AFTER host stylesheets such
// as Tailwind v4 `@layer base`, preventing host CSS resets from overriding `@layer sprout-guest`).
const FRAME_BASE_CSS =
  `@layer sprout-host{` +
  `:where([data-sprout-content] *),:where([data-sprout-content] *)::before,:where([data-sprout-content] *)::after{box-sizing:border-box}` +
  `:where([data-sprout-root]){min-width:0;max-width:100%}` +
  `:where([data-sprout-content] img,[data-sprout-content] video,[data-sprout-content] canvas){max-width:100%}` +
  `:where([data-sprout-content] svg[viewBox]:not([data-sprout-mermaid] svg)){max-width:100%;height:auto}` +
  `:where([data-sprout-content] pre){max-width:100%;overflow-x:auto}` +
  `:where([data-sprout-content] table){max-width:100%}` +
  `:where([data-sprout-content] button,[data-sprout-content] [role="button"],[data-sprout-content] [role="tab"],[data-sprout-content] a,[data-sprout-content] label,[data-sprout-content] summary){touch-action:manipulation}` +
  `}` +
  `[data-sprout-frame]{--_b:var(--sprout-border,rgba(128,128,128,.28));--_m:var(--sprout-fg-muted,#475569);--_r:var(--sprout-bg-raised,rgba(128,128,128,.06));border:1px solid var(--_b);border-radius:var(--sprout-radius,10px);overflow:hidden;min-width:0}` +
  `[data-sprout-frame-label],[data-sprout-frame-status],[data-sprout-slow-fallback]{padding:6px 12px;font-size:12px;color:var(--_m);overflow-wrap:anywhere}` +
  `[data-sprout-frame-label],[data-sprout-slow-fallback]{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}` +
  `[data-sprout-frame-label]{background:var(--_r);border-bottom:1px solid var(--_b)}` +
  `[data-sprout-frame-status],[data-sprout-frame-footer],[data-sprout-transparency],[data-sprout-slow-fallback]{background:var(--_r);border-top:1px solid var(--_b);overflow-wrap:anywhere}` +
  `[data-sprout-frame-footer]>*+*{border-top:1px solid var(--_b)}[data-sprout-frame-footer]>[data-sprout-stage-confirm]+*{border-top:0}` +
  `[data-sprout-stage-badge]{display:inline-block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:600;background:var(--sprout-bg,#fff);color:var(--_m);border:1px solid var(--_b)}` +
  `[data-sprout-stage-badge][data-tone="success"]{color:var(--sprout-success,#047857);border-color:currentColor}` +
  `[data-sprout-body]{padding:12px;min-width:0}` +
  `[data-sprout-slow-fallback] button{padding:4px 10px;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer;border:1px solid var(--_b);background:none;color:inherit}` +
  `[data-sprout-fallback] p{margin:0;font-size:13.5px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}` +
  `[data-sprout-skeleton]{display:grid;gap:8px}[data-sprout-skeleton]>div{height:12px;border-radius:6px;background:var(--_b)}` +
  `[data-sprout-content] ::placeholder{color:var(--_m);opacity:1}` +
  `[data-sprout-pending]{opacity:.65}[data-sprout-conflict-field]{outline:2px solid var(--_m);outline-offset:-1px}` +
  `@container sprout-card (max-width:460px){[data-sprout-root]{overflow-x:auto;overscroll-behavior-x:contain}[data-sprout-content] svg[viewBox]:not([data-sprout-mermaid] svg){min-width:0!important}}` +
  `@container sprout-card (max-width:320px){[data-sprout-row-stack="xs"]{flex-direction:column!important;align-items:stretch!important}}` +
  `@container sprout-card (max-width:400px){[data-sprout-row-stack="sm"]{flex-direction:column!important;align-items:stretch!important}}` +
  `@container sprout-card (max-width:480px){[data-sprout-row-stack="md"]{flex-direction:column!important;align-items:stretch!important}}` +
  `@keyframes sprout-fade-in{from{opacity:0}to{opacity:1}}` +
  `[data-sprout-hydrated-fade]{animation:sprout-fade-in 160ms ease-out}` +
  `@media (prefers-reduced-motion:reduce){[data-sprout-hydrated-fade]{animation:none}}`;

export const REDUCED_MOTION_CSS =
  `@layer sprout-host{` +
  `[data-sprout-reduced-motion],[data-sprout-reduced-motion] *,[data-sprout-reduced-motion] *::before,[data-sprout-reduced-motion] *::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}}`;

const HOST_STYLE_PREC = "sprout";

export function SproutFrame(p: SproutFrameProps): ReactNode {
  const { label, stageBadge, reducedMotion, theme, style, maxHeight } = p;
  const boxStyle = theme || style ? { ...(theme ? sproutThemeStyle(theme) : undefined), ...style } : undefined;
  const sheets = (
    <>
      <style href="sp-frame" precedence={HOST_STYLE_PREC}>{FRAME_BASE_CSS}</style>
      {reducedMotion ? <style href="sp-rm" precedence={HOST_STYLE_PREC}>{REDUCED_MOTION_CSS}</style> : null}
    </>
  );
  const content = p.children ? (
    <div
      data-sprout-content=""
      style={maxHeight === undefined ? FRAME_WALL : { ...FRAME_WALL, maxHeight, overflow: "auto" }}
    >
      <SproutErrorBoundary fallbackText={p.fallbackText} locale={p.locale} resetKey={p.errorResetKey}>
        {p.children}
      </SproutErrorBoundary>
    </div>
  ) : null;
  if (p.framed === false) {
    // Content box only: same theme variables, base CSS, and containment wall; no border/label/padding.
    return (
      <div
        data-sprout-unframed=""
        data-sprout-reduced-motion={reducedMotion ? "" : undefined}
        className={p.className}
        style={boxStyle}
      >
        {sheets}
        {content}
        {p.status}
        {p.footer}
        {p.transparency}
      </div>
    );
  }
  return (
    <section
      data-sprout-frame=""
      data-sprout-reduced-motion={reducedMotion ? "" : undefined}
      className={p.className}
      style={boxStyle}
    >
      {sheets}
      {label !== null || stageBadge ? (
        <header data-sprout-frame-label="">
          <span>{label !== null ? (label ?? "Interactive UI") : null}</span>
          {stageBadge ? (
            <span data-sprout-stage-badge="" data-tone={stageBadge.tone}>
              {stageBadge.label}
            </span>
          ) : null}
        </header>
      ) : null}
      {content ? <div data-sprout-body="">{content}</div> : null}
      {p.status ? <div data-sprout-frame-status="">{p.status}</div> : null}
      {p.footer ? <div data-sprout-frame-footer="">{p.footer}</div> : null}
      {p.transparency ? <div data-sprout-transparency="">{p.transparency}</div> : null}
    </section>
  );
}
