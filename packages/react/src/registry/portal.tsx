/**
 * Portal theme, motion, containment, and unforgeable source-footer bridge for
 * portaled overlay content rendered outside `[data-sprout-frame]`.
 */
import type { CSSProperties, ReactNode } from "react";
import { useSproutView } from "../context.js";
import { MAX_HOST_NAME_CHARS, formatHostToken } from "../hostText.js";

export interface SproutPortalContentProps {
  readonly children?: ReactNode;
  readonly className?: string;
  readonly style?: CSSProperties;
  /** When true (default), renders the unforgeable host source footer at the bottom of the portal. */
  readonly showSourceFooter?: boolean;
  /** Optional accessible label or custom test id attributes. */
  readonly "data-testid"?: string;
}

/**
 * Wraps portaled overlay content (Popover, Select, DropdownMenu, Tooltip, Dialog) rendered
 * outside `[data-sprout-frame]` so author scoped `<style>`, `--sprout-*` theme variables,
 * `data-sprout-reduced-motion`, paint containment, and unforgeable host source attribution
 * propagate cleanly across the portal boundary.
 */
export function SproutPortalContent({
  children,
  className,
  style,
  showSourceFooter = true,
  "data-testid": testId,
}: SproutPortalContentProps): ReactNode {
  const view = useSproutView();
  const locale = view?.locale ?? "en";
  const mergedClass = [view?.scopeClass, className].filter(Boolean).join(" ") || undefined;
  const mergedStyle: CSSProperties = {
    ...(view?.themeStyle ?? {}),
    contain: "layout style paint",
    ...style,
  };
  const sourceLabel =
    formatHostToken(view?.sourceName, MAX_HOST_NAME_CHARS, true) ||
    (locale === "zh" ? "互动卡片" : "Interactive card");

  return (
    <div
      data-sprout-portal-content=""
      data-sprout-reduced-motion={view?.reducedMotion ? "" : undefined}
      data-testid={testId}
      className={mergedClass}
      style={mergedStyle}
    >
      <div>{children}</div>
      {showSourceFooter ? (
        <div
          data-sprout-source-footer=""
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "6px 10px",
            marginTop: 6,
            fontSize: 11,
            lineHeight: 1.3,
            color: "var(--foreground-hint, var(--sprout-fg-muted, #475569))",
            backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.06))",
            borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.2))",
          }}
        >
          {view?.sourceIcon ? (
            <span style={{ display: "inline-flex", width: 14, height: 14 }}>{view.sourceIcon}</span>
          ) : null}
          <bdi style={{ fontWeight: 600 }}>{sourceLabel}</bdi>
        </div>
      ) : null}
    </div>
  );
}
