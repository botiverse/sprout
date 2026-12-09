/**
 * Sprout V2 VNode Allowlists, Security Limits, Patterns, and Diagnostic Codes.
 */
import type { CssShapeBudget } from "../css.js";

export const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
export const SVG_CONTAINER_TAGS: ReadonlySet<string> = new Set(["clipPath"]);
export const SVG_GRADIENT_TAGS: ReadonlySet<string> = new Set(["linearGradient", "radialGradient"]);
export const SVG_PAINT_ATTR_NAMES: readonly string[] = ["fill", "stroke", "stopColor"];

export const VNODE_DIAGNOSTIC_CODE = {
  MISSING_VNODE_CATALOG: "MISSING_VNODE_CATALOG",
  INVALID_VNODE_CATALOG: "INVALID_VNODE_CATALOG",
  VNODE_MAX_DEPTH: "VNODE_MAX_DEPTH",
  VNODE_MAX_NODES: "VNODE_MAX_NODES",
  VNODE_MAX_TEXT: "VNODE_MAX_TEXT",
  VNODE_MAX_PROPS: "VNODE_MAX_PROPS",
  INVALID_VNODE: "INVALID_VNODE",
  UNKNOWN_VNODE_KEY: "UNKNOWN_VNODE_KEY",
  INVALID_VNODE_ID: "INVALID_VNODE_ID",
  INVALID_VNODE_TAG: "INVALID_VNODE_TAG",
  FORBIDDEN_VNODE_TAG: "FORBIDDEN_VNODE_TAG",
  UNREGISTERED_VNODE_TAG: "UNREGISTERED_VNODE_TAG",
  INVALID_VNODE_PARENT: "INVALID_VNODE_PARENT",
  FORBIDDEN_VNODE_CHILD: "FORBIDDEN_VNODE_CHILD",
  INVALID_VNODE_PROPS: "INVALID_VNODE_PROPS",
  FORBIDDEN_VNODE_PROP: "FORBIDDEN_VNODE_PROP",
  UNDECLARED_VNODE_PROP: "UNDECLARED_VNODE_PROP",
  INVALID_VNODE_PROP_VALUE: "INVALID_VNODE_PROP_VALUE",
  INVALID_VNODE_STYLE: "INVALID_VNODE_STYLE",
  UNSAFE_VNODE_URL: "UNSAFE_VNODE_URL",
  INVALID_VNODE_EVENTS: "INVALID_VNODE_EVENTS",
  FORBIDDEN_VNODE_EVENTS: "FORBIDDEN_VNODE_EVENTS",
  INVALID_VNODE_SLOTS: "INVALID_VNODE_SLOTS",
  INVALID_VNODE_CHILDREN: "INVALID_VNODE_CHILDREN",
} as const;

export type VNodeDiagnosticCode = (typeof VNODE_DIAGNOSTIC_CODE)[keyof typeof VNODE_DIAGNOSTIC_CODE];

export const MAX_VNODE_DIAGNOSTICS = 20;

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
export const NUMERIC_HTML_ATTRS: ReadonlySet<string> = new Set([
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
export const PASSTHROUGH_URL_PROPS: ReadonlySet<string> = new Set(["href", "url", "to", "cite"]);
export const PASSTHROUGH_IMAGE_PROPS: ReadonlySet<string> = new Set(["src", "avatar", "avatarSrc", "image", "imageSrc"]);

export const FORBIDDEN_JSON_DATA_KEYS: ReadonlySet<string> = new Set([
  "dangerouslysetinnerhtml",
  "innerhtml",
  "outerhtml",
  "srcdoc",
]);

export const PASCAL_TAG_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
export const SAFE_PROP_KEY_RE = /^(?:[a-zA-Z][a-zA-Z0-9]{0,47}|aria-[a-z][a-z0-9-]{0,31}|data-testid)$/;
export const SAFE_SLOT_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
export const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]{0,63}$/;
export const SAFE_ELEMENT_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
export const SAFE_LOCAL_URL_REF_RE = /^url\(#([A-Za-z_][A-Za-z0-9_-]{0,63})\)$/;
export const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
export const SAFE_NAMED_COLOR_RE = /^[a-z]{3,20}$/;
export const SAFE_COLOR_FUNC_BODY_RE = /^[0-9.,% /+-]{1,96}$/;
export const SAFE_TOKEN_NAME_RE = /^--sprout-[a-z0-9-]{1,48}$/;

export const MAX_SVG_PAINT_LENGTH = 128;
export const MAX_VNODE_STRING_PROP_LENGTH = 4_096;
export const MAX_VNODE_ARRAY_PROP_LENGTH = 256;


export const ALLOWED_VNODE_ELEMENT_KEYS: ReadonlySet<string> = new Set([
  "id",
  "tag",
  "props",
  "slots",
  "events",
  "children",
]);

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

export const SAFE_ARIA_ATTR_RE = /^aria-[a-z][a-z0-9-]{0,31}$/;
export const SAFE_CLASS_TOKEN_RE = /^-?[A-Za-z_][\w-]{0,63}$/;
export const SAFE_LOCAL_HASH_RE = /^#([A-Za-z_][A-Za-z0-9_-]{0,63})$/;
export const DANGEROUS_ATTR_SCHEME_RE = /(?:javascript|vbscript)\s*:|data\s*:\s*text\/html/i;
export const BUTTON_TYPES: ReadonlySet<string> = new Set(["button", "submit", "reset"]);
export const OL_TYPES: ReadonlySet<string> = new Set(["1", "a", "A", "i", "I"]);
export const DIR_VALUES: ReadonlySet<string> = new Set(["ltr", "rtl", "auto"]);
export const TH_SCOPES: ReadonlySet<string> = new Set(["row", "col", "rowgroup", "colgroup"]);
export const CITE_TAGS: ReadonlySet<string> = new Set(["blockquote", "q", "del", "ins"]);
export const READONLY_HTML_FORM_TAGS: ReadonlySet<string> = new Set([
  "button",
  "input",
  "textarea",
  "select",
  "fieldset",
]);


export const STRING_ONLY_SVG_PROPS: ReadonlySet<string> = new Set([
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


export const MAX_FRAME_PROP_CHARS = 262_144;


export const MAX_VNODE_KEYS_PER_MAP = 256;
