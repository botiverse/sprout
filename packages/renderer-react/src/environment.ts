/**
 * Everything the renderer takes from the platform besides React DOM: the clock, frames,
 * timers, and whether the block can be seen. All of it is injected (the `environment`
 * prop), so a test moves time by hand and a host can replace any part.
 */
export interface SproutEnvironment {
  /** A monotonic clock in ms (the session's `host.now`). */
  now(): number;
  requestFrame(callback: () => void): number;
  cancelFrame(id: number): void;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(id: unknown): void;
  /** Tell `onChange` whether `element` is on screen; returns how to stop. Absent: always visible. */
  observeVisibility?(element: Element, onChange: (visible: boolean) => void): () => void;
  /** The page is in the foreground (not a hidden tab). Absent: always. */
  isForeground?(): boolean;
  /** Call `listener` when isForeground() may have changed; returns how to stop. */
  onForegroundChange?(listener: () => void): () => void;
  /** The platform's motion preference: true = the person asked for reduced motion.
   *  Absent: no reduction. A host's own setting overrides it (SproutSurface reducedMotion). */
  prefersReducedMotion?(): boolean;
  /** Call `listener` when prefersReducedMotion() may have changed; returns how to stop. */
  onReducedMotionChange?(listener: () => void): () => void;
}

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/** The browser's own: performance.now, requestAnimationFrame, setTimeout,
 *  IntersectionObserver and document.visibilityState. Read when called, not when made. */
export function browserEnvironment(): SproutEnvironment {
  return {
    now: () => performance.now(),
    requestFrame: (callback) => requestAnimationFrame(callback),
    cancelFrame: (id) => cancelAnimationFrame(id),
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    observeVisibility(element, onChange) {
      if (typeof IntersectionObserver === "undefined") return () => {};
      const observer = new IntersectionObserver((entries) => onChange(entries.at(-1)?.isIntersecting ?? true));
      observer.observe(element);
      return () => observer.disconnect();
    },
    isForeground: () => typeof document === "undefined" || !document.hidden,
    onForegroundChange(listener) {
      if (typeof document === "undefined") return () => {};
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
    prefersReducedMotion: () => typeof matchMedia === "function" && matchMedia(REDUCED_MOTION).matches,
    onReducedMotionChange(listener) {
      if (typeof matchMedia !== "function") return () => {};
      const query = matchMedia(REDUCED_MOTION);
      query.addEventListener?.("change", listener);
      return () => query.removeEventListener?.("change", listener);
    },
  };
}

let shared: SproutEnvironment | null = null;
/** One browserEnvironment() for every surface that was not given another. */
export function defaultEnvironment(): SproutEnvironment {
  return (shared ??= browserEnvironment());
}
