/**
 * DPR-Safe ResizeObserver Height Reporter & Horizontal Scroll-Region Extractor.
 *
 * Prevents two notorious mobile WebView bugs:
 * 1. Android fractional-DPR (2.625x / 2.75x) subpixel oscillation (`200px <-> 220px` loops):
 *    rounds up with `Math.ceil(height) + 1`, coalesces to 1 emission per rAF, and ignores
 *    jitter `< 1.5` CSS px unless content epoch changed.
 * 2. Nested horizontal scroll conflicts (`<table>`, carousels, `<input type="range">` inside
 *    vertical chat `LazyColumn` / `UICollectionView`): emits bounding rects of horizontally
 *    scrollable elements and range sliders so native touch interception stays deterministic.
 */
import type { MobileRect } from "./protocol.js";

export interface ResizeReport {
  readonly heightCssPx: number;
  readonly overflowedMaxHeight: boolean;
  readonly scrollableRects: readonly MobileRect[];
}

export class MobileResizeReporter {
  private observer: ResizeObserver | null = null;
  private rafId: number | null = null;
  private lastReportedHeight = -1;
  private lastContentVersion = -1;
  private contentVersion = 0;
  private maxHeightPx: number | undefined;

  constructor(
    private readonly root: HTMLElement,
    private readonly onReport: (report: ResizeReport) => void,
  ) {}

  start(): void {
    if (typeof ResizeObserver !== "undefined" && !this.observer) {
      this.observer = new ResizeObserver(() => {
        this.schedule(false);
      });
      this.observer.observe(this.root);
    }
  }

  setMaxHeight(maxHeightPx: number | undefined): void {
    this.maxHeightPx = maxHeightPx;
  }

  notifyContentChanged(): void {
    this.contentVersion += 1;
    this.schedule(true);
  }

  schedule(force: boolean): void {
    if (this.rafId !== null) return;
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
    this.rafId = raf(() => {
      this.rafId = null;
      this.measureNow(force);
    });
  }

  measureNow(force = false): ResizeReport {
    const rect = this.root.getBoundingClientRect();
    const scrollHeight = this.root.scrollHeight;
    const rawHeight = Math.max(rect.height, scrollHeight);
    const ceiled = rawHeight > 0 ? Math.ceil(rawHeight) + 1 : 0;
    const overflowedMaxHeight =
      this.maxHeightPx !== undefined && this.maxHeightPx > 0 && ceiled > this.maxHeightPx;
    const clampedHeight = overflowedMaxHeight && this.maxHeightPx ? this.maxHeightPx : ceiled;

    const delta = Math.abs(clampedHeight - this.lastReportedHeight);
    const shouldEmit =
      force ||
      this.lastReportedHeight < 0 ||
      this.contentVersion !== this.lastContentVersion ||
      delta >= 1.5;

    const report: ResizeReport = {
      heightCssPx: clampedHeight,
      overflowedMaxHeight,
      scrollableRects: collectHorizontalScrollRects(this.root),
    };

    if (shouldEmit) {
      this.lastReportedHeight = clampedHeight;
      this.lastContentVersion = this.contentVersion;
      this.onReport(report);
    }
    return report;
  }

  reset(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
    }
    this.rafId = null;
    this.lastReportedHeight = -1;
    this.lastContentVersion = -1;
    this.maxHeightPx = undefined;
  }

  destroy(): void {
    this.reset();
    this.observer?.disconnect();
    this.observer = null;
  }
}

export function collectHorizontalScrollRects(root: HTMLElement): MobileRect[] {
  const rects: MobileRect[] = [];
  const win = root.ownerDocument?.defaultView;
  const seen = new Set<Element>();

  const pushIfVisible = (el: Element) => {
    if (seen.has(el)) return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    seen.add(el);
    rects.push({
      x: Math.floor(r.left),
      y: Math.floor(r.top),
      width: Math.ceil(r.width),
      height: Math.ceil(r.height),
    });
  };

  if (root.scrollWidth > root.clientWidth + 2) {
    pushIfVisible(root);
  }

  for (const el of Array.from(root.querySelectorAll("*"))) {
    if (el.namespaceURI === "http://www.w3.org/2000/svg" && el.tagName.toLowerCase() !== "svg") continue;
    const tag = el.tagName;
    const isRange = tag === "INPUT" && (el as HTMLInputElement).type === "range";
    const elStyle = (el as HTMLElement | SVGElement).style;
    const inlineTouchAction = elStyle?.getPropertyValue?.("touch-action") || (elStyle as CSSStyleDeclaration | undefined)?.touchAction;
    const computedTouchAction =
      inlineTouchAction || (win ? win.getComputedStyle(el).getPropertyValue("touch-action") : "");
    const isSliderOrCanvas =
      el.getAttribute("role") === "slider" ||
      tag === "CANVAS" ||
      el.hasAttribute("data-sprout-touch-none") ||
      computedTouchAction === "none";
    if (isRange || isSliderOrCanvas) {
      pushIfVisible(el);
      continue;
    }
    const isOverflowing = el.scrollWidth > el.clientWidth + 2;
    if (!isOverflowing) continue;
    if (tag === "TABLE" || tag === "PRE" || el.hasAttribute("data-sprout-scroll-x")) {
      pushIfVisible(el);
      continue;
    }
    const inlineOx = (el as HTMLElement).style?.overflowX;
    if (inlineOx === "auto" || inlineOx === "scroll") {
      pushIfVisible(el);
      continue;
    }
    if (win) {
      const ox = win.getComputedStyle(el).overflowX;
      if (ox === "auto" || ox === "scroll") {
        pushIfVisible(el);
      }
    }
  }
  return rects;
}
