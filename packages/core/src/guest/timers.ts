/**
 * Host-ticked timers (`setTimeout`, `setInterval`, `requestAnimationFrame`)
 * with separate rAF queue so `prefers-reduced-motion` never evicts timers.
 */

/* oxlint-disable typescript/no-explicit-any -- Guest runtime bridges untrusted dynamic JS values inside QuickJS. */
import { GUEST_LIMITS } from "./types.js";
import type {
  GuestPrimordials,
  GuestState,
  HostBridge,
  RafRecord,
  TimerRecord,
} from "./types.js";

export interface GuestTimersModule {
  setTimeoutGuest: (fn: any, ms?: any, ...rest: any[]) => number;
  setIntervalGuest: (fn: any, ms?: any, ...rest: any[]) => number;
  rafGuest: (fn: any) => number;
  clearTimer: (id: number) => void;
  clearAllTimers: () => void;
  clearLoadTimers: () => void;
  perfApi: Readonly<{ now: () => number }>;
  schedule: () => { raf: boolean; nextAt: number | null; count: number };
  runTick: (nowMs: number, renderTree: () => Record<string, any>) => Record<string, any>;
}

export function createTimersModule(
  p: GuestPrimordials,
  state: GuestState,
  bridge: HostBridge,
): GuestTimersModule {
  const timers = new p.MapC<number, TimerRecord>();
  const rafTimers = new p.MapC<number, RafRecord>();
  let nextTimerId = 1;
  let runningTimer = 0;

  function addTimer(fn: any, delay: any, every: boolean, extraArgs: any[]): number {
    if (typeof fn !== "function") return 0;
    let ms = p.NumberC(delay);
    if (!p.isFiniteNum(ms) || ms < GUEST_LIMITS.MIN_DELAY) ms = GUEST_LIMITS.MIN_DELAY;
    else if (ms > GUEST_LIMITS.MAX_DELAY) ms = GUEST_LIMITS.MAX_DELAY;
    const id = nextTimerId++;
    p.mapSet(timers, id, {
      fn,
      at: bridge.now() + ms,
      every: every ? ms : 0,
      load: state.loading,
      args: extraArgs,
    });
    while (p.mapSize(timers) > GUEST_LIMITS.MAX_TIMERS) {
      const oldest = p.mapFirstKey(timers);
      if (oldest !== undefined) p.mapDelete(timers, oldest);
    }
    return id;
  }

  function addRaf(fn: any): number {
    if (typeof fn !== "function") return 0;
    const id = nextTimerId++;
    p.mapSet(rafTimers, id, { fn, load: state.loading });
    while (p.mapSize(rafTimers) > GUEST_LIMITS.MAX_RAF) {
      const oldest = p.mapFirstKey(rafTimers);
      if (oldest !== undefined) p.mapDelete(rafTimers, oldest);
    }
    return id;
  }

  function clearTimer(id: number): void {
    p.mapDelete(timers, id);
    p.mapDelete(rafTimers, id);
  }

  function clearAllTimers(): void {
    p.mapClear(timers);
    p.mapClear(rafTimers);
    runningTimer = 0;
  }

  function clearLoadTimers(): void {
    p.mapForEach(timers, (t, id) => {
      if (t.load) p.mapDelete(timers, id);
    });
    p.mapForEach(rafTimers, (r, id) => {
      if (r.load) p.mapDelete(rafTimers, id);
    });
  }

  function setTimeoutGuest(fn: any, ms?: any): number {
    const extra: any[] = [];
    for (let i = 2; i < arguments.length; i++) p.arrPush(extra, arguments[i]);
    return addTimer(fn, ms, false, extra);
  }

  function setIntervalGuest(fn: any, ms?: any): number {
    const extra: any[] = [];
    for (let i = 2; i < arguments.length; i++) p.arrPush(extra, arguments[i]);
    return addTimer(fn, ms, true, extra);
  }

  function rafGuest(fn: any): number {
    return addRaf(fn);
  }

  const perfApi = p.freeze({ now: () => bridge.now() });

  function schedule(): { raf: boolean; nextAt: number | null; count: number } {
    let next: number | null = null;
    p.mapForEach(timers, (t) => {
      if (next === null || t.at < next) next = t.at;
    });
    const raf = !state.motionReduced && p.mapSize(rafTimers) > 0;
    const out = p.createNullObj() as { raf: boolean; nextAt: number | null; count: number };
    out.raf = raf;
    out.nextAt = next;
    out.count = p.mapSize(timers) + p.mapSize(rafTimers);
    return out;
  }

  function runTick(nowMs: number, renderTree: () => Record<string, any>): Record<string, any> {
    if (runningTimer) {
      p.mapDelete(timers, runningTimer);
      runningTimer = 0;
    }
    state.cur = null;
    state.dirty = false;
    const due: number[] = [];
    p.mapForEach(timers, (t, id) => {
      if (t.at <= nowMs) p.arrPush(due, id);
    });
    const dueRafs: number[] = [];
    if (!state.motionReduced) {
      p.mapForEach(rafTimers, (_r, id) => p.arrPush(dueRafs, id));
    }

    let ranTimer = false;
    for (let i = 0; i < due.length; i++) {
      const id = due[i]!;
      const t = p.mapGet(timers, id);
      if (!t) continue;
      ranTimer = true;
      if (t.every) t.at = nowMs + t.every;
      else p.mapDelete(timers, id);
      runningTimer = t.every ? id : 0;
      state.origin = "timer";
      try {
        p.rApply(t.fn, undefined, t.args);
      } catch (e: any) {
        bridge.log("error", "timer callback: " + (e && e.message ? e.message : p.StringC(e)));
      }
      state.origin = "none";
      runningTimer = 0;
    }
    for (let i = 0; i < dueRafs.length; i++) {
      const id = dueRafs[i]!;
      const r = p.mapGet(rafTimers, id);
      if (!r) continue;
      ranTimer = true;
      p.mapDelete(rafTimers, id);
      state.origin = "timer";
      try {
        r.fn(nowMs);
      } catch (e: any) {
        bridge.log("error", "rAF callback: " + (e && e.message ? e.message : p.StringC(e)));
      }
      state.origin = "none";
    }
    const frame = state.dirty && state.root ? renderTree() : null;
    const s: Record<string, any> = schedule();
    s.frame = frame;
    s.ranTimer = ranTimer;
    return s;
  }

  return {
    setTimeoutGuest,
    setIntervalGuest,
    rafGuest,
    clearTimer,
    clearAllTimers,
    clearLoadTimers,
    perfApi,
    schedule,
    runTick,
  };
}
