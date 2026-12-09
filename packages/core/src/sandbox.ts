/**
 * Host side of the QuickJS WASM sandbox (WASM-only; zero asm.js fallback weight).
 */
export {
  DEFAULT_BUDGET_MS,
  DEFAULT_MAX_INTERRUPT_TICKS,
  SandboxError,
} from "./sandbox/types";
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
} from "./sandbox/types";
export { getEngine, initEngine } from "./sandbox/engine";
export { programPositionOf } from "./sandbox/validate";
export { createSandbox } from "./sandbox/createSandbox";
