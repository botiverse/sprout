/**
 * The reveal of one message's prose in the page: a RevealScheduler (reveal.ts) driven by
 * requestAnimationFrame. Returns how many characters of `prose` are visible now, always
 * at a grapheme boundary. React is told only when that number changes, and the loop
 * runs only while something is hidden.
 *
 * A message is revealed only if this view saw it being written (`streaming` at mount):
 * one that is met finished (a reload, the history, a one-shot answer) is whole at once,
 * and what a running one already had when the view met it is visible from the start.
 *
 * Two things the scheduler's own position does not say:
 *   - the cut can stand BEFORE the scheduler's position: while the stream is open, a last
 *     grapheme that may still grow (half a flag, a joiner) is held back (safeBoundary), and
 *     the scheduler is idle meanwhile. So the end of the stream is settled on the cut
 *     itself: as long as the finished text is not all visible, one more step runs;
 *   - a reader who asked for less motion (prefers-reduced-motion: reduce) gets no
 *     character-by-character animation: what has arrived is visible at once, from the
 *     moment the setting is on, and the scheduler is kept level with it, so turning the
 *     setting off again animates only what arrives after. Nothing else depends on this
 *     hook: the interface's source stream and its commits are fed from the message's text
 *     as it arrives (surfaceFeed), whatever is revealed here.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { RevealScheduler, safeBoundary, skipMarkup } from "./reveal";
import { trace, traceNow } from "../trace";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
const motionQuery = () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(REDUCED_MOTION) : null);
function onMotionChange(changed: () => void): () => void {
  const query = motionQuery();
  if (!query) return () => undefined;
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
}
const reducedMotionNow = () => motionQuery()?.matches ?? false;
/** The reader's "reduce motion" setting, followed while the page is open. */
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(onMotionChange, reducedMotionNow, () => false);
}

export function useReveal(prose: string, streaming: boolean, traceId?: string): number {
  const calm = usePrefersReducedMotion();
  const [watched] = useState(streaming);
  const [cut, setCut] = useState(() => prose.length);
  const cutRef = useRef(cut);
  const scheduler = useRef<RevealScheduler | null>(null);
  if (watched && !scheduler.current) scheduler.current = new RevealScheduler(prose.length);
  const text = useRef(prose);
  const open = useRef(streaming);
  const frame = useRef<number | null>(null);
  text.current = prose;
  open.current = streaming;

  useEffect(() => {
    const s = scheduler.current;
    if (!s) return;
    const now = performance.now();
    s.arrive(prose.length, now);
    if (!streaming) s.finish(now);
    if (cutRef.current > prose.length) {
      cutRef.current = prose.length;
      setCut(prose.length);
    }
    if (calm) {
      // No animation: all that arrived, now (still never half a grapheme of an open stream).
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      s.skipTo(prose.length);
      const all = safeBoundary(prose, cutRef.current, prose.length, !streaming);
      if (all !== cutRef.current) {
        if (trace) trace({ k: "paint", t: traceNow(), messageId: traceId ?? "", shown: all, by: all - cutRef.current, backlog: prose.length - all });
        cutRef.current = all;
        setCut(all);
      }
      return;
    }
    /** Something is hidden that a step would show: text the scheduler still owes, or, at
     *  the end of the stream, a last grapheme that was held back while it could still grow. */
    const owing = () => !s.idle || (!open.current && cutRef.current < text.current.length);
    const step = (at: number) => {
      frame.current = null;
      const limit = s.tick(at);
      let next = safeBoundary(text.current, Math.min(cutRef.current, text.current.length), limit, !open.current);
      // Lines that draw nothing are not typed out.
      const past = next > cutRef.current || next === 0 ? skipMarkup(text.current, next) : next;
      if (past > next) {
        next = past;
        s.skipTo(past);
      }
      if (next !== cutRef.current) {
        if (trace) trace({ k: "paint", t: traceNow(), messageId: traceId ?? "", shown: next, by: next - cutRef.current, backlog: text.current.length - next });
        cutRef.current = next;
        setCut(next);
      }
      // Idle with something held back while the stream is open: an unfinished grapheme waits
      // for the next piece, or for the end (which runs this effect again).
      if (owing()) frame.current = requestAnimationFrame(step);
    };
    if (frame.current === null && owing()) frame.current = requestAnimationFrame(step);
  }, [prose, streaming, traceId, calm]);
  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);

  if (!watched) return prose.length;
  const shown = Math.min(cut, prose.length);
  // Reduced motion: already in this render, not one effect later.
  return calm ? safeBoundary(prose, shown, prose.length, !streaming) : shown;
}
