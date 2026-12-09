import { CANVAS_OP_TYPE } from "../../shared/constants";
import { clampNum } from "./theme";

export const MAX_CANVAS_DRAW_OPS = 2_000;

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

export function applyCanvasOp(
  ctx: CanvasRenderingContext2D,
  raw: Record<string, unknown>,
  width: number,
  height: number,
): void {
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
    case CANVAS_OP_TYPE.CLEAR: {
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fillRect(0, 0, width, height);
      } else {
        ctx.clearRect(0, 0, width, height);
      }
      break;
    }
    case CANVAS_OP_TYPE.RECT:
    case CANVAS_OP_TYPE.FILL_RECT:
    case CANVAS_OP_TYPE.STROKE_RECT: {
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
      if (fill && op !== CANVAS_OP_TYPE.STROKE_RECT) {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      if (stroke || op === CANVAS_OP_TYPE.STROKE_RECT) {
        ctx.strokeStyle = stroke ?? fill ?? "#6366f1";
        ctx.lineWidth = lineWidth;
        ctx.stroke();
      }
      break;
    }
    case CANVAS_OP_TYPE.CIRCLE:
    case CANVAS_OP_TYPE.ARC: {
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
    case CANVAS_OP_TYPE.ELLIPSE: {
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
    case CANVAS_OP_TYPE.LINE: {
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
    case CANVAS_OP_TYPE.POLYLINE:
    case CANVAS_OP_TYPE.POLYGON: {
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
      if (op === CANVAS_OP_TYPE.POLYGON || raw.close === true) ctx.closePath();
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      if (stroke || op === CANVAS_OP_TYPE.POLYLINE) {
        ctx.strokeStyle = stroke ?? fill ?? "#6366f1";
        ctx.lineWidth = lineWidth;
        ctx.lineCap = raw.lineCap === "butt" || raw.lineCap === "square" ? raw.lineCap : "round";
        ctx.lineJoin = raw.lineJoin === "bevel" || raw.lineJoin === "miter" ? raw.lineJoin : "round";
        ctx.stroke();
      }
      break;
    }
    case CANVAS_OP_TYPE.PATH: {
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
    case CANVAS_OP_TYPE.TEXT: {
      const text = typeof raw.text === "string" ? raw.text.slice(0, 240) : "";
      if (!text) break;
      const x = clampNum(raw.x, 0, -4000, 4000);
      const y = clampNum(raw.y, 0, -4000, 4000);
      ctx.font = typeof raw.font === "string" && raw.font.length <= 64 ? raw.font : "600 13px system-ui, sans-serif";
      if (
        raw.align === "center" ||
        raw.align === "right" ||
        raw.align === "left" ||
        raw.align === "start" ||
        raw.align === "end"
      ) {
        ctx.textAlign = raw.align;
      }
      if (
        raw.baseline === "top" ||
        raw.baseline === "middle" ||
        raw.baseline === "bottom" ||
        raw.baseline === "alphabetic"
      ) {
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
