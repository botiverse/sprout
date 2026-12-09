/**
 * Zero-QuickJS subpath entry (`@sprout/react/static`, budget <= 7.8 KB brotli / 8.8 KB gzip).
 * Renders cached/stored V2 `StaticTreeSnapshot` and `V2SurfaceFrame` trees with ZERO
 * dependency on QuickJS WASM, `@sprout/core`, or `@sprout/compiler`.
 */
export { SproutStaticView } from "./SproutStaticView";
export type { SlowCardEvent, SproutStaticViewProps, StaticRenderableFrame } from "./SproutStaticView";
export { SproutFallbackView } from "./SproutFallbackView";
export type { SproutFallbackViewProps } from "./SproutFallbackView";
export {
  renderStaticTree,
  renderStaticVNode,
  extractStaticEventArgument,
} from "./renderStaticTree";
export type { RenderStaticTreeOptions } from "./renderStaticTree";
export {
  SproutErrorBoundary,
  SproutFrame,
  sproutThemeStyle,
  LIGHT_THEME,
  DARK_THEME,
  FRAME_WALL,
  REDUCED_MOTION_CSS,
} from "./SproutFrame";
export type { SproutErrorBoundaryProps, SproutFrameProps, SproutTheme } from "./SproutFrame";
export {
  SproutViewContext,
  useSproutView,
  SproutNodeContext,
  useSproutNodeState,
  useSproutSurface,
} from "./context";
export type {
  SproutNodeContextValue,
  SproutSurfaceContextValue,
  SproutViewContextValue,
} from "./context";
export { useTextInputGuard } from "./textInput";
export type { TextInputGuard } from "./textInput";
export { EMPTY_COMPONENT_REGISTRY } from "./staticTypes";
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
} from "./staticTypes";
