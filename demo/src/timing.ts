/** Per-call timings of one block, as the renderer reports them (SproutTiming). */
import type { SproutCallKind, SproutTiming } from "@genui/renderer-react";

const KEEP = 4000;

export interface TimingRow {
  kind: SproutCallKind;
  calls: number;
  frames: number;
  p50: number;
  p95: number;
  max: number;
  commitP95: number;
}

const percentile = (sorted: number[], p: number): number => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!);

export class TimingStats {
  private readonly session = new Map<SproutCallKind, number[]>();
  private readonly commit = new Map<SproutCallKind, number[]>();
  private readonly frames = new Map<SproutCallKind, number>();
  version = 0;

  add(timing: SproutTiming): void {
    const list = this.session.get(timing.kind) ?? [];
    if (list.length >= KEEP) list.shift();
    list.push(timing.sessionMs);
    this.session.set(timing.kind, list);
    if (timing.changed) {
      const commits = this.commit.get(timing.kind) ?? [];
      if (commits.length >= KEEP) commits.shift();
      commits.push(timing.commitMs);
      this.commit.set(timing.kind, commits);
      this.frames.set(timing.kind, (this.frames.get(timing.kind) ?? 0) + 1);
    }
    this.version++;
  }

  clear(): void {
    this.session.clear();
    this.commit.clear();
    this.frames.clear();
    this.version++;
  }

  rows(): TimingRow[] {
    return [...this.session.entries()].map(([kind, list]) => {
      const sorted = [...list].sort((a, b) => a - b);
      const commits = [...(this.commit.get(kind) ?? [])].sort((a, b) => a - b);
      return { kind, calls: list.length, frames: this.frames.get(kind) ?? 0, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), max: sorted.at(-1) ?? 0, commitP95: percentile(commits, 0.95) };
    });
  }
}
