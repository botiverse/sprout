/**
 * Reactive CSS variable theming & CSSOM-only style injection (zero `'unsafe-inline'`).
 *
 * Theme tokens are kept in exact 1:1 parity with `@sprout-build/react`'s `SproutFrame.tsx`
 * (`LIGHT_THEME` / `DARK_THEME`), Android `SproutTheme.kt`, and iOS `SproutTheme.swift`.
 */
import { isForbiddenCssProperty, sanitizeStyleObject } from "@sprout-build/protocol/vnode";
import type { MobileSproutTheme } from "./protocol.js";

export const MOBILE_LIGHT_THEME: MobileSproutTheme = {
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

export const MOBILE_DARK_THEME: MobileSproutTheme = {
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

const UNITLESS_CSS_PROPS: ReadonlySet<string> = new Set([
  "animation-iteration-count",
  "aspect-ratio",
  "border-image-outset",
  "border-image-slice",
  "border-image-width",
  "box-flex",
  "box-flex-group",
  "box-ordinal-group",
  "column-count",
  "columns",
  "flex",
  "flex-grow",
  "flex-positive",
  "flex-shrink",
  "flex-negative",
  "flex-order",
  "font-weight",
  "grid-area",
  "grid-column",
  "grid-column-end",
  "grid-column-span",
  "grid-column-start",
  "grid-row",
  "grid-row-end",
  "grid-row-span",
  "grid-row-start",
  "line-clamp",
  "line-height",
  "opacity",
  "order",
  "orphans",
  "scale",
  "tab-size",
  "widows",
  "z-index",
  "zoom",
  "fill-opacity",
  "flood-opacity",
  "stop-opacity",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-miterlimit",
  "stroke-opacity",
  "stroke-width",
  "-webkit-line-clamp",
]);

const BASE_SHELL_CSS = [
  "@layer sprout-host,sprout-guest;",
  "*,*::before,*::after{box-sizing:border-box}",
  "html,body{margin:0;padding:0;background:transparent;color:var(--sprout-fg);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:14px;line-height:1.45;-webkit-text-size-adjust:100%;overflow-x:hidden}",
  "#sprout-root{container-type:inline-size;container-name:sprout-card;contain:layout style paint;width:100%;min-width:0;max-width:100%;overflow-x:auto;overscroll-behavior-x:contain;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent}",
  "#sprout-root p,#sprout-root code,#sprout-root pre,#sprout-root td,#sprout-root blockquote{-webkit-user-select:text;user-select:text}",
  "@layer sprout-host{:where(#sprout-root img,#sprout-root video,#sprout-root canvas){max-width:100%}:where(#sprout-root svg[viewBox]){max-width:100%;height:auto}:where(#sprout-root pre){max-width:100%;overflow-x:auto}:where(#sprout-root table){max-width:100%}:where(#sprout-root button,#sprout-root [role='button'],#sprout-root [role='tab'],#sprout-root a,#sprout-root label,#sprout-root summary){touch-action:manipulation}}",
  "@container sprout-card (max-width:460px){#sprout-root svg[viewBox]{min-width:0!important}}",
  "@container sprout-card (max-width:320px){[data-sprout-row-stack='xs']{flex-direction:column!important;align-items:stretch!important}}",
  "@container sprout-card (max-width:400px){[data-sprout-row-stack='sm']{flex-direction:column!important;align-items:stretch!important}}",
  "@container sprout-card (max-width:480px){[data-sprout-row-stack='md']{flex-direction:column!important;align-items:stretch!important}}",
  "#sprout-root[data-sprout-reduced-motion='true'] *,#sprout-root[data-sprout-reduced-motion='true'] *::before,#sprout-root[data-sprout-reduced-motion='true'] *::after{animation-duration:.001ms!important;animation-iteration-count:1!important;transition-duration:.001ms!important;scroll-behavior:auto!important}",
  ".sp-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}",
  "[data-sprout-secret-trigger]{display:inline-flex;align-items:center;gap:8px;width:100%;padding:9px 12px;border-radius:var(--sprout-radius);border:1px dashed var(--sprout-border);background:var(--sprout-bg-raised);color:var(--sprout-fg);font:inherit;cursor:pointer;text-align:left}",
].join("\n");

export function resolveMobileTheme(
  theme?: Partial<MobileSproutTheme> & { readonly mode?: "light" | "dark" },
): MobileSproutTheme {
  const base = theme?.mode === "dark" ? MOBILE_DARK_THEME : MOBILE_LIGHT_THEME;
  if (!theme) return base;
  return {
    mode: theme.mode ?? base.mode,
    fg: theme.fg ?? base.fg,
    fgMuted: theme.fgMuted ?? base.fgMuted,
    bg: theme.bg ?? base.bg,
    bgRaised: theme.bgRaised ?? base.bgRaised,
    border: theme.border ?? base.border,
    accent: theme.accent ?? base.accent,
    accentFg: theme.accentFg ?? base.accentFg,
    success: theme.success ?? base.success,
    warning: theme.warning ?? base.warning,
    danger: theme.danger ?? base.danger,
    radius: theme.radius ?? base.radius,
  };
}

function camelToKebab(prop: string): string {
  return prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

export function applyThemeTokens(
  doc: Document,
  root: HTMLElement,
  theme?: Partial<MobileSproutTheme> & { readonly mode?: "light" | "dark" },
): MobileSproutTheme {
  const resolved = resolveMobileTheme(theme);
  const htmlStyle = doc.documentElement.style;
  htmlStyle.setProperty("color-scheme", resolved.mode);
  root.style.setProperty("color-scheme", resolved.mode);
  root.style.setProperty("color", "var(--sprout-fg)");
  root.style.setProperty("background-color", "var(--sprout-bg)");

  const entries: readonly [string, string][] = [
    ["--sprout-fg", resolved.fg],
    ["--sprout-fg-muted", resolved.fgMuted],
    ["--sprout-bg", resolved.bg],
    ["--sprout-bg-raised", resolved.bgRaised],
    ["--sprout-border", resolved.border],
    ["--sprout-accent", resolved.accent],
    ["--sprout-accent-fg", resolved.accentFg],
    ["--sprout-success", resolved.success],
    ["--sprout-warning", resolved.warning],
    ["--sprout-danger", resolved.danger],
    ["--sprout-radius", resolved.radius],
  ];
  for (const [k, v] of entries) {
    htmlStyle.setProperty(k, v);
    root.style.setProperty(k, v);
  }
  return resolved;
}

/**
 * Applies sanitized inline styles strictly via CSSOM `element.style.setProperty(...)`
 * so `style-src 'nonce-...'` (without `'unsafe-inline'`) is never violated.
 */
export function applySanitizedInlineStyle(
  el: Element,
  rawStyle: unknown,
  previousKeys: Set<string>,
): Set<string> {
  const styleTarget = (el as HTMLElement | SVGElement).style;
  const nextKeys = new Set<string>();
  let hasTouchActionNone = false;
  if (rawStyle && typeof rawStyle === "object" && !Array.isArray(rawStyle)) {
    const sanitized = sanitizeStyleObject(rawStyle as Record<string, unknown>);
    if (sanitized) {
      for (const [rawKey, rawVal] of Object.entries(sanitized.style)) {
        if (rawVal === undefined || rawVal === null) continue;
        const cssProp = rawKey.startsWith("--") ? rawKey : camelToKebab(rawKey);
        if (isForbiddenCssProperty(cssProp)) continue;
        const valStr =
          typeof rawVal === "number"
            ? rawVal === 0 || cssProp.startsWith("--") || UNITLESS_CSS_PROPS.has(cssProp)
              ? String(rawVal)
              : `${rawVal}px`
            : String(rawVal);
        if (cssProp === "touch-action" && valStr.trim().toLowerCase() === "none") {
          hasTouchActionNone = true;
        }
        styleTarget.setProperty(cssProp, valStr);
        nextKeys.add(cssProp);
      }
    }
  }
  if (hasTouchActionNone) {
    el.setAttribute("data-sprout-touch-none", "");
  } else if (el.hasAttribute("data-sprout-touch-none")) {
    el.removeAttribute("data-sprout-touch-none");
  }
  for (const prev of previousKeys) {
    if (!nextKeys.has(prev)) {
      styleTarget.removeProperty(prev);
    }
  }
  return nextKeys;
}

export interface ShellStyleManager {
  setCardCss(css: string | undefined): void;
  clear(): void;
}

/**
 * Manages base shell CSS + scoped card CSS via constructable `CSSStyleSheet`
 * (`adoptedStyleSheets`, zero `'unsafe-inline'`) with nonce `<style>` fallback
 * for older Android WebView / jsdom environments.
 */
export function createShellStyleManager(doc: Document, nonce?: string): ShellStyleManager {
  const canUseConstructable =
    typeof CSSStyleSheet !== "undefined" &&
    typeof CSSStyleSheet.prototype.replaceSync === "function" &&
    Array.isArray(doc.adoptedStyleSheets);

  if (canUseConstructable) {
    const baseSheet = new CSSStyleSheet();
    baseSheet.replaceSync(BASE_SHELL_CSS);
    const cardSheet = new CSSStyleSheet();
    doc.adoptedStyleSheets = [baseSheet, cardSheet];
    return {
      setCardCss(css: string | undefined) {
        cardSheet.replaceSync(css ?? "");
      },
      clear() {
        cardSheet.replaceSync("");
      },
    };
  }

  const head = doc.head ?? doc.documentElement;
  const baseEl = doc.createElement("style");
  if (nonce) baseEl.setAttribute("nonce", nonce);
  baseEl.setAttribute("data-sprout-shell-base", "");
  baseEl.textContent = BASE_SHELL_CSS;
  head.appendChild(baseEl);

  const cardEl = doc.createElement("style");
  if (nonce) cardEl.setAttribute("nonce", nonce);
  cardEl.setAttribute("data-sprout-shell-card", "");
  head.appendChild(cardEl);

  return {
    setCardCss(css: string | undefined) {
      cardEl.textContent = css ?? "";
    },
    clear() {
      cardEl.textContent = "";
    },
  };
}
