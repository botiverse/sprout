/**
 * Bounded LRU QuickJS Context Pool (V2 default: max 8 active sandboxes).
 *
 * Ensures long chat timelines with dozens of Sprout cards keep WASM memory strictly
 * bounded: when capacity is reached, the least-recently-used idle surface is evicted
 * (invoking its `onEvict` callback so the host can persist a static snapshot and dispose
 * its QuickJS context), and transparently re-hydrated if the user interacts with it later.
 */
import type { Sandbox } from "./sandbox";

export const DEFAULT_POOL_MAX_ACTIVE = 8;

export interface SandboxPoolOptions {
  /** Maximum number of concurrently active QuickJS sandboxes (default 8, minimum 1). */
  maxActive?: number;
}

export interface SandboxPoolStats {
  readonly active: number;
  readonly maxActive: number;
  readonly evictions: number;
  readonly rehydrations: number;
  readonly activeIds: readonly string[];
}

interface PoolEntry {
  readonly id: string;
  readonly sandbox: Sandbox;
  readonly onEvict: () => void;
  pinned: number;
  pendingDispose: boolean;
}

export class SandboxPool {
  readonly maxActive: number;

  private readonly entries = new Map<string, PoolEntry>();
  private readonly previouslySeen = new Set<string>();
  private evictionCount = 0;
  private rehydrationCount = 0;

  constructor(options: SandboxPoolOptions = {}) {
    const raw = options.maxActive ?? DEFAULT_POOL_MAX_ACTIVE;
    if (!Number.isInteger(raw) || raw < 1) {
      throw new RangeError(`SandboxPool maxActive must be a positive integer (got ${raw}).`);
    }
    this.maxActive = raw;
  }

  /** Whether `id` currently holds a live QuickJS sandbox in the pool. */
  has(id: string): boolean {
    return this.entries.has(id);
  }

  /**
   * Acquires (or touches) the sandbox for `id`, pins it while `fn` runs so it cannot be
   * evicted mid-execution, and unpins in `finally`.
   */
  withSandbox<T>(
    id: string,
    create: () => Sandbox,
    onEvict: () => void,
    fn: (sandbox: Sandbox, rehydrated: boolean) => T,
  ): T {
    let entry = this.entries.get(id);
    let rehydrated = false;

    if (entry) {
      // O(1) LRU touch: delete & re-insert at MRU tail.
      this.entries.delete(id);
      this.entries.set(id, entry);
    } else {
      this.evictIfNeeded();
      if (this.previouslySeen.has(id)) {
        rehydrated = true;
        this.rehydrationCount++;
      } else {
        this.previouslySeen.add(id);
      }
      const sandbox = create();
      entry = { id, sandbox, onEvict, pinned: 0, pendingDispose: false };
      this.entries.set(id, entry);
    }

    entry.pinned++;
    try {
      return fn(entry.sandbox, rehydrated);
    } finally {
      entry.pinned--;
      if (entry.pinned === 0 && entry.pendingDispose) {
        if (this.entries.get(id) === entry) {
          this.entries.delete(id);
        }
        entry.sandbox.dispose();
      }
    }
  }

  /**
   * Explicitly disposes and removes `id` from the pool (called on surface `dispose()`).
   * If `id` is currently pinned mid-execution, defers actual sandbox disposal until the
   * enclosing `withSandbox` finishes so QuickJS handles are never freed while live.
   */
  release(id: string): void {
    const entry = this.entries.get(id);
    this.previouslySeen.delete(id);
    if (!entry) return;
    if (entry.pinned > 0) {
      entry.pendingDispose = true;
      return;
    }
    this.entries.delete(id);
    entry.sandbox.dispose();
  }

  /** Disposes every active sandbox currently held by this pool (deferring any pinned entry). */
  disposeAll(): void {
    const all = Array.from(this.entries.values());
    this.previouslySeen.clear();
    for (const entry of all) {
      if (entry.pinned > 0) {
        entry.pendingDispose = true;
        continue;
      }
      this.entries.delete(entry.id);
      try {
        entry.onEvict();
      } finally {
        entry.sandbox.dispose();
      }
    }
  }

  stats(): SandboxPoolStats {
    return {
      active: this.entries.size,
      maxActive: this.maxActive,
      evictions: this.evictionCount,
      rehydrations: this.rehydrationCount,
      activeIds: Array.from(this.entries.keys()),
    };
  }

  private evictIfNeeded(): void {
    while (this.entries.size >= this.maxActive) {
      let victim: PoolEntry | undefined;
      for (const entry of this.entries.values()) {
        if (entry.pinned === 0) {
          victim = entry;
          break;
        }
      }
      if (!victim) {
        // Every slot is actively mid-call (only reachable via nested re-entrancy); do not corrupt them.
        break;
      }
      this.entries.delete(victim.id);
      this.evictionCount++;
      try {
        victim.onEvict();
      } finally {
        victim.sandbox.dispose();
      }
    }
  }
}

let defaultPool: SandboxPool | null = null;

export function getDefaultSandboxPool(): SandboxPool {
  defaultPool ??= new SandboxPool({ maxActive: DEFAULT_POOL_MAX_ACTIVE });
  return defaultPool;
}
