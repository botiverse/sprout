/**
 * Trusted host frame & reactive CSS theme variables.
 * Theme changes resolve purely via CSS custom properties — zero QuickJS reruns.
 */
import type { CSSProperties, ReactNode } from "react";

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

export const LIGHT_THEME: Required<SproutTheme> = {
  mode: "light",
  fg: "#0f172a",
  fgMuted: "#475569",
  bg: "#ffffff",
  bgRaised: "#f8fafc",
  border: "#e2e8f0",
  accent: "#2563eb",
  accentFg: "#ffffff",
  success: "#047857",
  warning: "#b45309",
  danger: "#dc2626",
  radius: "10px",
};

export const DARK_THEME: Required<SproutTheme> = {
  mode: "dark",
  fg: "#f1f5f9",
  fgMuted: "#94a3b8",
  bg: "#0f172a",
  bgRaised: "#1e293b",
  border: "#334155",
  accent: "#60a5fa",
  accentFg: "#0f172a",
  success: "#34d399",
  warning: "#fbbf24",
  danger: "#f87171",
  radius: "10px",
};

export function sproutThemeStyle(theme?: SproutTheme | "light" | "dark"): CSSProperties {
  const base = theme === "dark" || (typeof theme === "object" && theme?.mode === "dark") ? DARK_THEME : LIGHT_THEME;
  const merged = typeof theme === "object" && theme ? { ...base, ...theme } : base;
  return {
    colorScheme: merged.mode,
    "--sprout-fg": merged.fg,
    "--sprout-fg-muted": merged.fgMuted,
    "--sprout-bg": merged.bg,
    "--sprout-bg-raised": merged.bgRaised,
    "--sprout-border": merged.border,
    "--sprout-accent": merged.accent,
    "--sprout-accent-fg": merged.accentFg,
    "--sprout-success": merged.success,
    "--sprout-warning": merged.warning,
    "--sprout-danger": merged.danger,
    "--sprout-radius": merged.radius,
    color: "var(--sprout-fg)",
    backgroundColor: "var(--sprout-bg)",
  } as CSSProperties;
}

export interface SproutFrameProps {
  label?: ReactNode;
  status?: ReactNode;
  footer?: ReactNode;
  maxHeight?: string | number;
  theme?: SproutTheme | "light" | "dark";
  className?: string;
  style?: CSSProperties;
  reducedMotion?: boolean;
  children?: ReactNode;
}

export const FRAME_WALL: CSSProperties = {
  contain: "content",
  isolation: "isolate",
  overflow: "clip",
  position: "relative",
  minWidth: 0,
};

const FRAME_STYLE: CSSProperties = {
  border: "1px solid var(--sprout-border, rgba(128,128,128,0.3))",
  borderRadius: "var(--sprout-radius, 10px)",
  overflow: "hidden",
  minWidth: 0,
};

/** Ensures browser UA placeholders inherit theme-aware WCAG contrast in both light and dark modes. */
const FRAME_BASE_CSS = "[data-sprout-content] ::placeholder{color:var(--sprout-fg-muted);opacity:1;}";

const HEADER_STYLE: CSSProperties = {
  padding: "6px 12px",
  fontSize: 12,
  color: "var(--sprout-fg-muted, #475569)",
  backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.06))",
  borderBottom: "1px solid var(--sprout-border, rgba(128,128,128,0.25))",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
};

const BODY_STYLE: CSSProperties = { padding: 12, minWidth: 0 };
const STATUS_STYLE: CSSProperties = {
  padding: "6px 12px",
  fontSize: 12,
  color: "var(--sprout-fg-muted, #475569)",
  borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.25))",
  overflowWrap: "anywhere",
};

export function SproutFrame({
  label,
  status,
  footer,
  maxHeight,
  theme,
  className,
  style,
  reducedMotion,
  children,
}: SproutFrameProps): ReactNode {
  const themeVars = theme ? sproutThemeStyle(theme) : undefined;
  return (
    <section
      data-sprout-frame=""
      data-sprout-reduced-motion={reducedMotion ? "" : undefined}
      className={className}
      style={{ ...FRAME_STYLE, ...themeVars, ...style }}
    >
      <style>{FRAME_BASE_CSS}</style>
      {label !== null ? (
        <header data-sprout-frame-label="" style={HEADER_STYLE}>
          {label ?? "Interactive UI"}
        </header>
      ) : null}
      <div style={BODY_STYLE}>
        <div
          data-sprout-content=""
          style={maxHeight === undefined ? FRAME_WALL : { ...FRAME_WALL, maxHeight, overflowY: "auto" }}
        >
          {children}
        </div>
      </div>
      {status ? (
        <div data-sprout-frame-status="" style={STATUS_STYLE}>
          {status}
        </div>
      ) : null}
      {footer ? <div data-sprout-frame-footer="">{footer}</div> : null}
    </section>
  );
}
