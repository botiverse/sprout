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
  hasTouchedLocalState?: boolean;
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
  /** True if at least one due timer callback ran during this tick (even without re-rendering). */
  ranTimer: boolean;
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
  setSharedV2(payloadJson: string, renderIfLoaded?: boolean, budgetMs?: number): RawGuestFrame | null;
  load(compiledCode: string, requireDefault?: boolean, budgetMs?: number): void;
  render(budgetMs?: number): RawGuestFrame;
  dispatch(handlerId: string | number, args: readonly unknown[], budgetMs?: number): RawGuestFrame | null;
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
const sharedDeadline: Deadline = { at: Number.POSITIVE_INFINITY, hit: false };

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
  return {
    revision,
    root: parsed.root,
    usesColorScheme: parsed.usesColorScheme === true,
    hasTouchedLocalState: parsed.hasTouchedLocalState === true,
    ...(diagnostics ? { diagnostics } : {}),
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
  const mode: SandboxMode = opts.mode === "v1" ? "v1" : "v2";
  const isolated = opts.isolated === true;
  const memoryLimit = opts.memoryLimit ?? DEFAULT_MEMORY_LIMIT;
  const deadline: Deadline = isolated ? { at: Number.POSITIVE_INFINITY, hit: false } : sharedDeadline;
  const rt = isolated
    ? newLimitedRuntime(quickjs, deadline, memoryLimit, opts.maxStackSize ?? DEFAULT_MAX_STACK)
    : sharedRuntime;
  const ctx = rt.newContext();
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const now = opts.now ?? (() => performance.now());

  let armedEntry: string | null = null;
  let disposed = false;
  // Private host-owned handles for guest entry functions captured during startup before any
  // author code runs. Guest code cannot replace or even see these via `globalThis`.
  const entryHandles = new Map<string, QuickJSHandle>();
  let acceptingEntries = true;

  const disposeEntryHandles = () => {
    for (const handle of entryHandles.values()) {
      handle.dispose();
    }
    entryHandles.clear();
  };

  // Re-entrancy-safe budget guard: saves and restores any active outer deadline,
  // never extends an outer call's remaining CPU budget, and never leaks `hit` after
  // the outermost call exits.
  const runWithBudget = <T>(fn: () => T, ms = budgetMs): { value: T; interrupted: boolean } => {
    const prevAt = deadline.at;
    const prevHit = deadline.hit;
    const hasOuter = Number.isFinite(prevAt);
    const candidateAt = performance.now() + ms;
    deadline.hit = false;
    deadline.at = hasOuter ? Math.min(prevAt, candidateAt) : candidateAt;
    try {
      const value = fn();
      return { value, interrupted: deadline.hit };
    } finally {
      const innerHit = deadline.hit;
      deadline.at = prevAt;
      deadline.hit = hasOuter ? prevHit || innerHit || performance.now() > prevAt : false;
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
  }

  // Evaluate compiled TypeScript guest runtime inside QuickJS with startup budget.
  const initRun = runWithBudget(() => ctx.evalCode(GUEST_RUNTIME_SOURCE, "sprout-runtime.js"), STARTUP_BUDGET_MS);
  acceptingEntries = false;
  const initRes = initRun.value;
  if (initRes.error) {
    const desc = describeError(ctx, initRes.error);
    disposeEntryHandles();
    ctx.dispose();
    if (isolated) rt.dispose();
    throw new SandboxError(`Failed to initialize guest runtime: ${desc.message}`, initRun.interrupted);
  }
  initRes.value.dispose();

  const callEntry = (
    name: string,
    args: (string | number)[],
    mapPos = false,
    budgetOverrideMs?: number,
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
      const limitMs = budgetOverrideMs !== undefined ? Math.max(0.1, budgetOverrideMs) : budgetMs;
      const run = runWithBudget(() => ctx.callFunction(fnHandle, ctx.undefined, ...argHandles), limitMs);
      const result = run.value;
      armedEntry = null;
      if (result.error) {
        const desc = describeError(ctx, result.error);
        const interrupted = run.interrupted;
        const msg = interrupted ? `Time limit exceeded (${budgetMs}ms)` : desc.message;
        throw new SandboxError(msg, interrupted, mapPos ? programPositionOf(desc.stack) : undefined);
      }
      const out = ctx.typeof(result.value) === "string" ? ctx.getString(result.value) : "";
      result.value.dispose();
      return out;
    } finally {
      armedEntry = null;
      for (const h of argHandles) h.dispose();
    }
  };

  const parseOptionalFrame = (raw: string, label: string): RawGuestFrame | null =>
    raw ? validateGuestFrame(parseJsonSafe(raw, label)) : null;

  return {
    mode,
    defineComponents(names) {
      callEntry("__defineHosts", [JSON.stringify(names)]);
    },
    setChatContext(text) {
      return parseOptionalFrame(callEntry("__setChatContext", [text === null ? 0 : text]), "setChatContext");
    },
    setReducedMotion(reduce) {
      return parseOptionalFrame(callEntry("__setMotion", [reduce ? 1 : 0]), "setReducedMotion");
    },
    setColorScheme(scheme) {
      return parseOptionalFrame(callEntry("__setColorScheme", [scheme]), "setColorScheme");
    },
    setSharedState(state) {
      if (mode !== "v1") return null;
      return parseOptionalFrame(callEntry("__setShared", [JSON.stringify(state)]), "setSharedState");
    },
    setSharedV2(payloadJson, renderIfLoaded = true, budgetOverrideMs) {
      if (mode !== "v2") return null;
      return parseOptionalFrame(
        callEntry("__setSharedV2", [payloadJson, renderIfLoaded ? 1 : 0], false, budgetOverrideMs),
        "setSharedV2",
      );
    },
    load(compiledCode, requireDefault = false, budgetOverrideMs) {
      callEntry("__load", [compiledCode, requireDefault ? 1 : 0], true, budgetOverrideMs);
    },
    render(budgetOverrideMs) {
      return validateGuestFrame(parseJsonSafe(callEntry("__render", [], false, budgetOverrideMs), "render"));
    },
    dispatch(handlerId, args, budgetOverrideMs) {
      return parseOptionalFrame(
        callEntry("__dispatch", [handlerId, JSON.stringify(args)], false, budgetOverrideMs),
        "dispatch",
      );
    },
    tick(nowMs) {
      return validateTickOutput(parseJsonSafe(callEntry("__tick", [nowMs]), "tick"));
    },
    schedule() {
      return validateScheduleInfo(parseJsonSafe(callEntry("__schedule", []), "schedule"));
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
      disposeEntryHandles();
      ctx.dispose();
      if (isolated) rt.dispose();
    },
  };
}
