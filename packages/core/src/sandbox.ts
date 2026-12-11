/**
 * Host side of the QuickJS WASM sandbox (WASM-only; zero asm.js fallback weight).
 */
export {
  DEFAULT_BUDGET_MS,
  DEFAULT_MAX_INTERRUPT_TICKS,
  SandboxError,
} from "./sandbox/types.js";
export type {
  CodePosition,
  EngineInfo,
  EngineKind,
  EngineOptions,
  GuestSharedOpIntent,
  RawGuestFrame,
  Sandbox,
  SandboxCallbacks,
  SandboxOptions,
  ScheduleInfo,
  TickOutput,
} from "./sandbox/types.js";
export { getEngine, initEngine } from "./sandbox/engine.js";
export { programPositionOf } from "./sandbox/validate.js";
export { createSandbox } from "./sandbox/createSandbox.js";
