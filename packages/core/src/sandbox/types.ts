import { SPROUT_WORKLOAD_LIMITS } from "../limits.js";
import type { SandboxInterruptReason } from "../constants.js";

export type EngineKind = "wasm";

export interface EngineInfo {
  kind: EngineKind;
  initMs: number;
}

export interface EngineOptions {
  wasmUrl?: string;
}

export interface RawGuestFrame {
  revision: number;
  root: unknown[];
  usesColorScheme?: boolean;
  hasTouchedLocalState?: boolean;
  diagnostics?: { code: string; message: string; nodeId?: string }[];
  semanticValues?: Record<string, unknown>;
}

export interface ScheduleInfo {
  raf: boolean;
  nextAt: number | null;
  count: number;
}

export interface TickOutput extends ScheduleInfo {
  frame: RawGuestFrame | null;
  /** True if at least one due timer callback ran during this tick (even without re-rendering). */
  ranTimer: boolean;
}

export interface CodePosition {
  line: number;
  column?: number;
}

export class SandboxError extends Error {
  readonly at?: CodePosition;
  readonly guestStack?: string;
  readonly reason?: SandboxInterruptReason;

  constructor(
    message: string,
    readonly interrupted: boolean,
    at?: CodePosition,
    guestStack?: string,
    reason?: SandboxInterruptReason,
  ) {
    super(message);
    this.name = "SandboxError";
    if (at !== undefined) this.at = at;
    if (guestStack !== undefined) this.guestStack = guestStack;
    if (reason !== undefined) this.reason = reason;
  }
}

export interface GuestSharedOpIntent {
  state: string;
  op: unknown;
  sourceNodeId?: string;
  ifSeq?: number | null;
  debounceMs?: number;
}

export interface SandboxCallbacks {
  onLog(level: string, message: string): void;
  onDraft(text: string): void;
  onOpenLink(url: string): void;
  /** Generic host action bridge (`host.invoke(action, params)`) for Reverse Host Manifests. */
  /**
   * Guest `host.invoke(action, params)` from a user event. Return a positive invocation id to
   * accept (later delivered with `settleInvoke`), or a rejection reason string.
   */
  onHostInvoke?(action: string, params: unknown): number | string | void;
  /** Called immediately when a user event handler finishes, BEFORE post-handler render/effects. */
  onEndEvent?(stoppedPropagation?: boolean, defaultPrevented?: boolean): void;
  /**
   * V2 declarative shared-state op intent emitted synchronously from `useShared(name).*`.
   * May return an updated `GuestSharedStatePayload` JSON string so multiple ops in one
   * click handler observe deterministic optimistic state without re-entering QuickJS.
   */
  onSharedOp?(intent: GuestSharedOpIntent): string;
  onDenied(what: string, origin: string, detail: string): void;
}

export interface SandboxOptions {
  now?: () => number;
  /** Per-card isolated `QuickJSRuntime` (default `true` for strict heap/deadline isolation). */
  isolated?: boolean;
  memoryLimit?: number;
  maxStackSize?: number;
  /**
   * Primary deterministic CPU budget in QuickJS interrupt ticks (~10,000 VM ops per tick).
   * Defaults to `SPROUT_WORKLOAD_LIMITS.defaultInterruptTicks` (800 ticks ≈ 8M ops).
   */
  maxInterruptTicks?: number;
  /**
   * Optional wall-clock CPU cap in ms. When omitted, a generous wall-clock safety backstop
   * (`500 ms`) guards C-level stalls while `maxInterruptTicks` drives deterministic budgets.
   */
  budgetMs?: number;
}

export interface Sandbox {
  defineComponents(names: readonly string[]): void;
  setImportsEnabled(enabled: boolean): void;
  registerModules(modules: Readonly<Record<string, string>>): void;
  registerVirtualModules(modules: Readonly<Record<string, readonly string[]>>): void;
  setChatContext(text: string | null): RawGuestFrame | null;
  /** Replaces guest host data with parsed `json` (or `null`) and re-renders when loaded. */
  setHostData(json: string | null): RawGuestFrame | null;
  /**
   * Resolves the guest promise of accepted invocation `id` with `resultJson`
   * (`{"ok":true,"value":…}` / `{"ok":false,"error":"…"}`), resumes awaiting guest code, and
   * returns a frame when that changed state.
   */
  settleInvoke(id: number, resultJson: string): RawGuestFrame | null;
  setReducedMotion(reduce: boolean): RawGuestFrame | null;
  setColorScheme(scheme: "light" | "dark"): RawGuestFrame | null;
  /** V2 viewer-projected + optimistic shared state sync (JSON payload). */
  setSharedV2(payloadJson: string, renderIfLoaded?: boolean): RawGuestFrame | null;
  load(compiledCode: string, requireDefault?: boolean): void;
  render(): RawGuestFrame;
  dispatch(handlerId: string, args: readonly unknown[], requireTrusted?: boolean): RawGuestFrame | null;
  tick(nowMs: number): TickOutput;
  schedule(): ScheduleInfo;
  unmount(): void;
  memory(): { used: number; limit: number };
  dispose(): void;
}

export interface BudgetState {
  ticks: number;
  maxTicks: number;
  at: number;
  hit: boolean;
  reason: SandboxInterruptReason | null;
  memoryLimit: number;
  checkMemory: (() => number) | null;
}

export const DEFAULT_MEMORY_LIMIT = SPROUT_WORKLOAD_LIMITS.defaultMemoryBytes;
export const DEFAULT_MAX_STACK = SPROUT_WORKLOAD_LIMITS.defaultMaxStackBytes;
export const DEFAULT_MAX_INTERRUPT_TICKS = SPROUT_WORKLOAD_LIMITS.defaultInterruptTicks;
export const STARTUP_INTERRUPT_TICKS = SPROUT_WORKLOAD_LIMITS.startupInterruptTicks;
/** Max QuickJS promise jobs run per drain (guest `await` continuations); the CPU budget still applies. */
export const MAX_PENDING_JOBS_PER_DRAIN = 10_000;
export const DEFAULT_BUDGET_MS = 50;
export const DEFAULT_WALL_BACKSTOP_MS = SPROUT_WORKLOAD_LIMITS.defaultWallBackstopMs;
export const STARTUP_WALL_MS = 2_000;
export const ERROR_DESCRIBE_TICKS = 50;
export const ERROR_DESCRIBE_WALL_MS = 5;
export const UNMOUNT_TICKS = 100;
export const UNMOUNT_WALL_MS = 20;
export const MAX_ERROR_MESSAGE_CHARS = 2_048;
export const MAX_ERROR_STACK_CHARS = 8_192;
