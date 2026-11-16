/**
 * The block's timers: the prototype's scheduler (GenUI.tsx `arm` / `runTick`), outside
 * React. The guest has setTimeout / setInterval / requestAnimationFrame but no clock;
 * after every session call the renderer reads the surface's schedule and arms ONE host
 * callback: a frame while the guest waits for a frame, else a timer to the earliest
 * deadline. The callback calls `surface.tick()`, which runs what is due, and the result
 * is committed in the same frame. Nothing is armed while the surface is frozen (off
 * screen, hidden tab: setVisibility arms again), inert, or has nothing pending; while
 * the surface is over its time budget one timer waits for the pause to end.
 */
import type { FrameResult, SurfaceSchedule } from "@genui/session";
import type { SproutEnvironment } from "./environment";

export interface TickTarget {
  schedule(): SurfaceSchedule;
  tick(nowMs?: number): FrameResult;
  inert(): boolean;
}

export interface TickScheduler {
  /** (Re)arm for the surface's current schedule. Call after every session call. */
  arm(): void;
  /** Cancel what is armed; nothing fires afterwards. */
  cancel(): void;
}

export function createTickScheduler(
  target: TickTarget,
  environment: SproutEnvironment,
  onTick: (result: FrameResult, ms: number) => void,
  onPausedChange?: (paused: boolean) => void,
): TickScheduler {
  let frame: number | null = null;
  let timer: unknown = null;
  let stopped = false;
  let paused = false;
  const setPaused = (next: boolean) => {
    if (paused === next) return;
    paused = next;
    onPausedChange?.(next);
  };
  const disarm = () => {
    if (frame !== null) environment.cancelFrame(frame);
    if (timer !== null) environment.clearTimer(timer);
    frame = null;
    timer = null;
  };
  const run = () => {
    frame = null;
    timer = null;
    if (stopped) return;
    const t0 = environment.now();
    const result = target.tick(t0);
    // onTick commits and arms again (through the caller's apply).
    onTick(result, environment.now() - t0);
  };
  const arm = () => {
    disarm();
    if (stopped || target.inert()) return;
    const schedule = target.schedule();
    if (!schedule.frame && schedule.nextAt === null) {
      setPaused(false);
      return;
    }
    if (schedule.frozen) return;
    const now = environment.now();
    if (schedule.pausedUntil > now) {
      setPaused(true);
      timer = environment.setTimer(() => {
        timer = null;
        arm();
      }, schedule.pausedUntil - now);
      return;
    }
    setPaused(false);
    if (schedule.frame) frame = environment.requestFrame(run);
    else timer = environment.setTimer(run, Math.max(0, (schedule.nextAt ?? now) - now));
  };
  return {
    arm,
    cancel() {
      stopped = true;
      disarm();
    },
  };
}
