/**
 * Sprout V2 Tier 1 VNode Protocol, Allowlists, Sanitization, Validation & Event Bridge.
 *
 * Modularized under `./vnode/` by concern: allowlists, helpers, SVG ref graph analysis,
 * render prop preparation, tree/prop validation, snapshot cloning, and event extraction.
 */

export {
  ALLOWED_PSEUDO_ELEMENTS,
  FORBIDDEN_CSS_PROPERTIES,
  MAX_CSS_SHAPE_CHARS,
  MAX_CSS_SHAPE_TOTAL_CHARS,
  MAX_DATA_IMAGE_CHARS,
  MAX_INLINE_IMAGE_PIXELS,
  MAX_INLINE_IMAGE_SIDE,
  MAX_STYLE_PROPS,
  MAX_STYLE_TEXT,
  canonicalizeInlineStyleKey,
  cssPlain,
  cssResources,
  cssShape,
  decodeCssEscapes,
  extractLocalCssUrlIds,
  extractStyleKeyframes,
  hasUnsafeCssValue,
  inlineImage,
  isForbiddenCssProperty,
  renameAnimations,
  sanitizeStyleObject,
  scopeCss,
  stripCssCommentsOutsideStrings,
  tokenizeCss,
} from "./css.js";
export type {
  CssResources,
  CssShape,
  CssShapeBudget,
  CssToken,
  SanitizeStyleOptions,
  SanitizeStyleResult,
  ScopedCss,
  TokenizeCssResult,
} from "./css.js";
export { isPlainObject } from "./value.js";

export {
  ALLOWED_HTML_ATTRS,
  ALLOWED_HTML_TAGS,
  ALLOWED_INPUT_TYPES,
  ALLOWED_SVG_PROPS,
  ALLOWED_VNODE_EVENTS,
  CONTROLLED_SVG_CHILD_TAGS,
  CONTROLLED_SVG_TAGS,
  FORBIDDEN_VNODE_PROPS,
  ID_LIST_HTML_ATTRS,
  MAX_FRAME_PROP_CHARS,
  MAX_SCOPED_ELEMENT_ID_CHARS,
  MAX_SVG_PATH_D_CHARS,
  MAX_SVG_TOTAL_GEOMETRY_CHARS,
  MAX_SVG_USE_EXPANDED,
  MAX_VNODE_KEYS_PER_MAP,
  NAME_SCOPED_HTML_TAGS,
  SVG_FRAGMENT_REF_TAGS,
  TEXT_ONLY_HTML_TAGS,
  VNODE_DIAGNOSTIC_CODE,
  VOID_HTML_TAGS,
  isAllowedVNodeEvent,
} from "./vnode/allowlists.js";
export type { VNodeDiagnosticCode, VNodeLimits } from "./vnode/allowlists.js";
export {
  capVNodeProps,
  cloneBoundedJsonProp,
  collectVNodeStyleKeyframes,
  computeSourceHash,
  isSafeElementId,
  isSafeHtmlAttrKey,
  isSafeHtmlPropValue,
  isSafeHttpUrl,
  isSafeLocalHashRef,
  isSafeSvgPaintValue,
  isSafeVNodePropKey,
  isVNodeParentAllowed,
  isValidBoundedJsonProp,
  measureVNodePropChars,
  sanitizeClassName,
  scopeElementId,
  scopeIdList,
  scopeStyleChildren,
} from "./vnode/helpers.js";
export { analyzeSvgRefGraph, findUnsafeSvgUseNodes } from "./vnode/svgRefs.js";
export type { SvgRefAnalysis } from "./vnode/svgRefs.js";
export {
  inspectStaticFrameInput,
  prepareCatalogRenderProps,
  prepareHtmlRenderProps,
  prepareSvgRenderProps,
} from "./vnode/prepareProps.js";
export type {
  InspectedStaticFrameInput,
  PrepareCatalogPropsOptions,
  PrepareHtmlPropsOptions,
  PrepareSvgPropsOptions,
  PreparedHtmlProps,
} from "./vnode/prepareProps.js";
export { validateVNodeTree } from "./vnode/validateTree.js";
export {
  collectVNodeIds,
  compareCatalogVersions,
  extractSlotNames,
  snapshotVNodeList,
  snapshotVNodeTree,
} from "./vnode/snapshot.js";
export type { CatalogVersionComparison } from "./vnode/snapshot.js";
export {
  HOST_SECRET_ATTR,
  bindVNodeEvents,
  extractVNodeEventArgument,
  toVNodeSandboxArgs,
} from "./vnode/events.js";
export type { StaticEventLike } from "./vnode/events.js";
