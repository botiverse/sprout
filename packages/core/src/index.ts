export * from "./types";
export {
  initEngine,
  getEngine,
  createSandbox,
  SandboxError,
  DEFAULT_BUDGET_MS,
} from "./sandbox";
export type {
  EngineInfo,
  EngineKind,
  EngineOptions,
  GuestSharedOpIntent,
  RawGuestFrame,
  Sandbox,
  SandboxCallbacks,
  SandboxMode,
  SandboxOptions,
  ScheduleInfo,
  TickOutput,
} from "./sandbox";
export { SandboxPool, getDefaultSandboxPool, DEFAULT_POOL_MAX_ACTIVE } from "./pool";
export type { SandboxPoolOptions, SandboxPoolStats } from "./pool";
export { SproutRuntime } from "./runtime";
export type {
  DelayedRemoveCancelReason,
  DispatchOptions,
  HostOpSubmitResult,
  LocalOpMeta,
  SproutRuntimeCallbacks,
  SproutRuntimeOptions,
  SproutRuntimeUpdateResult,
} from "./runtime";
export {
  MAX_FRAME_TEXT_CHARS,
  MAX_VNODE_TEXT_LENGTH,
  sanitizeV2Frame,
  toStaticTreeSnapshot,
} from "./vnodeSanitize";
export type { V2SanitizeOptions, V2SurfaceFrame } from "./vnodeSanitize";
export { installGuestRuntime } from "./guest/runtime";
export type { GuestGlobal } from "./guest/runtime";
export { GUEST_RUNTIME_SOURCE } from "./guest/bundle.generated";
export * from "./ax";

// Legacy V1 exports retained temporarily for @sprout/react & evals/ax until Phase 1C/1D completes.
export { sanitizeFrame, scopeClassName, NEVER_ELEMENTS, NEVER_ATTRIBUTES } from "./sanitize";
export type { SanitizeOptions } from "./sanitize";
export { SproutSurface } from "./surface";
export type { SurfaceOptions, SurfaceUpdateResult } from "./surface";
export { scopeCss, hasUnsafeCssValue, renameAnimations, MAX_STYLE_TEXT } from "./scopeCss";
export type { ScopedCss } from "./scopeCss";
export { checkResolvedResource, guestResourceUrl, inlineImage } from "./resources";
export type { ResourcePolicy } from "./resources";
