import {
  FORBIDDEN_IDENTIFIER_NAMES,
  MAX_FRAME_TEXT_CHARS,
  MAX_JSON_PROP_DEPTH,
  MAX_JSON_PROP_NODES,
  MAX_TEXT_NODE_CHARS,
  MAX_VNODE_COUNT,
  MAX_VNODE_DEPTH,
} from "./constants.js";
import {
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
import type {
  CssResources,
  CssShape,
  CssShapeBudget,
  CssToken,
  SanitizeStyleOptions,
  SanitizeStyleResult,
  ScopedCss,
  TokenizeCssResult,
} from "./css.js";
import type {
  SchemaDiagnostic,
  SchemaValidationResult,
  VElement,
  VJsonValue,
  VNode,
  VNodeCatalogPolicy,
  VNodeComponentPolicy,
  VNodePropSchema,
} from "./types.js";
import { compareCodePoints, hasLoneSurrogate, isPlainObject, setOwnProp } from "./value.js";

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
  isPlainObject,
  renameAnimations,
  sanitizeStyleObject,
  scopeCss,
  stripCssCommentsOutsideStrings,
  tokenizeCss,
};
export type {
  CssResources,
  CssShape,
  CssShapeBudget,
  CssToken,
  SanitizeStyleOptions,
  SanitizeStyleResult,
  ScopedCss,
  TokenizeCssResult,
};

/**
 * Public allowlist of standard HTML tags permitted directly inside Sprout V2 cards
 * (contained inside `[data-sprout-content]` with `contain: layout style paint`).
 * Explicitly excludes script/iframe/object/embed/link/meta/base/portal/dialog/title/
 * template/slot/noscript/canvas/audio/video/source/track/marquee.
 */
export const ALLOWED_HTML_TAGS: ReadonlySet<string> = new Set([
  // Structure & sections
  "div",
  "span",
  "section",
  "article",
  "header",
  "footer",
  "nav",
  "main",
  "aside",
  "details",
  "summary",
  "hr",
  "br",
  "wbr",
  // Headings & typography
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "blockquote",
  "pre",
  "code",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "del",
  "ins",
  "mark",
  "small",
  "sub",
  "sup",
  "abbr",
  "cite",
  "q",
  "time",
  "kbd",
  "samp",
  "var",
  "dfn",
  "bdi",
  "bdo",
  "ruby",
  "rt",
  "rp",
  "data",
  // Lists
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  // Tables
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
  "colgroup",
  "col",
  // Forms & controls
  "form",
  "label",
  "input",
  "textarea",
  "button",
  "select",
  "option",
  "optgroup",
  "fieldset",
  "legend",
  "output",
  "progress",
  "meter",
  // Links, figures & bounded images
  "a",
  "img",
  "figure",
  "figcaption",
  "picture",
  // Card-scoped stylesheet (always scoped into `@layer sprout-guest`)
  "style",
]);

/** HTML void elements that must not carry children. */
export const VOID_HTML_TAGS: ReadonlySet<string> = new Set([
  "br",
  "hr",
  "wbr",
  "img",
  "input",
  "col",
]);

/** HTML elements whose children must be plain strings only. */
export const TEXT_ONLY_HTML_TAGS: ReadonlySet<string> = new Set([
  "style",
  "textarea",
  "option",
]);

/**
 * Public allowlist of HTML attributes (plus `aria-*` matched by regex).
 * Explicitly excludes `popover*`, `autofocus`, `contentEditable`, `formAction`, `action`,
 * `method`, `encType`, `target`, `ping`, `download`, `srcDoc`, `nonce`, `is`,
 * `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `on*`, and `data-sprout-*`.
 */
export const ALLOWED_HTML_ATTRS: ReadonlySet<string> = new Set([
  // Global
  "id",
  "className",
  "style",
  "title",
  "lang",
  "dir",
  "role",
  "tabIndex",
  "hidden",
  "data-testid",
  // Links & citations
  "href",
  "cite",
  // Images
  "src",
  "alt",
  "width",
  "height",
  "loading",
  "decoding",
  // Forms & controls
  "type",
  "name",
  "value",
  "defaultValue",
  "checked",
  "defaultChecked",
  "placeholder",
  "disabled",
  "readOnly",
  "required",
  "min",
  "max",
  "step",
  "minLength",
  "maxLength",
  "rows",
  "cols",
  "wrap",
  "multiple",
  "selected",
  "size",
  "htmlFor",
  "autoComplete",
  "inputMode",
  "pattern",
  "noValidate",
  "label",
  // Tables
  "colSpan",
  "rowSpan",
  "scope",
  "headers",
  // Lists, details, progress, meter, time
  "start",
  "reversed",
  "open",
  "low",
  "high",
  "optimum",
  "dateTime",
]);

/** Explicit `<input type="...">` allowlist (blocks `password`, `file`, `hidden`, `image`). */
export const ALLOWED_INPUT_TYPES: ReadonlySet<string> = new Set([
  "text",
  "search",
  "email",
  "url",
  "tel",
  "number",
  "range",
  "date",
  "time",
  "datetime-local",
  "month",
  "week",
  "color",
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
]);

/** HTML tags permitted to carry a scoped `name` attribute (form controls & `<details>` only; blocks `<form name>` / `<img name>` DOM clobbering). */
export const NAME_SCOPED_HTML_TAGS: ReadonlySet<string> = new Set([
  "input",
  "textarea",
  "select",
  "button",
  "fieldset",
  "output",
  "details",
]);

/** Max total expanded geometry/node cost permitted from SVG `<use>` and `clipPath` references inside a single card. */
export const MAX_SVG_USE_EXPANDED = 4_000;
/** Max length of a single SVG `<path d>` or `<polygon>/<polyline points>` geometry attribute. */
export const MAX_SVG_PATH_D_CHARS = 16_384;
/** Max cumulative `d` + `points` geometry characters across all SVG elements in a single card. */
export const MAX_SVG_TOTAL_GEOMETRY_CHARS = 65_536;
/** Max length of a final prefixed DOM element `id` (prefix + raw author id; zero hashing). */
export const MAX_SCOPED_ELEMENT_ID_CHARS = 128;

export const ID_LIST_HTML_ATTRS: ReadonlySet<string> = new Set([
  "htmlFor",
  "aria-labelledby",
  "aria-describedby",
  "aria-controls",
  "aria-owns",
  "aria-activedescendant",
  "aria-details",
  "aria-errormessage",
  "aria-flowto",
  "headers",
]);

/** Controlled SVG tags permitted in V2 VNode trees (no script/foreignObject/SMIL/image/feImage/pattern/mask/marker). */
export const CONTROLLED_SVG_TAGS: ReadonlySet<string> = new Set([
  "svg",
  "g",
  "defs",
  "symbol",
  "use",
  "clipPath",
  "linearGradient",
  "radialGradient",
  "stop",
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "textPath",
  "title",
  "desc",
]);

/** SVG tags allowed to carry a local `#id` fragment `href`. */
export const SVG_FRAGMENT_REF_TAGS: ReadonlySet<string> = new Set([
  "use",
  "linearGradient",
  "radialGradient",
  "textPath",
]);

/** SVG child tags that are ONLY valid inside an `<svg>` ancestor (never as HTML elements). */
export const CONTROLLED_SVG_CHILD_TAGS: ReadonlySet<string> = new Set(
  [...CONTROLLED_SVG_TAGS].filter((t) => t !== "svg"),
);

/** Explicit attribute whitelist for controlled SVG tags (no on* events, no external URL refs). */
export const ALLOWED_SVG_PROPS: ReadonlySet<string> = new Set([
  "id",
  "className",
  "style",
  "viewBox",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "dx",
  "dy",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "href",
  "fill",
  "stroke",
  "strokeWidth",
  "strokeLinecap",
  "strokeLinejoin",
  "opacity",
  "fillOpacity",
  "strokeOpacity",
  "fillRule",
  "clipRule",
  "clipPath",
  "startOffset",
  "transform",
  "textAnchor",
  "dominantBaseline",
  "fontSize",
  "fontWeight",
  "fontFamily",
  "fontStyle",
  "letterSpacing",
  "offset",
  "stopColor",
  "stopOpacity",
  "gradientUnits",
  "preserveAspectRatio",
  "role",
  "aria-label",
  "aria-hidden",
]);

/** Defense-in-depth prop names forbidden everywhere even if misconfigured in a catalog. */
export const FORBIDDEN_VNODE_PROPS: ReadonlySet<string> = new Set([
  "dangerouslysetinnerhtml",
  "innerhtml",
  "outerhtml",
  "srcdoc",
  "formaction",
  "action",
  "nonce",
  "is",
  "autofocus",
  "popover",
  "popovertarget",
  "popovertargetaction",
  "contenteditable",
  "ping",
  "download",
  // Component-agnostic subversion props forbidden on passthrough real UI libs:
  "as",
  "aschild",
  "render",
  "container",
  "portalprops",
  "innerhtml",
  "outerhtml",
]);

/**
 * Explicit bubble-only interaction event allowlist (P0-3 / Audit 3 P0-5):
 * Strictly forbids all `*Capture` events (which would fire before `<HostSecretInput>` can
 * `stopPropagation()`) AND auto-firing lifecycle events (`load`, `error`, `animationStart`,
 * `animationEnd`, `animationIteration`, `transitionEnd`, `toggle`).
 */
export const ALLOWED_VNODE_EVENTS: ReadonlySet<string> = new Set([
  "click",
  "doubleClick",
  "change",
  "input",
  "submit",
  "focus",
  "blur",
  "keyDown",
  "keyUp",
  "pointerDown",
  "pointerMove",
  "pointerUp",
  "pointerEnter",
  "pointerLeave",
  "pointerCancel",
  "mouseDown",
  "mouseMove",
  "mouseUp",
  "mouseEnter",
  "mouseLeave",
  "select",
  "scroll",
  // Common real React UI library controlled callbacks (@botiverse/raft-ui, @pika-lab/react, Base UI, Radix):
  "valueChange",
  "checkedChange",
  "pressedChange",
  "openChange",
  "selectedChange",
  "tabChange",
  "activeChange",
  "sortChange",
  "pageChange",
  "filterChange",
  "dateChange",
  "colorChange",
  "rangeChange",
  "stepChange",
  "updateValue",
  "updateChecked",
  "updateOpen",
  "updateShow",
  "updateExpandedNames",
  "updatePage",
  "commit",
  "cancel",
  "confirm",
  "dismiss",
  "action",
  "close",
  "clear",
  "search",
  "copy",
  "remove",
  "reorder",
]);

export function isAllowedVNodeEvent(evKey: string): boolean {
  if (typeof evKey !== "string" || evKey.length === 0 || evKey.length > 32) return false;
  if (evKey.endsWith("Capture")) return false;
  return ALLOWED_VNODE_EVENTS.has(evKey);
}

/** Strict allowlist of HTML attributes that accept numeric values (P1-8). */
const NUMERIC_HTML_ATTRS: ReadonlySet<string> = new Set([
  "tabIndex",
  "width",
  "height",
  "min",
  "max",
  "step",
  "minLength",
  "maxLength",
  "rows",
  "cols",
  "size",
  "colSpan",
  "rowSpan",
  "start",
  "low",
  "high",
  "optimum",
  "value",
  "defaultValue",
]);

/** Props treated as URL/image surfaces on passthrough components. */
const PASSTHROUGH_URL_PROPS: ReadonlySet<string> = new Set(["href", "url", "to", "cite"]);
const PASSTHROUGH_IMAGE_PROPS: ReadonlySet<string> = new Set(["src", "avatar", "avatarSrc", "image", "imageSrc"]);

const FORBIDDEN_JSON_DATA_KEYS: ReadonlySet<string> = new Set([
  "dangerouslysetinnerhtml",
  "innerhtml",
  "outerhtml",
  "srcdoc",
]);

function cloneBoundedJsonValue(
  raw: unknown,
  budget: { nodes: number; chars: number },
  depth: number,
): VJsonValue | undefined {
  if (depth > MAX_JSON_PROP_DEPTH || ++budget.nodes > MAX_JSON_PROP_NODES) return undefined;
  if (raw === null || typeof raw === "boolean") return raw;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === "string") {
    if (raw.length > MAX_VNODE_STRING_PROP_LENGTH || hasLoneSurrogate(raw) || raw.includes("\u0000")) {
      return undefined;
    }
    if (budget.chars + raw.length > MAX_FRAME_PROP_CHARS) return undefined;
    budget.chars += raw.length;
    return raw;
  }
  if (Array.isArray(raw)) {
    if (raw.length > MAX_VNODE_ARRAY_PROP_LENGTH) return undefined;
    const out: VJsonValue[] = [];
    for (let i = 0; i < raw.length; i++) {
      const entry = readPlainArrayItem(raw, i);
      if (!entry.ok) return undefined;
      const cloned = cloneBoundedJsonValue(entry.value, budget, depth + 1);
      if (cloned === undefined && entry.value !== undefined) return undefined;
      out.push(cloned === undefined ? null : cloned);
    }
    return out;
  }
  if (isPlainObject(raw)) {
    const keys = Object.getOwnPropertyNames(raw);
    if (keys.length > MAX_VNODE_KEYS_PER_MAP) return undefined;
    const out: Record<string, VJsonValue> = {};
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const desc = Object.getOwnPropertyDescriptor(raw, k);
      if (!desc || !("value" in desc)) return undefined;
      if (
        FORBIDDEN_IDENTIFIER_NAMES.has(k) ||
        FORBIDDEN_JSON_DATA_KEYS.has(k.toLowerCase()) ||
        hasLoneSurrogate(k) ||
        k.includes("\u0000")
      ) {
        continue;
      }
      const cloned = cloneBoundedJsonValue(desc.value, budget, depth + 1);
      if (cloned === undefined && desc.value !== undefined) return undefined;
      if (cloned !== undefined) setOwnProp(out, k, cloned);
    }
    return out;
  }
  return undefined;
}

export function cloneBoundedJsonProp(raw: unknown): VJsonValue | undefined {
  const budget = { nodes: 0, chars: 0 };
  return cloneBoundedJsonValue(raw, budget, 0);
}

export function isValidBoundedJsonProp(raw: unknown): boolean {
  return cloneBoundedJsonProp(raw) !== undefined;
}

const PASCAL_TAG_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
const SAFE_PROP_KEY_RE = /^(?:[a-zA-Z][a-zA-Z0-9]{0,47}|aria-[a-z][a-z0-9-]{0,31}|data-testid)$/;
const SAFE_SLOT_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]{0,63}$/;
const SAFE_ELEMENT_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const SAFE_LOCAL_URL_REF_RE = /^url\(#([A-Za-z_][A-Za-z0-9_-]{0,63})\)$/;
const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SAFE_NAMED_COLOR_RE = /^[a-z]{3,20}$/;
const SAFE_COLOR_FUNC_BODY_RE = /^[0-9.,% /+-]{1,96}$/;
const SAFE_TOKEN_NAME_RE = /^--sprout-[a-z0-9-]{1,48}$/;

const MAX_SVG_PAINT_LENGTH = 128;
const MAX_VNODE_STRING_PROP_LENGTH = 4_096;
const MAX_VNODE_ARRAY_PROP_LENGTH = 256;

function hasOwnAccessor(obj: Record<string, unknown>, key: string): boolean {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return Boolean(desc && !("value" in desc));
}

function hasAnyOwnAccessor(obj: Record<string, unknown>): string | null {
  for (const k of Object.getOwnPropertyNames(obj)) {
    if (hasOwnAccessor(obj, k)) return k;
  }
  return null;
}

function hasArrayIndexAccessor(arr: readonly unknown[], index: number): boolean {
  const desc = Object.getOwnPropertyDescriptor(arr, index);
  return Boolean(desc && !("value" in desc));
}

/** Deterministic zero-dependency 64-bit FNV-1a hex hash for binding static caches to card source text. */
export function computeSourceHash(source: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < source.length; i++) {
    const c = source.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

const ALLOWED_VNODE_ELEMENT_KEYS: ReadonlySet<string> = new Set([
  "id",
  "tag",
  "props",
  "slots",
  "events",
  "children",
]);

export function isSafeHttpUrl(raw: string): boolean {
  if (raw.length === 0 || raw.length > 2_048 || hasLoneSurrogate(raw)) return false;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (
      code <= 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return false;
    }
  }
  const lower = raw.toLowerCase();
  return lower.startsWith("https://") || lower.startsWith("http://");
}

export function isSafeVNodePropKey(key: string): boolean {
  if (FORBIDDEN_IDENTIFIER_NAMES.has(key)) return false;
  if (!SAFE_PROP_KEY_RE.test(key)) return false;
  const lower = key.toLowerCase();
  if (FORBIDDEN_VNODE_PROPS.has(lower)) return false;
  // Block ALL event-handler-shaped keys (`onClick`, `onclick`, `onbegin`, etc.) everywhere.
  if (lower.startsWith("on")) return false;
  return true;
}

/**
 * Strictly O(n) zero-backtracking validator for SVG paint values (`fill`, `stroke`, `stopColor`).
 * Enforces `length <= 128` before inspection to prevent ReDoS.
 */
export function isSafeSvgPaintValue(raw: string, allowVarAndUrl = true): boolean {
  if (raw.length === 0 || raw.length > MAX_SVG_PAINT_LENGTH) return false;
  if (raw === "none" || raw === "transparent" || raw === "currentColor") return true;
  if (allowVarAndUrl) {
    const m = SAFE_LOCAL_URL_REF_RE.exec(raw);
    if (m && isSafeElementId(m[1]!)) return true;
  }
  if (SAFE_HEX_COLOR_RE.test(raw) || SAFE_NAMED_COLOR_RE.test(raw)) return true;

  for (const prefix of ["rgb(", "rgba(", "hsl(", "hsla("]) {
    if (raw.startsWith(prefix) && raw.endsWith(")")) {
      const inner = raw.slice(prefix.length, -1);
      return SAFE_COLOR_FUNC_BODY_RE.test(inner);
    }
  }

  if (allowVarAndUrl && raw.startsWith("var(") && raw.endsWith(")")) {
    const inner = raw.slice(4, -1);
    const comma = inner.indexOf(",");
    if (comma === -1) {
      return SAFE_TOKEN_NAME_RE.test(inner);
    }
    const token = inner.slice(0, comma).trim();
    const fallback = inner.slice(comma + 1).trim();
    return SAFE_TOKEN_NAME_RE.test(token) && isSafeSvgPaintValue(fallback, false);
  }

  return false;
}

export interface VNodeLimits {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  /** Allow `https://` image `src` URLs in addition to bounded inline PNG/JPEG/WebP data URLs (default `false`). */
  readonly allowExternalImageUrls?: boolean;
  /** Skip per-root `analyzeSvgRefGraph` when the caller already analyzed the full root list together. */
  readonly skipSvgRefGraph?: boolean;
  /** Optional DOM ID scope prefix applied by the renderer, so uniqueness is verified on final DOM IDs. */
  readonly scopePrefix?: string;
  /** Optional shared card-wide budget for CSS `path()`/`polygon()`/`shape()` geometry chars. */
  readonly shapeBudget?: CssShapeBudget;
  readonly onTruncated?: (kind: "props" | "events" | "slots", count: number, limit: number) => void;
}

const SAFE_ARIA_ATTR_RE = /^aria-[a-z][a-z0-9-]{0,31}$/;
const SAFE_CLASS_TOKEN_RE = /^-?[A-Za-z_][\w-]{0,63}$/;
const SAFE_LOCAL_HASH_RE = /^#([A-Za-z_][A-Za-z0-9_-]{0,63})$/;
const DANGEROUS_ATTR_SCHEME_RE = /(?:javascript|vbscript)\s*:|data\s*:\s*text\/html/i;
const BUTTON_TYPES: ReadonlySet<string> = new Set(["button", "submit", "reset"]);
const OL_TYPES: ReadonlySet<string> = new Set(["1", "a", "A", "i", "I"]);
const DIR_VALUES: ReadonlySet<string> = new Set(["ltr", "rtl", "auto"]);
const TH_SCOPES: ReadonlySet<string> = new Set(["row", "col", "rowgroup", "colgroup"]);
const CITE_TAGS: ReadonlySet<string> = new Set(["blockquote", "q", "del", "ins"]);
const READONLY_HTML_FORM_TAGS: ReadonlySet<string> = new Set([
  "button",
  "input",
  "textarea",
  "select",
  "fieldset",
]);

export function isSafeHtmlAttrKey(key: string): boolean {
  if (FORBIDDEN_IDENTIFIER_NAMES.has(key)) return false;
  const lower = key.toLowerCase();
  if (FORBIDDEN_VNODE_PROPS.has(lower) || lower.startsWith("on") || lower.startsWith("data-sprout-")) {
    return false;
  }
  return ALLOWED_HTML_ATTRS.has(key) || SAFE_ARIA_ATTR_RE.test(key);
}

export function isSafeElementId(raw: string): boolean {
  return typeof raw === "string" && SAFE_ELEMENT_ID_RE.test(raw) && !raw.startsWith("ctl_");
}

export function isSafeLocalHashRef(raw: string): boolean {
  const m = SAFE_LOCAL_HASH_RE.exec(raw);
  return Boolean(m && isSafeElementId(m[1]!));
}

export function sanitizeClassName(
  raw: string,
  classOf?: (name: string) => string,
): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2_048 || hasLoneSurrogate(raw)) {
    return "";
  }
  const tokens = raw.split(/\s+/).filter((c) => SAFE_CLASS_TOKEN_RE.test(c)).slice(0, 32);
  if (tokens.length === 0) return "";
  return classOf ? tokens.map(classOf).join(" ") : tokens.join(" ");
}

/**
 * Strictly injective per-mount element ID prefixing (zero hashing — prevents birthday/FNV
 * collisions between distinct author IDs). Rejects IDs whose prefixed form exceeds `maxScopedLen`.
 */
export function scopeElementId(
  prefix: string,
  rawId: string,
  maxScopedLen = MAX_SCOPED_ELEMENT_ID_CHARS,
): string | null {
  if (!isSafeElementId(rawId)) return null;
  if (!prefix) return rawId.length <= maxScopedLen ? rawId : null;
  const scoped = `${prefix}${rawId}`;
  return scoped.length <= maxScopedLen ? scoped : null;
}

export function scopeIdList(
  raw: string,
  prefix: string,
  maxScopedLen = MAX_SCOPED_ELEMENT_ID_CHARS,
): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1_024 || hasLoneSurrogate(raw)) {
    return "";
  }
  const ids = raw.split(/\s+/).filter((id) => isSafeElementId(id)).slice(0, 16);
  if (ids.length === 0) return "";
  const out: string[] = [];
  let len = 0;
  for (const id of ids) {
    const mapped = prefix ? scopeElementId(prefix, id, maxScopedLen) : id;
    if (!mapped) continue;
    const extra = (out.length > 0 ? 1 : 0) + mapped.length;
    if (len + extra > 1_024) break;
    out.push(mapped);
    len += extra;
  }
  return out.join(" ");
}

function hasDangerousScheme(raw: string): boolean {
  return DANGEROUS_ATTR_SCHEME_RE.test(raw.replace(/[\s\p{C}]/gu, ""));
}

const STRING_ONLY_SVG_PROPS: ReadonlySet<string> = new Set([
  "id",
  "className",
  "href",
  "clipPath",
  "fill",
  "stroke",
  "stopColor",
  "d",
  "points",
]);

function isSafeSvgPropValue(
  key: string,
  value: unknown,
  tag?: string,
  shapeBudget?: CssShapeBudget,
): boolean {
  if (key === "style") {
    const res = sanitizeStyleObject(value, shapeBudget ? { shapeBudget } : undefined);
    return res !== null && !res.truncated && res.dropped.length === 0;
  }
  if (STRING_ONLY_SVG_PROPS.has(key) && typeof value !== "string") return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  if (typeof value !== "string") return false;
  const maxLen = key === "d" || key === "points" ? MAX_SVG_PATH_D_CHARS : 8_192;
  if (value.length > maxLen || hasLoneSurrogate(value)) return false;

  if (key === "d" || key === "points") {
    return !/url\s*\(/i.test(value) && !hasDangerousScheme(value);
  }
  if (key === "href") {
    return Boolean(tag && SVG_FRAGMENT_REF_TAGS.has(tag)) && isSafeLocalHashRef(value.trim());
  }
  if (key === "clipPath") {
    if (value.length > MAX_SVG_PAINT_LENGTH) return false;
    const m = SAFE_LOCAL_URL_REF_RE.exec(value.trim());
    return Boolean(m && isSafeElementId(m[1]!));
  }
  if (key === "fill" || key === "stroke" || key === "stopColor") {
    return isSafeSvgPaintValue(value, true);
  }
  if (key === "id") {
    return isSafeElementId(value);
  }
  if (key === "className") {
    return value.length <= 2_048;
  }
  // Reject any `url(...)` or `javascript:` outside explicit local-fragment props.
  if (/url\s*\(/i.test(value) || hasDangerousScheme(value)) {
    return false;
  }
  return true;
}

export function isSafeHtmlPropValue(
  tag: string,
  key: string,
  value: unknown,
  options: { readonly allowExternalImageUrls?: boolean; readonly shapeBudget?: CssShapeBudget } = {},
): boolean {
  if (!isSafeHtmlAttrKey(key)) return false;
  if (key === "style") {
    const res = sanitizeStyleObject(value, options.shapeBudget ? { shapeBudget: options.shapeBudget } : undefined);
    return res !== null && !res.truncated && res.dropped.length === 0;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return false;
    if (!NUMERIC_HTML_ATTRS.has(key)) return false;
    if (key === "tabIndex") return value === 0 || value === -1;
    return true;
  }
  if (typeof value === "boolean") {
    return (
      key === "disabled" ||
      key === "readOnly" ||
      key === "required" ||
      key === "checked" ||
      key === "defaultChecked" ||
      key === "hidden" ||
      key === "multiple" ||
      key === "selected" ||
      key === "open" ||
      key === "reversed" ||
      key === "noValidate" ||
      key.startsWith("aria-")
    );
  }
  if (
    tag === "select" &&
    (key === "value" || key === "defaultValue") &&
    Array.isArray(value)
  ) {
    if (value.length > MAX_VNODE_ARRAY_PROP_LENGTH) return false;
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (
        typeof item !== "string" ||
        item.length > MAX_VNODE_STRING_PROP_LENGTH ||
        hasLoneSurrogate(item) ||
        hasDangerousScheme(item)
      ) {
        return false;
      }
    }
    return true;
  }
  if (typeof value !== "string") return false;
  if (hasLoneSurrogate(value)) return false;
  if (key === "src") {
    if (tag !== "img") return false;
    if (inlineImage(value) !== undefined) return true;
    return options.allowExternalImageUrls === true && isSafeHttpUrl(value);
  }
  if (value.length > MAX_VNODE_STRING_PROP_LENGTH || hasDangerousScheme(value)) return false;
  if (key === "href") {
    return tag === "a" && (isSafeHttpUrl(value) || isSafeLocalHashRef(value));
  }
  if (key === "cite") {
    return CITE_TAGS.has(tag) && isSafeHttpUrl(value);
  }
  if (key === "id") return isSafeElementId(value);
  if (key === "name") return NAME_SCOPED_HTML_TAGS.has(tag) && isSafeElementId(value);
  if (key === "className") return value.length <= 2_048;
  if (ID_LIST_HTML_ATTRS.has(key)) {
    return (
      value.length <= 1_024 &&
      value.split(/\s+/).filter(Boolean).every((id) => isSafeElementId(id))
    );
  }
  if (key === "type") {
    if (tag === "input") return ALLOWED_INPUT_TYPES.has(value.toLowerCase());
    if (tag === "button") return BUTTON_TYPES.has(value.toLowerCase());
    if (tag === "ol") return OL_TYPES.has(value);
    return false;
  }
  if (key === "loading") return tag === "img" && value === "lazy";
  if (key === "decoding") return tag === "img" && value === "async";
  if (key === "autoComplete") return value === "off";
  if (key === "dir") return DIR_VALUES.has(value.toLowerCase());
  if (key === "wrap") return tag === "textarea" && (value === "soft" || value === "hard");
  if (key === "scope") return tag === "th" && TH_SCOPES.has(value.toLowerCase());
  return true;
}

export interface PrepareHtmlPropsOptions {
  readonly scopePrefix: string;
  readonly keyframes?: readonly string[];
  readonly readOnly?: boolean;
  readonly linksBlocked?: boolean;
  /** Whether this element is nested inside an author `<form>` (orphan submit/reset downgrade to `button`). */
  readonly inForm?: boolean;
  /** Strip `id`, `name`, `for`/IDREF attrs, and `#` refs during unseeded SSR to prevent cross-card collisions. */
  readonly dropAuthorStyle?: boolean;
  readonly allowedImageOrigins?: readonly string[];
  /** Strip `id` when `analyzeSvgRefGraph` flagged a duplicate or forged ID on this element. */
  readonly dropId?: boolean;
  /** Inline `style` keys to strip when `analyzeSvgRefGraph` flagged unsafe SVG `url(#...)` refs. */
  readonly dropStyleKeys?: ReadonlySet<string>;
  readonly svgRefs?: SvgRefAnalysis;
  readonly node?: object;
  readonly shapeBudget?: CssShapeBudget;
}

export interface PreparedHtmlProps {
  readonly props: Record<string, unknown>;
  readonly dropElement: boolean;
  readonly blockedImage: boolean;
  readonly imageAlt: string;
  readonly isTextInput: boolean;
  readonly isVoid?: boolean;
  readonly isTextOnly?: boolean;
}

const TEXT_INPUT_TYPES_SET: ReadonlySet<string> = new Set([
  "",
  "text",
  "search",
  "email",
  "url",
  "tel",
  "number",
]);

const SAFE_ORIGIN_RE = /^(https?):\/\/([^/@?#\\\s]+)(?:[/?#]|$)/i;

function isAllowedExternalImage(src: string, allowedOrigins?: readonly string[]): boolean {
  if (!allowedOrigins || allowedOrigins.length === 0 || !isSafeHttpUrl(src)) return false;
  const m = SAFE_ORIGIN_RE.exec(src);
  if (!m) return false;
  const origin = `${m[1]!.toLowerCase()}://${m[2]!.toLowerCase()}`;
  return allowedOrigins.some((o) => o.toLowerCase() === origin);
}

/**
 * Shared single-source-of-truth HTML attribute & style preparer for DOM rendering
 * (`@sprout/react/static` defense-in-depth). Scopes classes, IDs, local `#id` refs, and
 * keyframes; blocks `type="password"` inputs; enforces `a[href]` and `img[src]` policies.
 */
export function prepareHtmlRenderProps(
  tag: string,
  rawProps: Record<string, unknown> | undefined,
  opts: PrepareHtmlPropsOptions,
): PreparedHtmlProps {
  const out: Record<string, unknown> = {};
  let blockedImage = false;
  let imageAlt = "";
  const prefix = opts.scopePrefix;
  const unseededSsr = opts.dropAuthorStyle === true;
  const classOf = (name: string) => `${prefix}c-${name}`;
  const idScope = (id: string) => scopeElementId(prefix, id);
  const dropId =
    unseededSsr || opts.dropId || Boolean(opts.node && opts.svgRefs?.duplicateIdNodes.has(opts.node));
  const dropStyleKeys = opts.dropStyleKeys ?? (opts.node ? opts.svgRefs?.unsafeStyleProps.get(opts.node) : undefined);

  if (rawProps && isPlainObject(rawProps)) {
    for (const [k, v] of Object.entries(rawProps)) {
      if (!isSafeHtmlAttrKey(k)) continue;
      if (k === "type" && tag === "input") {
        if (typeof v !== "string" || !ALLOWED_INPUT_TYPES.has(v.toLowerCase())) {
          return { props: {}, dropElement: true, blockedImage: false, imageAlt: "", isTextInput: false };
        }
        out.type = v.toLowerCase();
        continue;
      }
      if (k === "type" && tag === "button") {
        if (typeof v === "string" && BUTTON_TYPES.has(v.toLowerCase())) {
          out.type = v.toLowerCase();
        }
        continue;
      }
      if (k === "style") {
        const res = sanitizeStyleObject(v, {
          scopePrefix: prefix,
          idScope,
          keyframes: opts.keyframes,
          allowLocalHash: !unseededSsr,
          shapeBudget: opts.shapeBudget,
        });
        if (res && !res.truncated) {
          if (dropStyleKeys) {
            for (const dk of dropStyleKeys) {
              delete res.style[dk];
              const ck = canonicalizeInlineStyleKey(dk)?.outKey;
              if (ck) delete res.style[ck];
            }
          }
          if (Object.keys(res.style).length > 0) out.style = res.style;
        }
        continue;
      }
      if (k === "className") {
        if (typeof v === "string") {
          const scoped = sanitizeClassName(v, classOf);
          if (scoped) out.className = scoped;
        }
        continue;
      }
      if (k === "id") {
        if (!dropId && typeof v === "string") {
          const scoped = scopeElementId(prefix, v);
          if (scoped) out.id = scoped;
        }
        continue;
      }
      if (k === "name") {
        if (!unseededSsr && NAME_SCOPED_HTML_TAGS.has(tag) && typeof v === "string") {
          const scoped = scopeElementId(prefix, v);
          if (scoped) out.name = scoped;
        }
        continue;
      }
      if (ID_LIST_HTML_ATTRS.has(k)) {
        if (!unseededSsr && typeof v === "string") {
          const scoped = scopeIdList(v, prefix);
          if (scoped) out[k] = scoped;
        }
        continue;
      }
      if (k === "alt" && tag === "img" && typeof v === "string" && !hasLoneSurrogate(v)) {
        imageAlt = v.slice(0, MAX_VNODE_STRING_PROP_LENGTH);
        out.alt = imageAlt;
        continue;
      }
      if (k === "src" && tag === "img") {
        if (typeof v === "string") {
          if (inlineImage(v) !== undefined) {
            out.src = v;
          } else if (!opts.readOnly && isAllowedExternalImage(v, opts.allowedImageOrigins)) {
            out.src = v;
          } else {
            blockedImage = true;
          }
        } else {
          blockedImage = true;
        }
        continue;
      }
      if (k === "href" && tag === "a") {
        if (!opts.linksBlocked && typeof v === "string") {
          if (isSafeHttpUrl(v)) {
            out.href = v;
            out.target = "_blank";
            out.rel = "noopener noreferrer";
          } else if (!unseededSsr && SAFE_LOCAL_HASH_RE.test(v)) {
            const scoped = scopeElementId(prefix, v.slice(1));
            if (scoped) out.href = `#${scoped}`;
          }
        }
        continue;
      }
      if (isSafeHtmlPropValue(tag, k, v)) {
        out[k] = v;
      }
    }
  }

  if (tag === "button") {
    if (out.type === undefined) out.type = "button";
    else if (!opts.inForm && (out.type === "submit" || out.type === "reset")) out.type = "button";
  } else if (tag === "input" && !opts.inForm && (out.type === "submit" || out.type === "reset")) {
    out.type = "button";
  }
  if (tag === "input" || tag === "textarea" || tag === "form") {
    out.autoComplete = "off";
  }
  if (opts.readOnly && READONLY_HTML_FORM_TAGS.has(tag)) {
    out.disabled = true;
    out.tabIndex = -1;
  }
  const isTextInput =
    tag === "textarea" ||
    (tag === "input" && TEXT_INPUT_TYPES_SET.has(typeof out.type === "string" ? out.type : ""));
  return {
    props: out,
    dropElement: false,
    blockedImage,
    imageAlt,
    isTextInput,
    isVoid: VOID_HTML_TAGS.has(tag),
    isTextOnly: TEXT_ONLY_HTML_TAGS.has(tag),
  };
}

const SVG_CONTAINER_TAGS: ReadonlySet<string> = new Set(["clipPath"]);
const SVG_GRADIENT_TAGS: ReadonlySet<string> = new Set(["linearGradient", "radialGradient"]);
const SVG_PAINT_ATTR_NAMES: readonly string[] = ["fill", "stroke", "stopColor"];

export interface SvgRefAnalysis {
  readonly duplicateIds: ReadonlySet<string>;
  readonly duplicateIdNodes: WeakSet<object>;
  readonly unsafeUseNodes: WeakSet<object>;
  readonly unsafeProps: WeakMap<object, ReadonlySet<string>>;
  readonly unsafeStyleProps: WeakMap<object, ReadonlySet<string>>;
  readonly blockedStyleUrlIds: WeakMap<object, ReadonlySet<string>>;
  readonly issueCount: number;
  readonly hasDuplicateId: boolean;
  readonly hasUnsafeSvgRef: boolean;
}

const SVG_TEXT_TAGS: ReadonlySet<string> = new Set(["text", "tspan", "textPath"]);
const SVG_GLYPH_LIST_ATTRS: readonly string[] = ["x", "y", "dx", "dy", "rotate"];

function nodeGeometryCost(props: Record<string, unknown> | null): number {
  let cost = 1;
  if (!props) return cost;
  if (typeof props.d === "string") cost += Math.ceil(props.d.length / 32);
  if (typeof props.points === "string") cost += Math.ceil(props.points.length / 32);
  for (const attr of SVG_GLYPH_LIST_ATTRS) {
    const v = props[attr];
    if (typeof v === "string" && v.length > 32) {
      cost += Math.ceil(v.length / 4);
    }
  }
  return cost;
}

function isClipPathStyleKey(styleKey: string): boolean {
  const lower = styleKey.toLowerCase();
  return lower === "clippath" || lower === "clip-path" || lower === "-webkit-clip-path" || lower === "webkitclippath";
}

/**
 * Unified SVG reference graph & duplicate-ID analyzer across an entire card tree (HTML, SVG,
 * catalog components, slots, inline `style`, and `<style>` blocks).
 *
 * Enforces (after removing inherited container tags `pattern`/`mask`/`marker`):
 * 1. Unique element `id`s on the final prefixed DOM ID (zero hashing): keeps the FIRST owner
 *    in document order and strips duplicate `id`s from later owners (safe against decoy bombs
 *    while preserving legitimate repeated SVGO/Figma `<linearGradient id="paint0">` icons).
 * 2. `fill` / `stroke` / `stopColor` `url(#...)` may ONLY point to safe acyclic SVG gradients.
 * 3. `clipPath` / inline `style.clipPath` `url(#...)` may ONLY point to a leaf `<clipPath>`
 *    (no `<use>`, no nested `<clipPath>` or clip-path refs inside it).
 * 4. `<use href="#...">` targets may NOT contain `<use>`; they MAY reference safe gradients
 *    and safe leaf `<clipPath>` (or embed a leaf `<clipPath>`), with full geometry cost charged.
 * 5. `<style>` `url(#...)` may ONLY target safe acyclic SVG gradients.
 * 6. Combined expanded geometry/node cost across ALL `<use>` and `clipPath` references is capped
 *    at `maxUseExpanded` (default `MAX_SVG_USE_EXPANDED = 4,000`).
 */
export function analyzeSvgRefGraph(
  roots: unknown,
  scopePrefix = "",
  maxUseExpanded = MAX_SVG_USE_EXPANDED,
  maxScopedIdLen = MAX_SCOPED_ELEMENT_ID_CHARS,
): SvgRefAnalysis {
  const duplicateIds = new Set<string>();
  const duplicateIdNodes = new WeakSet<object>();
  const unsafeUseNodes = new WeakSet<object>();
  const unsafeProps = new WeakMap<object, Set<string>>();
  const unsafeStyleProps = new WeakMap<object, Set<string>>();
  const blockedStyleUrlIds = new WeakMap<object, Set<string>>();

  let issueCount = 0;
  let hasDuplicateId = false;
  let hasUnsafeSvgRef = false;

  interface IndexedNode {
    readonly el: Record<string, unknown>;
    readonly tag: string;
    readonly inSvg: boolean;
    readonly inClipPath: boolean;
    readonly parentEl: Record<string, unknown> | null;
    readonly props: Record<string, unknown> | null;
  }

  const entries: IndexedNode[] = [];
  const entryByEl = new WeakMap<object, IndexedNode>();
  const styleEntries: Array<{ readonly el: Record<string, unknown>; readonly css: string }> = [];
  const byId = new Map<string, IndexedNode>();
  const seenScopedIds = new Set<string>();
  const gradientHref = new Map<string, string>();

  let visited = 0;
  const indexTree = (
    node: unknown,
    depth: number,
    inSvg: boolean,
    inClipPath: boolean,
    parentEl: Record<string, unknown> | null,
  ): void => {
    if (depth > MAX_VNODE_DEPTH || ++visited > MAX_VNODE_COUNT * 2) {
      // P0-1: Fail closed on tree/visited overflow so blinder nodes can never silence SVG ref checks.
      hasUnsafeSvgRef = true;
      issueCount++;
      return;
    }
    if (!isPlainObject(node)) return;
    if (hasAnyOwnAccessor(node) !== null) return;
    const tag = typeof node.tag === "string" ? node.tag : "";
    const nowSvg = inSvg || tag === "svg";
    const nowClipPath = inClipPath || (nowSvg && SVG_CONTAINER_TAGS.has(tag));
    const props = isPlainObject(node.props) && hasAnyOwnAccessor(node.props) === null ? node.props : null;

    const entry: IndexedNode = { el: node, tag, inSvg: nowSvg, inClipPath: nowClipPath, parentEl, props };
    entries.push(entry);
    entryByEl.set(node, entry);

    if (props && typeof props.id === "string") {
      const rawId = props.id;
      const scoped = scopeElementId(scopePrefix, rawId, maxScopedIdLen);
      if (!scoped) {
        duplicateIdNodes.add(node);
        issueCount++;
        hasUnsafeSvgRef = true;
      } else if (byId.has(rawId) || seenScopedIds.has(scoped)) {
        // Keep FIRST occurrence in document order; strip duplicate `id` from later elements.
        duplicateIds.add(rawId);
        duplicateIdNodes.add(node);
        hasDuplicateId = true;
        issueCount++;
      } else {
        byId.set(rawId, entry);
        seenScopedIds.add(scoped);
        if (nowSvg && SVG_GRADIENT_TAGS.has(tag) && typeof props.href === "string") {
          const m = SAFE_LOCAL_HASH_RE.exec(props.href.trim());
          if (m && isSafeElementId(m[1]!)) {
            gradientHref.set(rawId, m[1]!);
          }
        }
      }
    }

    if (!nowSvg && tag === "style" && Array.isArray(node.children)) {
      let css = "";
      const lim = Math.min(node.children.length, MAX_VNODE_COUNT);
      for (let i = 0; i < lim; i++) {
        if (hasArrayIndexAccessor(node.children, i)) continue;
        const c = node.children[i];
        if (typeof c === "string") {
          css += c;
          if (css.length > MAX_STYLE_TEXT) break;
        }
      }
      if (css.length > 0 && css.length <= MAX_STYLE_TEXT) {
        styleEntries.push({ el: node, css });
      }
    }

    if (Array.isArray(node.children) && !( !nowSvg && TEXT_ONLY_HTML_TAGS.has(tag) )) {
      if (node.children.length > MAX_VNODE_COUNT) {
        hasUnsafeSvgRef = true;
        issueCount++;
      }
      const lim = Math.min(node.children.length, MAX_VNODE_COUNT);
      for (let i = 0; i < lim; i++) {
        if (visited > MAX_VNODE_COUNT * 2) {
          hasUnsafeSvgRef = true;
          issueCount++;
          break;
        }
        if (!hasArrayIndexAccessor(node.children, i)) {
          indexTree(node.children[i], depth + 1, nowSvg, nowClipPath, node);
        }
      }
    }
    if (!nowSvg && isPlainObject(node.slots) && hasAnyOwnAccessor(node.slots) === null) {
      const allSlotValues = Object.values(node.slots);
      if (allSlotValues.length > MAX_VNODE_KEYS_PER_MAP) {
        hasUnsafeSvgRef = true;
        issueCount++;
      }
      const slotLists = allSlotValues.slice(0, MAX_VNODE_KEYS_PER_MAP);
      for (const list of slotLists) {
        if (visited > MAX_VNODE_COUNT * 2) {
          hasUnsafeSvgRef = true;
          issueCount++;
          break;
        }
        if (Array.isArray(list)) {
          if (list.length > MAX_VNODE_COUNT) {
            hasUnsafeSvgRef = true;
            issueCount++;
          }
          const lim = Math.min(list.length, MAX_VNODE_COUNT);
          for (let i = 0; i < lim; i++) {
            if (visited > MAX_VNODE_COUNT * 2) {
              hasUnsafeSvgRef = true;
              issueCount++;
              break;
            }
            if (!hasArrayIndexAccessor(list, i)) {
              indexTree(list[i], depth + 1, false, false, node);
            }
          }
        }
      }
    }
  };

  if (Array.isArray(roots)) {
    if (roots.length > MAX_VNODE_COUNT) {
      hasUnsafeSvgRef = true;
      issueCount++;
    }
    const lim = Math.min(roots.length, MAX_VNODE_COUNT);
    for (let i = 0; i < lim; i++) {
      if (!hasArrayIndexAccessor(roots, i)) indexTree(roots[i], 0, false, false, null);
    }
  } else {
    indexTree(roots, 0, false, false, null);
  }

  const markProp = (el: object, key: string) => {
    let set = unsafeProps.get(el);
    if (!set) {
      set = new Set();
      unsafeProps.set(el, set);
    }
    if (!set.has(key)) {
      set.add(key);
      issueCount++;
      hasUnsafeSvgRef = true;
    }
  };
  const markStyleProp = (el: object, key: string) => {
    let set = unsafeStyleProps.get(el);
    if (!set) {
      set = new Set();
      unsafeStyleProps.set(el, set);
    }
    if (!set.has(key)) {
      set.add(key);
      issueCount++;
      hasUnsafeSvgRef = true;
    }
  };
  const markStyleUrlId = (el: object, id: string) => {
    let set = blockedStyleUrlIds.get(el);
    if (!set) {
      set = new Set();
      blockedStyleUrlIds.set(el, set);
    }
    if (!set.has(id)) {
      set.add(id);
      issueCount++;
      hasUnsafeSvgRef = true;
    }
  };

  const isAncestor = (maybeAnc: Record<string, unknown>, node: Record<string, unknown>): boolean => {
    let cur: Record<string, unknown> | null = node;
    for (let step = 0; cur && step <= MAX_VNODE_DEPTH; step++) {
      if (cur === maybeAnc) return true;
      cur = entryByEl.get(cur)?.parentEl ?? null;
    }
    return false;
  };

  const gradientSafeCache = new Map<string, boolean>();
  const isGradientChainSafe = (startId: string): boolean => {
    const cached = gradientSafeCache.get(startId);
    if (cached !== undefined) return cached;
    const seen = new Set<string>();
    let cur: string | undefined = startId;
    let ok = true;
    for (let hops = 0; cur !== undefined; hops++) {
      if (hops > 8 || seen.has(cur)) {
        ok = false;
        break;
      }
      seen.add(cur);
      const t = byId.get(cur);
      if (!t || !t.inSvg || !SVG_GRADIENT_TAGS.has(t.tag)) {
        ok = false;
        break;
      }
      cur = gradientHref.get(cur);
    }
    gradientSafeCache.set(startId, ok);
    return ok;
  };

  /** Inspects a `<clipPath>` subtree to verify it is a pure leaf clipPath (no `<use>`, no `<text>`, no clipPath refs). */
  const inspectLeafClipSubtree = (
    node: Record<string, unknown>,
    depth: number,
    isRootClip: boolean,
  ): { readonly safe: boolean; readonly cost: number } => {
    if (depth > MAX_VNODE_DEPTH) return { safe: false, cost: maxUseExpanded + 1 };
    const tag = typeof node.tag === "string" ? node.tag : "";
    if (tag === "use" || SVG_TEXT_TAGS.has(tag) || (!isRootClip && SVG_CONTAINER_TAGS.has(tag))) {
      return { safe: false, cost: 1 };
    }
    const props = isPlainObject(node.props) && hasAnyOwnAccessor(node.props) === null ? node.props : null;
    if (props) {
      if (typeof props.href === "string") {
        const m = SAFE_LOCAL_HASH_RE.exec(props.href.trim());
        if (!SVG_GRADIENT_TAGS.has(tag) || !m || !isSafeElementId(m[1]!) || !isGradientChainSafe(m[1]!)) {
          return { safe: false, cost: 1 };
        }
      }
      if (typeof props.clipPath === "string") return { safe: false, cost: 1 };
      for (const attr of SVG_PAINT_ATTR_NAMES) {
        const raw = props[attr];
        if (typeof raw !== "string") continue;
        const m = SAFE_LOCAL_URL_REF_RE.exec(raw.trim());
        if (m && (!isSafeElementId(m[1]!) || !isGradientChainSafe(m[1]!))) {
          return { safe: false, cost: 1 };
        }
      }
      if (isPlainObject(props.style) && hasAnyOwnAccessor(props.style) === null) {
        for (const sv of Object.values(props.style)) {
          if (typeof sv !== "string") continue;
          for (const refId of extractLocalCssUrlIds(sv)) {
            if (!isGradientChainSafe(refId)) return { safe: false, cost: 1 };
          }
        }
      }
    }
    let cost = nodeGeometryCost(props);
    if (cost > maxUseExpanded) return { safe: false, cost };
    if (Array.isArray(node.children)) {
      const lim = Math.min(node.children.length, MAX_VNODE_COUNT);
      for (let i = 0; i < lim; i++) {
        if (hasArrayIndexAccessor(node.children, i)) continue;
        const c = node.children[i];
        if (typeof c === "string") {
          cost += Math.ceil(c.length / 2);
          if (cost > maxUseExpanded) return { safe: false, cost };
          continue;
        }
        if (!isPlainObject(c)) continue;
        const sub = inspectLeafClipSubtree(c, depth + 1, false);
        if (!sub.safe) return { safe: false, cost };
        cost += sub.cost;
        if (cost > maxUseExpanded) return { safe: false, cost };
      }
    }
    return { safe: true, cost };
  };

  const clipPathCache = new Map<string, { readonly safe: boolean; readonly cost: number }>();
  const inspectClipPathById = (clipId: string): { readonly safe: boolean; readonly cost: number } => {
    const cached = clipPathCache.get(clipId);
    if (cached) return cached;
    const t = byId.get(clipId);
    const res =
      !t || !t.inSvg || t.tag !== "clipPath"
        ? { safe: false, cost: 1 }
        : inspectLeafClipSubtree(t.el, 0, true);
    clipPathCache.set(clipId, res);
    return res;
  };

  const useTargetCache = new Map<string, { readonly safe: boolean; readonly cost: number }>();
  const inspectUseTarget = (
    node: Record<string, unknown>,
    depth: number,
  ): { readonly safe: boolean; readonly cost: number } => {
    if (depth > MAX_VNODE_DEPTH) return { safe: false, cost: maxUseExpanded + 1 };
    const tag = typeof node.tag === "string" ? node.tag : "";
    if (tag === "use") return { safe: false, cost: 1 };
    // Inline `<clipPath>` inside a `<use>` target (common in SVGO/Figma exports) is allowed if leaf-only.
    if (tag === "clipPath") return inspectLeafClipSubtree(node, depth, true);

    const props = isPlainObject(node.props) && hasAnyOwnAccessor(node.props) === null ? node.props : null;
    let cost = nodeGeometryCost(props);
    if (cost > maxUseExpanded) return { safe: false, cost };

    if (props) {
      if (typeof props.href === "string") {
        const m = SAFE_LOCAL_HASH_RE.exec(props.href.trim());
        if (!SVG_GRADIENT_TAGS.has(tag) || !m || !isSafeElementId(m[1]!) || !isGradientChainSafe(m[1]!)) {
          return { safe: false, cost: 1 };
        }
      }
      if (typeof props.clipPath === "string") {
        const m = SAFE_LOCAL_URL_REF_RE.exec(props.clipPath.trim());
        if (!m || !isSafeElementId(m[1]!)) return { safe: false, cost: 1 };
        const cpTarget = byId.get(m[1]!);
        const cpInfo = inspectClipPathById(m[1]!);
        if (!cpTarget || !cpInfo.safe || isAncestor(cpTarget.el, node)) {
          return { safe: false, cost: 1 };
        }
        cost += cpInfo.cost;
        if (cost > maxUseExpanded) return { safe: false, cost };
      }
      for (const attr of SVG_PAINT_ATTR_NAMES) {
        const raw = props[attr];
        if (typeof raw !== "string") continue;
        const m = SAFE_LOCAL_URL_REF_RE.exec(raw.trim());
        if (m && (!isSafeElementId(m[1]!) || !isGradientChainSafe(m[1]!))) {
          return { safe: false, cost: 1 };
        }
      }
      if (isPlainObject(props.style) && hasAnyOwnAccessor(props.style) === null) {
        for (const [sk, sv] of Object.entries(props.style)) {
          if (typeof sv !== "string") continue;
          const isClip = isClipPathStyleKey(sk);
          for (const refId of extractLocalCssUrlIds(sv)) {
            if (isClip) {
              const cpTarget = byId.get(refId);
              const cpInfo = inspectClipPathById(refId);
              if (!cpTarget || !cpInfo.safe || isAncestor(cpTarget.el, node)) {
                return { safe: false, cost: 1 };
              }
              cost += cpInfo.cost;
              if (cost > maxUseExpanded) return { safe: false, cost };
            } else if (!isGradientChainSafe(refId)) {
              return { safe: false, cost: 1 };
            }
          }
        }
      }
    }
    if (Array.isArray(node.children)) {
      const lim = Math.min(node.children.length, MAX_VNODE_COUNT);
      for (let i = 0; i < lim; i++) {
        if (hasArrayIndexAccessor(node.children, i)) continue;
        const c = node.children[i];
        if (typeof c === "string") {
          cost += Math.ceil(c.length / 2);
          if (cost > maxUseExpanded) return { safe: false, cost };
          continue;
        }
        if (!isPlainObject(c)) continue;
        const sub = inspectUseTarget(c, depth + 1);
        if (!sub.safe) return { safe: false, cost };
        cost += sub.cost;
        if (cost > maxUseExpanded) return { safe: false, cost };
      }
    }
    return { safe: true, cost };
  };

  // Pass 2: validate `<use>`, SVG fragment refs, `clipPath`, paint attrs, geometry total cap, inline `style`, and `<style>`.
  let totalExpandedCost = 0;
  let totalGeometryChars = 0;
  for (const entry of entries) {
    const { el, tag, inSvg, inClipPath, props } = entry;
    if (inSvg && props) {
      if (typeof props.d === "string") {
        totalGeometryChars += props.d.length;
        if (totalGeometryChars > MAX_SVG_TOTAL_GEOMETRY_CHARS) markProp(el, "d");
      }
      if (typeof props.points === "string") {
        totalGeometryChars += props.points.length;
        if (totalGeometryChars > MAX_SVG_TOTAL_GEOMETRY_CHARS) markProp(el, "points");
      }
    }

    if (inSvg && tag === "use") {
      if (inClipPath) {
        unsafeUseNodes.add(el);
        issueCount++;
        hasUnsafeSvgRef = true;
        continue;
      } else {
        const rawHref = props && typeof props.href === "string" ? props.href.trim() : "";
        const m = SAFE_LOCAL_HASH_RE.exec(rawHref);
        const targetId = m && isSafeElementId(m[1]!) ? m[1]! : null;
        const target = targetId ? byId.get(targetId) : undefined;
        if (!targetId || !target || !target.inSvg || isAncestor(target.el, el)) {
          unsafeUseNodes.add(el);
          issueCount++;
          hasUnsafeSvgRef = true;
          continue;
        } else {
          let info = useTargetCache.get(targetId);
          if (!info) {
            info = inspectUseTarget(target.el, 0);
            useTargetCache.set(targetId, info);
          }
          if (!info.safe || totalExpandedCost + info.cost > maxUseExpanded) {
            unsafeUseNodes.add(el);
            issueCount++;
            hasUnsafeSvgRef = true;
            continue;
          } else {
            totalExpandedCost += info.cost;
          }
        }
      }
      // Fall through so safe `<use>` elements still have their own `clipPath`, paint attrs, and `style` checked.
    }

    if (!props) continue;

    if (inSvg) {
      // Non-`<use>` fragment `href` (`textPath`, `linearGradient`, `radialGradient`)
      if (tag !== "use" && typeof props.href === "string" && SVG_FRAGMENT_REF_TAGS.has(tag)) {
        const m = SAFE_LOCAL_HASH_RE.exec(props.href.trim());
        const targetId = m && isSafeElementId(m[1]!) ? m[1]! : null;
        const target = targetId ? byId.get(targetId) : undefined;
        if (!targetId || !target || !target.inSvg) {
          markProp(el, "href");
        } else if (SVG_GRADIENT_TAGS.has(tag)) {
          if (!isGradientChainSafe(targetId)) markProp(el, "href");
        } else if (tag === "textPath") {
          // P1-11: Charge target path geometry + glyph count against expanded SVG ref budget.
          const textLen = Array.isArray(el.children)
            ? el.children.reduce((acc: number, c: unknown) => acc + (typeof c === "string" ? c.length : 0), 0)
            : 0;
          const tpCost = nodeGeometryCost(target.props) + Math.ceil(textLen / 2);
          if (inClipPath || target.tag !== "path" || totalExpandedCost + tpCost > maxUseExpanded) {
            markProp(el, "href");
          } else {
            totalExpandedCost += tpCost;
          }
        } else {
          markProp(el, "href");
        }
      }

      // `clipPath="url(#...)"` — must target a safe leaf `<clipPath>` within card ref budget
      if (typeof props.clipPath === "string") {
        const m = SAFE_LOCAL_URL_REF_RE.exec(props.clipPath.trim());
        const targetId = m && isSafeElementId(m[1]!) ? m[1]! : null;
        const target = targetId ? byId.get(targetId) : undefined;
        const cpInfo = targetId ? inspectClipPathById(targetId) : null;
        if (
          inClipPath ||
          !targetId ||
          !target ||
          !cpInfo?.safe ||
          isAncestor(target.el, el) ||
          totalExpandedCost + cpInfo.cost > maxUseExpanded
        ) {
          markProp(el, "clipPath");
        } else {
          totalExpandedCost += cpInfo.cost;
        }
      }

      // `fill` / `stroke` / `stopColor` `url(#...)` — strictly acyclic SVG gradients only
      for (const attr of SVG_PAINT_ATTR_NAMES) {
        const raw = props[attr];
        if (typeof raw !== "string") continue;
        const m = SAFE_LOCAL_URL_REF_RE.exec(raw.trim());
        if (!m) continue;
        if (!isSafeElementId(m[1]!) || !isGradientChainSafe(m[1]!)) {
          markProp(el, attr);
        }
      }
    }

    // Inline `style={{ ... }}` `url(#...)` checks (applies to HTML, SVG, AND catalog elements!)
    if (isPlainObject(props.style) && hasAnyOwnAccessor(props.style) === null) {
      for (const [sk, sv] of Object.entries(props.style)) {
        if (typeof sv !== "string") continue;
        const ids = extractLocalCssUrlIds(sv);
        if (ids.length === 0) continue;
        const canonKey = canonicalizeInlineStyleKey(sk)?.outKey ?? sk;
        const isClip = isClipPathStyleKey(sk) || isClipPathStyleKey(canonKey);
        for (const targetId of ids) {
          if (isClip) {
            const target = byId.get(targetId);
            const cpInfo = inspectClipPathById(targetId);
            if (
              inClipPath ||
              !target ||
              !cpInfo.safe ||
              isAncestor(target.el, el) ||
              totalExpandedCost + cpInfo.cost > maxUseExpanded
            ) {
              markStyleProp(el, canonKey);
              break;
            }
            totalExpandedCost += cpInfo.cost;
          } else if (!isGradientChainSafe(targetId)) {
            markStyleProp(el, canonKey);
            break;
          }
        }
      }
    }
  }

  // Pass 3: `<style>` `url(#...)` rules — strictly acyclic SVG gradients only.
  for (const st of styleEntries) {
    for (const targetId of extractLocalCssUrlIds(st.css)) {
      if (!isGradientChainSafe(targetId)) {
        markStyleUrlId(st.el, targetId);
      }
    }
  }

  return {
    duplicateIds,
    duplicateIdNodes,
    unsafeUseNodes,
    unsafeProps,
    unsafeStyleProps,
    blockedStyleUrlIds,
    issueCount,
    hasDuplicateId,
    hasUnsafeSvgRef,
  };
}

/**
 * Compatibility wrapper returning unsafe `<use>` elements and total SVG reference issues from
 * `analyzeSvgRefGraph`.
 */
export function findUnsafeSvgUseNodes(
  roots: unknown,
  maxExpanded = MAX_SVG_USE_EXPANDED,
): { readonly unsafe: WeakSet<object>; readonly count: number } {
  const analysis = analyzeSvgRefGraph(roots, "", maxExpanded);
  return { unsafe: analysis.unsafeUseNodes, count: analysis.issueCount };
}

/** Pre-scans a cloned VNode tree to collect all valid `@keyframes` names from `<style>` elements. */
export function collectVNodeStyleKeyframes(nodes: readonly VNode[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (n: VNode, depth: number) => {
    if (depth > MAX_VNODE_DEPTH || typeof n === "string") return;
    if (n.tag === "style" && Array.isArray(n.children)) {
      const css = n.children.filter((c): c is string => typeof c === "string").join("");
      for (const kf of extractStyleKeyframes(css)) {
        if (!seen.has(kf)) {
          seen.add(kf);
          out.push(kf);
        }
      }
      return;
    }
    if (Array.isArray(n.children)) {
      for (const c of n.children) walk(c, depth + 1);
    }
    if (n.slots) {
      for (const list of Object.values(n.slots)) {
        for (const c of list) walk(c, depth + 1);
      }
    }
  };
  for (const n of nodes) walk(n, 0);
  return out;
}

export const MAX_FRAME_PROP_CHARS = 262_144;

/** Copies validated props into a fresh React prop map (`{ key: id, ... }`) under one frame char budget. */
export function capVNodeProps(
  src: Record<string, unknown>,
  id: string,
  budget: { pc: number },
): Record<string, unknown> {
  const out: Record<string, unknown> = { key: id };
  for (const [k, v] of Object.entries(src)) {
    if (FORBIDDEN_IDENTIFIER_NAMES.has(k)) continue;
    const chars = measureVNodePropChars(v);
    if (budget.pc + chars > MAX_FRAME_PROP_CHARS) continue;
    budget.pc += chars;
    setOwnProp(out, k, v);
  }
  return out;
}

export function measureVNodePropChars(v: unknown): number {
  if (typeof v === "string") return v.length;
  if (Array.isArray(v)) {
    let total = 0;
    for (let i = 0; i < v.length; i++) {
      if (typeof v[i] === "string") total += (v[i] as string).length;
    }
    return total;
  }
  if (isPlainObject(v)) {
    let total = 0;
    for (const sv of Object.values(v)) {
      if (typeof sv === "string") total += sv.length;
    }
    return total;
  }
  return 0;
}

export function isVNodeParentAllowed(
  policy: VNodeComponentPolicy,
  parentTag: string | null,
  ancestors: readonly string[],
): boolean {
  if (Array.isArray(policy.$parent) && (!parentTag || !policy.$parent.includes(parentTag))) {
    return false;
  }
  if (Array.isArray(policy.$ancestor) && !policy.$ancestor.some((req) => ancestors.includes(req))) {
    return false;
  }
  return true;
}

/**
 * Concatenates `<style>` string children, sanitizes & scopes them into `.${scopePrefix}root`,
 * and wraps the result in `@layer sprout-guest { ... }` (or `""` when empty).
 */
export function scopeStyleChildren(
  rawKids: readonly VNode[] | undefined,
  scopePrefix: string,
  urlIdFilterOrBlocked?: ((rawId: string) => boolean) | ReadonlySet<string>,
  shapeBudget?: CssShapeBudget,
  extraKeyframes?: readonly string[],
): string {
  if (!rawKids) return "";
  let rawCss = "";
  for (let i = 0; i < rawKids.length; i++) {
    const c = rawKids[i];
    if (typeof c === "string") {
      rawCss += c;
      if (rawCss.length > MAX_STYLE_TEXT) break;
    }
  }
  const classOf = (c: string) => `${scopePrefix}c-${c}`;
  const idScope = (id: string) => scopeElementId(scopePrefix, id);
  const urlIdFilter =
    typeof urlIdFilterOrBlocked === "function"
      ? urlIdFilterOrBlocked
      : urlIdFilterOrBlocked
        ? (id: string) => !urlIdFilterOrBlocked.has(id)
        : undefined;
  const scoped = scopeCss(
    rawCss,
    `${scopePrefix}root`,
    scopePrefix,
    classOf,
    idScope,
    urlIdFilter,
    shapeBudget,
    extraKeyframes,
  );
  if (!scoped.css.trim()) return "";
  return `@layer sprout-host,sprout-guest;\n@layer sprout-guest{\n${scoped.css}\n}`;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export interface InspectedStaticFrameInput {
  readonly rootNodes: readonly VNode[];
  readonly catalogVersion: string | undefined;
  readonly malformedCatalogVersion: boolean;
  readonly lockedStates: ReadonlySet<string>;
  /** True when an explicit `scopeSeed` / `messageId` / `sourceHash` seed is present (required for SSR `<style>`). */
  readonly hasScopeSeed: boolean;
  /** Deterministic SSR-hydration-safe prefix derived strictly from explicit seed + `useId()` (never tree content). */
  readonly baseScopePrefix: string;
  /** True when the rendered VNode tree contains at least one PascalCase component missing from the active catalog. */
  readonly hasUnsupportedComponent: boolean;
}

/**
 * Defensively inspects untrusted `frame`/`snapshot` props using own data descriptors only
 * (zero getter invocations) and derives a deterministic SSR-hydration-safe `baseScopePrefix`
 * strictly from explicit `scopeSeed` / `messageId` / `sourceHash` + React `useId()`.
 */
export function inspectStaticFrameInput(
  frame: unknown,
  snapshot: unknown,
  rawReactId: string,
  scopeSeed?: string,
  catalog?: {
    readonly policy?: VNodeCatalogPolicy;
    readonly components?: Readonly<Record<string, unknown>>;
  },
): InspectedStaticFrameInput {
  const readOwn = (obj: object | null, key: PropertyKey): unknown => {
    if (!obj) return undefined;
    try {
      const d = Object.getOwnPropertyDescriptor(obj, key);
      return d && "value" in d ? d.value : undefined;
    } catch {
      return undefined;
    }
  };
  const readStr = (obj: Record<string, unknown> | null, key: string): string => {
    const v = readOwn(obj, key);
    return typeof v === "string" ? v : "";
  };
  const safeFrame = isPlainObject(frame) ? frame : null;
  const safeSnapshot = isPlainObject(snapshot) ? snapshot : null;
  const rawCv = readOwn(safeFrame, "catalogVersion") ?? readOwn(safeSnapshot, "catalogVersion");
  const malformedCatalogVersion = rawCv !== undefined && typeof rawCv !== "string";
  const catalogVersion = typeof rawCv === "string" ? rawCv : undefined;

  const frameRoot = readOwn(safeFrame, "root");
  const snapshotRoot = readOwn(safeSnapshot, "root");
  let rootNodes: readonly VNode[] = [];
  try {
    if (safeFrame) {
      if (Array.isArray(frameRoot)) rootNodes = frameRoot as readonly VNode[];
    } else if (safeSnapshot && (typeof snapshotRoot === "string" || isPlainObject(snapshotRoot))) {
      rootNodes = [snapshotRoot as VNode];
    }
  } catch {
    rootNodes = [];
  }

  let lockedSet: Set<string> | null = null;
  const rawLocked = readOwn(safeFrame, "lockedStates");
  try {
    if (Array.isArray(rawLocked)) {
      for (let i = 0, lim = Math.min(rawLocked.length, 256); i < lim; i++) {
        const v = readOwn(rawLocked, i);
        if (typeof v === "string") (lockedSet ??= new Set()).add(v);
      }
    }
  } catch {
    // Ignore hostile proxy traps on untrusted array length/indices.
  }

  const cleanId = rawReactId.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "") || "0";
  const shortId = cleanId.length > 12 ? computeSourceHash(cleanId).slice(0, 8) : cleanId;
  const seed =
    scopeSeed ||
    readStr(safeFrame, "messageId") ||
    readStr(safeSnapshot, "messageId") ||
    readStr(safeFrame, "sourceHash") ||
    readStr(safeSnapshot, "sourceHash");
  const hasScopeSeed = seed.length > 0;
  const baseScopePrefix = hasScopeSeed
    ? `sp_${computeSourceHash(seed).slice(0, 12)}_${shortId}_`
    : `sp_u_${shortId}_`;

  let hasUnsupportedComponent = false;
  const pol = catalog?.policy;
  const cmp = catalog?.components;
  if (pol && rootNodes.length > 0) {
    let seen = 0;
    const scanList = (
      list: unknown,
      depth: number,
      inSvg: boolean,
      parentTag: string | null,
      ancestors: readonly string[],
      allowedChildren: readonly string[] | null,
    ): void => {
      if (hasUnsupportedComponent || depth > MAX_VNODE_DEPTH || seen >= MAX_VNODE_COUNT) return;
      let len = 0;
      try {
        if (!Array.isArray(list)) return;
        len = Math.min(list.length, MAX_VNODE_COUNT);
      } catch {
        return;
      }
      for (let i = 0; i < len && !hasUnsupportedComponent && seen < MAX_VNODE_COUNT; i++) {
        const node = readOwn(list, i);
        seen++;
        if (!isPlainObject(node)) continue;
        const rawTag = readOwn(node, "tag");
        if (typeof rawTag !== "string") continue;
        if (allowedChildren !== null && !allowedChildren.includes(rawTag)) continue;
        if (CONTROLLED_SVG_TAGS.has(rawTag)) {
          if (rawTag !== "svg" && !inSvg) continue;
          scanList(readOwn(node, "children"), depth + 1, true, null, ancestors, null);
          continue;
        }
        if (inSvg) continue;
        if (ALLOWED_HTML_TAGS.has(rawTag)) {
          if (rawTag === "style" || VOID_HTML_TAGS.has(rawTag) || TEXT_ONLY_HTML_TAGS.has(rawTag)) continue;
          if (rawTag === "form" && ancestors.includes("form")) continue;
          scanList(readOwn(node, "children"), depth + 1, false, rawTag, [...ancestors, rawTag], null);
          continue;
        }
        const schemaMap = Object.hasOwn(pol, rawTag) && isPlainObject(pol[rawTag]) ? pol[rawTag]! : null;
        const hasComp = !cmp || Object.hasOwn(cmp, rawTag);
        if (!schemaMap || !hasComp) {
          if (PASCAL_TAG_RE.test(rawTag)) hasUnsupportedComponent = true;
          continue;
        }
        if (!isVNodeParentAllowed(schemaMap, parentTag, ancestors)) continue;
        const nextAnc = [...ancestors, rawTag];
        const nextAllowed = Array.isArray(schemaMap.$children) ? schemaMap.$children : null;
        scanList(readOwn(node, "children"), depth + 1, false, rawTag, nextAnc, nextAllowed);
        const rawSlots = readOwn(node, "slots");
        if (isPlainObject(rawSlots)) {
          const allowedSlots = Array.isArray(schemaMap.$slots) ? schemaMap.$slots : null;
          const slotKeys = Object.keys(rawSlots).slice(0, MAX_VNODE_KEYS_PER_MAP);
          for (const slotKey of slotKeys) {
            if (hasUnsupportedComponent || seen >= MAX_VNODE_COUNT) break;
            if (allowedSlots !== null && !allowedSlots.includes(slotKey)) continue;
            scanList(readOwn(rawSlots, slotKey), depth + 1, false, rawTag, nextAnc, null);
          }
        }
      }
    };
    scanList(rootNodes, 0, false, null, [], null);
  }

  return {
    rootNodes,
    catalogVersion,
    malformedCatalogVersion,
    lockedStates: lockedSet ?? EMPTY_STRING_SET,
    hasScopeSeed,
    baseScopePrefix,
    hasUnsupportedComponent,
  };
}

const SVG_URL_PROPS_SET: ReadonlySet<string> = new Set([
  "fill",
  "stroke",
  "stopColor",
  "clipPath",
]);

export interface PrepareSvgPropsOptions {
  readonly scopePrefix: string;
  readonly keyframes?: readonly string[];
  readonly prevalidated?: boolean;
  readonly dropAuthorStyle?: boolean;
  readonly policy: VNodeCatalogPolicy;
  readonly id: string;
  readonly dropId?: boolean;
  readonly dropPropKeys?: ReadonlySet<string>;
  readonly dropStyleKeys?: ReadonlySet<string>;
  readonly svgRefs?: SvgRefAnalysis;
  readonly node?: object;
  readonly shapeBudget?: CssShapeBudget;
}

/**
 * Shared single-source-of-truth SVG prop preparer for DOM rendering (`@sprout/react/static`).
 */
export function prepareSvgRenderProps(
  tag: string,
  rawProps: Record<string, unknown> | undefined,
  opts: PrepareSvgPropsOptions,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!rawProps || !isPlainObject(rawProps)) return out;
  const prefix = opts.scopePrefix;
  const unseededSsr = opts.dropAuthorStyle === true;
  const classOf = (c: string) => `${prefix}c-${c}`;
  const idScope = (id: string) => scopeElementId(prefix, id);
  const dropId =
    unseededSsr || opts.dropId || Boolean(opts.node && opts.svgRefs?.duplicateIdNodes.has(opts.node));
  const dropPropKeys = opts.dropPropKeys ?? (opts.node ? opts.svgRefs?.unsafeProps.get(opts.node) : undefined);
  const dropStyleKeys = opts.dropStyleKeys ?? (opts.node ? opts.svgRefs?.unsafeStyleProps.get(opts.node) : undefined);

  for (const [k, rawVal] of Object.entries(rawProps)) {
    if (!ALLOWED_SVG_PROPS.has(k) || (tag === "svg" && k === "transform")) continue;
    if (k === "id" && dropId) continue;
    if (dropPropKeys?.has(k)) continue;
    if ((k === "d" || k === "points") && (typeof rawVal !== "string" || rawVal.length > MAX_SVG_PATH_D_CHARS)) {
      continue;
    }
    if (k === "style") {
      const res = sanitizeStyleObject(rawVal, {
        scopePrefix: prefix,
        idScope,
        keyframes: opts.keyframes,
        allowLocalHash: !unseededSsr,
        shapeBudget: opts.shapeBudget,
      });
      if (res && !res.truncated) {
        if (dropStyleKeys) {
          for (const dk of dropStyleKeys) {
            delete res.style[dk];
            const ck = canonicalizeInlineStyleKey(dk)?.outKey;
            if (ck) delete res.style[ck];
          }
        }
        if (Object.keys(res.style).length > 0) out.style = res.style;
      }
      continue;
    }
    if (!opts.prevalidated && !isSafeSvgPropValue(k, rawVal, tag)) continue;
    let v: unknown = rawVal;
    if (k === "className" && typeof v === "string") {
      const cls = sanitizeClassName(v, classOf);
      if (!cls) continue;
      v = cls;
    } else if (k === "id" && typeof v === "string") {
      const scoped = scopeElementId(prefix, v);
      if (!scoped) continue;
      v = scoped;
    } else if (k === "href" && typeof v === "string") {
      if (unseededSsr || !SVG_FRAGMENT_REF_TAGS.has(tag) || !isSafeLocalHashRef(v.trim())) continue;
      const scoped = scopeElementId(prefix, v.trim().slice(1));
      if (!scoped) continue;
      v = `#${scoped}`;
    } else if (SVG_URL_PROPS_SET.has(k) && typeof v === "string") {
      const m = SAFE_LOCAL_URL_REF_RE.exec(v.trim());
      if (m) {
        if (unseededSsr) continue;
        const scoped = scopeElementId(prefix, m[1]!);
        if (!scoped) continue;
        v = `url(#${scoped})`;
      }
    }
    out[k] = v;
  }
  return out;
}

export interface PrepareCatalogPropsOptions {
  readonly scopePrefix: string;
  readonly keyframes?: readonly string[];
  readonly prevalidated?: boolean;
  readonly dropAuthorStyle?: boolean;
  readonly linksBlocked?: boolean;
  readonly id: string;
  readonly dropStyleKeys?: ReadonlySet<string>;
  readonly svgRefs?: SvgRefAnalysis;
  readonly node?: object;
  readonly shapeBudget?: CssShapeBudget;
}

/**
 * Shared single-source-of-truth catalog component prop preparer (schema props + optional
 * sanitized `style` and scoped `className`).
 */
export function prepareCatalogRenderProps(
  tag: string,
  rawProps: Record<string, unknown> | undefined,
  schemaMap: VNodeComponentPolicy,
  opts: PrepareCatalogPropsOptions,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!rawProps || !isPlainObject(rawProps)) return out;
  const prefix = opts.scopePrefix;
  const unseededSsr = opts.dropAuthorStyle === true;
  const classOf = (c: string) => `${prefix}c-${c}`;
  const idScope = (id: string) => scopeElementId(prefix, id);
  const dropId = unseededSsr || Boolean(opts.node && opts.svgRefs?.duplicateIdNodes.has(opts.node));
  const dropStyleKeys = opts.dropStyleKeys ?? (opts.node ? opts.svgRefs?.unsafeStyleProps.get(opts.node) : undefined);
  const isPassthrough = schemaMap.$passthrough === true;
  const forbidAuthorStyle = schemaMap.$forbidAuthorStyle === true;

  for (const [k, v] of Object.entries(rawProps)) {
    if (k.startsWith("$") || !isSafeVNodePropKey(k)) continue;
    // Component-agnostic universal `type="password"` gate: untrusted cards can never render password inputs.
    if (k === "type" && typeof v === "string" && v.toLowerCase() === "password") continue;
    if (k === "id") {
      if (!dropId && typeof v === "string" && (isPassthrough || Object.hasOwn(schemaMap, "id"))) {
        const scoped = scopeElementId(prefix, v);
        if (scoped) setOwnProp(out, "id", scoped);
      }
      continue;
    }
    if (ID_LIST_HTML_ATTRS.has(k)) {
      if (!unseededSsr && typeof v === "string" && (isPassthrough || Object.hasOwn(schemaMap, k))) {
        const scoped = scopeIdList(v, prefix);
        if (scoped) setOwnProp(out, k, scoped);
      }
      continue;
    }
    if (k === "style" && !Object.hasOwn(schemaMap, "style")) {
      if (forbidAuthorStyle) continue;
      const res = sanitizeStyleObject(v, {
        scopePrefix: prefix,
        idScope,
        keyframes: opts.keyframes,
        allowLocalHash: !unseededSsr,
        shapeBudget: opts.shapeBudget,
      });
      if (res && !res.truncated) {
        if (dropStyleKeys) {
          for (const dk of dropStyleKeys) {
            delete res.style[dk];
            const ck = canonicalizeInlineStyleKey(dk)?.outKey;
            if (ck) delete res.style[ck];
          }
        }
        if (Object.keys(res.style).length > 0) setOwnProp(out, "style", res.style);
      }
      continue;
    }
    if (k === "className" && !Object.hasOwn(schemaMap, "className")) {
      if (forbidAuthorStyle) continue;
      if (typeof v === "string") {
        const cls = sanitizeClassName(v, classOf);
        if (cls) setOwnProp(out, "className", cls);
      }
      continue;
    }
    if (isPassthrough && !Object.hasOwn(schemaMap, k)) {
      // Component-agnostic boundary sanitization for thin-passthrough real UI library components.
      if (PASSTHROUGH_URL_PROPS.has(k)) {
        if (opts.linksBlocked || typeof v !== "string" || !isSafeHttpUrl(v)) continue;
        setOwnProp(out, k, v);
        continue;
      }
      if (PASSTHROUGH_IMAGE_PROPS.has(k)) {
        if (typeof v === "string" && (inlineImage(v) !== undefined || (!opts.linksBlocked && isSafeHttpUrl(v)))) {
          setOwnProp(out, k, v);
        }
        continue;
      }
      if (k === "tabIndex") {
        if (v === 0 || v === -1) setOwnProp(out, k, v);
        continue;
      }
      const cloned = cloneBoundedJsonValue(v, { nodes: 0, chars: 0 }, 0);
      if (cloned !== undefined) setOwnProp(out, k, cloned);
      continue;
    }
    if (!Object.hasOwn(schemaMap, k)) continue;
    const propSchema = schemaMap[k];
    if (!propSchema || Array.isArray(propSchema) || typeof propSchema === "boolean") continue;
    if (propSchema === "url") {
      if (opts.linksBlocked || typeof v !== "string" || !isSafeHttpUrl(v)) continue;
    }
    if (!opts.prevalidated) {
      const ok = validateVNodeTree(
        { id: opts.id, tag, props: { [k]: v } },
        { [tag]: { [k]: propSchema } },
      ).ok;
      if (!ok) continue;
    }
    if (propSchema === "json" || (isPlainObject(propSchema) && "arrayOf" in propSchema && propSchema.arrayOf === "json")) {
      const cloned = cloneBoundedJsonValue(v, { nodes: 0, chars: 0 }, 0);
      if (cloned !== undefined) setOwnProp(out, k, cloned);
    } else {
      setOwnProp(out, k, Array.isArray(v) ? [...v] : v);
    }
  }
  return out;
}

function validateCatalogPropValue(
  key: string,
  value: unknown,
  propSchema: VNodePropSchema,
  path: string,
  diagnostics: SchemaDiagnostic[],
): void {
  if (propSchema === "string") {
    if (
      typeof value !== "string" ||
      value.length > MAX_VNODE_STRING_PROP_LENGTH ||
      hasLoneSurrogate(value)
    ) {
      diagnostics.push({
        path,
        code: "INVALID_VNODE_PROP_VALUE",
        message: `Prop "${key}" must be a valid Unicode string (<= ${MAX_VNODE_STRING_PROP_LENGTH} chars).`,
      });
    }
    return;
  }

  if (propSchema === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      diagnostics.push({
        path,
        code: "INVALID_VNODE_PROP_VALUE",
        message: `Prop "${key}" must be a finite number.`,
      });
    }
    return;
  }

  if (propSchema === "boolean") {
    if (typeof value !== "boolean") {
      diagnostics.push({
        path,
        code: "INVALID_VNODE_PROP_VALUE",
        message: `Prop "${key}" must be a boolean.`,
      });
    }
    return;
  }

  if (propSchema === "url") {
    if (typeof value !== "string" || !isSafeHttpUrl(value)) {
      diagnostics.push({
        path,
        code: "UNSAFE_VNODE_URL",
        message: `Prop "${key}" requires a safe http(s) URL string.`,
      });
    }
    return;
  }

  if (isPlainObject(propSchema) && "enum" in propSchema && Array.isArray(propSchema.enum)) {
    if (typeof value !== "string" || !propSchema.enum.includes(value)) {
      diagnostics.push({
        path,
        code: "INVALID_VNODE_PROP_VALUE",
        message: `Prop "${key}" must be one of the declared enum values.`,
      });
    }
    return;
  }

  if (propSchema === "json") {
    if (!isValidBoundedJsonProp(value)) {
      diagnostics.push({
        path,
        code: "INVALID_VNODE_PROP_VALUE",
        message: `Prop "${key}" must be a bounded JSON-safe value (depth <= ${MAX_JSON_PROP_DEPTH}, nodes <= ${MAX_JSON_PROP_NODES}).`,
      });
    }
    return;
  }

  if (isPlainObject(propSchema) && "arrayOf" in propSchema && typeof propSchema.arrayOf === "string") {
    const elemType = propSchema.arrayOf;
    if (
      !Array.isArray(value) ||
      value.length > MAX_VNODE_ARRAY_PROP_LENGTH ||
      (elemType !== "string" && elemType !== "number" && elemType !== "boolean" && elemType !== "json")
    ) {
      diagnostics.push({
        path,
        code: "INVALID_VNODE_PROP_VALUE",
        message: `Prop "${key}" must be an array of ${elemType} values.`,
      });
      return;
    }
    for (let i = 0; i < value.length; i++) {
      if (hasArrayIndexAccessor(value, i)) {
        diagnostics.push({
          path: `${path}[${i}]`,
          code: "INVALID_VNODE_PROP_VALUE",
          message: `Prop "${key}[${i}]" must be a plain data element.`,
        });
        return;
      }
      const item = value[i];
      const valid =
        elemType === "string"
          ? typeof item === "string" &&
            item.length <= MAX_VNODE_STRING_PROP_LENGTH &&
            !hasLoneSurrogate(item)
          : elemType === "number"
            ? typeof item === "number" && Number.isFinite(item)
            : elemType === "boolean"
              ? typeof item === "boolean"
              : isValidBoundedJsonProp(item);
      if (!valid) {
        diagnostics.push({
          path: `${path}[${i}]`,
          code: "INVALID_VNODE_PROP_VALUE",
          message: `Prop "${key}[${i}]" must be a valid ${elemType}.`,
        });
        if (diagnostics.length >= 20) return;
      }
    }
    return;
  }

  diagnostics.push({
    path,
    code: "INVALID_VNODE_CATALOG",
    message: `Catalog prop schema for "${key}" is invalid.`,
  });
}

/**
 * Strict fail-closed whitelist validator for Tier 1 VNode trees.
 *
 * Requires an explicit `catalog` mapping every allowed PascalCase component name to its
 * declared prop whitelist (`VNodePropSchema`). Any unregistered tag, undeclared prop
 * (e.g. `style`, `srcSet`, `html`, `as`), unsafe URL (`data:`, `javascript:`, objects),
 * or forbidden SVG attribute is rejected.
 */
export function validateVNodeTree(
  root: unknown,
  catalog: VNodeCatalogPolicy,
  limits: VNodeLimits = {},
): SchemaValidationResult {
  if (!isPlainObject(catalog)) {
    return {
      ok: false,
      diagnostics: [
        {
          path: "$",
          code: "MISSING_VNODE_CATALOG",
          message: "An explicit component `catalog` policy is required to validate VNode trees.",
        },
      ],
    };
  }

  const maxDepth = limits.maxDepth ?? MAX_VNODE_DEPTH;
  const maxNodes = limits.maxNodes ?? MAX_VNODE_COUNT;
  const shapeBudget: CssShapeBudget = limits.shapeBudget ?? { used: 0, limit: MAX_CSS_SHAPE_TOTAL_CHARS };
  const diagnostics: SchemaDiagnostic[] = [];
  let nodeCount = 0;
  let frameTextChars = 0;
  let frameStyleChars = 0;
  let framePropChars = 0;

  function visit(
    node: unknown,
    path: string,
    depth: number,
    inSvg: boolean,
    inForm: boolean,
    parentTag: string | null,
    ancestors: readonly string[],
  ): void {
    if (diagnostics.length >= 20) return;
    if (depth > maxDepth) {
      diagnostics.push({
        path,
        code: "VNODE_MAX_DEPTH",
        message: `VNode tree exceeds max depth ${maxDepth}.`,
      });
      return;
    }

    nodeCount++;
    if (nodeCount > maxNodes) {
      diagnostics.push({
        path,
        code: "VNODE_MAX_NODES",
        message: `VNode tree exceeds max node count ${maxNodes}.`,
      });
      return;
    }

    if (typeof node === "string") {
      if (hasLoneSurrogate(node)) {
        diagnostics.push({
          path,
          code: "INVALID_VNODE",
          message: "Text VNode contains an unpaired UTF-16 surrogate.",
        });
      } else if (node.length > MAX_TEXT_NODE_CHARS) {
        diagnostics.push({
          path,
          code: "VNODE_MAX_TEXT",
          message: `Text VNode exceeds max length (${MAX_TEXT_NODE_CHARS} chars).`,
        });
      } else if (frameTextChars + node.length > MAX_FRAME_TEXT_CHARS) {
        diagnostics.push({
          path,
          code: "VNODE_MAX_TEXT",
          message: `Card exceeds max total text budget (${MAX_FRAME_TEXT_CHARS} chars).`,
        });
      } else {
        frameTextChars += node.length;
      }
      return;
    }

    if (!isPlainObject(node)) {
      diagnostics.push({
        path,
        code: "INVALID_VNODE",
        message: "VNode must be a string or VElement object.",
      });
      return;
    }

    for (const k of Object.getOwnPropertyNames(node)) {
      if (hasOwnAccessor(node, k)) {
        diagnostics.push({
          path: `${path}.${k}`,
          code: "INVALID_VNODE",
          message: `VElement property "${k}" must be a plain data property.`,
        });
        return;
      }
      if (!ALLOWED_VNODE_ELEMENT_KEYS.has(k)) {
        diagnostics.push({
          path: `${path}.${k}`,
          code: "UNKNOWN_VNODE_KEY",
          message: `Unknown VElement property "${k}".`,
        });
      }
    }

    if (typeof node.id !== "string" || !SAFE_ID_RE.test(node.id)) {
      diagnostics.push({
        path: `${path}.id`,
        code: "INVALID_VNODE_ID",
        message: "VElement requires a valid identifier `id`.",
      });
    }

    let isSvgTag = false;
    let isHtmlTag = false;
    let componentPolicy: VNodeComponentPolicy | null = null;
    let validTagForAncestry: string | null = null;

    if (typeof node.tag !== "string" || node.tag.length === 0) {
      diagnostics.push({
        path: `${path}.tag`,
        code: "INVALID_VNODE_TAG",
        message: "VElement requires a non-empty string `tag`.",
      });
    } else if (CONTROLLED_SVG_TAGS.has(node.tag)) {
      if (node.tag !== "svg" && !inSvg) {
        diagnostics.push({
          path: `${path}.tag`,
          code: "FORBIDDEN_VNODE_TAG",
          message: `SVG child tag "${node.tag}" is only allowed inside <svg>.`,
        });
      } else {
        isSvgTag = true;
      }
    } else if (ALLOWED_HTML_TAGS.has(node.tag)) {
      if (inSvg) {
        diagnostics.push({
          path: `${path}.tag`,
          code: "FORBIDDEN_VNODE_TAG",
          message: `HTML tag "${node.tag}" is not allowed inside <svg>.`,
        });
      } else if (node.tag === "form" && inForm) {
        diagnostics.push({
          path: `${path}.tag`,
          code: "FORBIDDEN_VNODE_TAG",
          message: "Nested <form> inside <form> is not allowed.",
        });
      } else {
        isHtmlTag = true;
      }
    } else if (PASCAL_TAG_RE.test(node.tag) && !FORBIDDEN_IDENTIFIER_NAMES.has(node.tag)) {
      if (inSvg) {
        diagnostics.push({
          path: `${path}.tag`,
          code: "FORBIDDEN_VNODE_TAG",
          message: `Component "${node.tag}" is not allowed inside <svg>.`,
        });
      } else if (!Object.hasOwn(catalog, node.tag) || !isPlainObject(catalog[node.tag])) {
        diagnostics.push({
          path: `${path}.tag`,
          code: "UNREGISTERED_VNODE_TAG",
          message: `Component "${node.tag}" is not registered in the active catalog.`,
        });
      } else {
        const policy = catalog[node.tag]!;
        componentPolicy = policy;
        let parentOk = true;
        if (Array.isArray(policy.$parent)) {
          if (!parentTag || !policy.$parent.includes(parentTag)) {
            parentOk = false;
            diagnostics.push({
              path: `${path}.tag`,
              code: "INVALID_VNODE_PARENT",
              message: `Component "${node.tag}" requires a direct parent of: ${policy.$parent.join(", ")}.`,
            });
          }
        }
        if (Array.isArray(policy.$ancestor)) {
          if (!policy.$ancestor.some((req) => ancestors.includes(req))) {
            parentOk = false;
            diagnostics.push({
              path: `${path}.tag`,
              code: "INVALID_VNODE_PARENT",
              message: `Component "${node.tag}" requires an ancestor of: ${policy.$ancestor.join(", ")}.`,
            });
          }
        }
        if (policy.$forbidFormAncestor && inForm) {
          parentOk = false;
          diagnostics.push({
            path: `${path}.tag`,
            code: "INVALID_VNODE_PARENT",
            message: `Component "${node.tag}" is not allowed inside an author <form>.`,
          });
        }
        if (parentOk) {
          validTagForAncestry = node.tag;
        }
      }
    } else {
      diagnostics.push({
        path: `${path}.tag`,
        code: "FORBIDDEN_VNODE_TAG",
        message: `Tag "${node.tag}" is not allowed in Sprout V2 VNode trees.`,
      });
    }

    if (node.props !== undefined) {
      if (!isPlainObject(node.props)) {
        diagnostics.push({
          path: `${path}.props`,
          code: "INVALID_VNODE_PROPS",
          message: "`props` must be a plain object.",
        });
      } else {
        const propKeys = Object.getOwnPropertyNames(node.props);
        if (propKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          diagnostics.push({
            path: `${path}.props`,
            code: "INVALID_VNODE_PROPS",
            message: `Props exceed maximum key limit (${MAX_VNODE_KEYS_PER_MAP}).`,
          });
        }
        const propLimit = Math.min(propKeys.length, MAX_VNODE_KEYS_PER_MAP);
        for (let pi = 0; pi < propLimit; pi++) {
          if (diagnostics.length >= 20) break;
          const key = propKeys[pi]!;
          if (hasOwnAccessor(node.props, key)) {
            diagnostics.push({
              path: `${path}.props.${key}`,
              code: "INVALID_VNODE_PROPS",
              message: `Prop "${key}" must be a plain data property.`,
            });
            continue;
          }
          const val = node.props[key];
          framePropChars += measureVNodePropChars(val);
          if (framePropChars > MAX_FRAME_PROP_CHARS) {
            diagnostics.push({
              path: `${path}.props.${key}`,
              code: "VNODE_MAX_PROPS",
              message: `Card exceeds max total prop char budget (${MAX_FRAME_PROP_CHARS} chars).`,
            });
            break;
          }
          if (isSvgTag) {
            if (!ALLOWED_SVG_PROPS.has(key) || (node.tag === "svg" && key === "transform")) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "FORBIDDEN_VNODE_PROP",
                message: `SVG prop "${key}" is not allowed on <${String(node.tag)}>.`,
              });
              continue;
            }
            if (!isSafeSvgPropValue(key, val, String(node.tag), shapeBudget)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "INVALID_VNODE_PROP_VALUE",
                message: `SVG prop "${key}" has an unsafe or unsupported value.`,
              });
            }
          } else if (isHtmlTag) {
            if (node.tag === "style") {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "FORBIDDEN_VNODE_PROP",
                message: `Props are not allowed on <style>.`,
              });
              continue;
            }
            if (!isSafeHtmlAttrKey(key)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "FORBIDDEN_VNODE_PROP",
                message: `HTML attribute "${key}" is not allowed on <${String(node.tag)}>.`,
              });
              continue;
            }
            if (
              !isSafeHtmlPropValue(String(node.tag), key, val, {
                allowExternalImageUrls: limits.allowExternalImageUrls,
                shapeBudget,
              })
            ) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: key === "href" || key === "src" || key === "cite" ? "UNSAFE_VNODE_URL" : "INVALID_VNODE_PROP_VALUE",
                message: `HTML attribute "${key}" on <${String(node.tag)}> has an unsafe or unsupported value.`,
              });
            }
          } else {
            if (!isSafeVNodePropKey(key)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "FORBIDDEN_VNODE_PROP",
                message: `Prop "${key}" is forbidden on VElement.`,
              });
              continue;
            }
            if (!componentPolicy) {
              continue;
            }
            // Registered catalog components may accept optional sanitized `style` and `className`
            // unless `$forbidAuthorStyle: true` (e.g. `<HostSecretInput>`).
            if (key === "style" && !Object.hasOwn(componentPolicy, "style")) {
              if (componentPolicy.$forbidAuthorStyle) {
                diagnostics.push({
                  path: `${path}.props.style`,
                  code: "FORBIDDEN_VNODE_PROP",
                  message: `Author "style" is forbidden on <${String(node.tag)}>.`,
                });
                continue;
              }
              const res = sanitizeStyleObject(val, { shapeBudget });
              if (!res || res.truncated || res.dropped.length > 0) {
                diagnostics.push({
                  path: `${path}.props.style`,
                  code: "INVALID_VNODE_PROP_VALUE",
                  message: `Prop "style" on <${String(node.tag)}> must be a safe CSS style object.`,
                });
              }
              continue;
            }
            if (key === "className" && !Object.hasOwn(componentPolicy, "className")) {
              if (componentPolicy.$forbidAuthorStyle) {
                diagnostics.push({
                  path: `${path}.props.className`,
                  code: "FORBIDDEN_VNODE_PROP",
                  message: `Author "className" is forbidden on <${String(node.tag)}>.`,
                });
                continue;
              }
              if (typeof val !== "string" || val.length > 2_048 || hasLoneSurrogate(val)) {
                diagnostics.push({
                  path: `${path}.props.className`,
                  code: "INVALID_VNODE_PROP_VALUE",
                  message: `Prop "className" on <${String(node.tag)}> must be a valid string.`,
                });
              }
              continue;
            }
            if (key === "type" && typeof val === "string" && val.toLowerCase() === "password") {
              diagnostics.push({
                path: `${path}.props.type`,
                code: "FORBIDDEN_VNODE_PROP",
                message: `type="password" is forbidden on <${String(node.tag)}>; use host-trusted <HostSecretInput>.`,
              });
              continue;
            }
            if (componentPolicy.$passthrough === true && !Object.hasOwn(componentPolicy, key)) {
              if (PASSTHROUGH_URL_PROPS.has(key)) {
                if (typeof val !== "string" || !isSafeHttpUrl(val)) {
                  diagnostics.push({
                    path: `${path}.props.${key}`,
                    code: "UNSAFE_VNODE_URL",
                    message: `Prop "${key}" on <${String(node.tag)}> requires a safe http(s) URL.`,
                  });
                }
              } else if (PASSTHROUGH_IMAGE_PROPS.has(key)) {
                const okImg =
                  typeof val === "string" &&
                  (inlineImage(val) !== undefined ||
                    (limits.allowExternalImageUrls === true && isSafeHttpUrl(val)));
                if (!okImg) {
                  diagnostics.push({
                    path: `${path}.props.${key}`,
                    code: "UNSAFE_VNODE_URL",
                    message: `Image prop "${key}" on <${String(node.tag)}> requires an inline or allowlisted image.`,
                  });
                }
              } else if (key === "id" || key === "name") {
                if (typeof val !== "string" || !isSafeElementId(val)) {
                  diagnostics.push({
                    path: `${path}.props.${key}`,
                    code: "INVALID_VNODE_PROP_VALUE",
                    message: `Prop "${key}" on <${String(node.tag)}> must be a safe element ID.`,
                  });
                }
              } else if (ID_LIST_HTML_ATTRS.has(key)) {
                if (
                  typeof val !== "string" ||
                  val.length > 1_024 ||
                  !val.split(/\s+/).filter(Boolean).every((id) => isSafeElementId(id))
                ) {
                  diagnostics.push({
                    path: `${path}.props.${key}`,
                    code: "INVALID_VNODE_PROP_VALUE",
                    message: `Prop "${key}" on <${String(node.tag)}> must list safe element IDs.`,
                  });
                }
              } else if (!isValidBoundedJsonProp(val)) {
                diagnostics.push({
                  path: `${path}.props.${key}`,
                  code: "INVALID_VNODE_PROP_VALUE",
                  message: `Prop "${key}" on <${String(node.tag)}> must be a bounded JSON-safe value.`,
                });
              }
              continue;
            }
            if (!Object.hasOwn(componentPolicy, key)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "UNDECLARED_VNODE_PROP",
                message: `Prop "${key}" is not declared in catalog schema for "${String(node.tag)}".`,
              });
              continue;
            }
            const propSchema = componentPolicy[key];
            if (!propSchema || Array.isArray(propSchema) || typeof propSchema === "boolean") {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "INVALID_VNODE_CATALOG",
                message: `Catalog prop schema for "${key}" is invalid.`,
              });
              continue;
            }
            validateCatalogPropValue(
              key,
              val,
              propSchema as VNodePropSchema,
              `${path}.props.${key}`,
              diagnostics,
            );
          }
        }
      }
    }

    if (node.events !== undefined) {
      if (isSvgTag || node.tag === "style" || componentPolicy?.$forbidEvents) {
        diagnostics.push({
          path: `${path}.events`,
          code: "FORBIDDEN_VNODE_EVENTS",
          message: `Events are not allowed on <${String(node.tag)}>.`,
        });
      } else if (!isPlainObject(node.events)) {
        diagnostics.push({
          path: `${path}.events`,
          code: "INVALID_VNODE_EVENTS",
          message: "`events` must be a plain map of eventName -> handlerId.",
        });
      } else {
        const evKeys = Object.getOwnPropertyNames(node.events);
        if (evKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          diagnostics.push({
            path: `${path}.events`,
            code: "INVALID_VNODE_EVENTS",
            message: `Events exceed maximum key limit (${MAX_VNODE_KEYS_PER_MAP}).`,
          });
        }
        const evLimit = Math.min(evKeys.length, MAX_VNODE_KEYS_PER_MAP);
        for (let ei = 0; ei < evLimit; ei++) {
          if (diagnostics.length >= 20) break;
          const evKey = evKeys[ei]!;
          if (hasOwnAccessor(node.events, evKey)) {
            diagnostics.push({
              path: `${path}.events.${evKey}`,
              code: "INVALID_VNODE_EVENTS",
              message: `Event "${evKey}" must be a plain data property.`,
            });
            continue;
          }
          const handlerId = node.events[evKey];
          if (
            !isAllowedVNodeEvent(evKey) ||
            FORBIDDEN_IDENTIFIER_NAMES.has(evKey) ||
            typeof handlerId !== "string" ||
            !SAFE_ID_RE.test(handlerId)
          ) {
            diagnostics.push({
              path: `${path}.events.${evKey}`,
              code: "INVALID_VNODE_EVENTS",
              message: `Event "${evKey}" is not an allowed interaction event or maps to an invalid handlerId.`,
            });
          }
        }
      }
    }

    const nextInSvg = inSvg || isSvgTag;
    const nextInForm = inForm || (isHtmlTag && node.tag === "form");
    const nextParentTag = validTagForAncestry;
    const nextAncestors = validTagForAncestry ? [...ancestors, validTagForAncestry] : ancestors;

    if (node.slots !== undefined) {
      if (isSvgTag || isHtmlTag || !isPlainObject(node.slots)) {
        diagnostics.push({
          path: `${path}.slots`,
          code: "INVALID_VNODE_SLOTS",
          message: "`slots` must be a map of slotName -> VNode[] on catalog components.",
        });
      } else {
        const allowedSlots = Array.isArray(componentPolicy?.$slots) ? componentPolicy.$slots : null;
        const slotKeys = Object.getOwnPropertyNames(node.slots);
        if (slotKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          diagnostics.push({
            path: `${path}.slots`,
            code: "INVALID_VNODE_SLOTS",
            message: `Slots exceed maximum key limit (${MAX_VNODE_KEYS_PER_MAP}).`,
          });
        }
        const slotLimit = Math.min(slotKeys.length, MAX_VNODE_KEYS_PER_MAP);
        for (let si = 0; si < slotLimit; si++) {
          if (diagnostics.length >= 20 || nodeCount > maxNodes) break;
          const slotName = slotKeys[si]!;
          if (hasOwnAccessor(node.slots, slotName)) {
            diagnostics.push({
              path: `${path}.slots.${slotName}`,
              code: "INVALID_VNODE_SLOTS",
              message: `Slot "${slotName}" must be a plain data property.`,
            });
            continue;
          }
          const slotNodes = node.slots[slotName];
          if (
            !SAFE_SLOT_KEY_RE.test(slotName) ||
            FORBIDDEN_IDENTIFIER_NAMES.has(slotName) ||
            !Array.isArray(slotNodes) ||
            (allowedSlots !== null && !allowedSlots.includes(slotName))
          ) {
            diagnostics.push({
              path: `${path}.slots.${slotName}`,
              code: "INVALID_VNODE_SLOTS",
              message: `Slot "${slotName}" is not permitted or must map to VNode[].`,
            });
            continue;
          }
          for (let i = 0; i < slotNodes.length; i++) {
            if (diagnostics.length >= 20 || nodeCount > maxNodes) break;
            if (hasArrayIndexAccessor(slotNodes, i)) {
              diagnostics.push({
                path: `${path}.slots.${slotName}[${i}]`,
                code: "INVALID_VNODE",
                message: `Slot "${slotName}[${i}]" must be a plain data element.`,
              });
              continue;
            }
            visit(
              slotNodes[i],
              `${path}.slots.${slotName}[${i}]`,
              depth + 1,
              false,
              nextInForm,
              nextParentTag,
              nextAncestors,
            );
          }
        }
      }
    }

    if (node.children !== undefined) {
      if (!Array.isArray(node.children)) {
        diagnostics.push({
          path: `${path}.children`,
          code: "INVALID_VNODE_CHILDREN",
          message: "`children` must be an array of VNodes.",
        });
      } else if (isHtmlTag && VOID_HTML_TAGS.has(String(node.tag)) && node.children.length > 0) {
        diagnostics.push({
          path: `${path}.children`,
          code: "FORBIDDEN_VNODE_CHILD",
          message: `Void HTML element <${String(node.tag)}> cannot have children.`,
        });
      } else if (isHtmlTag && TEXT_ONLY_HTML_TAGS.has(String(node.tag))) {
        let cssCombined = "";
        for (let i = 0; i < node.children.length; i++) {
          if (diagnostics.length >= 20) break;
          // P0-1: Always charge TEXT_ONLY_HTML_TAGS children against `nodeCount` and text budgets!
          nodeCount++;
          if (nodeCount > maxNodes) {
            diagnostics.push({
              path: `${path}.children[${i}]`,
              code: "VNODE_MAX_NODES",
              message: `VNode tree exceeds max node count ${maxNodes}.`,
            });
            break;
          }
          if (hasArrayIndexAccessor(node.children, i)) {
            diagnostics.push({
              path: `${path}.children[${i}]`,
              code: "INVALID_VNODE",
              message: `Child at index ${i} must be a plain data element.`,
            });
            continue;
          }
          const child = node.children[i];
          if (typeof child !== "string" || hasLoneSurrogate(child)) {
            diagnostics.push({
              path: `${path}.children[${i}]`,
              code: "FORBIDDEN_VNODE_CHILD",
              message: `<${String(node.tag)}> permits plain string children only.`,
            });
            continue;
          }
          if (node.tag === "style") {
            cssCombined += child;
            frameStyleChars += child.length;
            if (cssCombined.length > MAX_STYLE_TEXT || frameStyleChars > MAX_STYLE_TEXT * 2) {
              diagnostics.push({
                path: `${path}.children`,
                code: "INVALID_VNODE_STYLE",
                message: "<style> exceeds stylesheet size budget.",
              });
              break;
            }
          } else {
            if (child.length > MAX_TEXT_NODE_CHARS || frameTextChars + child.length > MAX_FRAME_TEXT_CHARS) {
              diagnostics.push({
                path: `${path}.children[${i}]`,
                code: "VNODE_MAX_TEXT",
                message: `Text inside <${String(node.tag)}> exceeds text budget.`,
              });
              break;
            }
            frameTextChars += child.length;
          }
        }
        if (node.tag === "style" && cssCombined.length > 0 && cssCombined.length <= MAX_STYLE_TEXT) {
          if (
            scopeCss(cssCombined, "", "", undefined, undefined, undefined, shapeBudget).droppedCount > 0
          ) {
            diagnostics.push({
              path: `${path}.children`,
              code: "INVALID_VNODE_STYLE",
              message: "<style> contains unsafe, forbidden, or oversized CSS.",
            });
          }
        }
      } else {
        const allowedChildren = Array.isArray(componentPolicy?.$children)
          ? componentPolicy.$children
          : null;
        for (let i = 0; i < node.children.length; i++) {
          if (diagnostics.length >= 20 || nodeCount > maxNodes) break;
          if (hasArrayIndexAccessor(node.children, i)) {
            diagnostics.push({
              path: `${path}.children[${i}]`,
              code: "INVALID_VNODE",
              message: `Child at index ${i} must be a plain data element.`,
            });
            continue;
          }
          const child = node.children[i];
          if (allowedChildren !== null) {
            const allowText = allowedChildren.includes("$text");
            if (typeof child === "string") {
              if (!allowText) {
                diagnostics.push({
                  path: `${path}.children[${i}]`,
                  code: "FORBIDDEN_VNODE_CHILD",
                  message: `Text child is not allowed inside <${String(node.tag)}>.`,
                });
                continue;
              }
            } else if (
              !isPlainObject(child) ||
              hasAnyOwnAccessor(child) !== null ||
              typeof child.tag !== "string" ||
              !allowedChildren.includes(child.tag)
            ) {
              diagnostics.push({
                path: `${path}.children[${i}]`,
                code: "FORBIDDEN_VNODE_CHILD",
                message: `Child of <${String(node.tag)}> must be one of: ${allowedChildren.join(", ")}.`,
              });
              continue;
            }
          }
          visit(
            child,
            `${path}.children[${i}]`,
            depth + 1,
            nextInSvg,
            nextInForm,
            nextParentTag,
            nextAncestors,
          );
        }
      }
    }
  }

  try {
    visit(root, "$", 0, false, false, null, []);
    if (diagnostics.length < 20 && !limits.skipSvgRefGraph) {
      const svgGraph = analyzeSvgRefGraph(root, limits.scopePrefix ?? "");
      if (svgGraph.hasDuplicateId) {
        diagnostics.push({
          path: "$",
          code: "INVALID_VNODE_PROP_VALUE",
          message: "Duplicate element `id` attributes are not allowed within a Sprout card.",
        });
      }
      if (svgGraph.hasUnsafeSvgRef) {
        diagnostics.push({
          path: "$",
          code: "VNODE_MAX_NODES",
          message: `SVG tree contains unresolved, cyclic, or oversized SVG <use>/clipPath references (max ${MAX_SVG_USE_EXPANDED} expanded cost).`,
        });
      }
    }
  } catch {
    diagnostics.push({
      path: "$",
      code: "INVALID_VNODE",
      message: "VNode threw during validation.",
    });
  }

  return diagnostics.length === 0
    ? { ok: true, diagnostics: [] }
    : { ok: false, diagnostics };
}

export type CatalogVersionComparison = "match" | "newer" | "older" | "incompatible";

const CATALOG_VERSION_RE =
  /^([a-z0-9][a-z0-9._-]{0,47})@(0|[1-9]\d{0,5})(?:\.(0|[1-9]\d{0,5}))?(?:\.(0|[1-9]\d{0,5}))?$/i;

/**
 * Compares a declared `catalogVersion` against the active host catalog (`name@major[.minor[.patch]]`).
 * Within the same major version, older or equal minor/patch versions are backwards-compatible (`"match"`).
 */
export function compareCatalogVersions(
  required: string,
  current: string,
): CatalogVersionComparison {
  if (typeof required !== "string" || typeof current !== "string") return "incompatible";
  const reqM = CATALOG_VERSION_RE.exec(required);
  const curM = CATALOG_VERSION_RE.exec(current);
  if (!reqM || !curM || reqM[1]!.toLowerCase() !== curM[1]!.toLowerCase()) return "incompatible";
  if (required === current) return "match";
  const reqMaj = Number(reqM[2]);
  const curMaj = Number(curM[2]);
  if (reqMaj > curMaj) return "newer";
  if (reqMaj < curMaj) return "older";
  const reqMin = Number(reqM[3] ?? 0);
  const curMin = Number(curM[3] ?? 0);
  if (reqMin > curMin) return "newer";
  if (reqMin < curMin) return "match";
  const reqPat = Number(reqM[4] ?? 0);
  const curPat = Number(curM[4] ?? 0);
  return reqPat > curPat ? "newer" : "match";
}

export function extractSlotNames(element: VElement): string[] {
  return element.slots ? Object.keys(element.slots).sort(compareCodePoints) : [];
}

function readPlainArrayItem(arr: readonly unknown[], idx: number): { ok: true; value: unknown } | { ok: false } {
  const desc = Object.getOwnPropertyDescriptor(arr, idx);
  if (!desc) return { ok: true, value: undefined };
  if (!("value" in desc)) return { ok: false };
  return { ok: true, value: desc.value };
}

export const MAX_VNODE_KEYS_PER_MAP = 256;

function snapshotVNodeWithState(
  raw: unknown,
  state: { nodes: number; readonly maxDepth: number; readonly maxNodes: number; readonly limits: VNodeLimits },
): VNode | null {
  function clone(node: unknown, depth: number): VNode | null {
    if (depth > state.maxDepth || ++state.nodes > state.maxNodes) return null;
    if (typeof node === "string") return hasLoneSurrogate(node) ? null : node;
    if (!isPlainObject(node)) return null;
    try {
      if (hasAnyOwnAccessor(node) !== null) return null;

      const out: Record<string, unknown> = {};
      const rawId = node.id;
      if (typeof rawId === "string") out.id = rawId;
      const rawTag = node.tag;
      if (typeof rawTag === "string") out.tag = rawTag;

      const rawProps = node.props;
      if (rawProps !== undefined) {
        if (!isPlainObject(rawProps)) return null;
        const propKeys = Object.getOwnPropertyNames(rawProps);
        if (propKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          state.limits.onTruncated?.("props", propKeys.length, MAX_VNODE_KEYS_PER_MAP);
          return null;
        }
        const props: Record<string, unknown> = {};
        for (let i = 0; i < propKeys.length; i++) {
          const k = propKeys[i]!;
          const desc = Object.getOwnPropertyDescriptor(rawProps, k);
          if (!desc || !("value" in desc)) return null;
          if (FORBIDDEN_IDENTIFIER_NAMES.has(k)) continue;
          const v = desc.value;
          if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
            props[k] = v;
          } else if (k === "style" && isPlainObject(v)) {
            const styleKeys = Object.getOwnPropertyNames(v);
            if (styleKeys.length > MAX_STYLE_PROPS) {
              state.limits.onTruncated?.("props", styleKeys.length, MAX_STYLE_PROPS);
              return null;
            }
            const clonedStyle: Record<string, string | number> = {};
            for (let si = 0; si < styleKeys.length; si++) {
              const sk = styleKeys[si]!;
              const sDesc = Object.getOwnPropertyDescriptor(v, sk);
              if (!sDesc || !("value" in sDesc)) return null;
              if (FORBIDDEN_IDENTIFIER_NAMES.has(sk)) continue;
              const sv = sDesc.value;
              if (typeof sv === "string" || (typeof sv === "number" && Number.isFinite(sv))) {
                clonedStyle[sk] = sv;
              }
            }
            props.style = clonedStyle;
          } else if (Array.isArray(v) || isPlainObject(v)) {
            const clonedJson = cloneBoundedJsonValue(v, { nodes: 0, chars: 0 }, 0);
            if (clonedJson !== undefined) setOwnProp(props, k, clonedJson);
          }
        }
        out.props = props;
      }

      const rawEvents = node.events;
      if (rawEvents !== undefined) {
        if (!isPlainObject(rawEvents)) return null;
        const evKeys = Object.getOwnPropertyNames(rawEvents);
        if (evKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          state.limits.onTruncated?.("events", evKeys.length, MAX_VNODE_KEYS_PER_MAP);
          return null;
        }
        const events: Record<string, string> = {};
        for (let i = 0; i < evKeys.length; i++) {
          const k = evKeys[i]!;
          const desc = Object.getOwnPropertyDescriptor(rawEvents, k);
          if (!desc || !("value" in desc)) return null;
          if (FORBIDDEN_IDENTIFIER_NAMES.has(k)) continue;
          const v = desc.value;
          if (typeof v === "string") events[k] = v;
        }
        out.events = events;
      }

      const rawSlots = node.slots;
      if (rawSlots !== undefined) {
        if (!isPlainObject(rawSlots)) return null;
        const slotKeys = Object.getOwnPropertyNames(rawSlots);
        if (slotKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          state.limits.onTruncated?.("slots", slotKeys.length, MAX_VNODE_KEYS_PER_MAP);
          return null;
        }
        const slots: Record<string, VNode[]> = {};
        for (let s = 0; s < slotKeys.length; s++) {
          if (state.nodes >= state.maxNodes) break;
          const slotName = slotKeys[s]!;
          const desc = Object.getOwnPropertyDescriptor(rawSlots, slotName);
          if (!desc || !("value" in desc)) return null;
          if (FORBIDDEN_IDENTIFIER_NAMES.has(slotName)) continue;
          const list = desc.value;
          if (!Array.isArray(list)) continue;
          const clonedList: VNode[] = [];
          const listLim = Math.min(list.length, state.maxNodes);
          for (let i = 0; i < listLim; i++) {
            if (state.nodes >= state.maxNodes) break;
            const entry = readPlainArrayItem(list, i);
            if (!entry.ok) {
              state.nodes++;
              continue;
            }
            const c = clone(entry.value, depth + 1);
            if (c !== null) clonedList.push(c);
          }
          slots[slotName] = clonedList;
        }
        out.slots = slots;
      }

      const rawChildren = node.children;
      if (rawChildren !== undefined && Array.isArray(rawChildren)) {
        const clonedKids: VNode[] = [];
        const kidLim = Math.min(rawChildren.length, state.maxNodes);
        for (let i = 0; i < kidLim; i++) {
          if (state.nodes >= state.maxNodes) break;
          const entry = readPlainArrayItem(rawChildren, i);
          if (!entry.ok) {
            state.nodes++;
            continue;
          }
          const c = clone(entry.value, depth + 1);
          if (c !== null) clonedKids.push(c);
        }
        out.children = clonedKids;
      }

      return out as unknown as VNode;
    } catch {
      return null;
    }
  }

  return clone(raw, 0);
}

/**
 * Single-pass bounded snapshot clone that converts untrusted/live JS objects into fresh plain
 * data structures, reading every property and array index at most once and rejecting any
 * getter/accessor (enumerable or non-enumerable) or over-limit (>256 keys) map to defeat
 * validate->render TOCTOU and silent key-order truncation.
 */
export function snapshotVNodeTree(raw: unknown, limits: VNodeLimits = {}): VNode | null {
  return snapshotVNodeWithState(raw, {
    nodes: 0,
    maxDepth: limits.maxDepth ?? MAX_VNODE_DEPTH,
    maxNodes: limits.maxNodes ?? MAX_VNODE_COUNT,
    limits,
  });
}

/**
 * Safely clones a top-level VNode array under one shared `maxNodes` budget and extracts all
 * declared `@keyframes` names for style/animation scoping.
 */
export function snapshotVNodeList(
  rawNodes: unknown,
  limits: VNodeLimits = {},
  catalog?: VNodeCatalogPolicy,
): {
  readonly nodes: VNode[];
  readonly keyframes: string[];
  readonly unsafeSvgUses: WeakSet<object>;
  readonly svgRefs: SvgRefAnalysis;
  readonly prevalidated: boolean[];
} {
  const maxDepth = limits.maxDepth ?? MAX_VNODE_DEPTH;
  const maxNodes = limits.maxNodes ?? MAX_VNODE_COUNT;
  let len = 0;
  try {
    if (!Array.isArray(rawNodes)) {
      const empty = analyzeSvgRefGraph([]);
      return { nodes: [], keyframes: [], unsafeSvgUses: empty.unsafeUseNodes, svgRefs: empty, prevalidated: [] };
    }
    len = Math.min(rawNodes.length, maxNodes);
  } catch {
    const empty = analyzeSvgRefGraph([]);
    return { nodes: [], keyframes: [], unsafeSvgUses: empty.unsafeUseNodes, svgRefs: empty, prevalidated: [] };
  }
  const state = { nodes: 0, maxDepth, maxNodes, limits };
  const out: VNode[] = [];
  for (let i = 0; i < len && state.nodes < maxNodes; i++) {
    const entry = readPlainArrayItem(rawNodes, i);
    if (!entry.ok) continue;
    const cloned = snapshotVNodeWithState(entry.value, state);
    if (cloned !== null) out.push(cloned);
  }
  const svgRefs = analyzeSvgRefGraph(out, limits.scopePrefix ?? "");
  // Clone validation shape budget separately so validation never double-counts against render budget (P2-5).
  const validationShapeBudget: CssShapeBudget = {
    used: 0,
    limit: limits.shapeBudget?.limit ?? MAX_CSS_SHAPE_TOTAL_CHARS,
  };
  const prevalidated = catalog
    ? out.map(
        (n) =>
          validateVNodeTree(n, catalog, {
            maxDepth,
            maxNodes,
            scopePrefix: limits.scopePrefix,
            allowExternalImageUrls: limits.allowExternalImageUrls,
            skipSvgRefGraph: true,
            shapeBudget: validationShapeBudget,
          }).ok,
      )
    : [];
  return {
    nodes: out,
    keyframes: collectVNodeStyleKeyframes(out),
    unsafeSvgUses: svgRefs.unsafeUseNodes,
    svgRefs,
    prevalidated,
  };
}

export interface StaticEventLike {
  readonly type?: unknown;
  readonly nativeEvent?: unknown;
  readonly target?: unknown;
  readonly currentTarget?: unknown;
  readonly isTrusted?: unknown;
  readonly isComposing?: unknown;
}

const STR_EV_KEYS = ["key", "code"] as const;
const BOOL_EV_KEYS = ["altKey", "ctrlKey", "metaKey", "shiftKey", "repeat", "isComposing", "isTrusted"] as const;
const NUM_EV_KEYS = ["button", "buttons", "clientX", "clientY", "offsetX", "offsetY"] as const;

function isSecretTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { type?: unknown; closest?: (sel: string) => unknown };
  if (typeof el.type === "string" && el.type.toLowerCase() === "password") return true;
  try {
    if (typeof el.closest === "function" && el.closest("[data-sprout-secret]")) return true;
  } catch {
    return true;
  }
  return false;
}

/** Extracts safe scalar DOM event fields for sandbox dispatch (zero DOM/React globals; blocks secret targets). */
export function extractVNodeEventArgument(event: StaticEventLike): {
  readonly $event: Record<string, string | number | boolean | readonly string[]>;
} {
  const f: Record<string, string | number | boolean | readonly string[]> = {};
  const native = (event.nativeEvent ?? event) as Record<string, unknown>;
  const target = event.target as {
    value?: unknown;
    checked?: unknown;
    multiple?: unknown;
    selectedOptions?: unknown;
  } | null;
  const secret = isSecretTarget(target);
  if (typeof event.type === "string") f.type = event.type;
  if (!secret) {
    if (typeof target?.value === "string") f.value = target.value;
    if (typeof target?.checked === "boolean") f.checked = target.checked;
    if (
      target?.multiple === true &&
      target.selectedOptions &&
      typeof (target.selectedOptions as ArrayLike<unknown>).length === "number"
    ) {
      const opts = target.selectedOptions as ArrayLike<{ value?: unknown }>;
      const lim = Math.min(opts.length, MAX_VNODE_ARRAY_PROP_LENGTH);
      const selected: string[] = [];
      for (let i = 0; i < lim; i++) {
        const v = opts[i]?.value;
        if (typeof v === "string") selected.push(v);
      }
      f.selectedValues = selected;
    }
    for (const k of STR_EV_KEYS) if (typeof native[k] === "string") f[k] = native[k] as string;
  }
  for (const k of BOOL_EV_KEYS) {
    if (typeof native[k] === "boolean") f[k] = native[k] as boolean;
    else if (typeof (event as Record<string, unknown>)[k] === "boolean") {
      f[k] = (event as Record<string, unknown>)[k] as boolean;
    }
  }
  for (const k of NUM_EV_KEYS) {
    const v = native[k];
    if (typeof v === "number" && Number.isFinite(v)) f[k] = v;
  }
  if (!secret) {
    const ct = event.currentTarget as {
      getBoundingClientRect?: () => { left?: unknown; top?: unknown; width?: unknown; height?: unknown };
    } | null;
    if (ct && typeof ct.getBoundingClientRect === "function") {
      try {
        const r = ct.getBoundingClientRect();
        if (
          r &&
          typeof r.left === "number" &&
          Number.isFinite(r.left) &&
          typeof r.top === "number" &&
          Number.isFinite(r.top) &&
          typeof r.width === "number" &&
          Number.isFinite(r.width) &&
          typeof r.height === "number" &&
          Number.isFinite(r.height)
        ) {
          f.rectLeft = r.left;
          f.rectTop = r.top;
          f.rectWidth = r.width;
          f.rectHeight = r.height;
          if (typeof f.clientX === "number" && f.offsetX === undefined) {
            f.offsetX = f.clientX - r.left;
          }
          if (typeof f.clientY === "number" && f.offsetY === undefined) {
            f.offsetY = f.clientY - r.top;
          }
        }
      } catch {
        // Ignore exotic host target errors.
      }
    }
  }
  return { $event: f };
}

function sanitizeSandboxCallbackArg(arg: unknown, depth = 0): unknown {
  if (depth > 4) return undefined;
  if (arg === null || typeof arg === "boolean" || typeof arg === "string") return arg;
  if (typeof arg === "number") return Number.isFinite(arg) ? arg : null;
  if (typeof arg !== "object") return undefined;
  // React SyntheticEvent or native DOM Event
  if (
    ("nativeEvent" in arg && "target" in arg && typeof (arg as StaticEventLike).type === "string") ||
    ("target" in arg && "currentTarget" in arg && typeof (arg as StaticEventLike).type === "string")
  ) {
    return extractVNodeEventArgument(arg as StaticEventLike);
  }
  // Drop DOM Nodes, Windows, Errors with host stacks, and non-plain objects (Base UI eventDetails, etc.)
  if (Array.isArray(arg)) {
    const lim = Math.min(arg.length, MAX_VNODE_ARRAY_PROP_LENGTH);
    const out: unknown[] = [];
    for (let i = 0; i < lim; i++) {
      const item = sanitizeSandboxCallbackArg(arg[i], depth + 1);
      if (item !== undefined) out.push(item);
    }
    return out;
  }
  if (!isPlainObject(arg)) return undefined;
  const out: Record<string, unknown> = {};
  const keys = Object.keys(arg).slice(0, 32);
  for (const k of keys) {
    if (FORBIDDEN_IDENTIFIER_NAMES.has(k) || k === "event" || k === "nativeEvent") continue;
    const val = sanitizeSandboxCallbackArg((arg as Record<string, unknown>)[k], depth + 1);
    if (val !== undefined) setOwnProp(out, k, val);
  }
  return out;
}

export function toVNodeSandboxArgs(args: readonly unknown[]): unknown[] {
  const out: unknown[] = [];
  for (let i = 0; i < args.length; i++) {
    const sanitized = sanitizeSandboxCallbackArg(args[i], 0);
    if (sanitized !== undefined) out.push(sanitized);
  }
  return out;
}

/** Binds safe bubble-only VNode `events` entries to `on<Event>` callback functions for any renderer. */
export function bindVNodeEvents(
  rawEvents: unknown,
  nodeId: string,
  dispatch?: (handlerId: string, args: readonly unknown[], sourceNodeId: string) => boolean | "queued" | void,
): Record<string, (...args: unknown[]) => boolean | "queued" | void> {
  const out: Record<string, (...args: unknown[]) => boolean | "queued" | void> = {};
  if (!dispatch || !isPlainObject(rawEvents)) return out;
  for (const [ev, handlerId] of Object.entries(rawEvents)) {
    if (isAllowedVNodeEvent(ev) && typeof handlerId === "string" && SAFE_ID_RE.test(handlerId)) {
      out[`on${ev.charAt(0).toUpperCase()}${ev.slice(1)}`] = (...args: unknown[]) =>
        dispatch(handlerId, toVNodeSandboxArgs(args), nodeId);
    }
  }
  return out;
}

export function collectVNodeIds(root: VNode): string[] {
  const ids: string[] = [];
  function walk(node: VNode): void {
    if (typeof node === "string") return;
    ids.push(node.id);
    if (node.slots) {
      for (const slotName of Object.keys(node.slots).sort(compareCodePoints)) {
        for (const child of node.slots[slotName]!) walk(child);
      }
    }
    if (node.children) {
      for (const child of node.children) walk(child);
    }
  }
  walk(root);
  return ids;
}
