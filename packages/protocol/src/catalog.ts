/**
 * A catalog: what a host can draw, as plain data (JSON). The same object drives prop
 * validation, and is what a capability list is made from. No component implementations.
 */

import type { EventArgumentsKind } from "./events";

/** What a URL would be loaded as: the second argument of a host's resource resolver. */
export const RESOURCE_KINDS = ["image", "media", "other"] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/** What a prop may be. A value that does not fit is dropped, never repaired into another. */
export type PropSchema =
  | { kind: "enum"; values: readonly string[] }
  /** Text of at most `max` Unicode code points; a number becomes its text. A longer text is
   *  dropped whole: it is never cut into another text. */
  | { kind: "string"; max: number }
  /** A finite JSON number in [min, max]. A number outside is dropped: it is never clamped. */
  | { kind: "number"; min: number; max: number }
  | { kind: "boolean" }
  /** An absolute http(s) URL the element LINKS to (a navigation the host is asked about). Never one it loads. */
  | { kind: "url" }
  /** A URL the element LOADS (an image, media). Denied by default: a `data:image/` URL of
   *  at most MAX_DATA_IMAGE_CHARS passes for "image"; any other value passes only as the
   *  URL the host's resolver returns for it (RESOURCE_BLOCKED otherwise). */
  | { kind: "resource"; resource: ResourceKind }
  /** An SVG length or coordinate: a number, or a number with px / % / em. */
  | { kind: "length" }
  /** fill / stroke / stop-color: currentColor, none, a hex or function colour, a named colour, url(#id). */
  | { kind: "paint" }
  /** Text of at most `max` characters that matches the regular expression `chars` (its
   *  source text; only anchors, character classes, groups, alternation and quantifiers). */
  | { kind: "pattern"; chars: string; max: number }
  /** translate / rotate / scale, written out again for CSS or for an SVG attribute. */
  | { kind: "transform"; target: "css" | "svg" }
  /** An element id; the block's prefix is put in front. */
  | { kind: "id" }
  /** `url(#id)` of an element of the same block. */
  | { kind: "idRef" }
  // ---- portable-primitives/1 (primitives.ts says what each means) ----
  /** #RGB / #RGBA / #RRGGBB / #RRGGBBAA (any case), `transparent`, `black`, `white`: all
   *  written out as lower-case `#rrggbbaa`; or `currentColor`. Nothing else. */
  | { kind: "color" }
  /** An SVG fill / stroke: a `color`, `none`, or `url(#id)` of a linearGradient of the same svg root. */
  | { kind: "svgPaint" }
  /** Exactly four finite numbers (separated by spaces and / or commas), width and height > 0; written out as "x y w h". */
  | { kind: "viewBox" }
  /** SVG path data that parses as a whole (commands, numbers, arc flags), at most `max` code points. Passed as written. */
  | { kind: "pathData"; max: number }
  /** `normal` (400), `bold` (700) or a number 100, 200 ... 900; written out as the number. */
  | { kind: "fontWeight" }
  /** A number in 0..1, or "0%" .. "100%"; written out as the number in 0..1. */
  | { kind: "fraction" }
  /** A finite number, or a number with "%" (a gradient coordinate). */
  | { kind: "coordinate" }
  /** translate(tx[,ty]) / scale(sx[,sy]) / rotate(angle[,cx,cy]) with plain finite numbers
   *  (no units; the angle in degrees), written out again as an SVG transform list. */
  | { kind: "svgTransform" }
  /** An object of named style properties, each with its own schema (not nested further).
   *  A property that is not listed or does not fit is dropped with a diagnostic. */
  | { kind: "style"; properties: Record<string, PropSchema> };

export interface ComponentSpec {
  props: Record<string, PropSchema>;
  /** Event names the component has (`click` for the JSX prop `onClick`). */
  events?: readonly string[];
  /** The argument schema of an event, by kind (events.ts), where it is not the protocol's
   *  default for that name (EVENT_ARGUMENTS, else "generic"). */
  eventArgs?: Readonly<Record<string, EventArgumentsKind>>;
  /**
   * Props that hold the AUTHORITATIVE value of an input control (Input `value`, Checkbox
   * `checked`): what a person sees and edits. They are not display props:
   *   - a value on the wire that does not fit its schema (another type, a text over its
   *     limit, a number out of range) refuses the WHOLE frame: LIMIT_EXCEEDED for a
   *     limit, INVALID_FRAME otherwise, with the node and the field (`Diagnostic.field`).
   *     It is never dropped (the control would silently become uncontrolled) and never
   *     cut. The picture before it stays, read-only; the host's native field keeps what
   *     was typed;
   *   - the text an "input" / "string" event of the component may carry is bounded by the
   *     same schema: the smallest `max` of its controlled string props (events.ts says
   *     MAX_EVENT_STRING_CHARS where there is none). One number for both directions; a
   *     host that tightens the prop tightens the event.
   * Whether the component may be used WITHOUT the prop (uncontrolled) is the component's
   * own contract; a failed validation never decides it.
   */
  controlledProps?: readonly string[];
  /** false: children from the agent are ignored (inputs, dividers). */
  children?: boolean;
  /** An SVG element: "root" is `svg` itself, "child" exists only inside one. */
  svg?: "root" | "child";
  /** What the element may hold (portable primitives declare it; absent: anything its
   *  place allows). `nodes`: the portable primitive tags allowed as children. `text`:
   *  whether a string child is allowed. `catalog`: catalog components as children: "svg"
   *  = only catalog entries with `svg: "child"`, "none" = none. A child that is not
   *  allowed is left out with UNSUPPORTED_CAPABILITY. */
  content?: { nodes: readonly string[]; text: boolean; catalog: "svg" | "none" };
}

/** Open mode: lower-case tags are drawn as the HTML / SVG element itself, above this floor. */
export interface OpenPolicy {
  /** Tags never drawn. */
  neverElements: readonly string[];
  /** Attributes never passed. */
  neverAttributes: readonly string[];
  /** Attributes that hold a URL: http(s) or data:image/ only. */
  urlAttributes: readonly string[];
  /** SVG elements whose URL attribute may be `#id`. */
  fragmentRefElements: readonly string[];
  /** SMIL elements: may not animate a URL or handler attribute; `begin` / `end` hold ids. */
  smilElements: readonly string[];
  /** Attributes whose value is one or more ids of the same block. */
  idListAttributes: readonly string[];
  /** The events an element may have (names as in a node's `e`). An event that is not
   *  listed does nothing. Absent: WEB_OPEN_EVENTS. */
  events?: readonly string[];
}

export interface Catalog {
  /** The catalog's identity. The full identity of a node type `t` is (id, version, t),
   *  fixed for a surface's life; bare names are unique within one catalog. */
  id?: string;
  version?: string;
  components: Record<string, ComponentSpec>;
  /** The policy of the "web-open/1" profile for lower-case tags. Which profile a surface
   *  has is the host's choice at its creation (ValidateOptions.profile), not this field's. */
  open?: OpenPolicy;
}
