/**
 * @genui/renderer-react/tree: pure validated-tree renderer for React DOM.
 * Imports zero `@genui/session`, `@genui/runtime`, `@genui/compiler`, or QuickJS code.
 */
export { ReadOnlyTree, SproutTree, renderReadOnlyNode, renderReadOnlyTree } from "./SproutTree";
export type { ReadOnlyRenderContext, ReadOnlyTreeProps, SproutTreeProps } from "./SproutTree";
export { FRAME_WALL, SproutFrame } from "./SproutFrame";
export type { SproutFrameProps } from "./SproutFrame";
export { eventArgument, eventFields, handlerProp, kindOfEvent, toHandlerArgs } from "./events";
export { GuardedTextInput, useTextInputGuard } from "./textInput";
export type { GuardedTextInputProps, TextInputGuard } from "./textInput";
export { SurfaceContext, useSproutSurface } from "./context";
export type { SproutLinkProps, SproutSurfaceContext } from "./context";
export { GUEST_LAYER, HOST_LAYER, REDUCED_MOTION_CSS, renderNode, renderTree } from "./renderTree";
export { ITEM_STYLE, RENDERER_PRIMITIVES_VERSIONS, TEXT_ITEM_STYLE, portableBoxStyle, portableSpanStyle, portableTextStyle, svgRootSize } from "./portable";
export type { Dispatch, DispatchPayload, NoticeInfo, RenderContext, RendererMap } from "./renderTree";
