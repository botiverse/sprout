import type { QuickJSHandle } from "quickjs-emscripten-core";
import {
  GUEST_ENTRY,
  GUEST_RUNTIME_FILENAME,
  HOST_BRIDGE_GLOBAL,
  SANDBOX_INTERRUPT_REASON,
} from "../constants.js";
import type { GuestEntryName, SandboxInterruptReason } from "../constants.js";
import { GUEST_RUNTIME_SOURCE } from "../guest/bundle.generated.js";
import { getLoadedEngineHandles, newLimitedRuntime, sharedBudget } from "./engine.js";
import {
  DEFAULT_MAX_INTERRUPT_TICKS,
  DEFAULT_MAX_STACK,
  DEFAULT_MEMORY_LIMIT,
  DEFAULT_WALL_BACKSTOP_MS,
  ERROR_DESCRIBE_TICKS,
  ERROR_DESCRIBE_WALL_MS,
  MAX_ERROR_MESSAGE_CHARS,
  MAX_ERROR_STACK_CHARS,
  MAX_PENDING_JOBS_PER_DRAIN,
  STARTUP_INTERRUPT_TICKS,
  STARTUP_WALL_MS,
  SandboxError,
  UNMOUNT_TICKS,
  UNMOUNT_WALL_MS,
} from "./types.js";
import type {
  BudgetState,
  GuestSharedOpIntent,
  RawGuestFrame,
  Sandbox,
  SandboxCallbacks,
  SandboxOptions,
} from "./types.js";
import {
  isPlainObject,
  parseJsonSafe,
  programPositionOf,
  validateGuestFrame,
  validateScheduleInfo,
  validateTickOutput,
} from "./validate.js";

export function createSandbox(callbacks: SandboxCallbacks, opts: SandboxOptions = {}): Sandbox {
  const { quickjs, sharedRuntime } = getLoadedEngineHandles();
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
  ): { value: T; interrupted: boolean; reason: SandboxInterruptReason | null } => {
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
        budget.reason =
          prevReason ?? innerReason ?? (exceededOuter ? SANDBOX_INTERRUPT_REASON.CPU : null);
      } else {
        budget.hit = false;
        budget.reason = null;
      }
    }
  };

  const describeErrorSafe = (handle: QuickJSHandle): { message: string; stack?: string } => {
    try {
      const descFn = entryHandles.get(GUEST_ENTRY.DESCRIBE_ERROR);
      if (descFn) {
        const prevArmed = armedEntry;
        armedEntry = GUEST_ENTRY.DESCRIBE_ERROR;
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
      ctx.setProp(ctx.global, HOST_BRIDGE_GLOBAL.MEMORY_LIMIT, memH);
    } finally {
      memH.dispose();
    }

    bindFn(HOST_BRIDGE_GLOBAL.LOG, (lvl, msg) => {
      callbacks.onLog(ctx.getString(lvl), ctx.getString(msg));
    });
    bindFn(HOST_BRIDGE_GLOBAL.NOW, () => ctx.newNumber(now()));
    bindFn(HOST_BRIDGE_GLOBAL.ENTER, (nameHandle) => {
      const requested = ctx.getString(nameHandle);
      if (armedEntry !== null && requested === armedEntry) {
        armedEntry = null;
        return ctx.newNumber(1);
      }
      callbacks.onDenied("entry", "guest", requested);
      return ctx.newNumber(0);
    });
    bindFn(HOST_BRIDGE_GLOBAL.REGISTER_ENTRY, (nameHandle, fnHandle) => {
      if (!acceptingEntries) return;
      const name = ctx.getString(nameHandle);
      if (!entryHandles.has(name) && ctx.typeof(fnHandle) === "function") {
        entryHandles.set(name, fnHandle.dup());
      }
    });
    bindFn(HOST_BRIDGE_GLOBAL.DENIED, (what, orig, detail) => {
      callbacks.onDenied(ctx.getString(what), ctx.getString(orig), ctx.getString(detail));
    });
    bindFn(HOST_BRIDGE_GLOBAL.CHAT_DRAFT, (textHandle) => {
      callbacks.onDraft(ctx.getString(textHandle));
    });
    bindFn(HOST_BRIDGE_GLOBAL.OPEN_LINK, (urlHandle) => {
      callbacks.onOpenLink(ctx.getString(urlHandle));
    });
    bindFn(HOST_BRIDGE_GLOBAL.HOST_INVOKE, (actionHandle, paramsJsonHandle) => {
      const action = ctx.getString(actionHandle);
      const raw = ctx.getString(paramsJsonHandle);
      let params: unknown = {};
      try {
        params = raw ? JSON.parse(raw) : {};
      } catch {
        params = {};
      }
      const accepted = callbacks.onHostInvoke?.(action, params);
      return typeof accepted === "number" ? ctx.newNumber(accepted) : ctx.newString(accepted ?? "");
    });
    bindFn(HOST_BRIDGE_GLOBAL.END_EVENT, (stopHandle, preventHandle) => {
      const stoppedPropagation = stopHandle ? ctx.getNumber(stopHandle) === 1 : false;
      const defaultPrevented = preventHandle ? ctx.getNumber(preventHandle) === 1 : false;
      callbacks.onEndEvent?.(stoppedPropagation, defaultPrevented);
    });
    bindFn(HOST_BRIDGE_GLOBAL.SHARED_OP, (jsonHandle) => {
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
      () => ctx.evalCode(GUEST_RUNTIME_SOURCE, GUEST_RUNTIME_FILENAME),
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
    name: GuestEntryName,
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
          run.reason === SANDBOX_INTERRUPT_REASON.MEMORY ||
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
          isMemoryErr
            ? SANDBOX_INTERRUPT_REASON.MEMORY
            : interrupted
              ? SANDBOX_INTERRUPT_REASON.CPU
              : undefined,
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
          SANDBOX_INTERRUPT_REASON.MEMORY,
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

  // Runs queued QuickJS promise jobs (guest code resuming after `await`, e.g. a settled
  // `host.invoke()`) under the normal CPU/memory budget, then renders if they changed state.
  // No entry is armed and guest origin is "none", so resumed code cannot call privileged `host.*`.
  const drainJobs = (): RawGuestFrame | null => {
    if (disposed || !rt.hasPendingJob()) return null;
    const run = runWithBudget(() => rt.executePendingJobs(MAX_PENDING_JOBS_PER_DRAIN));
    const res = run.value;
    if (res.error) {
      const sameContext = (res.error as { context?: unknown }).context === ctx;
      const desc = sameContext
        ? describeErrorSafe(res.error)
        : (res.error.dispose(), { message: "Guest async job failed" });
      const isMemoryErr = run.reason === SANDBOX_INTERRUPT_REASON.MEMORY || /Memory limit exceeded|out of memory/i.test(desc.message);
      if (run.interrupted || isMemoryErr) {
        throw new SandboxError(
          isMemoryErr ? `Memory limit exceeded (${memoryLimit} bytes)` : `CPU limit exceeded (${maxInterruptTicks} ticks)`,
          true,
          undefined,
          desc.stack,
          isMemoryErr ? SANDBOX_INTERRUPT_REASON.MEMORY : SANDBOX_INTERRUPT_REASON.CPU,
        );
      }
      callbacks.onLog("error", desc.message);
    } else {
      res.dispose();
    }
    return parseOptionalFrame(callEntry(GUEST_ENTRY.FLUSH, [], true), "flush");
  };

  return {
    defineComponents(names) {
      callEntry(GUEST_ENTRY.DEFINE_HOSTS, [JSON.stringify(names)]);
    },
    setImportsEnabled(enabled) {
      callEntry(GUEST_ENTRY.SET_IMPORTS_ENABLED, [enabled ? 1 : 0]);
    },
    registerModules(modules) {
      callEntry(GUEST_ENTRY.REGISTER_MODULES, [JSON.stringify(modules)]);
    },
    registerVirtualModules(modules) {
      callEntry(GUEST_ENTRY.REGISTER_VIRTUAL_MODULES, [JSON.stringify(modules)]);
    },
    setChatContext(text) {
      return parseOptionalFrame(
        callEntry(GUEST_ENTRY.SET_CHAT_CONTEXT, [text === null ? 0 : text], true),
        "setChatContext",
      );
    },
    setHostData(json) {
      return parseOptionalFrame(
        callEntry(GUEST_ENTRY.SET_HOST_DATA, [json === null ? 0 : json], true),
        "setHostData",
      );
    },
    setReducedMotion(reduce) {
      return parseOptionalFrame(
        callEntry(GUEST_ENTRY.SET_MOTION, [reduce ? 1 : 0], true),
        "setReducedMotion",
      );
    },
    setColorScheme(scheme) {
      return parseOptionalFrame(
        callEntry(GUEST_ENTRY.SET_COLOR_SCHEME, [scheme], true),
        "setColorScheme",
      );
    },
    setSharedV2(payloadJson, renderIfLoaded = true) {
      return parseOptionalFrame(
        callEntry(GUEST_ENTRY.SET_SHARED_V2, [payloadJson, renderIfLoaded ? 1 : 0], true),
        "setSharedV2",
      );
    },
    load(compiledCode, requireDefault = false) {
      callEntry(GUEST_ENTRY.LOAD, [compiledCode, requireDefault ? 1 : 0], true);
    },
    render() {
      return validateGuestFrame(parseJsonSafe(callEntry(GUEST_ENTRY.RENDER, [], true), "render"));
    },
    dispatch(handlerId, args, requireTrusted = false) {
      const frame = parseOptionalFrame(
        callEntry(
          GUEST_ENTRY.DISPATCH,
          [handlerId, JSON.stringify(args), requireTrusted ? 1 : 0],
          true,
        ),
        "dispatch",
      );
      // Async handlers: settle already-resolved awaits (e.g. a rejected `host.invoke()`) now.
      return drainJobs() ?? frame;
    },
    settleInvoke(id, resultJson) {
      callEntry(GUEST_ENTRY.SETTLE_INVOKE, [id, resultJson]);
      return drainJobs();
    },
    tick(nowMs) {
      return validateTickOutput(parseJsonSafe(callEntry(GUEST_ENTRY.TICK, [nowMs], true), "tick"));
    },
    schedule() {
      return validateScheduleInfo(parseJsonSafe(callEntry(GUEST_ENTRY.SCHEDULE, []), "schedule"));
    },
    unmount() {
      if (disposed || !entryHandles.has(GUEST_ENTRY.UNMOUNT)) return;
      try {
        callEntry(GUEST_ENTRY.UNMOUNT, [], false, UNMOUNT_TICKS, UNMOUNT_WALL_MS);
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
