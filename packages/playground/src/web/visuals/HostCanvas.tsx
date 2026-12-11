import { useEffect, useRef } from "react";
import type { CSSProperties, MouseEventHandler, PointerEventHandler, ReactNode } from "react";
import { useSproutSurface } from "@sprout-build/react/static";
import { MAX_CANVAS_DRAW_OPS, applyCanvasOp } from "./canvasOps";
import { clampNum } from "./theme";

export interface HostCanvasProps {
  readonly width?: number;
  readonly height?: number;
  readonly background?: string;
  readonly trailAlpha?: number;
  readonly draw?: readonly unknown[];
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly "aria-label"?: string;
  readonly onPointerDown?: PointerEventHandler<HTMLCanvasElement>;
  readonly onPointerMove?: PointerEventHandler<HTMLCanvasElement>;
  readonly onPointerUp?: PointerEventHandler<HTMLCanvasElement>;
  readonly onPointerCancel?: PointerEventHandler<HTMLCanvasElement>;
  readonly onPointerLeave?: PointerEventHandler<HTMLCanvasElement>;
  readonly onClick?: MouseEventHandler<HTMLCanvasElement>;
}

export function HostCanvas({
  width = 520,
  height = 300,
  background,
  trailAlpha,
  draw,
  className,
  style,
  "aria-label": ariaLabel,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onPointerLeave,
  onClick,
}: HostCanvasProps): ReactNode {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const initializedRef = useRef<{ w: number; h: number; dpr: number; bg: string | undefined }>({
    w: 0,
    h: 0,
    dpr: 0,
    bg: undefined,
  });

  const safeW = Math.round(clampNum(width, 520, 80, 1200));
  const safeH = Math.round(clampNum(height, 300, 60, 800));
  const opsCount = Array.isArray(draw) ? Math.min(draw.length, MAX_CANVAS_DRAW_OPS) : 0;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    const prev = initializedRef.current;
    const sizeChanged = prev.w !== safeW || prev.h !== safeH || prev.dpr !== dpr;
    if (sizeChanged) {
      canvas.width = Math.round(safeW * dpr);
      canvas.height = Math.round(safeH * dpr);
      initializedRef.current = { w: safeW, h: safeH, dpr, bg: background };
    }

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const hasTrail =
      typeof trailAlpha === "number" && Number.isFinite(trailAlpha) && trailAlpha > 0 && trailAlpha < 1;
    if (hasTrail && !sizeChanged) {
      ctx.save();
      ctx.globalAlpha = trailAlpha;
      ctx.fillStyle = background ?? "#0b1120";
      ctx.fillRect(0, 0, safeW, safeH);
      ctx.restore();
    } else if (background) {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, safeW, safeH);
    } else {
      ctx.clearRect(0, 0, safeW, safeH);
    }

    if (Array.isArray(draw)) {
      const lim = Math.min(draw.length, MAX_CANVAS_DRAW_OPS);
      for (let i = 0; i < lim; i++) {
        const cmd = draw[i];
        if (cmd && typeof cmd === "object" && !Array.isArray(cmd)) {
          applyCanvasOp(ctx, cmd as Record<string, unknown>, safeW, safeH);
        }
      }
    }
    ctx.restore();
  }, [safeW, safeH, background, trailAlpha, draw]);

  const handlePointerDown: PointerEventHandler<HTMLCanvasElement> | undefined =
    readOnly || !onPointerDown
      ? undefined
      : (e) => {
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // Ignore synthetic or unsupported pointer capture.
          }
          onPointerDown(e);
        };

  const handlePointerUp: PointerEventHandler<HTMLCanvasElement> | undefined =
    readOnly || !onPointerUp
      ? undefined
      : (e) => {
          try {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
          } catch {
            // Ignore synthetic or unsupported pointer release.
          }
          onPointerUp(e);
        };

  const handlePointerCancel: PointerEventHandler<HTMLCanvasElement> | undefined =
    readOnly || (!onPointerCancel && !onPointerUp)
      ? undefined
      : (e) => {
          try {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
          } catch {
            // Ignore synthetic or unsupported pointer release.
          }
          if (onPointerCancel) onPointerCancel(e);
          else onPointerUp?.(e);
        };

  return (
    <canvas
      ref={canvasRef}
      className={className}
      data-sprout-canvas="true"
      data-draw-count={opsCount}
      role="img"
      aria-label={ariaLabel ?? "Interactive canvas"}
      onPointerDown={handlePointerDown}
      onPointerMove={readOnly ? undefined : onPointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onPointerLeave={readOnly ? undefined : onPointerLeave}
      onClick={readOnly ? undefined : onClick}
      style={{
        display: "block",
        width: "100%",
        height: "auto",
        aspectRatio: `${safeW} / ${safeH}`,
        borderRadius: "var(--p-common-border-radius, 8px)",
        border: "1px solid var(--sprout-border, var(--pw-alias-border-neutral))",
        touchAction: "none",
        cursor: onPointerDown || onClick ? "crosshair" : "default",
        ...style,
      }}
    />
  );
}
