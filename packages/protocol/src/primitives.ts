/**
 * Profiles, and the portable primitives.
 *
 * A surface has exactly one profile. The host chooses it when it creates the surface;
 * nothing the guest sends (its `g`, its tags, its props) changes it.
 *
 *  - "portable/1": a lower-case tag is drawn only when it is one of the portable
 *    primitives below, and then with exactly the props, style properties and events this
 *    file gives it; anything else of it is dropped with a diagnostic. Such a node is
 *    kind "p". A catalog may register other lower-case names (more SVG elements): those
 *    are kind "c", like every catalog component, and are not claimed to be portable. Any
 *    other lower-case tag is refused (UNSUPPORTED_CAPABILITY).
 *  - "web-open/1": a lower-case tag is the HTML / SVG element itself, checked by the
 *    catalog's open policy (the floor, an event allow-list). Every such node is kind
 *    "h", also `div` and `svg`. A host that cannot draw HTML does not offer this profile.
 * Catalog components are kind "c" in both.
 *
 * PORTABLE_PRIMITIVES is version "portable-primitives/1": the contract ruled in SPEC
 * section 15, item 9 (a draft until it is frozen). It says what can be declared and
 * validated the same way everywhere; it does not say every platform has implemented it
 * (a host that has not answers UNSUPPORTED_CAPABILITY). Adding a primitive, a prop or a
 * style property is a new version, with vectors for both ends.
 * `schema/genui.primitives.v1.json` holds the same data for other languages
 * (tests/protocol.test.ts keeps the two equal).
 *
 * VERSIONS. "portable-primitives/2" (PORTABLE_PRIMITIVES_2, schema/genui.primitives.v2.json,
 * vectors/portable-semantic.v2.json) is /1 and one addition: a span's `opacity` (below).
 * The version is the HOST's choice per surface (`primitivesVersion`, beside `profile`),
 * "portable-primitives/1" when it does not say; nothing in a frame chooses it, the tree
 * protocol and the guest ABI are the same for both. An identifier never changes what it
 * draws: under /1 a span's opacity is dropped (PROP_DROPPED) as it always was. An end
 * that does not know the version it is asked for says so (it does not fall back to the
 * one it knows): `portablePrimitives()` answers null, a validator refuses the frame, a
 * session refuses the configuration. PRIMITIVES_VERSIONS is what this implementation knows.
 * SPAN OPACITY (/2 only). `opacity` of a span is a finite number 0..1, default 1; a value
 * out of range is dropped, not clamped. It is GROUP opacity: the span's content (its
 * glyphs, their decorations, the spans inside it) is composited as one layer and that
 * layer is drawn with the opacity, as CSS `opacity` does. It is not the alpha of a
 * colour: where glyphs or a decoration overlap, the overlap is not darker; a colour's own
 * alpha (`#11223380`) stays the colour's and is applied once, inside the layer. Nested
 * spans are layers in layers (0.5 in 0.5 shows 0.25 of the inner content). It changes no
 * layout (the run is laid out as without it, also across lines), no hit area and nothing
 * for accessibility: `opacity: 0` is not `hidden`, the text is still there, clickable
 * and read. It is the span's own and is not inherited as a text style. A platform that
 * can only change the colour of a run must not approximate it: it declares /2 unsupported.
 *
 * LAYOUT (div). A div is a border-box flex container: by default a column, its items
 * stretched across it, packed at the start, no gap, no padding, no border, opaque. There
 * is no margin, no wrap, no grow / shrink / basis, no alignSelf, no overflow, no block
 * display: a row does not wrap and does not shrink its items; what does not fit is cut by
 * the surface's own boundary. A size that is not declared comes from the content and the
 * parent's constraint. `gap` is between neighbouring items; `space-between` shares the
 * free space (never negative) between items, and is `start` for one item. A side's padding
 * (paddingTop ...) wins over `padding`. `hidden: true` is `style.display: "none"`: no
 * layout, no paint, no events.
 * TEXT. In a div, a run of neighbouring strings and spans, in any mix, is ONE text item: a
 * single flow of inline text that ends only at a child that is not text (a div, an svg, a
 * component, a notice). `text <span>x</span> text` is one item, not three: the span is a
 * run inside the flow (its style, its click area and its accessible role stay its own),
 * never a flex item, and the div's gap is not put between the runs. `portableItems`
 * below is that rule. A span is a run of text: it holds strings and spans only. Text styles (color, fontSize,
 * fontWeight, fontStyle, textDecoration, lineHeight, textAlign) are inherited from a div
 * by the text under it; a span takes only those.
 * UNITS. Every box length (gap, sizes, padding, border) is a JSON number, finite, in
 * 0..MAX_BOX_LENGTH: CSS px on the web, dp in Compose. fontSize and lineHeight are
 * numbers too: CSS px on the web, sp in Compose; lineHeight is the absolute height of a
 * line, NOT a multiplier. A string ("12px", "50%", "1em", "auto", "calc(...)", also "12")
 * is not a length. Nothing is clamped or cut: a value outside its range is dropped with
 * PROP_DROPPED.
 * COMBINATIONS (PORTABLE_STYLE_RULES). A style whose values contradict each other is
 * dropped as a whole (the `style` prop, one PROP_DROPPED), so that two platforms never
 * resolve it differently.
 * SVG. Coordinates and sizes are user units of the viewBox (a JSON number; coordinates
 * may be negative; radii, sizes and strokeWidth may not). svg holds g / shapes / text /
 * linearGradient; g holds g / shapes / text; linearGradient holds stop; text holds
 * strings. Colours: `color` and `svgPaint` (catalog.ts). `url(#id)` must name a
 * linearGradient of the same svg root. A transform is translate / scale / rotate with
 * plain numbers, composed as SVG does (column vectors: "translate(10,0) scale(2)" maps
 * (1,0) to (12,0)). PORTABLE_DEFAULTS has the values that apply when nothing is given.
 */

import type { ComponentSpec, PropSchema } from "./catalog";
import type { VNode } from "./frame";
import { MAX_ARIA_LABEL_CHARS, MAX_BOX_LENGTH, MAX_PATH_CHARS } from "./limits";

export const PROFILES = ["portable/1", "web-open/1"] as const;
export type Profile = (typeof PROFILES)[number];
/** The primitives version of a surface whose host does not name one. */
export const PRIMITIVES_VERSION = "portable-primitives/1";
/** The versions this implementation knows, oldest first. A host names one per surface. */
export const PRIMITIVES_VERSIONS = ["portable-primitives/1", "portable-primitives/2"] as const;
export type PrimitivesVersion = (typeof PRIMITIVES_VERSIONS)[number];

const en = (...values: string[]): PropSchema => ({ kind: "enum", values });
const num = (min: number, max: number): PropSchema => ({ kind: "number", min, max });
/** A box length, a text size, a radius: a number, never negative. */
const size = num(0, MAX_BOX_LENGTH);
/** An SVG coordinate in user units: may be negative. */
const coord = num(-MAX_BOX_LENGTH, MAX_BOX_LENGTH);
const unit = num(0, 1);
const color: PropSchema = { kind: "color" };
const svgPaint: PropSchema = { kind: "svgPaint" };
const id: PropSchema = { kind: "id" };
const fontWeight: PropSchema = { kind: "fontWeight" };
const transform: PropSchema = { kind: "svgTransform" };

/** Text of a box (inherited by the text under it) or of a run. */
const TEXT_STYLE: Record<string, PropSchema> = {
  color,
  fontSize: size,
  fontWeight,
  fontStyle: en("normal", "italic"),
  textDecoration: en("none", "underline", "line-through"),
  lineHeight: size,
  textAlign: en("start", "center", "end"),
};
/** A box: the flex container described at the top of this file. */
const BOX_STYLE: Record<string, PropSchema> = {
  display: en("flex", "none"),
  flexDirection: en("row", "column"),
  alignItems: en("start", "center", "end", "stretch"),
  justifyContent: en("start", "center", "end", "space-between"),
  gap: size,
  width: size,
  height: size,
  minWidth: size,
  minHeight: size,
  maxWidth: size,
  maxHeight: size,
  padding: size,
  paddingTop: size,
  paddingRight: size,
  paddingBottom: size,
  paddingLeft: size,
  borderWidth: size,
  borderColor: color,
  borderRadius: size,
  backgroundColor: color,
  opacity: unit,
  ...TEXT_STYLE,
};

/** What a shape, a group or a text may have besides its geometry. */
const PRESENTATION: Record<string, PropSchema> = {
  fill: svgPaint,
  stroke: svgPaint,
  strokeWidth: size,
  strokeLinecap: en("butt", "round", "square"),
  strokeLinejoin: en("miter", "round", "bevel"),
  opacity: unit,
  fillOpacity: unit,
  strokeOpacity: unit,
  fillRule: en("nonzero", "evenodd"),
  transform,
  id,
};
const CLICK = ["click"];
const SHAPES = ["path", "circle", "rect"];
const NOTHING = { nodes: [], text: false, catalog: "none" } as const;
const shape = (props: Record<string, PropSchema>, content: ComponentSpec["content"] = NOTHING): ComponentSpec => ({ props: { ...props, ...PRESENTATION }, events: CLICK, svg: "child", content });
const A11Y: Record<string, PropSchema> = { id, ariaLabel: { kind: "string", max: MAX_ARIA_LABEL_CHARS }, hidden: { kind: "boolean" } };

/** The ten portable primitives (PRIMITIVE_TAGS), each with all it may have. */
export const PORTABLE_PRIMITIVES: Record<string, ComponentSpec> = {
  div: { props: { style: { kind: "style", properties: BOX_STYLE }, ...A11Y }, events: CLICK },
  span: { props: { style: { kind: "style", properties: TEXT_STYLE }, ...A11Y }, events: CLICK, content: { nodes: ["span"], text: true, catalog: "none" } },
  svg: {
    svg: "root",
    props: { width: size, height: size, viewBox: { kind: "viewBox" }, preserveAspectRatio: en("none", "xMidYMid meet"), fill: svgPaint, stroke: svgPaint, strokeWidth: size, opacity: unit, ...A11Y },
    events: CLICK,
    content: { nodes: ["g", ...SHAPES, "text", "linearGradient"], text: false, catalog: "svg" },
  },
  path: shape({ d: { kind: "pathData", max: MAX_PATH_CHARS } }),
  circle: shape({ cx: coord, cy: coord, r: size }),
  rect: shape({ x: coord, y: coord, width: size, height: size, rx: size, ry: size }),
  g: shape({}, { nodes: ["g", ...SHAPES, "text"], text: false, catalog: "svg" }),
  text: shape({ x: coord, y: coord, fontSize: size, fontWeight, textAnchor: en("start", "middle", "end") }, { nodes: [], text: true, catalog: "none" }),
  linearGradient: {
    props: { id, x1: { kind: "coordinate" }, y1: { kind: "coordinate" }, x2: { kind: "coordinate" }, y2: { kind: "coordinate" }, gradientUnits: en("objectBoundingBox", "userSpaceOnUse"), gradientTransform: transform },
    svg: "child",
    content: { nodes: ["stop"], text: false, catalog: "none" },
  },
  stop: { props: { offset: { kind: "fraction" }, stopColor: color, stopOpacity: unit }, svg: "child", content: NOTHING },
};

/** portable-primitives/2, a span: the text styles and its group opacity (the file's head). */
const SPAN_STYLE_2: Record<string, PropSchema> = { ...TEXT_STYLE, opacity: unit };
/** portable-primitives/2: /1 with a span's `opacity`. */
export const PORTABLE_PRIMITIVES_2: Record<string, ComponentSpec> = {
  ...PORTABLE_PRIMITIVES,
  span: { ...PORTABLE_PRIMITIVES.span!, props: { ...PORTABLE_PRIMITIVES.span!.props, style: { kind: "style", properties: SPAN_STYLE_2 } } },
};

/** The primitives of a version, or null for a version this implementation does not know
 *  (the caller says "unsupported"; it never takes another version's instead). */
export function portablePrimitives(version: string): Record<string, ComponentSpec> | null {
  return version === "portable-primitives/1" ? PORTABLE_PRIMITIVES : version === "portable-primitives/2" ? PORTABLE_PRIMITIVES_2 : null;
}
export const isPrimitivesVersion = (version: unknown): version is PrimitivesVersion => typeof version === "string" && (PRIMITIVES_VERSIONS as readonly string[]).includes(version);

/** What applies when a primitive does not say: the same on every platform. Fonts are the
 *  host's (family, default size, default line height): a host puts them in its manifest. */
export const PORTABLE_DEFAULTS = {
  div: { display: "flex", flexDirection: "column", alignItems: "stretch", justifyContent: "start", gap: 0, padding: 0, borderWidth: 0, opacity: 1, boxSizing: "border-box", margin: 0 },
  svg: { width: 300, height: 150, preserveAspectRatio: "xMidYMid meet" },
  shape: { fill: "currentColor", stroke: "none", strokeWidth: 1, strokeLinecap: "butt", strokeLinejoin: "miter", fillRule: "nonzero", opacity: 1, fillOpacity: 1, strokeOpacity: 1, x: 0, y: 0, cx: 0, cy: 0, r: 0, width: 0, height: 0, rx: 0, ry: 0 },
  text: { textAnchor: "start", baseline: "alphabetic" },
  linearGradient: { gradientUnits: "objectBoundingBox", x1: "0%", y1: "0%", x2: "100%", y2: "0%" },
  stop: { offset: 0, stopColor: "#000000ff", stopOpacity: 1 },
} as const;

/** portable-primitives/2: the same, and a span's opacity. */
export const PORTABLE_DEFAULTS_2 = { ...PORTABLE_DEFAULTS, span: { opacity: 1 } } as const;
/** The defaults of a version (null: not known here). */
export function portableDefaults(version: string): typeof PORTABLE_DEFAULTS | typeof PORTABLE_DEFAULTS_2 | null {
  return version === "portable-primitives/1" ? PORTABLE_DEFAULTS : version === "portable-primitives/2" ? PORTABLE_DEFAULTS_2 : null;
}

/** How a number is read. */
export const PORTABLE_UNITS = {
  boxLength: { web: "CSS px", compose: "dp" },
  textLength: { web: "CSS px", compose: "sp" },
  lineHeight: "absolute height of a line in the text unit, not a multiplier",
  svg: "user units of the viewBox (of the width / height viewport without one)",
  angle: "degrees",
  fontWeight: { normal: 400, bold: 700 },
} as const;

/** Relations between the values of one `style` object. A style that breaks one is dropped
 *  as a whole (PROP_DROPPED for "style"): nothing is clamped. A side's padding is
 *  paddingX when given, else `padding`, else 0. */
export const PORTABLE_STYLE_RULES = [
  { id: "min-max-width", rule: "minWidth <= maxWidth, when both are given" },
  { id: "min-max-height", rule: "minHeight <= maxHeight, when both are given" },
  { id: "line-height", rule: "lineHeight >= fontSize, when both are given in the same style" },
  { id: "padding-width", rule: "paddingLeft + paddingRight <= width, and <= maxWidth, for each of the two that is given" },
  { id: "padding-height", rule: "paddingTop + paddingBottom <= height, and <= maxHeight, for each of the two that is given" },
] as const;

/** Rules of one svg root, checked after its children (each breaks only what it names):
 *  an id is unique in the root (a second one is dropped); `url(#id)` must name a
 *  linearGradient of the same root (else the prop is dropped); with gradientUnits
 *  objectBoundingBox (the default) a numeric x1 / y1 / x2 / y2 is in 0..1 (else the prop is
 *  dropped); the offsets of a gradient's stops do not decrease (a stop that does is left
 *  out with INVALID_NODE). */
export const PORTABLE_SVG_RULES = ["unique-id", "local-gradient-reference", "bounding-box-coordinates", "stop-order"] as const;

/** The events an element may have in "web-open/1" unless the catalog's policy lists its
 *  own: names as in a node's `e` (the React prop without `on`, first letter lowered). */
export const WEB_OPEN_EVENTS: readonly string[] = [
  "click", "doubleClick", "contextMenu", "mouseDown", "mouseUp", "mouseEnter", "mouseLeave", "mouseMove", "mouseOver", "mouseOut",
  "pointerDown", "pointerUp", "pointerMove", "pointerEnter", "pointerLeave", "pointerOver", "pointerOut", "pointerCancel",
  "touchStart", "touchMove", "touchEnd", "touchCancel", "keyDown", "keyUp", "keyPress", "focus", "blur",
  "change", "input", "submit", "reset", "select", "toggle", "wheel", "scroll",
  "dragStart", "drag", "dragEnd", "dragEnter", "dragLeave", "dragOver", "drop",
  "animationStart", "animationEnd", "animationIteration", "transitionEnd",
  "load", "error", "play", "pause", "ended", "timeUpdate",
];

/** An item of a portable div's layout: a text flow over the children `from` .. `to`
 *  (`to` not included), or the one child at `index`. */
export type PortableItem = { kind: "text"; from: number; to: number } | { kind: "node"; index: number };

/**
 * The layout items of a portable div (see TEXT above), in order. Every renderer groups
 * a div's children with this rule (the web renderer calls it; another platform ports it
 * and checks itself against vectors/portable-semantic.json, `textItems`): a string or a
 * portable span starts or continues a text item, anything else is an item of its own
 * and ends the text item before it. A hidden span is still part of its flow.
 */
export function portableItems(children: readonly VNode[]): PortableItem[] {
  const items: PortableItem[] = [];
  let open: { kind: "text"; from: number; to: number } | null = null;
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (typeof child === "string" || (child.g === "p" && child.t === "span")) {
      if (open) open.to = index + 1;
      else items.push((open = { kind: "text", from: index, to: index + 1 }));
    } else {
      open = null;
      items.push({ kind: "node", index });
    }
  }
  return items;
}
