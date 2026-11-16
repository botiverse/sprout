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
 * PORTABLE_PRIMITIVES is version "portable-primitives/1". It says what can be declared
 * and validated the same way everywhere; it does not say every platform has implemented
 * it. Adding a primitive, a prop or a style property is a new version, with vectors for
 * both ends. `schema/genui.primitives.v1.json` holds the same data for other languages
 * (tests/protocol.test.ts keeps the two equal).
 */
import type { ComponentSpec, PropSchema } from "./catalog";

export const PROFILES = ["portable/1", "web-open/1"] as const;
export type Profile = (typeof PROFILES)[number];
export const PRIMITIVES_VERSION = "portable-primitives/1";

const en = (...values: string[]): PropSchema => ({ kind: "enum", values });
const num = (min: number, max: number): PropSchema => ({ kind: "number", min, max });
const pattern = (chars: string, max: number): PropSchema => ({ kind: "pattern", chars, max });
const length: PropSchema = { kind: "length" };
const paint: PropSchema = { kind: "paint" };
const id: PropSchema = { kind: "id" };
const idRef: PropSchema = { kind: "idRef" };
const unit = num(0, 1);

const GEOMETRY = "^[\\d\\s,.\\-+eEMmLlHhVvCcSsQqTtAaZz]*$";
const NUMBER_LIST = "^[\\d\\s,.\\-+eE%]*$";
const WORDS = "^[A-Za-z ]*$";
const FONT_WEIGHT = "^(?:normal|bold|bolder|lighter|[1-9]00)$";

/** Text of a box or a run of text. */
const TEXT_STYLE: Record<string, PropSchema> = {
  color: paint,
  backgroundColor: paint,
  opacity: unit,
  fontSize: length,
  fontWeight: pattern(FONT_WEIGHT, 10),
  fontStyle: en("normal", "italic"),
  textDecoration: en("none", "underline", "line-through"),
  lineHeight: length,
};
/** A box: flex layout (the default direction is the platform's block flow: a column), size, spacing, border. */
const BOX_STYLE: Record<string, PropSchema> = {
  ...TEXT_STYLE,
  display: en("block", "flex", "none"),
  flexDirection: en("row", "column"),
  flexWrap: en("nowrap", "wrap"),
  alignItems: en("start", "center", "end", "stretch", "baseline"),
  alignSelf: en("auto", "start", "center", "end", "stretch"),
  justifyContent: en("start", "center", "end", "space-between", "space-around", "space-evenly"),
  flexGrow: num(0, 1000),
  flexShrink: num(0, 1000),
  flexBasis: length,
  gap: length,
  width: length,
  height: length,
  minWidth: length,
  minHeight: length,
  maxWidth: length,
  maxHeight: length,
  padding: length,
  paddingTop: length,
  paddingRight: length,
  paddingBottom: length,
  paddingLeft: length,
  margin: length,
  marginTop: length,
  marginRight: length,
  marginBottom: length,
  marginLeft: length,
  borderWidth: length,
  borderColor: paint,
  borderRadius: length,
  overflow: en("visible", "hidden"),
  textAlign: en("start", "center", "end"),
};

const PRESENTATION: Record<string, PropSchema> = {
  fill: paint,
  stroke: paint,
  strokeWidth: length,
  strokeLinecap: en("butt", "round", "square"),
  strokeLinejoin: en("miter", "round", "bevel"),
  strokeDasharray: pattern(NUMBER_LIST, 200),
  strokeDashoffset: length,
  opacity: unit,
  fillOpacity: unit,
  strokeOpacity: unit,
  fillRule: en("nonzero", "evenodd"),
  clipRule: en("nonzero", "evenodd"),
  transform: { kind: "transform", target: "svg" },
  id,
  clipPath: idRef,
  mask: idRef,
};
const CLICK = ["click"];
const shape = (props: Record<string, PropSchema>): ComponentSpec => ({ props: { ...props, ...PRESENTATION }, events: CLICK, svg: "child" });
const A11Y: Record<string, PropSchema> = { id, ariaLabel: { kind: "string", max: 200 }, hidden: { kind: "boolean" } };

/** The ten portable primitives (PRIMITIVE_TAGS), each with all it may have. The SVG ones
 *  are the prototype's strict SVG set for those tags, unchanged. */
export const PORTABLE_PRIMITIVES: Record<string, ComponentSpec> = {
  div: { props: { style: { kind: "style", properties: BOX_STYLE }, ...A11Y }, events: CLICK },
  span: { props: { style: { kind: "style", properties: TEXT_STYLE }, ...A11Y }, events: CLICK },
  svg: {
    svg: "root",
    props: { width: length, height: length, viewBox: pattern(NUMBER_LIST, 100), preserveAspectRatio: pattern(WORDS, 40), fill: paint, stroke: paint, strokeWidth: length, opacity: unit },
    events: CLICK,
  },
  path: shape({ d: pattern(GEOMETRY, 4000) }),
  circle: shape({ cx: length, cy: length, r: length }),
  rect: shape({ x: length, y: length, width: length, height: length, rx: length, ry: length }),
  g: shape({}),
  text: shape({
    x: length,
    y: length,
    fontSize: length,
    fontWeight: pattern(FONT_WEIGHT, 10),
    textAnchor: en("start", "middle", "end"),
    dominantBaseline: en("auto", "middle", "central", "hanging", "alphabetic", "ideographic", "mathematical", "text-before-edge", "text-after-edge"),
  }),
  linearGradient: { props: { x1: length, y1: length, x2: length, y2: length, id, gradientUnits: en("userSpaceOnUse", "objectBoundingBox"), gradientTransform: { kind: "transform", target: "svg" } }, svg: "child" },
  stop: { props: { offset: length, stopColor: paint, stopOpacity: unit }, svg: "child" },
};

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
