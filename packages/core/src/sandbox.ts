/**
 * Host side of the QuickJS WASM sandbox (WASM-only; zero asm.js fallback weight).
 *
 * Security & determinism invariants:
 * - Isolated per-card `QuickJSRuntime` by default (`isolated: true`) with independent
 *   deterministic interrupt-tick CPU budgets, wall-clock backstops, stack limits, and
 *   cumulative memory checks (both inside the interrupt handler and post-invocation).
 * - Getter-free, mini-budgeted error inspection (`__describeError`) that never calls
 *   unbudgeted `ctx.dump(handle)`, neutralizing infinite-getter hangs & multi-MB error bombs.
 * - Preserves QuickJS source line/column mapping (`mapPos = true`) across `load`, `render`,
 *   `dispatch`, `tick`, and env sync entries so runtime errors pinpoint exact TSX lines.
 */
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import type { QuickJSHandle, QuickJSRuntime, QuickJSWASMModule } from "quickjs-emscripten-core";
import { GUEST_RUNTIME_SOURCE } from "./guest/bundle.generated";
import { SPROUT_WORKLOAD_LIMITS } from "./limits";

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
  readonly reason?: "cpu" | "memory";

  constructor(
    message: string,
    readonly interrupted: boolean,
    at?: CodePosition,
    guestStack?: string,
    reason?: "cpu" | "memory",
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
  onHostInvoke?(action: string, params: unknown): void;
  /** Called immediately when a user event handler finishes, BEFORE post-handler render/effects. */
  onEndEvent?(): void;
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

const DEFAULT_MEMORY_LIMIT = SPROUT_WORKLOAD_LIMITS.defaultMemoryBytes;
const DEFAULT_MAX_STACK = SPROUT_WORKLOAD_LIMITS.defaultMaxStackBytes;
export const DEFAULT_MAX_INTERRUPT_TICKS = SPROUT_WORKLOAD_LIMITS.defaultInterruptTicks;
const STARTUP_INTERRUPT_TICKS = SPROUT_WORKLOAD_LIMITS.startupInterruptTicks;
export const DEFAULT_BUDGET_MS = 50;
const DEFAULT_WALL_BACKSTOP_MS = SPROUT_WORKLOAD_LIMITS.defaultWallBackstopMs;
const STARTUP_WALL_MS = 2_000;
const ERROR_DESCRIBE_TICKS = 50;
const ERROR_DESCRIBE_WALL_MS = 5;
const UNMOUNT_TICKS = 100;
const UNMOUNT_WALL_MS = 20;
const MAX_ERROR_MESSAGE_CHARS = 2_048;
const MAX_ERROR_STACK_CHARS = 8_192;

interface BudgetState {
  ticks: number;
  maxTicks: number;
  at: number;
  hit: boolean;
  reason: "cpu" | "memory" | null;
  memoryLimit: number;
  checkMemory: (() => number) | null;
}

let quickjs: QuickJSWASMModule | null = null;
let sharedRuntime: QuickJSRuntime | null = null;
let engineInfo: EngineInfo | null = null;
let enginePromise: Promise<EngineInfo> | null = null;
const sharedBudget: BudgetState = {
  ticks: 0,
  maxTicks: Number.POSITIVE_INFINITY,
  at: Number.POSITIVE_INFINITY,
  hit: false,
  reason: null,
  memoryLimit: DEFAULT_MEMORY_LIMIT,
  checkMemory: null,
};

function newLimitedRuntime(
  mod: QuickJSWASMModule,
  state: BudgetState,
  memoryLimit: number,
  maxStack: number,
): QuickJSRuntime {
  const rt = mod.newRuntime();
  rt.setMemoryLimit(memoryLimit);
  rt.setMaxStackSize(maxStack);
  rt.setInterruptHandler(() => {
    state.ticks++;
    if (state.ticks > state.maxTicks) {
      state.hit = true;
      state.reason = "cpu";
      return true;
    }
    if (state.checkMemory && state.ticks % 4 === 1) {
      if (state.checkMemory() > state.memoryLimit) {
        state.hit = true;
        state.reason = "memory";
        return true;
      }
    }
    if (performance.now() > state.at) {
      state.hit = true;
      state.reason = "cpu";
      return true;
    }
    return false;
  });
  return rt;
}

export function initEngine(opts: EngineOptions = {}): Promise<EngineInfo> {
  if (!enginePromise) {
    enginePromise = (async () => {
      const t0 = performance.now();
      const { default: base } = await import("@jitl/quickjs-wasmfile-release-sync");
      const variant = opts.wasmUrl ? newVariant(base, { wasmLocation: opts.wasmUrl }) : base;
      const mod = await newQuickJSWASMModuleFromVariant(variant);
      quickjs = mod;
      sharedRuntime = newLimitedRuntime(mod, sharedBudget, DEFAULT_MEMORY_LIMIT, DEFAULT_MAX_STACK);
      engineInfo = { kind: "wasm", initMs: performance.now() - t0 };
      return engineInfo;
    })().catch((err) => {
      // Clear cached rejected promise so transient WASM fetch failures can be retried.
      enginePromise = null;
      throw err;
    });
  }
  return enginePromise;
}

export function getEngine(): EngineInfo | null {
  return engineInfo;
}

const PROGRAM_FRAME = /<input>:(\d{1,9})(?::(\d{1,9}))?\)?\s*$/;
const LOAD_LINES_BEFORE = 3;

export function programPositionOf(stack: string | undefined): CodePosition | undefined {
  if (!stack) return undefined;
  for (const frame of stack.slice(0, MAX_ERROR_STACK_CHARS).split("\n")) {
    if (frame.includes("sprout-runtime.js")) continue;
    const found = PROGRAM_FRAME.exec(frame);
    if (!found) continue;
    const line = Number(found[1]) - LOAD_LINES_BEFORE;
    if (line < 1) return undefined;
    const column = found[2] === undefined ? 0 : Number(found[2]);
    return column >= 1 ? { line, column } : { line };
  }
  return undefined;
}

const MAX_GUEST_DIAGNOSTICS = 16;
const MAX_GUEST_DIAG_MESSAGE_LEN = 300;
const MAX_GUEST_DIAG_NODE_ID_LEN = 128;
const ALLOWED_GUEST_DIAG_CODES: ReadonlySet<string> = new Set([
  "PROP_DROPPED",
  "DUPLICATE_KEY",
  "TREE_LIMIT",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function validateGuestDiagnostics(
  raw: unknown,
): { code: string; message: string; nodeId?: string }[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: { code: string; message: string; nodeId?: string }[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_GUEST_DIAGNOSTICS; i++) {
    const item = raw[i];
    if (!isPlainObject(item)) continue;
    if (typeof item.code !== "string" || !ALLOWED_GUEST_DIAG_CODES.has(item.code)) continue;
    if (typeof item.message !== "string") continue;
    const message = item.message.slice(0, MAX_GUEST_DIAG_MESSAGE_LEN);
    const nodeId =
      typeof item.nodeId === "string" && item.nodeId.length > 0
        ? item.nodeId.slice(0, MAX_GUEST_DIAG_NODE_ID_LEN)
        : undefined;
    out.push(nodeId !== undefined ? { code: item.code, message, nodeId } : { code: item.code, message });
  }
  return out.length > 0 ? out : undefined;
}

function validateGuestFrame(parsed: unknown): RawGuestFrame {
  if (!isPlainObject(parsed)) {
    throw new SandboxError("Invalid guest frame: expected an object", false);
  }
  const revision = parsed.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
    throw new SandboxError("Invalid guest frame: missing valid revision", false);
  }
  if (!Array.isArray(parsed.root)) {
    throw new SandboxError("Invalid guest frame: root must be an array", false);
  }
  const diagnostics = validateGuestDiagnostics(parsed.diagnostics);
  const semanticValues = isPlainObject(parsed.semanticValues) ? parsed.semanticValues : undefined;
  return {
    revision,
    root: parsed.root,
    usesColorScheme: parsed.usesColorScheme === true,
    hasTouchedLocalState: parsed.hasTouchedLocalState === true,
    ...(diagnostics ? { diagnostics } : {}),
    ...(semanticValues ? { semanticValues } : {}),
  };
}

function validateScheduleInfo(parsed: unknown): ScheduleInfo {
  if (!isPlainObject(parsed)) {
    throw new SandboxError("Invalid guest schedule: expected an object", false);
  }
  const raf = parsed.raf;
  const nextAt = parsed.nextAt;
  const count = parsed.count;
  if (typeof raf !== "boolean") {
    throw new SandboxError("Invalid guest schedule: raf must be a boolean", false);
  }
  if (nextAt !== null && (typeof nextAt !== "number" || !Number.isFinite(nextAt))) {
    throw new SandboxError("Invalid guest schedule: nextAt must be a finite number or null", false);
  }
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new SandboxError("Invalid guest schedule: count must be a non-negative integer", false);
  }
  return { raf, nextAt, count };
}

function validateTickOutput(parsed: unknown): TickOutput {
  const sched = validateScheduleInfo(parsed);
  const rec = parsed as Record<string, unknown>;
  const rawFrame = rec.frame;
  const frame = rawFrame === null || rawFrame === undefined ? null : validateGuestFrame(rawFrame);
  const ranTimer = rec.ranTimer === true;
  return { ...sched, frame, ranTimer };
}

function parseJsonSafe(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new SandboxError(`Invalid JSON returned by guest (${label})`, false);
  }
}

export function createSandbox(callbacks: SandboxCallbacks, opts: SandboxOptions = {}): Sandbox {
  if (!quickjs || !sharedRuntime) {
    throw new Error("Sprout engine not initialized: await initEngine() first");
  }
  const isolated = opts.isolated !== false;
  const memoryLimit = opts.memoryLimit ?? DEFAULT_MEMORY_LIMIT;
  const maxStackSize = opts.maxStackSize ?? DEFAULT_MAX_STACK;
  const hasExplicitBudgetMs =
    typeof opts.budgetMs === "number" && Number.isFinite(opts.budgetMs) && opts.budgetMs > 0;
  const wallBudgetMs = hasExplicitBudgetMs ? opts.budgetMs! : DEFAULT_WALL_BACKSTOP_MS;
  const maxInterruptTicks =
    typeof opts.maxInterruptTicks === "number" &&
    Number.isFinite(opts.maxInterruptTicks) &&
    opts.maxInterruptTicks >= 1
      ? Math.floor(opts.maxInterruptTicks)
      : hasExplicitBudgetMs
        ? Math.max(DEFAULT_MAX_INTERRUPT_TICKS, Math.ceil(opts.budgetMs! * 30))
        : DEFAULT_MAX_INTERRUPT_TICKS;

  const budget: BudgetState = isolated
    ? {
        ticks: 0,
        maxTicks: Number.POSITIVE_INFINITY,
        at: Number.POSITIVE_INFINITY,
        hit: false,
        reason: null,
        memoryLimit,
        checkMemory: null,
      }
    : sharedBudget;
  const rt = isolated
    ? newLimitedRuntime(quickjs, budget, memoryLimit, maxStackSize)
    : sharedRuntime;
  const ctx = rt.newContext();
  const now = opts.now ?? (() => performance.now());

  let armedEntry: string | null = null;
  let disposed = false;
  // Private host-owned handles for guest entry functions captured during startup before any
  // author code runs. Guest code cannot replace or even see these via `globalThis`.
  const entryHandles = new Map<string, QuickJSHandle>();
  let acceptingEntries = true;

  const readMemoryUsed = (): number => {
    if (disposed) return 0;
    const dump = rt.computeMemoryUsage();
    try {
      const usedH = ctx.getProp(dump, "memory_used_size");
      try {
        return ctx.getNumber(usedH);
      } finally {
        usedH.dispose();
      }
    } finally {
      dump.dispose();
    }
  };

  if (isolated) {
    budget.checkMemory = readMemoryUsed;
  }

  const disposeEntryHandles = () => {
    for (const handle of entryHandles.values()) {
      handle.dispose();
    }
    entryHandles.clear();
  };

  const cleanupNow = () => {
    if (disposed) return;
    disposed = true;
    if (isolated) {
      budget.checkMemory = null;
      try {
        rt.executePendingJobs(32);
      } catch {
        // Ignore errors from abandoned pending jobs during disposal.
      }
    }
    disposeEntryHandles();
    ctx.dispose();
    if (isolated) rt.dispose();
  };

  // Re-entrancy-safe deterministic tick + wall-clock backstop budget guard.
  const runWithBudget = <T>(
    fn: () => T,
    ticksLimit = maxInterruptTicks,
    wallMs = wallBudgetMs,
  ): { value: T; interrupted: boolean; reason: "cpu" | "memory" | null } => {
    const prevTicks = budget.ticks;
    const prevMaxTicks = budget.maxTicks;
    const prevAt = budget.at;
    const prevHit = budget.hit;
    const prevReason = budget.reason;
    const hasOuter = Number.isFinite(prevAt) || Number.isFinite(prevMaxTicks);
    const outerRemainingTicks = Number.isFinite(prevMaxTicks)
      ? Math.max(0, prevMaxTicks - prevTicks)
      : Number.POSITIVE_INFINITY;
    const candidateAt = performance.now() + wallMs;

    budget.ticks = 0;
    budget.maxTicks = hasOuter ? Math.min(outerRemainingTicks, ticksLimit) : ticksLimit;
    budget.at = hasOuter ? Math.min(prevAt, candidateAt) : candidateAt;
    budget.hit = false;
    budget.reason = null;

    try {
      const value = fn();
      return { value, interrupted: budget.hit, reason: budget.reason };
    } finally {
      const innerTicks = budget.ticks;
      const innerHit = budget.hit;
      const innerReason = budget.reason;
      budget.ticks = hasOuter ? prevTicks + innerTicks : 0;
      budget.maxTicks = prevMaxTicks;
      budget.at = prevAt;
      if (hasOuter) {
        const exceededOuter =
          prevHit ||
          innerHit ||
          budget.ticks > prevMaxTicks ||
          performance.now() > prevAt;
        budget.hit = exceededOuter;
        budget.reason = prevReason ?? innerReason ?? (exceededOuter ? "cpu" : null);
      } else {
        budget.hit = false;
        budget.reason = null;
      }
    }
  };

  const describeErrorSafe = (handle: QuickJSHandle): { message: string; stack?: string } => {
    try {
      const descFn = entryHandles.get("__describeError");
      if (descFn) {
        const prevArmed = armedEntry;
        armedEntry = "__describeError";
        try {
          const run = runWithBudget(
            () => ctx.callFunction(descFn, ctx.undefined, handle),
            ERROR_DESCRIBE_TICKS,
            ERROR_DESCRIBE_WALL_MS,
          );
          armedEntry = prevArmed;
          const res = run.value;
          if (res.error) {
            res.error.dispose();
            return { message: "Guest threw an uninspectable error (inspection budget exceeded)" };
          }
          let json = "";
          try {
            json = ctx.typeof(res.value) === "string" ? ctx.getString(res.value) : "";
          } finally {
            res.value.dispose();
          }
          if (json) {
            const parsed = JSON.parse(json) as { message?: unknown; stack?: unknown };
            const msg =
              typeof parsed.message === "string"
                ? parsed.message.slice(0, MAX_ERROR_MESSAGE_CHARS)
                : "Unknown guest error";
            const stack =
              typeof parsed.stack === "string"
                ? parsed.stack.slice(0, MAX_ERROR_STACK_CHARS)
                : undefined;
            return stack !== undefined ? { message: msg, stack } : { message: msg };
          }
        } catch {
          return { message: "Guest threw an uninspectable error" };
        } finally {
          armedEntry = prevArmed;
        }
      }

      // Fallback before `__describeError` is registered (only reachable during trusted runtime boot).
      const run = runWithBudget(
        () => {
          const t = ctx.typeof(handle);
          if (t === "string") return { message: ctx.getString(handle).slice(0, MAX_ERROR_MESSAGE_CHARS) };
          if (t === "object") {
            const nameH = ctx.getProp(handle, "name");
            const msgH = ctx.getProp(handle, "message");
            const stackH = ctx.getProp(handle, "stack");
            try {
              const name =
                ctx.typeof(nameH) === "string" ? ctx.getString(nameH).slice(0, 64) : "Error";
              const msg =
                ctx.typeof(msgH) === "string"
                  ? ctx.getString(msgH).slice(0, MAX_ERROR_MESSAGE_CHARS)
                  : "Unknown error";
              const stack =
                ctx.typeof(stackH) === "string"
                  ? ctx.getString(stackH).slice(0, MAX_ERROR_STACK_CHARS)
                  : undefined;
              return { message: `${name}: ${msg}`, ...(stack !== undefined ? { stack } : {}) };
            } finally {
              nameH.dispose();
              msgH.dispose();
              stackH.dispose();
            }
          }
          return { message: `Error (${t})` };
        },
        ERROR_DESCRIBE_TICKS,
        ERROR_DESCRIBE_WALL_MS,
      );
      return run.value;
    } finally {
      handle.dispose();
    }
  };

  try {
    const bindFn = (name: string, impl: (...args: QuickJSHandle[]) => QuickJSHandle | void) => {
      const h = ctx.newFunction(name, impl);
      try {
        ctx.setProp(ctx.global, name, h);
      } finally {
        h.dispose();
      }
    };

    const memH = ctx.newNumber(memoryLimit);
    try {
      ctx.setProp(ctx.global, "__memoryLimit", memH);
    } finally {
      memH.dispose();
    }

    bindFn("__log", (lvl, msg) => {
      callbacks.onLog(ctx.getString(lvl), ctx.getString(msg));
    });
    bindFn("__now", () => ctx.newNumber(now()));
    bindFn("__enter", (nameHandle) => {
      const requested = ctx.getString(nameHandle);
      if (armedEntry !== null && requested === armedEntry) {
        armedEntry = null;
        return ctx.newNumber(1);
      }
      callbacks.onDenied("entry", "guest", requested);
      return ctx.newNumber(0);
    });
    bindFn("__registerEntry", (nameHandle, fnHandle) => {
      if (!acceptingEntries) return;
      const name = ctx.getString(nameHandle);
      if (!entryHandles.has(name) && ctx.typeof(fnHandle) === "function") {
        entryHandles.set(name, fnHandle.dup());
      }
    });
    bindFn("__denied", (what, orig, detail) => {
      callbacks.onDenied(ctx.getString(what), ctx.getString(orig), ctx.getString(detail));
    });
    bindFn("__chatDraft", (textHandle) => {
      callbacks.onDraft(ctx.getString(textHandle));
    });
    bindFn("__openLink", (urlHandle) => {
      callbacks.onOpenLink(ctx.getString(urlHandle));
    });
    bindFn("__hostInvoke", (actionHandle, paramsJsonHandle) => {
      const action = ctx.getString(actionHandle);
      const raw = ctx.getString(paramsJsonHandle);
      let params: unknown = {};
      try {
        params = raw ? JSON.parse(raw) : {};
      } catch {
        params = {};
      }
      callbacks.onHostInvoke?.(action, params);
    });
    bindFn("__endEvent", () => {
      callbacks.onEndEvent?.();
    });
    bindFn("__sharedOp", (jsonHandle) => {
      try {
        const parsed = JSON.parse(ctx.getString(jsonHandle)) as unknown;
        if (!isPlainObject(parsed) || typeof parsed.state !== "string") {
          return ctx.newString("");
        }
        const nextPayload = callbacks.onSharedOp?.(parsed as unknown as GuestSharedOpIntent) ?? "";
        return ctx.newString(nextPayload);
      } catch {
        return ctx.newString("");
      }
    });

    // Evaluate compiled TypeScript guest runtime inside QuickJS with startup budget.
    const initRun = runWithBudget(
      () => ctx.evalCode(GUEST_RUNTIME_SOURCE, "sprout-runtime.js"),
      STARTUP_INTERRUPT_TICKS,
      STARTUP_WALL_MS,
    );
    acceptingEntries = false;
    const initRes = initRun.value;
    if (initRes.error) {
      const desc = describeErrorSafe(initRes.error);
      throw new SandboxError(
        `Failed to initialize guest runtime: ${desc.message}`,
        initRun.interrupted,
        undefined,
        desc.stack,
        initRun.reason ?? undefined,
      );
    }
    initRes.value.dispose();
  } catch (err) {
    cleanupNow();
    throw err;
  }

  const callEntry = (
    name: string,
    args: (string | number)[],
    mapPos = false,
    ticksLimit = maxInterruptTicks,
    wallMs = wallBudgetMs,
  ): string => {
    if (disposed) throw new SandboxError("Sandbox is disposed", false);
    const fnHandle = entryHandles.get(name);
    if (!fnHandle) {
      throw new SandboxError(`Missing host entry point "${name}"`, false);
    }
    const argHandles: QuickJSHandle[] = [];
    try {
      for (const a of args) {
        argHandles.push(typeof a === "number" ? ctx.newNumber(a) : ctx.newString(a));
      }
      armedEntry = name;
      const run = runWithBudget(
        () => ctx.callFunction(fnHandle, ctx.undefined, ...argHandles),
        ticksLimit,
        wallMs,
      );
      const result = run.value;
      armedEntry = null;
      if (result.error) {
        const desc = describeErrorSafe(result.error);
        const interrupted = run.interrupted;
        const isMemoryErr =
          run.reason === "memory" ||
          /Memory limit exceeded|out of memory/i.test(desc.message);
        const msg = isMemoryErr
          ? `Memory limit exceeded (${memoryLimit} bytes)`
          : interrupted
            ? hasExplicitBudgetMs
              ? `Time limit exceeded (${opts.budgetMs}ms)`
              : `CPU limit exceeded (${ticksLimit} ticks)`
            : desc.message;
        throw new SandboxError(
          msg,
          interrupted || isMemoryErr,
          mapPos ? programPositionOf(desc.stack) : undefined,
          desc.stack,
          isMemoryErr ? "memory" : interrupted ? "cpu" : undefined,
        );
      }
      let out = "";
      try {
        out = ctx.typeof(result.value) === "string" ? ctx.getString(result.value) : "";
      } finally {
        result.value.dispose();
      }
      if (isolated && !disposed && readMemoryUsed() > memoryLimit) {
        throw new SandboxError(
          `Memory limit exceeded (${memoryLimit} bytes)`,
          true,
          undefined,
          undefined,
          "memory",
        );
      }
      return out;
    } finally {
      armedEntry = null;
      for (const h of argHandles) h.dispose();
    }
  };

  const parseOptionalFrame = (raw: string, label: string): RawGuestFrame | null =>
    raw ? validateGuestFrame(parseJsonSafe(raw, label)) : null;

  return {
    defineComponents(names) {
      callEntry("__defineHosts", [JSON.stringify(names)]);
    },
    setImportsEnabled(enabled) {
      callEntry("__setImportsEnabled", [enabled ? 1 : 0]);
    },
    registerModules(modules) {
      callEntry("__registerModules", [JSON.stringify(modules)]);
    },
    registerVirtualModules(modules) {
      callEntry("__registerVirtualModules", [JSON.stringify(modules)]);
    },
    setChatContext(text) {
      return parseOptionalFrame(
        callEntry("__setChatContext", [text === null ? 0 : text], true),
        "setChatContext",
      );
    },
    setReducedMotion(reduce) {
      return parseOptionalFrame(
        callEntry("__setMotion", [reduce ? 1 : 0], true),
        "setReducedMotion",
      );
    },
    setColorScheme(scheme) {
      return parseOptionalFrame(
        callEntry("__setColorScheme", [scheme], true),
        "setColorScheme",
      );
    },
    setSharedV2(payloadJson, renderIfLoaded = true) {
      return parseOptionalFrame(
        callEntry("__setSharedV2", [payloadJson, renderIfLoaded ? 1 : 0], true),
        "setSharedV2",
      );
    },
    load(compiledCode, requireDefault = false) {
      callEntry("__load", [compiledCode, requireDefault ? 1 : 0], true);
    },
    render() {
      return validateGuestFrame(parseJsonSafe(callEntry("__render", [], true), "render"));
    },
    dispatch(handlerId, args, requireTrusted = false) {
      return parseOptionalFrame(
        callEntry("__dispatch", [handlerId, JSON.stringify(args), requireTrusted ? 1 : 0], true),
        "dispatch",
      );
    },
    tick(nowMs) {
      return validateTickOutput(parseJsonSafe(callEntry("__tick", [nowMs], true), "tick"));
    },
    schedule() {
      return validateScheduleInfo(parseJsonSafe(callEntry("__schedule", []), "schedule"));
    },
    unmount() {
      if (disposed || !entryHandles.has("__unmount")) return;
      try {
        callEntry("__unmount", [], false, UNMOUNT_TICKS, UNMOUNT_WALL_MS);
      } catch {
        // Never allow guest effect cleanup throw to prevent clean disposal.
      }
    },
    memory() {
      if (disposed) return { used: 0, limit: memoryLimit };
      return { used: readMemoryUsed(), limit: memoryLimit };
    },
    dispose() {
      cleanupNow();
    },
  };
}
