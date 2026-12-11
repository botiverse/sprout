import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import type { QuickJSRuntime, QuickJSWASMModule } from "quickjs-emscripten-core";
import { SANDBOX_INTERRUPT_REASON } from "../constants.js";
import { DEFAULT_MAX_STACK, DEFAULT_MEMORY_LIMIT } from "./types.js";
import type { BudgetState, EngineInfo, EngineOptions } from "./types.js";

let quickjs: QuickJSWASMModule | null = null;
let sharedRuntime: QuickJSRuntime | null = null;
let engineInfo: EngineInfo | null = null;
let enginePromise: Promise<EngineInfo> | null = null;

export const sharedBudget: BudgetState = {
  ticks: 0,
  maxTicks: Number.POSITIVE_INFINITY,
  at: Number.POSITIVE_INFINITY,
  hit: false,
  reason: null,
  memoryLimit: DEFAULT_MEMORY_LIMIT,
  checkMemory: null,
};

export function newLimitedRuntime(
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
      state.reason = SANDBOX_INTERRUPT_REASON.CPU;
      return true;
    }
    if (state.checkMemory && state.ticks % 4 === 1) {
      if (state.checkMemory() > state.memoryLimit) {
        state.hit = true;
        state.reason = SANDBOX_INTERRUPT_REASON.MEMORY;
        return true;
      }
    }
    if (performance.now() > state.at) {
      state.hit = true;
      state.reason = SANDBOX_INTERRUPT_REASON.CPU;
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

export function getLoadedEngineHandles(): {
  readonly quickjs: QuickJSWASMModule;
  readonly sharedRuntime: QuickJSRuntime;
} {
  if (!quickjs || !sharedRuntime) {
    throw new Error("Sprout engine not initialized: await initEngine() first");
  }
  return { quickjs, sharedRuntime };
}
