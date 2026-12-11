/**
 * Bounded LRU QuickJS Context Pool (V2 default: max 8 active sandboxes).
 *
 * Ensures long chat timelines with dozens of Sprout cards keep WASM memory strictly
 * bounded: when capacity is reached, the least-recently-used idle surface is evicted
 * (preferring lower-priority background surfaces over interactive user-touched cards),
 * runs its unmount/eviction hook safely, and disposes its QuickJS context.
 */
import { SPROUT_WORKLOAD_LIMITS } from "./limits.js";
import type { Sandbox } from "./sandbox.js";

export const DEFAULT_POOL_MAX_ACTIVE = SPROUT_WORKLOAD_LIMITS.defaultPoolMaxActive;
const MAX_PREVIOUSLY_SEEN_IDS = 1_024;

export type PoolEntryPriority = "low" | "normal" | "interactive";

export interface SandboxPoolOptions {
  /** Maximum number of concurrently active QuickJS sandboxes (default 8, minimum 1). */
  maxActive?: number;
}

export interface WithSandboxOptions {
  /** Whether accessing this entry promotes it to the MRU tail (default `true`; `false` for background `tick`/`schedule`). */
  readonly touch?: boolean;
  /** Optional priority hint; eviction prefers `"low"` / `"normal"` before `"interactive"` user-touched cards. */
  readonly priority?: PoolEntryPriority;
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
  priority: PoolEntryPriority;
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

  /** Updates the eviction priority hint for an already-pooled surface (no LRU promotion). */
  setPriority(id: string, priority: PoolEntryPriority): void {
    const entry = this.entries.get(id);
    if (entry) entry.priority = priority;
  }

  /**
   * Runs `fn` against an already-active sandbox WITHOUT promoting it in LRU order and
   * WITHOUT creating/rehydrating if absent. Ideal for background `schedule()` / `tick()`
   * polling so animated cards cannot starve and evict user-interacted form cards.
   */
  peekSandbox<T>(id: string, fn: (sandbox: Sandbox) => T): T | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    entry.pinned++;
    try {
      return fn(entry.sandbox);
    } finally {
      entry.pinned--;
      this.finalizeUnpinned(entry);
    }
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
    opts: WithSandboxOptions = {},
  ): T {
    let entry = this.entries.get(id);
    let rehydrated = false;

    if (entry) {
      if (opts.priority !== undefined) entry.priority = opts.priority;
      if (opts.touch !== false) {
        // O(1) LRU touch: delete & re-insert at MRU tail.
        this.entries.delete(id);
        this.entries.set(id, entry);
      }
    } else {
      // Create BEFORE mutating stats or evicting? Wait: if at capacity, evict first so
      // peak live QuickJS VMs never exceeds `maxActive`, but only update `previouslySeen` /
      // `rehydrationCount` AFTER `create()` succeeds!
      this.evictIfNeeded();
      const sandbox = create();
      if (this.previouslySeen.has(id)) {
        rehydrated = true;
        this.rehydrationCount++;
      } else {
        this.trackSeen(id);
      }
      entry = {
        id,
        sandbox,
        onEvict,
        priority: opts.priority ?? "normal",
        pinned: 0,
        pendingDispose: false,
      };
      this.entries.set(id, entry);
    }

    entry.pinned++;
    try {
      return fn(entry.sandbox, rehydrated);
    } finally {
      entry.pinned--;
      this.finalizeUnpinned(entry);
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
    entry.sandbox.unmount();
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
        entry.sandbox.unmount();
      } catch {
        // Isolate unmount errors so remaining sandboxes are always disposed.
      }
      try {
        entry.onEvict();
      } catch {
        // Isolate `onEvict` errors so remaining sandboxes are NEVER leaked.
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

  private trackSeen(id: string): void {
    this.previouslySeen.add(id);
    while (this.previouslySeen.size > MAX_PREVIOUSLY_SEEN_IDS) {
      const oldest = this.previouslySeen.values().next().value;
      if (oldest === undefined) break;
      this.previouslySeen.delete(oldest);
    }
  }

  private finalizeUnpinned(entry: PoolEntry): void {
    if (entry.pinned > 0) return;
    if (entry.pendingDispose) {
      if (this.entries.get(entry.id) === entry) {
        this.entries.delete(entry.id);
      }
      try {
        entry.sandbox.unmount();
      } catch {
        // Ignore unmount error on disposal.
      }
      entry.sandbox.dispose();
      return;
    }
    if (this.entries.size > this.maxActive) {
      this.evictExcess();
    }
  }

  private pickVictim(): PoolEntry | undefined {
    // Prefer evicting the oldest unpinned `"low"` -> `"normal"` -> `"interactive"` entry.
    let normalVictim: PoolEntry | undefined;
    let interactiveVictim: PoolEntry | undefined;
    for (const entry of this.entries.values()) {
      if (entry.pinned > 0) continue;
      if (entry.priority === "low") return entry;
      if (entry.priority === "normal" && !normalVictim) normalVictim = entry;
      else if (entry.priority === "interactive" && !interactiveVictim) interactiveVictim = entry;
    }
    return normalVictim ?? interactiveVictim;
  }

  private evictOne(victim: PoolEntry): void {
    this.entries.delete(victim.id);
    this.evictionCount++;
    try {
      victim.sandbox.unmount();
    } catch {
      // Never allow unmount failure to abort eviction.
    }
    try {
      victim.onEvict();
    } catch {
      // Never allow `onEvict` throw to leak QuickJS memory or abort remaining evictions.
    } finally {
      victim.sandbox.dispose();
    }
  }

  private evictIfNeeded(): void {
    while (this.entries.size >= this.maxActive) {
      const victim = this.pickVictim();
      if (!victim) {
        // Every slot is actively mid-call (only reachable via nested re-entrancy); do not corrupt them.
        break;
      }
      this.evictOne(victim);
    }
  }

  private evictExcess(): void {
    while (this.entries.size > this.maxActive) {
      const victim = this.pickVictim();
      if (!victim) break;
      this.evictOne(victim);
    }
  }
}

let defaultPool: SandboxPool | null = null;

export function getDefaultSandboxPool(): SandboxPool {
  defaultPool ??= new SandboxPool({ maxActive: DEFAULT_POOL_MAX_ACTIVE });
  return defaultPool;
}
