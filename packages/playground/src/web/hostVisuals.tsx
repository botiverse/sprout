/**
 * Host-registered real DOM / Canvas / Diagram components for `@sprout/playground`:
 * - `<HostECharts>` — Apache ECharts (`echarts`) interactive data visualizations
 * - `<HostCanvas>` — Controlled HTML5 2D `<canvas>` with bounded declarative draw ops + pointer events
 * - `<HostMermaid>` — Mermaid (`mermaid`, `securityLevel: "strict"`) SVG diagrams
 *
 * Security & architecture invariants:
 * - QuickJS never touches real DOM/Canvas/WebGL directly; it passes pure JSON props
 *   (`option`, `draw`, `code`) across the boundary and receives sanitized pointer events.
 * - Heavy libraries (`echarts`, `mermaid`) are dynamically imported so Vite code-splits them
 *   out of the initial chat shell bundle.
 * - Dark/light theme stays synced live with the nearest `[data-sprout-theme]` ancestor.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, MouseEventHandler, PointerEventHandler, ReactNode } from "react";
import { ScrollArea } from "@pika-lab/react";
import { useSproutSurface } from "@sprout/react/static";

const MAX_CANVAS_DRAW_OPS = 2_000;
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function clampNum(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeJsonValue(val: unknown, depth = 0): unknown {
  if (depth > 16 || val === null || val === undefined) return val ?? null;
  const t = typeof val;
  if (t === "string" || t === "boolean") return val;
  if (t === "number") return Number.isFinite(val) ? val : 0;
  if (Array.isArray(val)) {
    const out: unknown[] = [];
    const lim = Math.min(val.length, 4_000);
    for (let i = 0; i < lim; i++) out.push(sanitizeJsonValue(val[i], depth + 1));
    return out;
  }
  if (t === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (FORBIDDEN_JSON_KEYS.has(k) || typeof v === "function" || typeof v === "symbol") continue;
      out[k] = sanitizeJsonValue(v, depth + 1);
    }
    return out;
  }
  return undefined;
}

function detectDarkTheme(el: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  const sproutHost = el?.closest?.("[data-sprout-theme]");
  const sproutAttr = sproutHost?.getAttribute("data-sprout-theme");
  if (sproutAttr === "dark") return true;
  if (sproutAttr === "light") return false;
  const pikaHost = el?.closest?.("[data-p-theme-mode]");
  const pikaAttr = pikaHost?.getAttribute("data-p-theme-mode");
  if (pikaAttr === "dark") return true;
  if (pikaAttr === "light") return false;
  return document.documentElement.dataset.theme === "dark";
}

function useSproutVisualDarkMode(containerRef: React.RefObject<HTMLElement | null>): boolean {
  const [dark, setDark] = useState(false);

  useEffect(() => {
    const el = containerRef.current;
    const sync = () => setDark(detectDarkTheme(containerRef.current));
    sync();
    if (typeof MutationObserver === "undefined") return;
    const targets = new Set<Element>();
    const sproutHost = el?.closest?.("[data-sprout-theme]");
    const pikaHost = el?.closest?.("[data-p-theme-mode]");
    if (sproutHost) targets.add(sproutHost);
    if (pikaHost) targets.add(pikaHost);
    if (document.documentElement) targets.add(document.documentElement);
    const mo = new MutationObserver(sync);
    for (const t of targets) {
      mo.observe(t, { attributes: true, attributeFilter: ["data-sprout-theme", "data-p-theme-mode", "data-theme", "class"] });
    }
    return () => mo.disconnect();
  }, [containerRef]);

  return dark;
}

// ---------------------------------------------------------------------------
// 1. <HostECharts> — Real Apache ECharts host component
// ---------------------------------------------------------------------------

type EChartsModule = typeof import("echarts");
let echartsPromise: Promise<EChartsModule> | null = null;
function loadECharts(): Promise<EChartsModule> {
  echartsPromise ??= import("echarts");
  return echartsPromise;
}

export interface HostEChartsProps {
  readonly option?: Record<string, unknown>;
  readonly height?: number;
  readonly renderer?: "canvas" | "svg";
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly "aria-label"?: string;
}

export function HostECharts({
  option,
  height = 320,
  renderer = "canvas",
  className,
  style,
  "aria-label": ariaLabel,
}: HostEChartsProps): ReactNode {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const chartElRef = useRef<HTMLDivElement | null>(null);
  const dark = useSproutVisualDarkMode(wrapRef);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const safeHeight = Math.round(clampNum(height, 320, 120, 720));
  const safeRenderer = renderer === "svg" ? "svg" : "canvas";

  const safeOption = useMemo(() => {
    if (!option || typeof option !== "object" || Array.isArray(option)) return null;
    const cloned = sanitizeJsonValue(option) as Record<string, unknown>;
    if (!("backgroundColor" in cloned)) {
      cloned.backgroundColor = "transparent";
    }
    return cloned;
  }, [option]);

  const optionJson = useMemo(() => (safeOption ? JSON.stringify(safeOption) : ""), [safeOption]);

  useEffect(() => {
    const el = chartElRef.current;
    if (!el || !safeOption) return;
    let disposed = false;
    let instance: import("echarts").ECharts | null = null;
    let ro: ResizeObserver | null = null;

    void loadECharts()
      .then((echarts) => {
        if (disposed || !chartElRef.current) return;
        instance = echarts.init(chartElRef.current, dark ? "dark" : undefined, {
          renderer: safeRenderer,
        });
        instance.setOption(safeOption as import("echarts").EChartsCoreOption, {
          notMerge: true,
          lazyUpdate: false,
        });
        setErrMsg(null);
        if (typeof ResizeObserver !== "undefined") {
          ro = new ResizeObserver(() => {
            instance?.resize();
          });
          ro.observe(chartElRef.current);
        }
      })
      .catch((err) => {
        if (!disposed) {
          setErrMsg(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      disposed = true;
      ro?.disconnect();
      instance?.dispose();
    };
    // Keyed on serialized safeOption so identical JSON options don't re-init the chart unnecessarily.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [optionJson, dark, safeRenderer]);

  return (
    <div
      ref={wrapRef}
      className={className}
      data-sprout-echarts="true"
      data-echarts-theme={dark ? "dark" : "light"}
      role="img"
      aria-label={ariaLabel ?? "Interactive ECharts chart"}
      style={{
        width: "100%",
        minWidth: 0,
        position: "relative",
        ...style,
      }}
    >
      {!safeOption ? (
        <div
          style={{
            padding: "12px 14px",
            borderRadius: 8,
            border: "1px dashed var(--sprout-border, #d4d4d8)",
            color: "var(--sprout-fg-muted, #71717a)",
            fontSize: 12,
          }}
        >
          ECharts requires a JSON <code>option</code> object.
        </div>
      ) : errMsg ? (
        <div
          style={{
            padding: "12px 14px",
            borderRadius: 8,
            border: "1px solid var(--sprout-danger, #d03050)",
            color: "var(--sprout-danger, #d03050)",
            fontSize: 12,
          }}
        >
          ECharts render error: {errMsg}
        </div>
      ) : (
        <div ref={chartElRef} style={{ width: "100%", height: `${safeHeight}px` }} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. <HostCanvas> — Controlled HTML5 2D <canvas> host component
// ---------------------------------------------------------------------------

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
  readonly onPointerLeave?: PointerEventHandler<HTMLCanvasElement>;
  readonly onClick?: MouseEventHandler<HTMLCanvasElement>;
}

function readPoint(pt: unknown): readonly [number, number] | null {
  if (Array.isArray(pt) && pt.length >= 2) {
    const x = Number(pt[0]);
    const y = Number(pt[1]);
    return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
  }
  if (pt && typeof pt === "object") {
    const rec = pt as Record<string, unknown>;
    const x = Number(rec.x);
    const y = Number(rec.y);
    return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
  }
  return null;
}

function applyCanvasOp(ctx: CanvasRenderingContext2D, raw: Record<string, unknown>, width: number, height: number): void {
  const op = typeof raw.op === "string" ? raw.op : typeof raw.type === "string" ? raw.type : "";
  if (!op) return;

  ctx.save();
  if (typeof raw.alpha === "number" && Number.isFinite(raw.alpha)) {
    ctx.globalAlpha = Math.min(1, Math.max(0, raw.alpha));
  }
  const fill = typeof raw.fill === "string" ? raw.fill : typeof raw.color === "string" ? raw.color : undefined;
  const stroke = typeof raw.stroke === "string" ? raw.stroke : undefined;
  const lineWidth = clampNum(raw.lineWidth, 1.5, 0.25, 64);

  switch (op) {
    case "clear": {
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fillRect(0, 0, width, height);
      } else {
        ctx.clearRect(0, 0, width, height);
      }
      break;
    }
    case "rect":
    case "fillRect":
    case "strokeRect": {
      const x = clampNum(raw.x, 0, -4000, 4000);
      const y = clampNum(raw.y, 0, -4000, 4000);
      const w = clampNum(raw.w ?? raw.width, 0, 0, 4000);
      const h = clampNum(raw.h ?? raw.height, 0, 0, 4000);
      const r = clampNum(raw.r ?? raw.radius, 0, 0, Math.min(w, h) / 2);
      ctx.beginPath();
      if (r > 0 && typeof ctx.roundRect === "function") {
        ctx.roundRect(x, y, w, h, r);
      } else {
        ctx.rect(x, y, w, h);
      }
      if (fill && op !== "strokeRect") {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      if (stroke || op === "strokeRect") {
        ctx.strokeStyle = stroke ?? fill ?? "#6366f1";
        ctx.lineWidth = lineWidth;
        ctx.stroke();
      }
      break;
    }
    case "circle":
    case "arc": {
      const x = clampNum(raw.x ?? raw.cx, 0, -4000, 4000);
      const y = clampNum(raw.y ?? raw.cy, 0, -4000, 4000);
      const r = clampNum(raw.r ?? raw.radius, 6, 0, 2000);
      const startAngle = clampNum(raw.startAngle, 0, -Math.PI * 4, Math.PI * 4);
      const endAngle = clampNum(raw.endAngle, Math.PI * 2, -Math.PI * 4, Math.PI * 4);
      ctx.beginPath();
      ctx.arc(x, y, r, startAngle, endAngle, Boolean(raw.ccw));
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      if (stroke) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = lineWidth;
        ctx.stroke();
      }
      break;
    }
    case "ellipse": {
      const x = clampNum(raw.x ?? raw.cx, 0, -4000, 4000);
      const y = clampNum(raw.y ?? raw.cy, 0, -4000, 4000);
      const rx = clampNum(raw.rx, 12, 0, 2000);
      const ry = clampNum(raw.ry, 8, 0, 2000);
      const rot = clampNum(raw.rotation, 0, -Math.PI * 4, Math.PI * 4);
      ctx.beginPath();
      ctx.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2);
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      if (stroke) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = lineWidth;
        ctx.stroke();
      }
      break;
    }
    case "line": {
      const x1 = clampNum(raw.x1, 0, -4000, 4000);
      const y1 = clampNum(raw.y1, 0, -4000, 4000);
      const x2 = clampNum(raw.x2, 0, -4000, 4000);
      const y2 = clampNum(raw.y2, 0, -4000, 4000);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.strokeStyle = stroke ?? fill ?? "#6366f1";
      ctx.lineWidth = lineWidth;
      ctx.lineCap = raw.lineCap === "butt" || raw.lineCap === "square" ? raw.lineCap : "round";
      ctx.stroke();
      break;
    }
    case "polyline":
    case "polygon": {
      const pts = Array.isArray(raw.points) ? raw.points : [];
      if (pts.length < 2) break;
      ctx.beginPath();
      let started = false;
      const lim = Math.min(pts.length, 2_000);
      for (let i = 0; i < lim; i++) {
        const pt = readPoint(pts[i]);
        if (!pt) continue;
        if (!started) {
          ctx.moveTo(pt[0], pt[1]);
          started = true;
        } else {
          ctx.lineTo(pt[0], pt[1]);
        }
      }
      if (!started) break;
      if (op === "polygon" || raw.close === true) ctx.closePath();
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      if (stroke || op === "polyline") {
        ctx.strokeStyle = stroke ?? fill ?? "#6366f1";
        ctx.lineWidth = lineWidth;
        ctx.lineCap = raw.lineCap === "butt" || raw.lineCap === "square" ? raw.lineCap : "round";
        ctx.lineJoin = raw.lineJoin === "bevel" || raw.lineJoin === "miter" ? raw.lineJoin : "round";
        ctx.stroke();
      }
      break;
    }
    case "path": {
      if (typeof raw.d === "string" && raw.d.length <= 16_384 && typeof Path2D !== "undefined") {
        const p2d = new Path2D(raw.d);
        if (fill) {
          ctx.fillStyle = fill;
          ctx.fill(p2d);
        }
        if (stroke) {
          ctx.strokeStyle = stroke;
          ctx.lineWidth = lineWidth;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          ctx.stroke(p2d);
        }
      }
      break;
    }
    case "text": {
      const text = typeof raw.text === "string" ? raw.text.slice(0, 240) : "";
      if (!text) break;
      const x = clampNum(raw.x, 0, -4000, 4000);
      const y = clampNum(raw.y, 0, -4000, 4000);
      ctx.font = typeof raw.font === "string" && raw.font.length <= 64 ? raw.font : "600 13px system-ui, sans-serif";
      if (raw.align === "center" || raw.align === "right" || raw.align === "left" || raw.align === "start" || raw.align === "end") {
        ctx.textAlign = raw.align;
      }
      if (raw.baseline === "top" || raw.baseline === "middle" || raw.baseline === "bottom" || raw.baseline === "alphabetic") {
        ctx.textBaseline = raw.baseline;
      }
      if (stroke) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = lineWidth;
        ctx.strokeText(text, x, y);
      }
      ctx.fillStyle = fill ?? "#18181b";
      ctx.fillText(text, x, y);
      break;
    }
    default:
      break;
  }
  ctx.restore();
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

    const hasTrail = typeof trailAlpha === "number" && Number.isFinite(trailAlpha) && trailAlpha > 0 && trailAlpha < 1;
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

  return (
    <canvas
      ref={canvasRef}
      className={className}
      data-sprout-canvas="true"
      data-draw-count={opsCount}
      role="img"
      aria-label={ariaLabel ?? "Interactive Canvas"}
      onPointerDown={readOnly ? undefined : onPointerDown}
      onPointerMove={readOnly ? undefined : onPointerMove}
      onPointerUp={readOnly ? undefined : onPointerUp}
      onPointerLeave={readOnly ? undefined : onPointerLeave}
      onClick={readOnly ? undefined : onClick}
      style={{
        display: "block",
        width: "100%",
        height: "auto",
        aspectRatio: `${safeW} / ${safeH}`,
        borderRadius: 10,
        border: "1px solid var(--sprout-border, rgba(148, 163, 184, 0.25))",
        touchAction: "none",
        cursor: onPointerDown || onClick ? "crosshair" : "default",
        ...style,
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// 3. <HostMermaid> — Mermaid SVG diagram host component (`securityLevel: "strict"`)
// ---------------------------------------------------------------------------

type MermaidModule = typeof import("mermaid");
let mermaidPromise: Promise<MermaidModule> | null = null;
function loadMermaid(): Promise<MermaidModule> {
  mermaidPromise ??= import("mermaid");
  return mermaidPromise;
}

export interface HostMermaidProps {
  readonly code?: string;
  readonly chart?: string;
  readonly children?: ReactNode;
  readonly height?: number;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly "aria-label"?: string;
}

export function HostMermaid({
  code,
  chart,
  children,
  height,
  className,
  style,
  "aria-label": ariaLabel,
}: HostMermaidProps): ReactNode {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const svgHostRef = useRef<HTMLDivElement | null>(null);
  const rawId = useId();
  const safeId = useMemo(() => `sp_mmd_${rawId.replace(/[^A-Za-z0-9_]/g, "")}`, [rawId]);
  const dark = useSproutVisualDarkMode(wrapRef);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  const diagramText = useMemo(() => {
    if (typeof code === "string" && code.trim()) return code.trim();
    if (typeof chart === "string" && chart.trim()) return chart.trim();
    if (typeof children === "string" && children.trim()) return children.trim();
    if (Array.isArray(children)) {
      const joined = children.filter((c): c is string => typeof c === "string").join("").trim();
      if (joined) return joined;
    }
    return "";
  }, [code, chart, children]);

  useEffect(() => {
    const host = svgHostRef.current;
    if (!host || !diagramText) {
      setReady(false);
      return;
    }
    let cancelled = false;

    void loadMermaid()
      .then(async (mod) => {
        if (cancelled) return;
        const mmd = mod.default;
        mmd.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: dark ? "dark" : "default",
          fontFamily: "system-ui, -apple-system, sans-serif",
        });
        const renderId = `${safeId}_${dark ? "d" : "l"}_${Date.now().toString(36)}`;
        const { svg } = await mmd.render(renderId, diagramText);
        if (cancelled || !svgHostRef.current) return;
        // Defense-in-depth: parse as SVG document and strip any <script> nodes before mounting.
        const parser = new DOMParser();
        const doc = parser.parseFromString(svg, "image/svg+xml");
        const svgEl = doc.querySelector("svg");
        if (!svgEl) {
          setErrMsg("Mermaid returned empty SVG");
          setReady(false);
          return;
        }
        for (const bad of svgEl.querySelectorAll("script")) bad.remove();
        svgEl.style.maxWidth = "100%";
        svgEl.style.height = "auto";
        svgHostRef.current.replaceChildren(document.importNode(svgEl, true));
        setErrMsg(null);
        setReady(true);
      })
      .catch((err) => {
        if (!cancelled) {
          setErrMsg(err instanceof Error ? err.message : String(err));
          setReady(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [diagramText, dark, safeId]);

  const maxH = typeof height === "number" && Number.isFinite(height) ? clampNum(height, 420, 120, 900) : undefined;

  const diagramBody = (
    <>
      {!diagramText ? (
        <div style={{ fontSize: 12, color: "var(--sprout-fg-muted, #71717a)" }}>
          Mermaid requires a diagram definition via <code>code</code> prop or text child.
        </div>
      ) : errMsg ? (
        <div style={{ fontSize: 12, color: "var(--sprout-danger, #d03050)", whiteSpace: "pre-wrap" }}>
          Mermaid syntax error: {errMsg}
        </div>
      ) : null}
      <div
        ref={svgHostRef}
        style={{
          display: errMsg || !diagramText ? "none" : "flex",
          justifyContent: "center",
          width: "100%",
        }}
      />
    </>
  );

  return (
    <div
      ref={wrapRef}
      className={className}
      data-sprout-mermaid="true"
      data-mermaid-ready={ready ? "true" : "false"}
      role="img"
      aria-label={ariaLabel ?? "Mermaid diagram"}
      style={{
        width: "100%",
        minWidth: 0,
        padding: "10px 12px",
        borderRadius: 10,
        border: "1px solid var(--sprout-border, rgba(148, 163, 184, 0.25))",
        background: "var(--sprout-bg-raised, rgba(148, 163, 184, 0.06))",
        ...style,
      }}
    >
      {maxH ? (
        <ScrollArea orientation="both" size="small" style={{ maxHeight: `${maxH}px` }}>
          {diagramBody}
        </ScrollArea>
      ) : (
        <ScrollArea orientation="horizontal" size="small">
          {diagramBody}
        </ScrollArea>
      )}
    </div>
  );
}
