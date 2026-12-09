/**
 * Sprout V2 CSS Security & Scoping Engine (CSS Syntax Level 3 tokenizer + AST rewriter).
 *
 * Modularized under `./css/` by concern: constants, tokenizer, serializer, property checks,
 * value validation, inline style sanitization, selector scoping, and stylesheet scoping.
 */

export {
  ALLOWED_PSEUDO_ELEMENTS,
  CSS_LIMITS,
  CSS_RESERVED_VAR_PREFIXES,
  CSS_RESOURCE_FUNCTIONS,
  CSS_TOKEN,
  FORBIDDEN_CSS_PROPERTIES,
  MAX_CSS_SHAPE_CHARS,
  MAX_CSS_SHAPE_TOTAL_CHARS,
  MAX_DATA_IMAGE_CHARS,
  MAX_INLINE_IMAGE_PIXELS,
  MAX_INLINE_IMAGE_SIDE,
  MAX_STYLE_PROPS,
  MAX_STYLE_TEXT,
} from "./css/constants.js";
export { tokenizeCss } from "./css/tokenizer.js";
export type { CssToken, TokenizeCssResult } from "./css/tokenizer.js";
export {
  cssPlain,
  cssShape,
  decodeCssEscapes,
  stripCssCommentsOutsideStrings,
} from "./css/serialize.js";
export type { CssShape } from "./css/serialize.js";
export {
  canonicalizeInlineStyleKey,
  inlineImage,
  isForbiddenCssProperty,
} from "./css/properties.js";
export {
  cssResources,
  extractLocalCssUrlIds,
  hasUnsafeCssValue,
  renameAnimations,
} from "./css/values.js";
export type { CssResources } from "./css/values.js";
export { sanitizeStyleObject } from "./css/sanitizeStyle.js";
export type {
  CssShapeBudget,
  SanitizeStyleOptions,
  SanitizeStyleResult,
} from "./css/sanitizeStyle.js";
export { extractStyleKeyframes, scopeCss } from "./css/scopeRules.js";
export type { ScopedCss } from "./css/scopeRules.js";
