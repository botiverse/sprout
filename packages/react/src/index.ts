// Canonical Sprout V2 exports
export * from "./view";

// Legacy V1 exports retained temporarily for @sprout/playground & evals/ax until Phase 1D completes.
export { Sprout } from "./Sprout";
export type { SproutProps } from "./Sprout";
export { initEngine, getEngine } from "@sprout/core";
export type { EngineInfo, EngineKind, EngineOptions } from "@sprout/core";
export { SproutTree, renderTree, extractEventArgument } from "./renderTree";
export type {
  ComponentMap,
  EventDispatcher,
  RenderTreeOptions,
  SproutTreeProps,
} from "./renderTree";
export type {
  ChatSendPayload,
  Diagnostic,
  DiagnosticCode,
  EventArgument,
  EventFields,
  HostCallbacks,
  JsonValue,
  PropValue,
  StyleObject,
  SurfaceFrame,
  VElement,
  VNode,
} from "@sprout/core/types";
