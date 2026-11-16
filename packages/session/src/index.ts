/**
 * @genui/session: synchronous source / state / event -> frame for one surface, with its
 * lifecycle, versions, scheduling and effects. No React, no DOM, no sockets.
 */
export { prepare, quickjsRuntime } from "./prepare";
export { DEFAULT_LIMITS } from "./surface";
export { FrameGate } from "./frameGate";
export type { FrameClock } from "./frameGate";
export { FRAME_FALLBACK_MS, coalescePerFrame, immediate } from "./scheduling";
export type { SchedulingPolicy } from "./scheduling";
export { collectBindings, staleEventReason } from "./eventValidity";
export type { EventValidityInput, LiveBindings, SurfaceEvent } from "./eventValidity";
export { SharedState, applyOperations, operationsOfWrite } from "./sharedOps";
export type { PendingOperation, SharedObject } from "./sharedOps";
export { SESSION_DIAGNOSTIC_CODES } from "./types";
export type {
  CompilerApi, CompilerFeatures, DispatchInput, Effect, FrameResult, GuestRuntimeFactory, HostScheduler, PrepareOptions, Prepared, ResultReceipt, SessionDiagnostic,
  SessionDiagnosticCode, SessionDiagnosticPhase, StateOperation, StateReceipt, Surface, SurfaceEnvelope, SurfaceFrame, SurfaceHost, SurfaceLimits, SurfaceOptions,
  SurfaceSchedule, SurfaceStatus, Visibility,
} from "./types";
