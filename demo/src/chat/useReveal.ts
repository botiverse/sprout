/**
 * The reveal of one message's prose in the page: a RevealScheduler (reveal.ts) driven by
 * requestAnimationFrame. Returns how many characters of `prose` are visible now, always
 * at a grapheme boundary. React is told only when that number changes, and the loop
 * runs only while something is hidden.
 *
 * A message is revealed only if this view saw it being written (`streaming` at mount):
 * one that is met finished (a reload, the history, a one-shot answer) is whole at once,
 * and what a running one already had when the view met it is visible from the start.
 */
import { useEffect, useRef, useState } from "react";
import { RevealScheduler, safeBoundary, skipMarkup } from "./reveal";
import { trace, traceNow } from "../trace";

export function useReveal(prose: string, streaming: boolean, traceId?: string): number {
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
      // Idle with something held back: an unfinished grapheme waits for the next piece (or the end).
      if (!s.idle) frame.current = requestAnimationFrame(step);
    };
    if (frame.current === null && !s.idle) frame.current = requestAnimationFrame(step);
  }, [prose, streaming, traceId]);
  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);

  return watched ? Math.min(cut, prose.length) : prose.length;
}
