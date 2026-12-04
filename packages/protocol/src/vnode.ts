import {
  FORBIDDEN_IDENTIFIER_NAMES,
  MAX_VNODE_COUNT,
  MAX_VNODE_DEPTH,
} from "./constants.js";
import {
  ALLOWED_PSEUDO_ELEMENTS,
  FORBIDDEN_CSS_PROPERTIES,
  MAX_DATA_IMAGE_CHARS,
  MAX_INLINE_IMAGE_PIXELS,
  MAX_INLINE_IMAGE_SIDE,
  MAX_STYLE_PROPS,
  MAX_STYLE_TEXT,
  cssPlain,
  cssResources,
  cssShape,
  decodeCssEscapes,
  extractStyleKeyframes,
  hasUnsafeCssValue,
  inlineImage,
  isForbiddenCssProperty,
  renameAnimations,
  sanitizeStyleObject,
  scopeCss,
  stripCssCommentsOutsideStrings,
} from "./css.js";
import type {
  CssResources,
  CssShape,
  SanitizeStyleOptions,
  SanitizeStyleResult,
  ScopedCss,
} from "./css.js";
import type {
  SchemaDiagnostic,
  SchemaValidationResult,
  VElement,
  VNode,
  VNodeCatalogPolicy,
  VNodeComponentPolicy,
  VNodePropSchema,
} from "./types.js";
import { compareCodePoints, hasLoneSurrogate, isPlainObject } from "./value.js";

export {
  ALLOWED_PSEUDO_ELEMENTS,
  FORBIDDEN_CSS_PROPERTIES,
  MAX_DATA_IMAGE_CHARS,
  MAX_INLINE_IMAGE_PIXELS,
  MAX_INLINE_IMAGE_SIDE,
  MAX_STYLE_PROPS,
  MAX_STYLE_TEXT,
  cssPlain,
  cssResources,
  cssShape,
  decodeCssEscapes,
  extractStyleKeyframes,
  hasUnsafeCssValue,
  inlineImage,
  isForbiddenCssProperty,
  isPlainObject,
  renameAnimations,
  sanitizeStyleObject,
  scopeCss,
  stripCssCommentsOutsideStrings,
};
export type {
  CssResources,
  CssShape,
  SanitizeStyleOptions,
  SanitizeStyleResult,
  ScopedCss,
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

/** Max total expanded DOM instances permitted from SVG `<use>` references inside a single `<svg>`. */
export const MAX_SVG_USE_EXPANDED = 500;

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

/** Controlled SVG tags permitted in V2 VNode trees (no script/foreignObject/SMIL/image/feImage). */
export const CONTROLLED_SVG_TAGS: ReadonlySet<string> = new Set([
  "svg",
  "g",
  "defs",
  "symbol",
  "use",
  "clipPath",
  "mask",
  "pattern",
  "marker",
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
  "pattern",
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
  "strokeDasharray",
  "strokeDashoffset",
  "opacity",
  "fillOpacity",
  "strokeOpacity",
  "fillRule",
  "clipRule",
  "clipPath",
  "mask",
  "markerStart",
  "markerMid",
  "markerEnd",
  "patternUnits",
  "patternContentUnits",
  "markerWidth",
  "markerHeight",
  "refX",
  "refY",
  "orient",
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
]);

const PASCAL_TAG_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
const SAFE_PROP_KEY_RE = /^(?:[a-zA-Z][a-zA-Z0-9]{0,47}|aria-[a-z][a-z0-9-]{0,31}|data-testid)$/;
const SAFE_EVENT_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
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
  if (allowVarAndUrl && SAFE_LOCAL_URL_REF_RE.test(raw)) return true;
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

export function isSafeLocalHashRef(raw: string): boolean {
  return SAFE_LOCAL_HASH_RE.test(raw);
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

export function scopeElementId(prefix: string, rawId: string): string | null {
  if (typeof rawId !== "string" || !SAFE_ELEMENT_ID_RE.test(rawId)) return null;
  if (!prefix) return rawId;
  const scoped = `${prefix}${rawId}`;
  if (scoped.length <= 64 && SAFE_ELEMENT_ID_RE.test(scoped)) return scoped;
  return `${prefix}h_${computeSourceHash(rawId)}`;
}

export function scopeIdList(raw: string, prefix: string): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1_024 || hasLoneSurrogate(raw)) {
    return "";
  }
  const ids = raw.split(/\s+/).filter((id) => SAFE_ELEMENT_ID_RE.test(id)).slice(0, 16);
  if (ids.length === 0) return "";
  return prefix ? ids.map((id) => scopeElementId(prefix, id) ?? id).join(" ") : ids.join(" ");
}

function hasDangerousScheme(raw: string): boolean {
  return DANGEROUS_ATTR_SCHEME_RE.test(raw.replace(/[\s\p{C}]/gu, ""));
}

const STRING_ONLY_SVG_PROPS: ReadonlySet<string> = new Set([
  "id",
  "className",
  "href",
  "clipPath",
  "mask",
  "markerStart",
  "markerMid",
  "markerEnd",
  "fill",
  "stroke",
  "stopColor",
]);

function isSafeSvgPropValue(key: string, value: unknown, tag?: string): boolean {
  if (key === "style") {
    const res = sanitizeStyleObject(value);
    return res !== null && !res.truncated && res.dropped.length === 0;
  }
  if (STRING_ONLY_SVG_PROPS.has(key) && typeof value !== "string") return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  if (typeof value !== "string") return false;
  if (value.length > 8_192 || hasLoneSurrogate(value)) return false;

  if (key === "href") {
    return Boolean(tag && SVG_FRAGMENT_REF_TAGS.has(tag)) && SAFE_LOCAL_HASH_RE.test(value);
  }
  if (
    key === "clipPath" ||
    key === "mask" ||
    key === "markerStart" ||
    key === "markerMid" ||
    key === "markerEnd"
  ) {
    return value.length <= MAX_SVG_PAINT_LENGTH && SAFE_LOCAL_URL_REF_RE.test(value);
  }
  if (key === "fill" || key === "stroke" || key === "stopColor") {
    return isSafeSvgPaintValue(value, true);
  }
  if (key === "id") {
    return SAFE_ELEMENT_ID_RE.test(value);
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
  options: { readonly allowExternalImageUrls?: boolean } = {},
): boolean {
  if (!isSafeHtmlAttrKey(key)) return false;
  if (key === "style") {
    const res = sanitizeStyleObject(value);
    return res !== null && !res.truncated && res.dropped.length === 0;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return false;
    return (
      key !== "href" &&
      key !== "src" &&
      key !== "cite" &&
      key !== "id" &&
      key !== "className" &&
      key !== "type" &&
      !ID_LIST_HTML_ATTRS.has(key)
    );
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
  if (typeof value !== "string") return false;
  if (hasLoneSurrogate(value)) return false;
  if (key === "src") {
    if (tag !== "img") return false;
    if (inlineImage(value) !== undefined) return true;
    return options.allowExternalImageUrls === true && isSafeHttpUrl(value);
  }
  if (value.length > MAX_VNODE_STRING_PROP_LENGTH || hasDangerousScheme(value)) return false;
  if (key === "href") {
    return tag === "a" && (isSafeHttpUrl(value) || SAFE_LOCAL_HASH_RE.test(value));
  }
  if (key === "cite") {
    return CITE_TAGS.has(tag) && isSafeHttpUrl(value);
  }
  if (key === "id") return SAFE_ELEMENT_ID_RE.test(value);
  if (key === "name") return NAME_SCOPED_HTML_TAGS.has(tag) && SAFE_ELEMENT_ID_RE.test(value);
  if (key === "className") return value.length <= 2_048;
  if (ID_LIST_HTML_ATTRS.has(key)) {
    return (
      value.length <= 1_024 &&
      value.split(/\s+/).filter(Boolean).every((id) => SAFE_ELEMENT_ID_RE.test(id))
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
  readonly allowedImageOrigins?: readonly string[];
}

export interface PreparedHtmlProps {
  readonly props: Record<string, unknown>;
  readonly dropElement: boolean;
  readonly blockedImage: boolean;
  readonly imageAlt: string;
  readonly isTextInput: boolean;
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
  const classOf = (name: string) => `${prefix}c-${name}`;
  const idScope = (id: string) => scopeElementId(prefix, id) ?? `${prefix}${id}`;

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
      if (k === "style") {
        const res = sanitizeStyleObject(v, {
          scopePrefix: prefix,
          idScope,
          keyframes: opts.keyframes,
        });
        if (res && !res.truncated && Object.keys(res.style).length > 0) {
          out.style = res.style;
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
        if (typeof v === "string") {
          const scoped = scopeElementId(prefix, v);
          if (scoped) out.id = scoped;
        }
        continue;
      }
      if (k === "name") {
        if (NAME_SCOPED_HTML_TAGS.has(tag) && typeof v === "string") {
          const scoped = scopeElementId(prefix, v);
          if (scoped) out.name = scoped;
        }
        continue;
      }
      if (ID_LIST_HTML_ATTRS.has(k)) {
        if (typeof v === "string") {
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
          } else if (SAFE_LOCAL_HASH_RE.test(v)) {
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
  return { props: out, dropElement: false, blockedImage, imageAlt, isTextInput };
}

/**
 * Analyzes `<use href="#id">` reference graphs across an entire card tree (including
 * cross-`<svg>` references and `slots`) and returns the exact set of unsafe `<use>` element
 * references (cycles, nested `<use>` inside any `<use>` target, or `<use>` instances that
 * would push total expanded nodes past `maxExpanded`).
 */
export function findUnsafeSvgUseNodes(
  roots: unknown,
  maxExpanded = MAX_SVG_USE_EXPANDED,
): { readonly unsafe: WeakSet<object>; readonly count: number } {
  const unsafe = new WeakSet<object>();
  let count = 0;

  const byId = new Map<string, Record<string, unknown>>();
  const uses: Array<{ readonly el: Record<string, unknown>; readonly targetId: string }> = [];

  const indexTree = (node: unknown, depth: number, inSvg: boolean): void => {
    if (depth > MAX_VNODE_DEPTH || !isPlainObject(node)) return;
    if (hasAnyOwnAccessor(node) !== null) return;
    const tag = typeof node.tag === "string" ? node.tag : "";
    const nowSvg = inSvg || tag === "svg";
    if (nowSvg) {
      const props = isPlainObject(node.props) ? node.props : null;
      if (props && hasAnyOwnAccessor(props) === null) {
        const id = props.id;
        if (typeof id === "string" && SAFE_ELEMENT_ID_RE.test(id) && !byId.has(id)) {
          byId.set(id, node);
        }
        if (tag === "use") {
          const href = props.href;
          if (typeof href === "string" && SAFE_LOCAL_HASH_RE.test(href.trim())) {
            uses.push({ el: node, targetId: href.trim().slice(1) });
          }
        }
      }
    }
    if (Array.isArray(node.children)) {
      const lim = Math.min(node.children.length, MAX_VNODE_COUNT);
      for (let i = 0; i < lim; i++) {
        if (!hasArrayIndexAccessor(node.children, i)) indexTree(node.children[i], depth + 1, nowSvg);
      }
    }
    if (!nowSvg && isPlainObject(node.slots) && hasAnyOwnAccessor(node.slots) === null) {
      for (const list of Object.values(node.slots)) {
        if (Array.isArray(list)) {
          const lim = Math.min(list.length, MAX_VNODE_COUNT);
          for (let i = 0; i < lim; i++) {
            if (!hasArrayIndexAccessor(list, i)) indexTree(list[i], depth + 1, false);
          }
        }
      }
    }
  };
  if (Array.isArray(roots)) {
    const lim = Math.min(roots.length, MAX_VNODE_COUNT);
    for (let i = 0; i < lim; i++) {
      if (!hasArrayIndexAccessor(roots, i)) indexTree(roots[i], 0, false);
    }
  } else {
    indexTree(roots, 0, false);
  }
  if (uses.length === 0) return { unsafe, count };

  const measureTarget = (node: Record<string, unknown>, depth: number): { hasUse: boolean; size: number } => {
    if (depth > MAX_VNODE_DEPTH) return { hasUse: false, size: maxExpanded + 1 };
    if (node.tag === "use") return { hasUse: true, size: 1 };
    let size = 1;
    let hasUse = false;
    if (Array.isArray(node.children)) {
      const lim = Math.min(node.children.length, MAX_VNODE_COUNT);
      for (let i = 0; i < lim; i++) {
        if (hasArrayIndexAccessor(node.children, i)) continue;
        const c = node.children[i];
        if (!isPlainObject(c)) continue;
        const sub = measureTarget(c, depth + 1);
        if (sub.hasUse) hasUse = true;
        size += sub.size;
        if (size > maxExpanded) break;
      }
    }
    return { hasUse, size };
  };

  const targetInfo = new Map<string, { hasUse: boolean; size: number }>();
  let totalExpanded = 0;
  for (const u of uses) {
    const target = byId.get(u.targetId);
    if (!target) continue;
    let info = targetInfo.get(u.targetId);
    if (!info) {
      info = measureTarget(target, 0);
      targetInfo.set(u.targetId, info);
    }
    if (info.hasUse || totalExpanded + info.size > maxExpanded) {
      unsafe.add(u.el);
      count++;
    } else {
      totalExpanded += info.size;
    }
  }
  return { unsafe, count };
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
  const idScope = (id: string) => scopeElementId(scopePrefix, id) ?? `${scopePrefix}${id}`;
  const scoped = scopeCss(rawCss, `${scopePrefix}root`, scopePrefix, classOf, idScope);
  if (!scoped.css.trim()) return "";
  return `@layer sprout-host,sprout-guest;\n@layer sprout-guest{\n${scoped.css}\n}`;
}

const SVG_URL_PROPS_SET: ReadonlySet<string> = new Set([
  "fill",
  "stroke",
  "stopColor",
  "clipPath",
  "mask",
  "markerStart",
  "markerMid",
  "markerEnd",
]);

export interface PrepareSvgPropsOptions {
  readonly scopePrefix: string;
  readonly keyframes?: readonly string[];
  readonly prevalidated?: boolean;
  readonly policy: VNodeCatalogPolicy;
  readonly id: string;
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
  const classOf = (c: string) => `${prefix}c-${c}`;
  const idScope = (id: string) => scopeElementId(prefix, id) ?? `${prefix}${id}`;

  for (const [k, rawVal] of Object.entries(rawProps)) {
    if (!ALLOWED_SVG_PROPS.has(k) || (tag === "svg" && k === "transform")) continue;
    if (k === "style") {
      const res = sanitizeStyleObject(rawVal, {
        scopePrefix: prefix,
        idScope,
        keyframes: opts.keyframes,
      });
      if (res && !res.truncated && Object.keys(res.style).length > 0) out.style = res.style;
      continue;
    }
    const ok =
      opts.prevalidated ||
      validateVNodeTree(
        tag === "svg"
          ? { id: opts.id, tag, props: { [k]: rawVal } }
          : { id: "_s", tag: "svg", children: [{ id: opts.id, tag, props: { [k]: rawVal } }] },
        opts.policy,
      ).ok;
    if (!ok) continue;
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
      if (!SVG_FRAGMENT_REF_TAGS.has(tag) || !SAFE_LOCAL_HASH_RE.test(v.trim())) continue;
      const scoped = scopeElementId(prefix, v.trim().slice(1));
      if (!scoped) continue;
      v = `#${scoped}`;
    } else if (SVG_URL_PROPS_SET.has(k) && typeof v === "string") {
      const m = SAFE_LOCAL_URL_REF_RE.exec(v.trim());
      if (m) {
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
  readonly linksBlocked?: boolean;
  readonly id: string;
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
  const classOf = (c: string) => `${prefix}c-${c}`;
  const idScope = (id: string) => scopeElementId(prefix, id) ?? `${prefix}${id}`;

  for (const [k, v] of Object.entries(rawProps)) {
    if (k.startsWith("$") || !isSafeVNodePropKey(k)) continue;
    if (k === "style" && !Object.hasOwn(schemaMap, "style")) {
      const res = sanitizeStyleObject(v, {
        scopePrefix: prefix,
        idScope,
        keyframes: opts.keyframes,
      });
      if (res && !res.truncated && Object.keys(res.style).length > 0) out.style = res.style;
      continue;
    }
    if (k === "className" && !Object.hasOwn(schemaMap, "className")) {
      if (typeof v === "string") {
        const cls = sanitizeClassName(v, classOf);
        if (cls) out.className = cls;
      }
      continue;
    }
    if (!Object.hasOwn(schemaMap, k)) continue;
    const propSchema = schemaMap[k];
    if (!propSchema || Array.isArray(propSchema)) continue;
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
    out[k] = Array.isArray(v) ? [...v] : v;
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

  if (isPlainObject(propSchema) && "arrayOf" in propSchema && typeof propSchema.arrayOf === "string") {
    const elemType = propSchema.arrayOf;
    if (
      !Array.isArray(value) ||
      value.length > MAX_VNODE_ARRAY_PROP_LENGTH ||
      (elemType !== "string" && elemType !== "number" && elemType !== "boolean")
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
            : typeof item === "boolean";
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
  const diagnostics: SchemaDiagnostic[] = [];
  let nodeCount = 0;

  function visit(
    node: unknown,
    path: string,
    depth: number,
    inSvg: boolean,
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
          if (isSvgTag) {
            if (!ALLOWED_SVG_PROPS.has(key) || (node.tag === "svg" && key === "transform")) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "FORBIDDEN_VNODE_PROP",
                message: `SVG prop "${key}" is not allowed on <${String(node.tag)}>.`,
              });
              continue;
            }
            if (!isSafeSvgPropValue(key, val, String(node.tag))) {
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
            // All registered catalog components may accept optional sanitized `style` and `className`.
            if (key === "style" && !Object.hasOwn(componentPolicy, "style")) {
              const res = sanitizeStyleObject(val);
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
              if (typeof val !== "string" || val.length > 2_048 || hasLoneSurrogate(val)) {
                diagnostics.push({
                  path: `${path}.props.className`,
                  code: "INVALID_VNODE_PROP_VALUE",
                  message: `Prop "className" on <${String(node.tag)}> must be a valid string.`,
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
            if (!propSchema || Array.isArray(propSchema)) {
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
      if (!isPlainObject(node.events)) {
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
            !SAFE_EVENT_KEY_RE.test(evKey) ||
            FORBIDDEN_IDENTIFIER_NAMES.has(evKey) ||
            typeof handlerId !== "string" ||
            !SAFE_ID_RE.test(handlerId)
          ) {
            diagnostics.push({
              path: `${path}.events.${evKey}`,
              code: "INVALID_VNODE_EVENTS",
              message: `Event "${evKey}" must map to a valid handlerId.`,
            });
          }
        }
      }
    }

    const nextInSvg = inSvg || isSvgTag;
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
          if (typeof child !== "string" || hasLoneSurrogate(child)) {
            diagnostics.push({
              path: `${path}.children[${i}]`,
              code: "FORBIDDEN_VNODE_CHILD",
              message: `<${String(node.tag)}> permits plain string children only.`,
            });
            continue;
          }
          cssCombined += child;
        }
        if (node.tag === "style") {
          if (cssCombined.length > MAX_STYLE_TEXT || scopeCss(cssCombined, "", "").droppedCount > 0) {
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
            nextParentTag,
            nextAncestors,
          );
        }
      }
    }
  }

  try {
    visit(root, "$", 0, false, null, []);
    if (diagnostics.length < 20 && findUnsafeSvgUseNodes(root).count > 0) {
      diagnostics.push({
        path: "$",
        code: "VNODE_MAX_NODES",
        message: `SVG tree contains nested or over-limit <use> expansion (max ${MAX_SVG_USE_EXPANDED} expanded nodes).`,
      });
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

function clonePlainPrimitiveArray(raw: readonly unknown[]): unknown[] | null {
  const len = Math.min(raw.length, MAX_VNODE_ARRAY_PROP_LENGTH);
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) {
    const entry = readPlainArrayItem(raw, i);
    if (!entry.ok) return null;
    const v = entry.value;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
      out.push(v);
    } else {
      return null;
    }
  }
  return out;
}

export const MAX_VNODE_KEYS_PER_MAP = 256;

function snapshotVNodeWithState(
  raw: unknown,
  state: { nodes: number; readonly maxDepth: number; readonly maxNodes: number; readonly limits: VNodeLimits },
): VNode | null {
  function clone(node: unknown, depth: number): VNode | null {
    if (depth > state.maxDepth || ++state.nodes > state.maxNodes) return null;
    if (typeof node === "string") return node;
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
          } else if (Array.isArray(v)) {
            const clonedArr = clonePlainPrimitiveArray(v);
            if (clonedArr !== null) props[k] = clonedArr;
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
): { readonly nodes: VNode[]; readonly keyframes: string[]; readonly unsafeSvgUses: WeakSet<object> } {
  const maxDepth = limits.maxDepth ?? MAX_VNODE_DEPTH;
  const maxNodes = limits.maxNodes ?? MAX_VNODE_COUNT;
  let len = 0;
  try {
    if (!Array.isArray(rawNodes)) return { nodes: [], keyframes: [], unsafeSvgUses: new WeakSet() };
    len = Math.min(rawNodes.length, maxNodes);
  } catch {
    return { nodes: [], keyframes: [], unsafeSvgUses: new WeakSet() };
  }
  const state = { nodes: 0, maxDepth, maxNodes, limits };
  const out: VNode[] = [];
  for (let i = 0; i < len && state.nodes < maxNodes; i++) {
    const entry = readPlainArrayItem(rawNodes, i);
    if (!entry.ok) continue;
    const cloned = snapshotVNodeWithState(entry.value, state);
    if (cloned !== null) out.push(cloned);
  }
  return {
    nodes: out,
    keyframes: collectVNodeStyleKeyframes(out),
    unsafeSvgUses: findUnsafeSvgUseNodes(out).unsafe,
  };
}

export interface StaticEventLike {
  readonly type?: unknown;
  readonly nativeEvent?: unknown;
  readonly target?: unknown;
}

const STR_EV_KEYS = ["key", "code"] as const;
const BOOL_EV_KEYS = ["altKey", "ctrlKey", "metaKey", "shiftKey", "repeat"] as const;
const NUM_EV_KEYS = ["button", "clientX", "clientY"] as const;

/** Extracts safe scalar DOM event fields for sandbox dispatch (zero DOM/React globals). */
export function extractVNodeEventArgument(event: StaticEventLike): {
  readonly $event: Record<string, string | number | boolean>;
} {
  const f: Record<string, string | number | boolean> = {};
  const native = (event.nativeEvent ?? {}) as Record<string, unknown>;
  const target = event.target as { value?: unknown; checked?: unknown } | null;
  if (typeof event.type === "string") f.type = event.type;
  if (typeof target?.value === "string") f.value = target.value;
  if (typeof target?.checked === "boolean") f.checked = target.checked;
  for (const k of STR_EV_KEYS) if (typeof native[k] === "string") f[k] = native[k] as string;
  for (const k of BOOL_EV_KEYS) if (typeof native[k] === "boolean") f[k] = native[k] as boolean;
  for (const k of NUM_EV_KEYS) {
    const v = native[k];
    if (typeof v === "number" && Number.isFinite(v)) f[k] = v;
  }
  return { $event: f };
}

export function toVNodeSandboxArgs(args: readonly unknown[]): unknown[] {
  return args.map((a) =>
    a !== null &&
    typeof a === "object" &&
    "nativeEvent" in a &&
    "target" in a &&
    typeof (a as StaticEventLike).type === "string"
      ? extractVNodeEventArgument(a as StaticEventLike)
      : a,
  );
}

/** Binds safe VNode `events` entries to `on<Event>` callback functions for any renderer. */
export function bindVNodeEvents(
  rawEvents: unknown,
  nodeId: string,
  dispatch?: (handlerId: string, args: readonly unknown[], sourceNodeId: string) => boolean | void,
): Record<string, (...args: unknown[]) => boolean | void> {
  const out: Record<string, (...args: unknown[]) => boolean | void> = {};
  if (!dispatch || !isPlainObject(rawEvents)) return out;
  for (const [ev, handlerId] of Object.entries(rawEvents)) {
    if (SAFE_EVENT_KEY_RE.test(ev) && typeof handlerId === "string" && SAFE_ID_RE.test(handlerId)) {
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
