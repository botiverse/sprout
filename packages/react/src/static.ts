/**
 * Zero-QuickJS subpath entry (`@sprout-build/react/static`, budget <= 7.8 KB brotli / 8.8 KB gzip).
 * Renders cached/stored V2 `StaticTreeSnapshot` and `V2SurfaceFrame` trees with ZERO
 * dependency on QuickJS WASM, `@sprout-build/core`, or `@sprout-build/compiler`.
 */
export { SproutStaticView } from "./SproutStaticView.js";
export type { SlowCardEvent, SproutStaticViewProps, StaticRenderableFrame } from "./SproutStaticView.js";
export { SproutFallbackView } from "./SproutFallbackView.js";
export type { SproutFallbackViewProps } from "./SproutFallbackView.js";
export {
  renderStaticTree,
  renderStaticVNode,
  extractStaticEventArgument,
} from "./renderStaticTree.js";
export type { RenderStaticTreeOptions } from "./renderStaticTree.js";
export {
  SproutErrorBoundary,
  SproutFrame,
  sproutThemeStyle,
  LIGHT_THEME,
  DARK_THEME,
  FRAME_WALL,
  REDUCED_MOTION_CSS,
} from "./SproutFrame.js";
export type { SproutErrorBoundaryProps, SproutFrameProps, SproutTheme } from "./SproutFrame.js";
export {
  SproutViewContext,
  useSproutView,
  SproutNodeContext,
  useSproutNodeState,
  useSproutSurface,
} from "./context.js";
export type {
  SproutNodeContextValue,
  SproutSurfaceContextValue,
  SproutViewContextValue,
} from "./context.js";
export { useTextInputGuard } from "./textInput.js";
export type { TextInputGuard } from "./textInput.js";
export { EMPTY_COMPONENT_REGISTRY } from "./staticTypes.js";
export type {
  ConflictFieldMeta,
  HostChromeRenderProps,
  HostConflictNotice,
  HostDelayedRemoveItem,
  HostPendingStageConfirm,
  HostRejectionNotice,
  HostRuleRejectionNotice,
  HostStageHeaderBadge,
  HostTransparencyInfo,
  HostTransportFailureNotice,
  HostWakeLogEntry,
  RegistryComponentMetadata,
  SharedOpAck,
  SproutComponentRegistry,
  SproutLocale,
  StaticEventArgument,
  StaticEventFields,
  V2ComponentMap,
  V2EventDispatcher,
} from "./staticTypes.js";
