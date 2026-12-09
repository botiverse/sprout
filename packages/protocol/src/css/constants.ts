/**
 * Sprout V2 CSS Security Limits, Token Constants, and Allow/Deny Registries.
 */

export const CSS_TOKEN = {
  IDENT: "ident",
  FUNCTION: "function",
  AT_KEYWORD: "at-keyword",
  HASH: "hash",
  STRING: "string",
  BAD_STRING: "bad-string",
  URL: "url",
  BAD_URL: "bad-url",
  DELIM: "delim",
  NUMBER: "number",
  PERCENTAGE: "percentage",
  DIMENSION: "dimension",
  WHITESPACE: "whitespace",
  CDO: "cdo",
  CDC: "cdc",
  COLON: "colon",
  SEMICOLON: "semicolon",
  COMMA: "comma",
  OPEN_BRACKET: "[",
  CLOSE_BRACKET: "]",
  OPEN_PAREN: "(",
  CLOSE_PAREN: ")",
  OPEN_BRACE: "{",
  CLOSE_BRACE: "}",
} as const;

export const CSS_RESERVED_VAR_PREFIXES = ["--sprout-", "--raft-"] as const;

export const CSS_LIMITS = {
  MAX_AT_RULE_DEPTH: 8,
  MAX_CSS_TOKENS: 24_000,
  MAX_PAREN_DEPTH: 32,
  MAX_SHADOW_LAYERS: 6,
  MAX_FILTER_FUNCTIONS: 4,
  MAX_BLUR_RADIUS_PX: 32,
  MAX_SCOPED_ELEMENT_ID_CHARS: 128,
} as const;


export const MAX_STYLE_TEXT = 20_000;
export const MAX_STYLE_VALUE_CHARS = 4_096;
export const MAX_STYLE_PROPS = 256;
export const MAX_CSS_SHAPE_CHARS = 256;
export const MAX_CSS_SHAPE_TOTAL_CHARS = 1_024;
export const MAX_DATA_IMAGE_CHARS = 8_000;
export const MAX_INLINE_IMAGE_SIDE = 2_048;
export const MAX_INLINE_IMAGE_PIXELS = 1_048_576;

export const MAX_AT_RULE_DEPTH = 8;
export const MAX_CSS_TOKENS = 24_000;
export const MAX_PAREN_DEPTH = 32;

export const SAFE_ELEMENT_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
export const SAFE_LOCAL_HASH_RE = /^#([A-Za-z_][A-Za-z0-9_-]{0,63})$/;
export const SIMPLE_IDENT_RE = /^(?:-?[A-Za-z_][A-Za-z0-9_-]*|--[A-Za-z0-9_-]*)$/;
export const SIMPLE_HASH_RE = /^[A-Za-z0-9_-]+$/;
export const CLASS_TOKEN_RE = /^[A-Za-z_-][A-Za-z0-9_-]{0,63}$/;
// Rejects mixed hyphen + uppercase keys (`view-transitionName`, `-webkit-textSecurity`) that React SSR
// hyphenates differently from lowercase-only lookup; allows custom properties `--*`, pure camelCase, or pure lowercase kebab-case.
export const INLINE_PROP_KEY_RE = /^(?:--[A-Za-z0-9_-]{1,64}|[A-Za-z][A-Za-z0-9]{0,63}|-?[a-z][a-z0-9-]{0,63})$/;
export const STYLE_PROP_NAME_RE = /^(?:--[A-Za-z0-9_-]{1,64}|-?[a-z][a-z0-9-]{0,63})$/;
export const KEYFRAME_KEYWORDS = new Set(["none", "initial", "inherit", "unset", "revert", "revert-layer"]);
// Non-ASCII chars stripped by ECMAScript `String.prototype.trim()` or Unicode whitespace/format/control chars
// (U+00A0, U+FEFF, U+3000, U+2028, U+2029, U+200B, etc.) that CSS treats as ident code points.
export const UNSAFE_CSS_NON_ASCII_RE = /[\s\p{White_Space}\p{Z}\p{Cf}\p{Cc}\uFEFF\u180E]/u;

export function isUnsafeCssNonAsciiChar(ch: string): boolean {
  return ch.trim() === "" || UNSAFE_CSS_NON_ASCII_RE.test(ch);
}

export function hasUnsafeIdentChar(v: string): boolean {
  for (let i = 0; i < v.length; ) {
    const cp = v.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    if (cp >= 0x80) {
      const ch = step === 2 ? v.slice(i, i + 2) : v[i]!;
      if (isUnsafeCssNonAsciiChar(ch)) return true;
    }
    i += step;
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Shared Element ID Validation & Injective Prefixing (Zero Hashing)          */
/* -------------------------------------------------------------------------- */

export const MAX_SCOPED_ELEMENT_ID_CHARS = 128;

export function isValidElementId(raw: string): boolean {
  return SAFE_ELEMENT_ID_RE.test(raw) && !raw.startsWith("ctl_");
}

export function defaultScopeId(prefix: string, rawId: string): string | null {
  if (!isValidElementId(rawId)) return null;
  if (!prefix) return rawId;
  const scoped = `${prefix}${rawId}`;
  return scoped.length <= MAX_SCOPED_ELEMENT_ID_CHARS ? scoped : null;
}

/* -------------------------------------------------------------------------- */

/** Strips any CSS vendor prefix (`-webkit-`, `-moz-`, `-ms-`, `-o-`, etc.) from a lowercased name. */
export function stripVendorPrefix(lowerName: string): string {
  if (lowerName.startsWith("--")) return lowerName;
  return lowerName.replace(/^-[a-z0-9]+-/, "");
}

/** CSS resource/layout-escape base function names blocked in all styles (matched after vendor-prefix stripping). */
export const CSS_RESOURCE_FUNCTIONS: readonly string[] = [
  "image-set",
  "image",
  "cross-fade",
  "element",
  "paint",
  "src",
  "image-rect",
  "expression",
  "anchor",
  "anchor-size",
  "ident",
];

export const FORBIDDEN_CSS_FUNCTION_SET: ReadonlySet<string> = new Set(CSS_RESOURCE_FUNCTIONS);

export const FORBIDDEN_CSS_IDENT_VALUES: ReadonlySet<string> = new Set(["base-select"]);

export const SAFE_ATTR_TYPES: ReadonlySet<string> = new Set([
  "string",
  "raw-string",
  "number",
  "integer",
  "length",
  "percentage",
  "angle",
  "time",
  "color",
]);

export const CSS_SHAPE_FUNCTIONS: ReadonlySet<string> = new Set(["path", "polygon", "shape"]);

export const ALLOWED_VENDOR_PROP_RE = /^-(?:webkit|moz|ms|o|epub)-/;
export const MISSING_DASH_VENDOR_PROP_RE = /^(?:webkit|moz|ms|o|epub|khtml|apple|internal)-/;

/** Non-CSS `CSSStyleDeclaration` / `Object.prototype` properties rejected as inline style keys. */
export const FORBIDDEN_INLINE_DOM_KEYS: ReadonlySet<string> = new Set([
  "length",
  "parentRule",
  "cssText",
  "cssRules",
  "ownerNode",
  "cssPriority",
  "item",
  "getPropertyValue",
  "getPropertyPriority",
  "setProperty",
  "removeProperty",
  "constructor",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "__proto__",
  "prototype",
]);

/**
 * CSS properties forbidden in both inline `style` and `<style>` blocks (checked case-insensitively
 * AND after stripping any vendor prefix so `-webkit-app-region`, `webkitAppRegion`, `webkit-app-region`,
 * `-webkit-text-security`, `webkit-text-security`, `-webkit-user-modify`, `View-Transition-Name`, `d`, etc.
 * are all blocked).
 */
export const FORBIDDEN_CSS_PROPERTIES: ReadonlySet<string> = new Set([
  "view-transition-name",
  "view-transition-class",
  "view-transition-group",
  "anchor-name",
  "anchor-scope",
  "position-anchor",
  "position-area",
  "inset-area",
  "position-try",
  "position-try-fallbacks",
  "position-try-order",
  "position-visibility",
  "timeline-scope",
  "app-region",
  "-webkit-app-region",
  "text-security",
  "-webkit-text-security",
  "user-modify",
  "-webkit-user-modify",
  "-moz-user-modify",
  "behavior",
  "-moz-binding",
  "binding",
  "css-text",
  "d",
  "stroke-dasharray",
  "stroke-dashoffset",
  "zoom",
  "backdrop-filter",
]);

/**
 * Properties forbidden when a selector targets `.sp_<id>_root` directly (`:root`, `html`, `body`),
 * preventing author CSS from breaking containment/overflow/positioning on the card/popover root (P0-2).
 */
export const ROOT_FORBIDDEN_CSS_PROPERTIES: ReadonlySet<string> = new Set([
  "all",
  "contain",
  "container",
  "container-type",
  "container-name",
  "overflow",
  "overflow-x",
  "overflow-y",
  "overflow-inline",
  "overflow-block",
  "isolation",
  "position",
  "inset",
  "inset-block",
  "inset-block-start",
  "inset-block-end",
  "inset-inline",
  "inset-inline-start",
  "inset-inline-end",
  "top",
  "right",
  "bottom",
  "left",
  "z-index",
  "content-visibility",
  "display",
  "transform",
  "translate",
  "scale",
  "rotate",
  "clip-path",
  "clip",
  "pointer-events",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "margin-block",
  "margin-inline",
]);

export const CSS_SUBSTITUTION_FUNCTIONS: ReadonlySet<string> = new Set(["var", "attr", "env", "if"]);
export const CSS_SHAPE_PROPERTIES: ReadonlySet<string> = new Set([
  "clip-path",
  "offset-path",
  "offset",
  "shape-outside",
]);

/** Strict pseudo-element allowlist (`::picker(select)`, `::view-transition*`, `::backdrop`, etc. are all rejected). */
export const ALLOWED_PSEUDO_ELEMENTS: ReadonlySet<string> = new Set([
  "before",
  "after",
  "placeholder",
  "marker",
  "selection",
  "first-line",
  "first-letter",
]);

export const FORBIDDEN_AT_RULES: ReadonlySet<string> = new Set([
  "import",
  "font-face",
  "namespace",
  "charset",
  "page",
  "property",
  "layer",
  "view-transition",
  "position-try",
  "scope",
  "starting-style",
  "counter-style",
  "font-feature-values",
  "font-palette-values",
]);

export const ALLOWED_AT_RULES: ReadonlySet<string> = new Set([
  "media",
  "supports",
  "container",
  "keyframes",
]);

export const COMBINATORS: ReadonlySet<string> = new Set([">", "+", "~"]);
export const FORBIDDEN_PSEUDO_CLASSES: ReadonlySet<string> = new Set(["host", "host-context", "backdrop", "picker"]);
