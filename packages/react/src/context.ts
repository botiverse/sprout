import { createContext, useContext } from "react";
import type { CSSProperties, Context, ReactNode } from "react";
import type { SproutLocale } from "./staticTypes.js";

export interface SproutSurfaceContextValue {
  readOnly: boolean;
  linkProps(href: string, target?: string): Record<string, unknown>;
}

export interface SproutViewContextValue extends SproutSurfaceContextValue {
  readonly locale: SproutLocale;
  readonly offlineReadOnly: boolean;
  readonly reducedMotion: boolean;
  /** Per-mount root scope class (`.${scopePrefix}root`) for portal content containers such as `[data-sprout-popover-body]`. */
  readonly scopeClass?: string;
  /** Per-mount unique ID scope prefix (or `""` during unseeded SSR so controls omit colliding IDs). */
  readonly scopePrefix?: string;
  /** Active `--sprout-*` theme CSS custom properties for portaled overlays (`Popover`/`Select`/`Tooltip`). */
  readonly themeStyle?: CSSProperties;
  /** Controls currently queued while lazy QuickJS hydration is in flight. */
  readonly activatingNodeIds?: ReadonlySet<string>;
  readonly sourceName?: string;
  readonly sourceIcon?: ReactNode;
  readonly pendingStates: ReadonlySet<string>;
  readonly pendingNodeIds: ReadonlySet<string>;
  readonly stagePendingNodeIds: ReadonlySet<string>;
  readonly lockedStates: ReadonlySet<string>;
  readonly onConflictDraftChange?: (nodeId: string, nextValue: string) => void;
}

export interface SproutNodeContextValue {
  readonly nodeId: string;
  readonly pending: boolean;
  readonly stagePending: boolean;
  readonly conflict: boolean;
  /** Out-of-box host conflict row element ID referenced via `aria-describedby`. */
  readonly conflictDescribedBy?: string;
  /** Preserved user draft text retained in the conflicting text input (never rolled back on conflict). */
  readonly conflictDraft?: string;
}

export const DEFAULT_NODE_STATE: SproutNodeContextValue = {
  nodeId: "",
  pending: false,
  stagePending: false,
  conflict: false,
};

// Share context singletons via `Symbol.for` so `@sprout-build/react/view`, `@sprout-build/react/static`,
// and external component packages always resolve the exact same React Context instances even when
// bundled separately.
const CTX_SINGLETON_KEY = Symbol.for("@sprout-build/react/contexts/v2");
export type SlowVerifyTask = (done: () => void) => void;

interface SproutContextSingletons {
  readonly view: Context<SproutViewContextValue | null>;
  readonly node: Context<SproutNodeContextValue>;
  svgSeq: number;
  slowKeys?: Set<string>;
  slowObjs?: WeakSet<object>;
  slowQueue?: SlowVerifyTask[];
  slowRunning?: boolean;
  boot?: number;
}
const globalRegistry = globalThis as unknown as Record<symbol, SproutContextSingletons | undefined>;
const singletons = (globalRegistry[CTX_SINGLETON_KEY] ??= {
  view: createContext<SproutViewContextValue | null>(null),
  node: createContext<SproutNodeContextValue>(DEFAULT_NODE_STATE),
  svgSeq: 0,
  slowKeys: new Set(),
  slowObjs: new WeakSet(),
  slowQueue: [],
  slowRunning: false,
  boot: 0,
});

export const setEngineBooting = (active: boolean): void => {
  singletons.boot = Math.max(0, (singletons.boot ?? 0) + (active ? 1 : -1));
};
export const isEngineBooting = (): boolean => (singletons.boot ?? 0) > 0;

const slowKeys = (singletons.slowKeys ??= new Set());
const slowObjs = (singletons.slowObjs ??= new WeakSet());
const slowQueue = (singletons.slowQueue ??= []);

export function nextSvgScopePrefix(): string {
  singletons.svgSeq = (singletons.svgSeq || 0) + 1;
  return `sp_r${singletons.svgSeq}_`;
}

function slowKeyId(key: unknown): string | null {
  if (typeof key === "string" && key.length > 0) return `s:${key}`;
  if (typeof key === "number" && Number.isFinite(key)) return `n:${key}`;
  return null;
}

export function isSlowKeyPaused(key: unknown): boolean {
  const id = slowKeyId(key);
  if (id !== null) return slowKeys.has(id);
  return typeof key === "object" && key !== null && slowObjs.has(key);
}

export function setSlowKeyPaused(key: unknown, paused: boolean): void {
  const id = slowKeyId(key);
  if (id !== null) {
    if (paused) {
      if (!slowKeys.has(id) && slowKeys.size >= 512) {
        const oldest = slowKeys.values().next().value;
        if (oldest !== undefined) slowKeys.delete(oldest);
      }
      slowKeys.add(id);
    } else {
      slowKeys.delete(id);
    }
    return;
  }
  if (typeof key === "object" && key !== null) {
    if (paused) slowObjs.add(key);
    else slowObjs.delete(key);
  }
}

function drainSlowVerifyQueue(): void {
  const next = slowQueue.shift();
  if (!next) {
    singletons.slowRunning = false;
    return;
  }
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    setTimeout(drainSlowVerifyQueue, 0);
  };
  try {
    next(done);
  } catch {
    done();
  }
}

export function enqueueSlowVerify(task: SlowVerifyTask): () => void {
  slowQueue.push(task);
  if (!singletons.slowRunning) {
    singletons.slowRunning = true;
    setTimeout(drainSlowVerifyQueue, 0);
  }
  return () => {
    const idx = slowQueue.indexOf(task);
    if (idx !== -1) slowQueue.splice(idx, 1);
  };
}

export const SproutViewContext = singletons.view;
export const SproutNodeContext = singletons.node;

export function useSproutView(): SproutViewContextValue | null {
  return useContext(SproutViewContext);
}

export function useSproutNodeState(): SproutNodeContextValue {
  return useContext(SproutNodeContext);
}

/**
 * Returns the nearest Sprout surface context (`readOnly` + `linkProps`) from `<SproutView>` / `<SproutStaticView>`.
 */
export function useSproutSurface(): SproutSurfaceContextValue | null {
  return useContext(SproutViewContext);
}
