/**
 * A catalog: what a host can draw, as plain data (JSON). The same object drives prop
 * validation, and is what a capability list is made from. No component implementations.
 */

/** What a prop may be. A value that does not fit is dropped, never repaired into another. */
export type PropSchema =
  | { kind: "enum"; values: readonly string[] }
  /** Cut at `max` characters; a number becomes its text. */
  | { kind: "string"; max: number }
  /** Clamped to [min, max]. */
  | { kind: "number"; min: number; max: number }
  | { kind: "boolean" }
  /** An absolute http(s) URL. */
  | { kind: "url" }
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
  | { kind: "idRef" };

export interface ComponentSpec {
  props: Record<string, PropSchema>;
  /** Event names the component has (`click` for the JSX prop `onClick`). */
  events?: readonly string[];
  /** false: children from the agent are ignored (inputs, dividers). */
  children?: boolean;
  /** An SVG element: "root" is `svg` itself, "child" exists only inside one. */
  svg?: "root" | "child";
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
}

export interface Catalog {
  components: Record<string, ComponentSpec>;
  /** Absent: strict mode, only `components` exist. */
  open?: OpenPolicy;
}
