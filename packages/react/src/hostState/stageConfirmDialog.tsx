/**
 * Accessible native `<dialog>` confirmation modal for irreversible stage transitions.
 */
import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import type { SproutLocale } from "../staticTypes.js";
import { BTN_GHOST, BTN_PRIMARY, DIALOG_BACKDROP, DIALOG_PANEL } from "./styles.js";

export interface DefaultStageConfirmDialogProps {
  readonly locale: SproutLocale;
  readonly confirmTitleText: string;
  readonly confirmTitleNode: ReactNode;
  readonly confirmActionNode: ReactNode;
  readonly consequence: string;
  readonly sourceIcon?: ReactNode;
  readonly dialogSourceLabel: string;
  readonly onConfirmStage: () => void;
  readonly onCancelStage: () => void;
}

export function DefaultStageConfirmDialog({
  locale,
  confirmTitleText,
  confirmTitleNode,
  confirmActionNode,
  consequence,
  sourceIcon,
  dialogSourceLabel,
  onConfirmStage,
  onCancelStage,
}: DefaultStageConfirmDialogProps): ReactNode {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const onCancelRef = useRef(onCancelStage);
  onCancelRef.current = onCancelStage;

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    const hasNativeModal = typeof dlg.showModal === "function";
    if (hasNativeModal) {
      if (!dlg.open) {
        try {
          dlg.showModal();
        } catch {
          dlg.setAttribute("open", "");
        }
      }
    } else {
      dlg.setAttribute("open", "");
      cancelBtnRef.current?.focus?.();
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onCancelRef.current();
      }
    };
    if (!hasNativeModal && typeof document !== "undefined") {
      document.addEventListener("keydown", onKeyDown);
    }
    return () => {
      if (!hasNativeModal && typeof document !== "undefined") {
        document.removeEventListener("keydown", onKeyDown);
      }
      if (dlg.open) {
        try {
          dlg.close?.();
        } catch {
          dlg.removeAttribute("open");
        }
      }
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      data-sprout-stage-confirm=""
      role="alertdialog"
      aria-modal="true"
      aria-label={confirmTitleText}
      onCancel={(e) => {
        e.preventDefault();
        onCancelStage();
      }}
      style={{
        ...DIALOG_BACKDROP,
        margin: 0,
        border: "none",
        width: "100vw",
        height: "100vh",
        maxWidth: "none",
        maxHeight: "none",
      }}
    >
      <div style={{ ...DIALOG_PANEL, padding: 0, overflow: "hidden" }}>
        <div style={{ padding: 16 }}>
          <div
            style={{
              fontSize: 14,
              fontWeight: 700,
              lineHeight: 1.5,
              marginBottom: 6,
              display: "-webkit-box",
              WebkitLineClamp: 2,
              WebkitBoxOrient: "vertical",
              overflow: "hidden",
              overflowWrap: "anywhere",
            }}
          >
            {confirmTitleNode}
          </div>
          <div style={{ fontSize: 14, lineHeight: 1.5, color: "var(--sprout-fg-muted, #475569)" }}>
            {consequence}
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
            <button ref={cancelBtnRef} type="button" style={BTN_GHOST} onClick={onCancelStage}>
              {locale === "zh" ? "取消" : "Cancel"}
            </button>
            <button
              type="button"
              data-sprout-stage-confirm-btn=""
              style={BTN_PRIMARY}
              onClick={onConfirmStage}
            >
              {confirmActionNode}
            </button>
          </div>
        </div>
        <div
          data-sprout-source-footer=""
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "8px 16px",
            fontSize: 12,
            color: "var(--foreground-hint, var(--sprout-fg-muted, #475569))",
            backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.06))",
            borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.22))",
          }}
        >
          {sourceIcon ? <span style={{ display: "inline-flex", width: 16, height: 16 }}>{sourceIcon}</span> : null}
          <bdi style={{ fontWeight: 600 }}>{dialogSourceLabel}</bdi>
        </div>
      </div>
    </dialog>
  );
}
