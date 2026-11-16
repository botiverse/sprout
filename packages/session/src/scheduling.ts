/**
 * When a source update that is still streaming is compiled and rendered.
 *
 *  - immediate() (the default): inside the call. setSource / appendSource return the frame.
 *  - coalescePerFrame(clock): the text is taken at once (offsets, duplicates and gaps
 *    are answered by the call), but the compile and render run once in the next frame,
 *    on everything that arrived until then; the result goes to `host.onFrame`. This
 *    makes a person wait up to one frame for a chunk; it is never chosen for the host.
 *
 * finishSource, dispatch, tick, applyState and applyResult are synchronous under both.
 */
import type { FrameClock } from "./frameGate";

/** A streaming surface that waits for a frame runs after this long without one (a hidden
 *  tab has no frames; its timers still fire). The prototype's value. */
export const FRAME_FALLBACK_MS = 200;

export type SchedulingPolicy =
  | { kind: "immediate" }
  | { kind: "coalescePerFrame"; clock: FrameClock; fallbackMs: number };

export function immediate(): SchedulingPolicy {
  return { kind: "immediate" };
}

export function coalescePerFrame(clock: FrameClock, options: { fallbackMs?: number } = {}): SchedulingPolicy {
  return { kind: "coalescePerFrame", clock, fallbackMs: options.fallbackMs ?? FRAME_FALLBACK_MS };
}
