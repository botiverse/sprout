/**
 * Zero-QuickJS subpath entry (`@sprout/react/tree`).
 * Renders pre-computed JSON frames with zero dependency on QuickJS WASM or the JSX compiler.
 */
export { SproutTree, renderTree, extractEventArgument, REDUCED_MOTION_CSS } from "./renderTree";
export type { ComponentMap, EventDispatcher, RenderTreeOptions, SproutTreeProps } from "./renderTree";
export { SproutFrame, sproutThemeStyle, LIGHT_THEME, DARK_THEME, FRAME_WALL } from "./SproutFrame";
export type { SproutFrameProps, SproutTheme } from "./SproutFrame";
export { SproutSurfaceContext, useSproutSurface } from "./context";
export type { SproutSurfaceContextValue } from "./context";
export { GuardedTextInput, useTextInputGuard } from "./textInput";
export type { GuardedTextInputProps, TextInputGuard } from "./textInput";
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
