/**
 * At most one run per animation frame, on the latest value.
 *
 * A streaming surface gets new source with every chunk, and several chunks can arrive
 * within one frame; a person only sees frames. `push` keeps the latest value and runs
 * it once, in the next frame (so its result is in that frame's paint). A page without
 * frames (a hidden tab, a throttled background frame) still runs it: a timer fires
 * after `fallbackMs` if no frame came. Whoever needs the result at once (the finished
 * source) calls `cancel` and runs it itself.
 *
 * Ported from the prototype's frameGate.ts. One change: there is no default browser
 * clock (requestAnimationFrame / setTimeout); the clock is always given.
 */
export interface FrameClock {
  requestFrame(callback: () => void): number;
  cancelFrame(id: number): void;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(id: unknown): void;
}

export class FrameGate<T> {
  private waiting: { value: T; folded: number; frame: number; timer: unknown } | null = null;

  /** run(value, folded): `folded` is how many pushes this run stands for. */
  constructor(
    private readonly run: (value: T, folded: number) => void,
    private readonly fallbackMs: number,
    private readonly clock: FrameClock,
  ) {}

  push(value: T): void {
    const waiting = this.waiting;
    if (waiting) {
      waiting.value = value;
      waiting.folded++;
      return;
    }
    const fire = () => {
      const due = this.waiting;
      if (!due) return;
      this.cancel();
      this.run(due.value, due.folded);
    };
    // A frame, or the timer when there are none: whichever comes first.
    this.waiting = { value, folded: 1, frame: this.clock.requestFrame(fire), timer: this.clock.setTimer(fire, this.fallbackMs) };
  }

  /** Forget what waits. Returns how many pushes were waiting. */
  cancel(): number {
    const waiting = this.waiting;
    if (!waiting) return 0;
    this.waiting = null;
    this.clock.cancelFrame(waiting.frame);
    this.clock.clearTimer(waiting.timer);
    return waiting.folded;
  }
}
