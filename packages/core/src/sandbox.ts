/**
 * Host side of the QuickJS WASM sandbox (WASM-only; zero asm.js fallback weight).
 * Async one-time WASM initialization (`initEngine`), followed by synchronous
 * `load` / `render` / `dispatch` / `tick` calls bounded by memory, stack, and CPU
 * interrupt budgets.
 */
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import type { QuickJSContext, QuickJSHandle, QuickJSRuntime, QuickJSWASMModule } from "quickjs-emscripten-core";
import { GUEST_RUNTIME_SOURCE } from "./guest/bundle.generated";
import type { ChatSendPayload, JsonValue, VNode } from "./types";

export type EngineKind = "wasm";
export type SandboxMode = "v2" | "v1";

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
  diagnostics?: { code: string; message: string; nodeId?: string }[];
}

export interface RawLegacyGuestFrame {
  revision: number;
  root: VNode[];
  usesColorScheme?: boolean;
  diagnostics?: { code: string; message: string; nodeId?: string }[];
}

export interface ScheduleInfo {
  raf: boolean;
  nextAt: number | null;
  count: number;
}

export interface TickOutput extends ScheduleInfo {
  frame: RawGuestFrame | null;
}

export interface CodePosition {
  line: number;
  column?: number;
}

export class SandboxError extends Error {
  readonly at?: CodePosition;
  constructor(message: string, readonly interrupted: boolean, at?: CodePosition) {
    super(message);
    if (at !== undefined) this.at = at;
  }
}

export interface GuestSharedOpIntent {
  state: string;
  op: unknown;
  sourceNodeId?: string;
  ifSeq?: number | null;
}

export interface SandboxCallbacks {
  onLog(level: string, message: string): void;
  onDraft(text: string): void;
  onSend?(payload: ChatSendPayload): void;
  onOpenLink(url: string): void;
  onSharedWrite?(state: Record<string, JsonValue>): void;
  /**
   * V2 declarative shared-state op intent emitted synchronously from `useShared(name).*`.
   * May return an updated `GuestSharedStatePayload` JSON string so multiple ops in one
   * click handler observe deterministic optimistic state without re-entering QuickJS.
   */
  onSharedOp?(intent: GuestSharedOpIntent): string;
  onDenied(what: string, origin: string, detail: string): void;
}

export interface SandboxOptions {
  /** Runtime mode: `"v2"` (declarative `useShared`, slots, string handler IDs) or legacy `"v1"`. Default: `"v2"`. */
  mode?: SandboxMode;
  now?: () => number;
  isolated?: boolean;
  memoryLimit?: number;
  maxStackSize?: number;
  budgetMs?: number;
}

export interface Sandbox {
  readonly mode: SandboxMode;
  defineComponents(names: readonly string[]): void;
  setChatContext(text: string | null): RawGuestFrame | null;
  setReducedMotion(reduce: boolean): RawGuestFrame | null;
  setColorScheme(scheme: "light" | "dark"): RawGuestFrame | null;
  /** Legacy V1 whole-object shared state sync (no-op in V2 mode). */
  setSharedState(state: Record<string, JsonValue>): RawGuestFrame | null;
  /** V2 viewer-projected + optimistic shared state sync (JSON payload). */
  setSharedV2(payloadJson: string, renderIfLoaded?: boolean): RawGuestFrame | null;
  load(compiledCode: string, requireDefault?: boolean): void;
  render(): RawGuestFrame;
  dispatch(handlerId: string | number, args: readonly unknown[]): RawGuestFrame | null;
  tick(nowMs: number): TickOutput;
  schedule(): ScheduleInfo;
  memory(): { used: number; limit: number };
  dispose(): void;
}

const DEFAULT_MEMORY_LIMIT = 32 * 1024 * 1024;
const DEFAULT_MAX_STACK = 256 * 1024;
export const DEFAULT_BUDGET_MS = 50;
const STARTUP_BUDGET_MS = 2000;

interface Deadline {
  at: number;
  hit: boolean;
}

let quickjs: QuickJSWASMModule | null = null;
let sharedRuntime: QuickJSRuntime | null = null;
let engineInfo: EngineInfo | null = null;
let enginePromise: Promise<EngineInfo> | null = null;
const sharedDeadline: Deadline = { at: 0, hit: false };

function newLimitedRuntime(
  mod: QuickJSWASMModule,
  state: Deadline,
  memoryLimit: number,
  maxStack: number,
): QuickJSRuntime {
  const rt = mod.newRuntime();
  rt.setMemoryLimit(memoryLimit);
  rt.setMaxStackSize(maxStack);
  rt.setInterruptHandler(() => {
    if (performance.now() > state.at) {
      state.hit = true;
      return true;
    }
    return false;
  });
  return rt;
}

export function initEngine(opts: EngineOptions = {}): Promise<EngineInfo> {
  enginePromise ??= (async () => {
    const t0 = performance.now();
    const { default: base } = await import("@jitl/quickjs-wasmfile-release-sync");
    const variant = opts.wasmUrl ? newVariant(base, { wasmLocation: opts.wasmUrl }) : base;
    const mod = await newQuickJSWASMModuleFromVariant(variant);
    quickjs = mod;
    sharedRuntime = newLimitedRuntime(mod, sharedDeadline, DEFAULT_MEMORY_LIMIT, DEFAULT_MAX_STACK);
    engineInfo = { kind: "wasm", initMs: performance.now() - t0 };
    return engineInfo;
  })();
  return enginePromise;
}

export function getEngine(): EngineInfo | null {
  return engineInfo;
}

const PROGRAM_FRAME = /<input>:(\d{1,9})(?::(\d{1,9}))?\)?\s*$/;
const LOAD_LINES_BEFORE = 3;

export function programPositionOf(stack: string | undefined): CodePosition | undefined {
  if (!stack) return undefined;
  for (const frame of stack.slice(0, 8192).split("\n")) {
    const found = PROGRAM_FRAME.exec(frame);
    if (!found) continue;
    const line = Number(found[1]) - LOAD_LINES_BEFORE;
    if (line < 1) return undefined;
    const column = found[2] === undefined ? 0 : Number(found[2]);
    return column >= 1 ? { line, column } : { line };
  }
  return undefined;
}

function describeError(ctx: QuickJSContext, handle: QuickJSHandle): { message: string; stack?: string } {
  const err = ctx.dump(handle) as { name?: string; message?: string; stack?: string } | unknown;
  handle.dispose();
  if (err && typeof err === "object") {
    const o = err as { name?: string; message?: string; stack?: string };
    return {
      message: `${o.name ?? "Error"}: ${o.message ?? JSON.stringify(o)}`,
      stack: typeof o.stack === "string" ? o.stack : undefined,
    };
  }
  return { message: String(err) };
}

export function createSandbox(callbacks: SandboxCallbacks, opts: SandboxOptions = {}): Sandbox {
  if (!quickjs || !sharedRuntime) {
    throw new Error("Sprout engine not initialized: await initEngine() first");
  }
  const mode: SandboxMode = opts.mode === "v1" ? "v1" : "v2";
  const isolated = opts.isolated === true;
  const memoryLimit = opts.memoryLimit ?? DEFAULT_MEMORY_LIMIT;
  const deadline: Deadline = isolated ? { at: 0, hit: false } : sharedDeadline;
  const rt = isolated
    ? newLimitedRuntime(quickjs, deadline, memoryLimit, opts.maxStackSize ?? DEFAULT_MAX_STACK)
    : sharedRuntime;
  const ctx = rt.newContext();
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const now = opts.now ?? (() => performance.now());

  let armedEntry: string | null = null;
  let disposed = false;

  const runWithBudget = <T>(fn: () => T, ms = budgetMs): T => {
    deadline.hit = false;
    deadline.at = performance.now() + ms;
    try {
      return fn();
    } finally {
      deadline.at = Number.POSITIVE_INFINITY;
    }
  };

  const bindFn = (name: string, impl: (...args: QuickJSHandle[]) => QuickJSHandle | void) => {
    const h = ctx.newFunction(name, impl);
    ctx.setProp(ctx.global, name, h);
    h.dispose();
  };

  const modeHandle = ctx.newString(mode);
  ctx.setProp(ctx.global, "__mode", modeHandle);
  modeHandle.dispose();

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
  bindFn("__denied", (what, orig, detail) => {
    callbacks.onDenied(ctx.getString(what), ctx.getString(orig), ctx.getString(detail));
  });
  bindFn("__chatDraft", (textHandle) => {
    callbacks.onDraft(ctx.getString(textHandle));
  });
  bindFn("__openLink", (urlHandle) => {
    callbacks.onOpenLink(ctx.getString(urlHandle));
  });

  if (mode === "v1") {
    bindFn("__chatSend", (jsonHandle) => {
      try {
        const parsed = JSON.parse(ctx.getString(jsonHandle)) as ChatSendPayload;
        callbacks.onSend?.(parsed);
      } catch {
        // Ignore malformed payload.
      }
    });
    bindFn("__sharedWrite", (jsonHandle) => {
      try {
        const parsed = JSON.parse(ctx.getString(jsonHandle)) as Record<string, JsonValue>;
        callbacks.onSharedWrite?.(parsed);
      } catch {
        // Ignore malformed payload.
      }
    });
  } else {
    bindFn("__sharedOp", (jsonHandle) => {
      try {
        const parsed = JSON.parse(ctx.getString(jsonHandle)) as GuestSharedOpIntent;
        const nextPayload = callbacks.onSharedOp?.(parsed) ?? "";
        return ctx.newString(nextPayload);
      } catch {
        return ctx.newString("");
      }
    });
  }

  // Evaluate compiled TypeScript guest runtime inside QuickJS with startup budget.
  const initRes = runWithBudget(() => ctx.evalCode(GUEST_RUNTIME_SOURCE, "sprout-runtime.js"), STARTUP_BUDGET_MS);
  if (initRes.error) {
    const desc = describeError(ctx, initRes.error);
    ctx.dispose();
    if (isolated) rt.dispose();
    throw new SandboxError(`Failed to initialize guest runtime: ${desc.message}`, deadline.hit);
  }
  initRes.value.dispose();

  const callEntry = (name: string, args: (string | number)[], mapPos = false): string => {
    if (disposed) throw new SandboxError("Sandbox is disposed", false);
    const fnHandle = ctx.getProp(ctx.global, name);
    const argHandles: QuickJSHandle[] = [];
    try {
      for (const a of args) {
        argHandles.push(typeof a === "number" ? ctx.newNumber(a) : ctx.newString(a));
      }
      armedEntry = name;
      const result = runWithBudget(() => ctx.callFunction(fnHandle, ctx.undefined, ...argHandles));
      armedEntry = null;
      if (result.error) {
        const desc = describeError(ctx, result.error);
        const interrupted = deadline.hit;
        const msg = interrupted ? `Time limit exceeded (${budgetMs}ms)` : desc.message;
        throw new SandboxError(msg, interrupted, mapPos ? programPositionOf(desc.stack) : undefined);
      }
      const out = ctx.typeof(result.value) === "string" ? ctx.getString(result.value) : "";
      result.value.dispose();
      return out;
    } finally {
      armedEntry = null;
      fnHandle.dispose();
      for (const h of argHandles) h.dispose();
    }
  };

  const parseOptionalFrame = (raw: string): RawGuestFrame | null =>
    raw ? (JSON.parse(raw) as RawGuestFrame) : null;

  return {
    mode,
    defineComponents(names) {
      callEntry("__defineHosts", [JSON.stringify(names)]);
    },
    setChatContext(text) {
      return parseOptionalFrame(callEntry("__setChatContext", [text === null ? 0 : text]));
    },
    setReducedMotion(reduce) {
      return parseOptionalFrame(callEntry("__setMotion", [reduce ? 1 : 0]));
    },
    setColorScheme(scheme) {
      return parseOptionalFrame(callEntry("__setColorScheme", [scheme]));
    },
    setSharedState(state) {
      if (mode !== "v1") return null;
      return parseOptionalFrame(callEntry("__setShared", [JSON.stringify(state)]));
    },
    setSharedV2(payloadJson, renderIfLoaded = true) {
      if (mode !== "v2") return null;
      return parseOptionalFrame(callEntry("__setSharedV2", [payloadJson, renderIfLoaded ? 1 : 0]));
    },
    load(compiledCode, requireDefault = false) {
      callEntry("__load", [compiledCode, requireDefault ? 1 : 0], true);
    },
    render() {
      return JSON.parse(callEntry("__render", [])) as RawGuestFrame;
    },
    dispatch(handlerId, args) {
      return parseOptionalFrame(callEntry("__dispatch", [handlerId, JSON.stringify(args)]));
    },
    tick(nowMs) {
      return JSON.parse(callEntry("__tick", [nowMs])) as TickOutput;
    },
    schedule() {
      return JSON.parse(callEntry("__schedule", [])) as ScheduleInfo;
    },
    memory() {
      const dump = rt.computeMemoryUsage();
      const obj = ctx.dump(dump) as { memory_used_size?: number };
      dump.dispose();
      return { used: obj.memory_used_size ?? 0, limit: memoryLimit };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      ctx.dispose();
      if (isolated) rt.dispose();
    },
  };
}
