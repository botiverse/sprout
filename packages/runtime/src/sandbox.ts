/**
 * Host side of the sandbox. By default (the prototype's behaviour) one shared QuickJS
 * runtime and one context per rendered block. With `BlockOptions.isolated` a block gets
 * a QuickJS runtime of its own (its own heap accounting and memory limit, stack limit,
 * interrupt deadline and garbage collector); all runtimes still live in the one
 * WebAssembly module instance, so they share its linear memory (see NOTES.md).
 * The only things a context can reach on the host are: raft.reply(text),
 * raft.openLink(url), the log callback behind console.*, the block's clock and the
 * save of its shared state (useSharedState, onSharedWrite); the first two and the save
 * only from an event handler (the guest runtime drops them elsewhere and says so through
 * onDenied; the session checks the kind of call again). No fetch,
 * no DOM, and no timer of its own: the sandbox keeps a table of callbacks and the host
 * decides when to run them (`tick`).
 *
 * What render / dispatch / tick / loadShared return is the guest's frame of the protocol
 * "genui.tree/1" as JSON text (GuestFrame in @genui/protocol), exactly as the guest
 * wrote it: it is not parsed here.
 * The guest does not know surfaceId, sourceRevision and stateRevision: @genui/session,
 * which owns a surface, adds them. The session is also where an event of an old frame
 * or runtime epoch is refused: dispatch() here takes a bare handler id and does not
 * check the binding's epoch.
 *
 * Engine start is async (wasm instantiation) and happens once; after that every call
 * (load / render / dispatch) is a plain synchronous function call into the interpreter.
 */
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import type { QuickJSContext, QuickJSHandle, QuickJSRuntime, QuickJSWASMModule } from "quickjs-emscripten-core";
import type { GuestFrame } from "@genui/protocol";
import { GUEST_RUNTIME_INFO } from "./guestRuntimeInfo";
import { SANDBOX_RUNTIME } from "./sandboxRuntime";

/** The one script this host evaluates in a new context before any program: the canonical
 *  guest runtime, the same bytes as dist/guest-runtime.js (scripts/build-guest.mjs). */
export const GUEST_RUNTIME_SOURCE: string = SANDBOX_RUNTIME;

/** What `tick()` returns, parsed: the new frame (null when no state changed) and the
 *  schedule after the tick (a frame callback is pending, the next deadline, the count). */
export interface TickResult {
  t: GuestFrame | null;
  r: boolean;
  n: number | null;
  c: number;
}

export type EngineKind = "wasm" | "asmjs";
export interface EngineInfo {
  kind: EngineKind;
  initMs: number;
  /** Why wasm was not used, when kind is "asmjs". */
  fallbackReason?: string;
}
export interface EngineOptions {
  /** Skip WebAssembly and load the asm.js build. */
  force?: EngineKind;
  /** URL of the .wasm file (bundler asset). Omit in Node, the variant finds it itself. */
  wasmUrl?: string;
}

const MEMORY_LIMIT = 32 * 1024 * 1024;
const MAX_STACK = 256 * 1024;
/** Budget for one eval / render / dispatch before the interrupt handler aborts it. */
export const BUDGET_MS = 50;
/** Budget for starting a context (our own runtime, no agent code). The first context of
 *  a page compiles the runtime cold: about 20 ms on a desktop, 80 to 120 ms at a 4x to 6x
 *  CPU slowdown, which the agent-code budget would cut off (the block then never draws). */
const STARTUP_BUDGET_MS = 2000;

/** What `SandboxBlock.reports()` holds (the guest's `__reports`). */
export interface GuestReports {
  /** In the order they were first made: level, text (at most 300 UTF-16 units), times made. */
  e: { l: string; m: string; n: number }[];
  /** Reports that were not stored and not logged: the table was full (32 entries, 8192 bytes of text). */
  s: number;
}

/** A top-level statement of a streaming program: its code and the names it declares. */
export interface ProgramPart {
  code: string;
  names: string[];
}

/** The code of a cache cell the parts call by id (stream/emit.ts, CellDefinition). */
export interface CellCode {
  id: string;
  params: string[];
  code: string;
}

/** A place in the code of a program, as the guest's engine counts: both from 1. */
export interface CodePosition {
  line: number;
  column?: number;
}

export class SandboxError extends Error {
  /**
   * Where in the program's code (the text given to `load`) the error was thrown, when
   * the guest's stack says it: the innermost frame inside the program. It is a place in
   * the COMPILED code, whose lines are not the source's (the compiler's
   * `sourcePositionOf` is the way back). Only for a program loaded whole (`load`): the
   * statements of `loadParts` are functions of their own, a line of theirs is not a
   * line of the program.
   */
  readonly at?: CodePosition;
  constructor(message: string, readonly interrupted: boolean, at?: CodePosition) {
    super(message);
    if (at !== undefined) this.at = at;
  }
}

export class FinishedStatementError extends SandboxError {}

/** The evaluated guest runtime script does not offer the host ABI this host needs: an
 *  entry point is missing, a required binding was not taken, or the entry points are not
 *  guarded by `__enter`. No block is made from such a script. */
export class GuestAbiError extends Error {}

/** The interrupt state of one runtime: when the running call must stop, and whether it was stopped. */
interface Deadline {
  at: number;
  hit: boolean;
}

let quickjs: QuickJSWASMModule | null = null;
let runtime: QuickJSRuntime | null = null;
let engine: EngineInfo | null = null;
let enginePromise: Promise<EngineInfo> | null = null;
const sharedDeadline: Deadline = { at: 0, hit: false };

function newLimitedRuntime(mod: QuickJSWASMModule, state: Deadline, memoryLimit: number, maxStack: number): QuickJSRuntime {
  const rt = mod.newRuntime();
  rt.setMemoryLimit(memoryLimit);
  rt.setMaxStackSize(maxStack);
  // Called by the interpreter every few thousand opcodes; returning true aborts the
  // running eval with an uncatchable exception. This is what stops `while(true){}`.
  rt.setInterruptHandler(() => {
    if (performance.now() > state.at) {
      state.hit = true;
      return true;
    }
    return false;
  });
  return rt;
}

async function loadModule(opts: EngineOptions): Promise<{ mod: QuickJSWASMModule; kind: EngineKind; reason?: string }> {
  let reason: string | undefined;
  if (opts.force !== "asmjs") {
    try {
      const { default: base } = await import("@jitl/quickjs-wasmfile-release-sync");
      const variant = opts.wasmUrl ? newVariant(base, { wasmLocation: opts.wasmUrl }) : base;
      return { mod: await newQuickJSWASMModuleFromVariant(variant), kind: "wasm" };
    } catch (e) {
      // e.g. a CSP without 'wasm-unsafe-eval' in a sandboxed frame.
      reason = e instanceof Error ? e.message : String(e);
    }
  } else reason = "forced";
  // Lazy chunk: the ~1 MB asm.js interpreter is only fetched when wasm is unavailable.
  const { default: asm } = await import("@jitl/quickjs-asmjs-mjs-release-sync");
  return { mod: await newQuickJSWASMModuleFromVariant(asm), kind: "asmjs", reason };
}

export function initEngine(opts: EngineOptions = {}): Promise<EngineInfo> {
  enginePromise ??= (async () => {
    const t0 = performance.now();
    const { mod, kind, reason } = await loadModule(opts);
    quickjs = mod;
    runtime = newLimitedRuntime(mod, sharedDeadline, MEMORY_LIMIT, MAX_STACK);
    engine = { kind, initMs: performance.now() - t0, fallbackReason: reason };
    return engine;
  })();
  return enginePromise;
}

export function getEngine(): EngineInfo | null {
  return engine;
}

export interface BlockCallbacks {
  onLog(level: string, message: string): void;
  onReply(text: string): void;
  onOpenLink(url: string): void;
  /** useSharedState set a value: the block's whole shared object, as JSON text. */
  onSharedWrite?(json: string): void;
  /** Agent code that was not an event handler asked for a shared-state write ("state",
   *  detail = the key) or an action ("reply" / "openLink"): the guest dropped it. `origin`
   *  is where the code ran: "render", "module", "effect", "timer" or "none".
   *  Also what = "entry": agent code called one of the host's entry points itself
   *  (detail = its name, origin = "during <the host's call>"); the HOST refused it. */
  onDenied?(what: string, origin: string, detail: string): void;
}

export interface SandboxBlock {
  /** Evaluate compiled agent code; defines the root component.
   *  requireDefault: fail unless the code has a default export (partial code while streaming). */
  load(compiledCode: string, requireDefault?: boolean): void;
  /** The same for a program that streams in (see __loadParts in sandboxRuntime): run the
   *  statements finished since the last call once, and the unfinished tail again.
   *  Throws FinishedStatementError when a finished statement fails: the caller then
   *  loads the whole program with load(). */
  loadParts(reset: boolean, appended: ProgramPart[], tail: ProgramPart[], requireDefault?: boolean, staleCells?: boolean, cells?: CellCode[]): void;
  /** Render from the root, returns the frame as JSON (GuestFrame). full: with references
   *  on, send every node again (the host lost a part it was referred to). */
  render(full?: boolean): string;
  /** References on or off (sandboxRuntime, "References"): with them on, every frame has
   *  references: { epoch } and may hold { r: id } for a part sent earlier with "d": id. */
  setReferences(on: boolean): void;
  /** JSON of { hits, misses, refs, cellEpoch, refEpoch }: what the cells did so far. */
  cellStats(): string;
  /** The guest's reports that repeat (a timer callback that throws, the timer cap): each
   *  went to onLog the first time only; here is every one with its count, and how many
   *  did not fit the guest's bounds. JSON of GuestReports. For the life of the instance.
   *  null: this guest script has no such table (`__reports` is an extension of ABI 2: an
   *  older script of the same ABI logs every report and merges nothing). */
  reports(): string | null;
  /** Put the block's saved shared state in (JSON text of an object); returns the new
   *  frame JSON, or "" when it changed nothing or no program is loaded yet. */
  loadShared(json: string): string;
  /** The host's trusted motion policy: true = reduce (frame callbacks pause,
   *  useReducedMotion() is true). Returns the new frame JSON, or "" when nothing changed
   *  or no program is loaded. A new block starts without reduction. */
  setMotion(reduce: boolean): string;
  /** Call a handler by the id of its event binding (`h`); returns the new frame JSON, or
   *  "" when no state changed. argsJson: a JSON array of handler arguments (@genui/protocol, events.ts). */
  dispatch(fnId: number, argsJson: string): string;
  /** Run the timer and frame callbacks due at nowMs. JSON of TickResult: the new frame
   *  (null when no state changed) and the schedule after the tick. */
  tick(nowMs: number): string;
  /** JSON of { r, n, c }: a frame callback is pending, the next timer deadline (ms on the
   *  block's clock, or null), the number of pending callbacks. */
  schedule(): string;
  /** JSON of an object: for every useSharedState key the last render read, the initial
   *  value the code gives it (what the host may create the saved state from). */
  sharedDefaults(): string;
  /** QuickJS's own account of the block's runtime (`JS_ComputeMemoryUsage`): bytes in use
   *  (memory_used_size) and the runtime's limit (malloc_limit). Of the shared runtime
   *  when the block is not isolated. */
  memory(): { used: number; limit: number };
  dispose(): void;
}

function describeError(ctx: QuickJSContext, handle: QuickJSHandle): { message: string; stack: string | undefined } {
  const e = ctx.dump(handle);
  handle.dispose();
  if (e && typeof e === "object") return { message: `${e.name ?? "Error"}: ${e.message ?? JSON.stringify(e)}`, stack: typeof e.stack === "string" ? e.stack : undefined };
  return { message: String(e), stack: undefined };
}

/** The file name QuickJS gives code made by the Function constructor: the program (the
 *  guest runtime script is "genui-runtime.js"). */
const PROGRAM_FRAME = /<input>:(\d{1,9})(?::(\d{1,9}))?\)?\s*$/;
/** Lines before the program's first in the function `__load` makes of it: the two of
 *  the Function constructor's own head, and the `with (__scope) {` line. */
const LOAD_LINES_BEFORE = 3;

/**
 * The place in a program loaded whole that a guest stack names: its innermost program
 * frame. The stack is the guest's text (a program can throw an object with any `stack`):
 * what comes out is positive integers or nothing, and they are only as true as the guest.
 */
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

/** Create a context for one block. Synchronous; the engine must be initialized. */
export interface BlockOptions {
  /** The block's clock, in ms (`performance.now()` in the sandbox, timer deadlines).
   *  The host passes the one its scheduler ticks with; tests pass a fake one. */
  now?: () => number;
  /** A QuickJS runtime of its own for this block instead of the shared one. */
  isolated?: boolean;
  /** Isolated only: the runtime's memory limit in bytes (default 32 MB) and stack size (default 256 KB). */
  memoryLimit?: number;
  maxStackSize?: number;
  /** Budget of one call (load / render / dispatch / tick) in ms. Default BUDGET_MS. */
  budgetMs?: number;
  /** The runtime epoch of this guest instance: `runtimeEpoch` of its frames and `e` of
   *  their event bindings. Whoever creates the instance assigns it. Default 1. */
  epoch?: number;
  /** The guest runtime script to evaluate instead of the canonical one. It is verified
   *  against the same ABI (GuestAbiError). For tests of that verification and for a host
   *  that pins another build; whoever passes it answers for its identity. */
  guestSource?: string;
}

/**
 * Evaluates a guest runtime script in a context of its own and verifies the host ABI
 * (every entry point is there, the required bindings were taken off the global, an
 * entry point refuses a call the host did not arm). Throws GuestAbiError; the context
 * is freed either way. prepare() of @genui/session calls it once, so a script that
 * does not fit fails there and not at the first surface.
 */
export function checkGuestRuntime(source: string = GUEST_RUNTIME_SOURCE): void {
  createBlock([], { onLog() {}, onReply() {}, onOpenLink() {} }, { isolated: true, guestSource: source }).dispose();
}

export function createBlock(hostNames: string[], cb: BlockCallbacks, options: BlockOptions = {}): SandboxBlock {
  if (!runtime || !quickjs) throw new Error("Sandbox engine is not initialized");
  const state: Deadline = options.isolated ? { at: 0, hit: false } : sharedDeadline;
  const ownRuntime = options.isolated ? newLimitedRuntime(quickjs, state, options.memoryLimit ?? MEMORY_LIMIT, options.maxStackSize ?? MAX_STACK) : null;
  const blockRuntime = ownRuntime ?? runtime;
  const callBudget = options.budgetMs ?? BUDGET_MS;
  const ctx = blockRuntime.newContext();
  let alive = true;

  // Host capabilities, as QuickJS function handles. Arguments are copied out as strings;
  // a throwing callback must not unwind through the interpreter.
  const hostFn = (name: string, fn: (...args: string[]) => void) =>
    ctx.newFunction(name, (...handles) => {
      try {
        fn(...handles.map((a) => String(ctx.dump(a)).slice(0, 4000)));
      } catch (e) {
        console.error(e);
      }
    });
  const log = hostFn("__log", (level, msg) => cb.onLog(level, msg));
  ctx.setProp(ctx.global, "__log", log);
  // One host call into the guest may enter one of the guest's entry points once (the
  // guest asks through __enter): agent code cannot call them from inside a call.
  // The host arms the ONE entry point it is about to call, by name; the guest's guard
  // passes its own name. Anything else (a second entry in the same call, another entry
  // than the armed one, any entry while the script or a program is being evaluated) is
  // answered 0 and reported: it is agent code calling the host's entry points.
  let armed: string | null = null;
  let calling = "start";
  let probing = false;
  const enter = ctx.newFunction("__enter", (handle) => {
    const name = handle ? ctx.dump(handle) : undefined;
    if (armed !== null && name === armed) {
      armed = null;
      return ctx.newNumber(1);
    }
    if (!probing) {
      try {
        cb.onDenied?.("entry", `during ${calling}`, String(name).slice(0, 64));
      } catch (e) {
        console.error(e);
      }
    }
    return ctx.newNumber(0);
  });
  ctx.setProp(ctx.global, "__enter", enter);
  enter.dispose();
  const deniedFn = hostFn("__denied", (what, origin, detail) => cb.onDenied?.(what, origin, detail ?? ""));
  ctx.setProp(ctx.global, "__denied", deniedFn);
  deniedFn.dispose();
  const clock = options.now ?? (() => performance.now());
  const now = ctx.newFunction("__now", () => ctx.newNumber(clock()));
  ctx.setProp(ctx.global, "__now", now);
  now.dispose();
  // Not through hostFn: the shared object may be up to 64 KB (the runtime caps it).
  const sharedWrite = ctx.newFunction("__sharedWrite", (handle) => {
    try {
      const json = ctx.dump(handle);
      if (typeof json === "string") cb.onSharedWrite?.(json);
    } catch (e) {
      console.error(e);
    }
  });
  ctx.setProp(ctx.global, "__sharedWrite", sharedWrite);
  sharedWrite.dispose();
  log.dispose();
  const raft = ctx.newObject();
  const reply = hostFn("reply", (text) => cb.onReply(text));
  const openLink = hostFn("openLink", (url) => cb.onOpenLink(url));
  ctx.setProp(raft, "reply", reply);
  ctx.setProp(raft, "openLink", openLink);
  ctx.setProp(ctx.global, "raft", raft);
  reply.dispose();
  openLink.dispose();
  raft.dispose();

  // The program in the guest is one text, loaded by `load`: a stack line is a line of it.
  let whole = false;
  const run = <T>(what: string, body: () => { error?: QuickJSHandle; value?: QuickJSHandle }, read: (h: QuickJSHandle) => T, budget = callBudget, arm = true): T => {
    if (!alive) throw new SandboxError("Sandbox context is disposed", false);
    state.hit = false;
    state.at = performance.now() + budget;
    // Only a call of an entry point arms it; evaluating the runtime script arms nothing.
    armed = arm && what !== "runtime" ? what : null;
    calling = what;
    let res;
    try {
      res = body();
    } finally {
      armed = null;
    }
    if (res.error) {
      const { message, stack } = describeError(ctx, res.error);
      if (state.hit) throw new SandboxError(`${what} interrupted after ${budget} ms budget`, true);
      throw new SandboxError(message, false, whole ? programPositionOf(stack) : undefined);
    }
    const out = read(res.value!);
    res.value!.dispose();
    return out;
  };
  const call = (name: string, ...args: (string | number)[]): string => callWithin(callBudget, name, ...args);
  const callWithin = (budget: number, name: string, ...args: (string | number)[]): string => callEntry(budget, true, name, ...args);
  const callEntry = (budget: number, arm: boolean, name: string, ...args: (string | number)[]): string =>
    run(
      name,
      () => {
        const fn = ctx.getProp(ctx.global, name);
        const handles = args.map((a) => (typeof a === "number" ? ctx.newNumber(a) : ctx.newString(a)));
        try {
          return ctx.callFunction(fn, ctx.undefined, ...handles);
        } finally {
          handles.forEach((h) => h.dispose());
          fn.dispose();
        }
      },
      (h) => (ctx.typeof(h) === "string" ? ctx.getString(h) : ""),
      budget,
      arm,
    );

  /** The ABI of the script that was just evaluated (GUEST-ABI.md): see GuestAbiError. */
  const verifyAbi = (): void => {
    const typeOf = (name: string): string => {
      const handle = ctx.getProp(ctx.global, name);
      try {
        return ctx.typeof(handle);
      } finally {
        handle.dispose();
      }
    };
    // The fixed set of the ABI version. Extensions are not looked for here: a script of
    // this ABI without one is a good script.
    for (const name of GUEST_RUNTIME_INFO.entryPoints) if (typeOf(name) !== "function") throw new GuestAbiError(`the guest runtime script has no entry point ${name} (host ABI ${GUEST_RUNTIME_INFO.abiVersion})`);
    // A required binding still on the global was not taken by the script: nothing uses
    // it (for __enter: nothing guards the entry points) and a program could call it.
    for (const name of GUEST_RUNTIME_INFO.requiredBindings) if (typeOf(name) !== "undefined") throw new GuestAbiError(`the guest runtime script did not take the required host binding ${name}`);
    // The guard itself: an entry point the host did not arm must refuse.
    let refused = false;
    probing = true;
    try {
      callEntry(STARTUP_BUDGET_MS, false, "__schedule");
    } catch (e) {
      refused = e instanceof SandboxError && !e.interrupted && e.message.includes("is the host's to call");
    } finally {
      probing = false;
    }
    if (!refused) throw new GuestAbiError("the guest runtime script does not guard its entry points with the required host binding __enter");
    // Extensions: probed, never required.
    for (const name of GUEST_RUNTIME_INFO.extensionEntryPoints) if (typeOf(name) === "function") extensions.add(name);
  };
  /** The extension entry points THIS script has (probed once, after it was verified). */
  const extensions = new Set<string>();

  try {
    try {
      run("runtime", () => ctx.evalCode(options.guestSource ?? GUEST_RUNTIME_SOURCE, "genui-runtime.js"), () => undefined, STARTUP_BUDGET_MS);
    } catch (e) {
      // The script itself refuses to start without its required bindings.
      throw e instanceof SandboxError && !e.interrupted ? new GuestAbiError(`the guest runtime script did not start: ${e.message}`) : e;
    }
    verifyAbi();
    callWithin(STARTUP_BUDGET_MS, "__defineHosts", JSON.stringify(hostNames));
    if (options.epoch !== undefined) callWithin(STARTUP_BUDGET_MS, "__epoch", options.epoch);
  } catch (e) {
    alive = false;
    ctx.dispose();
    ownRuntime?.dispose();
    throw e;
  }

  return {
    load: (code, requireDefault = false) => {
      whole = true;
      call("__load", code, requireDefault ? 1 : 0);
    },
    loadParts: (reset, appended, tail, requireDefault = false, staleCells = false, cells = []) => {
      const wire = (parts: ProgramPart[]) => JSON.stringify(parts.map((p) => ({ c: p.code, n: p.names })));
      whole = false;
      try {
        call("__loadParts", reset ? 1 : 0, wire(appended), wire(tail), requireDefault ? 1 : 0, staleCells ? 1 : 0, cells.length ? JSON.stringify(cells.map((c) => ({ i: c.id, p: c.params, c: c.code }))) : "");
      } catch (e) {
        if (e instanceof SandboxError && /^Error: finished statement: /.test(e.message)) throw new FinishedStatementError(e.message, e.interrupted);
        throw e;
      }
    },
    render: (full = false) => call("__render", full ? 1 : 0),
    setReferences: (on) => void call("__delta", on ? 1 : 0),
    cellStats: () => call("__cellStats"),
    reports: () => (extensions.has("__reports") ? call("__reports") : null),
    loadShared: (json) => call("__sharedLoad", json),
    setMotion: (reduce) => call("__motion", reduce ? 1 : 0),
    dispatch: (id, argsJson) => call("__dispatch", id, argsJson),
    tick: (nowMs) => call("__tick", nowMs),
    schedule: () => call("__schedule"),
    sharedDefaults: () => call("__sharedDefaults"),
    memory() {
      if (!alive) return { used: 0, limit: 0 };
      const handle = blockRuntime.computeMemoryUsage();
      const usage = ctx.dump(handle) as { memory_used_size?: number; malloc_limit?: number };
      handle.dispose();
      return { used: usage.memory_used_size ?? 0, limit: usage.malloc_limit ?? 0 };
    },
    dispose() {
      if (!alive) return;
      alive = false;
      ctx.dispose();
      ownRuntime?.dispose();
    },
  };
}
