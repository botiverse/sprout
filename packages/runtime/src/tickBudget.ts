/**
 * How much of a second a block's timers may spend in the sandbox. Each call already has
 * a 50 ms interrupt budget; this is the budget across calls: more than TICK_BUDGET_MS of
 * sandbox time within a rolling second pauses the block's timers for a second. A tick
 * that hit the 50 ms interrupt pauses at once, and for twice as long each time in a row
 * (1 s, 2 s, 4 s ... 30 s): a callback that never returns costs one 50 ms stall per
 * pause, not four per second.
 */
export const TICK_BUDGET_MS = 200;
export const TICK_WINDOW_MS = 1000;
export const TICK_PAUSE_MS = 1000;
export const TICK_MAX_PAUSE_MS = 30000;

export class TickBudget {
  private spent: { at: number; ms: number }[] = [];
  private pausedUntil = 0;
  private interruptsInARow = 0;

  /** Account for one sandbox call that ended at `now` and took `ms`. */
  record(now: number, ms: number, interrupted: boolean): void {
    this.spent.push({ at: now, ms });
    while (this.spent.length && this.spent[0]!.at <= now - TICK_WINDOW_MS) this.spent.shift();
    if (interrupted) {
      this.interruptsInARow += 1;
      this.pausedUntil = now + Math.min(TICK_MAX_PAUSE_MS, TICK_PAUSE_MS * 2 ** (this.interruptsInARow - 1));
      return;
    }
    this.interruptsInARow = 0;
    let total = 0;
    for (const entry of this.spent) total += entry.ms;
    if (total > TICK_BUDGET_MS) {
      this.pausedUntil = now + TICK_PAUSE_MS;
      this.spent = [];
    }
  }

  /** Milliseconds the block's timers still have to wait at `now`; 0 when they may run. */
  pausedFor(now: number): number {
    return Math.max(0, this.pausedUntil - now);
  }
}
