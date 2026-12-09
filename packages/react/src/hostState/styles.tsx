/**
 * Shared inline styles & `<HostTokenChip>` for default headless host chrome rows.
 */
import type { CSSProperties, ReactNode } from "react";

export const ROW_BASE: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  padding: "8px 12px",
  fontSize: 12,
  lineHeight: 1.5,
  borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.25))",
};

export const NEUTRAL_ROW: CSSProperties = {
  ...ROW_BASE,
  color: "var(--foreground-hint, var(--sprout-fg-muted, #475569))",
  backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.05))",
};

/**
 * Inline `<bdi>` chip style for untrusted author/user tokens inside host chrome rows and dialog
 * titles (`raft-design#1618` "Words that aren't the host's"): 2px shorter than row line height,
 * subtle fill over `--sprout-bg-raised`, `4px`/`--radius-sticker` corners, same font as the row
 * (never monospace), `foreground` ink, and `box-decoration-break: clone` for wrapped long values.
 */
export const HOST_TOKEN_CHIP_STYLE: CSSProperties = {
  display: "inline",
  padding: "1px 6px",
  borderRadius: "var(--radius-sticker, 4px)",
  backgroundColor: "var(--fill-muted, rgba(128, 128, 128, 0.14))",
  color: "var(--foreground, var(--sprout-fg, inherit))",
  font: "inherit",
  lineHeight: "calc(1em + 2px)",
  overflowWrap: "anywhere",
  boxDecorationBreak: "clone",
  WebkitBoxDecorationBreak: "clone",
};

export const BTN_NAME_BDI_STYLE: CSSProperties = {
  display: "inline-block",
  maxWidth: "min(7.5rem, 40vw)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  verticalAlign: "bottom",
};

export const BTN_STAGE_BDI_STYLE: CSSProperties = {
  display: "inline-block",
  maxWidth: "min(14rem, 55vw)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  verticalAlign: "bottom",
};

export function HostTokenChip({ children }: { readonly children: string }): ReactNode {
  return (
    <bdi data-sprout-host-token="" style={HOST_TOKEN_CHIP_STYLE}>
      {children}
    </bdi>
  );
}

export const TRANSPORT_ROW: CSSProperties = {
  ...ROW_BASE,
  color: "var(--sprout-warning, #b45309)",
  backgroundColor: "var(--sprout-bg-raised, rgba(180,83,9,0.06))",
};

export const TRANSPARENCY_ROW: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "4px 12px",
  padding: "6px 12px",
  fontSize: 12,
  lineHeight: 1.4,
  color: "var(--foreground-hint, var(--sprout-fg-muted, #475569))",
  backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.06))",
  borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.2))",
};

export const BTN_NEUTRAL: CSSProperties = {
  padding: "4px 10px",
  borderRadius: 6,
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  maxWidth: "100%",
  border: "1px solid var(--sprout-border, rgba(128,128,128,0.35))",
  backgroundColor: "var(--sprout-bg, #ffffff)",
  color: "var(--sprout-fg, inherit)",
};

export const BTN_PRIMARY: CSSProperties = {
  padding: "6px 12px",
  borderRadius: 6,
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  maxWidth: "100%",
  border: "1px solid transparent",
  backgroundColor: "var(--sprout-accent, #2563eb)",
  color: "var(--sprout-accent-fg, #ffffff)",
};

export const BTN_GHOST: CSSProperties = {
  padding: "4px 8px",
  borderRadius: 6,
  fontSize: 12,
  fontWeight: 500,
  cursor: "pointer",
  border: "none",
  backgroundColor: "transparent",
  color: "var(--sprout-fg-muted, #475569)",
};

export const DIALOG_BACKDROP: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 50,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 16,
  backgroundColor: "rgba(15, 23, 42, 0.45)",
};

export const DIALOG_PANEL: CSSProperties = {
  width: "100%",
  maxWidth: "min(400px, calc(100vw - 32px))",
  boxSizing: "border-box",
  borderRadius: 12,
  padding: 16,
  backgroundColor: "var(--sprout-bg, #ffffff)",
  color: "var(--sprout-fg, #0f172a)",
  border: "1px solid var(--sprout-border, rgba(128,128,128,0.28))",
  boxShadow: "0 12px 32px rgba(0,0,0,0.2)",
};
