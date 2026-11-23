/**
 * @genui/renderer-react: a session Surface drawn in a host's React tree (React DOM).
 * No design system: catalog components come in as a map (see @genui/catalog-raft-ui).
 */
export { SproutSurface } from "./SproutSurface";
export type { EmitActionEffect, InitStateEffect, ProblemState, ProposeStateEffect, SproutCallKind, SproutHostAdapters, SproutResultInfo, SproutRevisionSpace, SproutSurfaceProps, SproutTiming } from "./SproutSurface";
export { ReadOnlyTree, SproutTree, renderReadOnlyNode, renderReadOnlyTree } from "./SproutTree";
export type { ReadOnlyRenderContext, ReadOnlyTreeProps, SproutTreeProps } from "./SproutTree";
export { createEphemeralState } from "./ephemeralState";
export type { EphemeralState } from "./ephemeralState";
export { FRAME_WALL, SproutFrame } from "./SproutFrame";
export type { SproutFrameProps } from "./SproutFrame";
export { createSourceStream } from "./sourceStream";
export type { SourceBinding, SourceRun, SourceStream, SourceStreamEvent, SourceStreamState } from "./sourceStream";
export { browserEnvironment, defaultEnvironment } from "./environment";
export type { SproutEnvironment } from "./environment";
export { createTickScheduler } from "./scheduler";
export type { TickScheduler, TickTarget } from "./scheduler";
export { eventArgument, eventFields, handlerProp, kindOfEvent, toHandlerArgs } from "./events";
export { GuardedTextInput, useTextInputGuard } from "./textInput";
export type { GuardedTextInputProps, TextInputGuard } from "./textInput";
export { SurfaceContext, useSproutSurface } from "./context";
export type { SproutLinkProps, SproutSurfaceContext } from "./context";
export { GUEST_LAYER, HOST_LAYER, REDUCED_MOTION_CSS, renderNode, renderTree } from "./renderTree";
export { ITEM_STYLE, RENDERER_PRIMITIVES_VERSIONS, TEXT_ITEM_STYLE, portableBoxStyle, portableSpanStyle, portableTextStyle, svgRootSize } from "./portable";
export type { Dispatch, DispatchPayload, NoticeInfo, RenderContext, RendererMap } from "./renderTree";
