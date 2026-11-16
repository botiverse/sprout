/**
 * @genui/session: synchronous source / state / event -> frame for one surface, with its
 * lifecycle, versions, scheduling and effects. No React, no DOM, no sockets.
 */
export { prepare, quickjsRuntime } from "./prepare";
export { BudgetError, ConfigurationError, DEFAULT_LIMITS, MAX_CATCH_UP_MS, SUPPORTED_CAPABILITIES } from "./surface";
export { FrameGate } from "./frameGate";
export type { FrameClock } from "./frameGate";
export { FRAME_FALLBACK_MS, coalescePerFrame, immediate } from "./scheduling";
export type { SchedulingPolicy } from "./scheduling";
export { collectBindings, staleEventReason } from "./eventValidity";
export type { EventValidityInput, LiveBindings, SurfaceEvent } from "./eventValidity";
export { SharedState, applyOperations, operationsOfWrite, sameJson } from "./sharedOps";
export type { OutRequest, PendingOperation, SharedObject } from "./sharedOps";
export { STATE_COORDINATOR_REQUIREMENTS } from "./coordinator";
export type { CoordinatorChange, CoordinatorRequestState, CoordinatorView, StateCoordinator, StateIntent } from "./coordinator";
export type { RepeatedDiagnostics } from "./types";
export { DROP_REASONS, SESSION_DROP_REASONS, UNSPECIFIED_DROP_REASON, droppedReasonOf, isDropReason } from "./types";
export type { DropReason, DroppedOperation, DroppedReason, SessionDropReason } from "./types";
export type {
  CompilerApi, CompilerFeatures, DispatchInput, Effect, FrameResult, GuestRuntimeFactory, GuestRuntimeIdentity, HostScheduler, InertReason, PrepareOptions, Prepared, ReceiptIdentity, ResultReceipt, SessionDiagnostic,
  SessionDiagnosticPhase, StateOperation, StateReceipt, Surface, SurfaceEnvelope, SurfaceFrame, SurfaceHost, SurfaceLimits, SurfaceOptions,
  SurfaceSchedule, SurfaceStatus, Visibility,
} from "./types";
