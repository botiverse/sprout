/**
 * portable-primitives/1 on the web: how the ruled layout, units and SVG defaults
 * (@genui/protocol, primitives.ts; SPEC section 15, item 9) become CSS and SVG
 * attributes. Every value is written out explicitly so that nothing depends on a
 * browser default (no implicit flex-shrink, no default margin, no content-box).
 *
 * UNITS. A box length n (gap, width / height and their min / max, padding, borderWidth,
 * borderRadius) -> `${n}px`. fontSize n -> `${n}px`. lineHeight n -> `${n}px` (an
 * absolute line height: a bare CSS number would be a multiplier). opacity -> the number.
 * A colour arrives as "#rrggbbaa" or "currentColor" and is passed as it is. SVG numbers
 * are attribute values in user units, passed as they are.
 *
 * A DIV is `display: flex` (or `none`), `flex-direction: column` unless it says row,
 * `flex-wrap: nowrap`, `align-items: stretch` and `justify-content: flex-start` unless it
 * says otherwise (start / end -> flex-start / flex-end), `box-sizing: border-box`,
 * `margin: 0`, a solid border of the given width (0 when none), the four paddings
 * resolved (a side wins over `padding`). As an item of its parent it is
 * `flex: 0 0 auto` (it neither grows nor shrinks) and `min-width: 0; min-height: 0`
 * unless it gives its own minimum.
 * TEXT. A run of neighbouring strings and spans of a div, in any mix, is one text item:
 * a block box (`display: block; flex: 0 0 auto`) holding the text and the inline spans
 * as one flow (it wraps as one paragraph; the div's gap is between items, not runs). A span is `display: inline` with the text styles only; under
 * portable-primitives/2 also its `opacity`, as CSS `opacity` on the span element itself:
 * the browser composites the span's content as one group and draws the group with the
 * opacity (never the alpha of `color`, which stays what the program gave). `textAlign`
 * start / end are CSS `start` / `end` (the direction of the host's locale).
 */
import type { CSSProperties } from "react";
import { PORTABLE_DEFAULTS } from "@genui/protocol";
import type { PrimitivesVersion, StyleValue } from "@genui/protocol";

/**
 * The primitives versions this renderer DRAWS (a host advertises these, not merely what
 * its validator can check). /2's one addition, a span's group opacity, is CSS `opacity`
 * on an inline element: real group compositing in every browser, so the web lists it.
 */
export const RENDERER_PRIMITIVES_VERSIONS: readonly PrimitivesVersion[] = ["portable-primitives/1", "portable-primitives/2"];
import { viewBoxNumbers } from "@genui/validator";

const px = (n: number): string => `${n}px`;
const num = (style: StyleValue, name: string): number | undefined => (typeof style[name] === "number" ? (style[name] as number) : undefined);
const text = (style: StyleValue, name: string): string | undefined => (typeof style[name] === "string" ? (style[name] as string) : undefined);

const ALIGN: Record<string, string> = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch" };
const JUSTIFY: Record<string, string> = { start: "flex-start", center: "center", end: "flex-end", "space-between": "space-between" };

/** What a child of a portable div is as a flex item: it neither grows nor shrinks. */
export const ITEM_STYLE: CSSProperties = { flex: "0 0 auto", minWidth: 0, minHeight: 0, boxSizing: "border-box", margin: 0 };
/** A text item of a div: one block of inline text. */
export const TEXT_ITEM_STYLE: CSSProperties = { ...ITEM_STYLE, display: "block" };

/** The text styles (a div's, inherited by CSS; a span's). */
export function portableTextStyle(style: StyleValue): CSSProperties {
  const css: CSSProperties = {};
  const color = text(style, "color");
  if (color !== undefined) css.color = color;
  const fontSize = num(style, "fontSize");
  if (fontSize !== undefined) css.fontSize = px(fontSize);
  const fontWeight = num(style, "fontWeight");
  if (fontWeight !== undefined) css.fontWeight = fontWeight;
  const fontStyle = text(style, "fontStyle");
  if (fontStyle !== undefined) css.fontStyle = fontStyle;
  const decoration = text(style, "textDecoration");
  if (decoration !== undefined) css.textDecorationLine = decoration;
  const lineHeight = num(style, "lineHeight");
  if (lineHeight !== undefined) css.lineHeight = px(lineHeight);
  const align = text(style, "textAlign");
  if (align !== undefined) css.textAlign = align as CSSProperties["textAlign"];
  return css;
}

/** portable-primitives/2, a span: the text styles and its group opacity (CSS `opacity`
 *  on the element; only when it gives one: the default 1 is no property at all). */
export function portableSpanStyle(style: StyleValue): CSSProperties {
  const css = portableTextStyle(style);
  const opacity = num(style, "opacity");
  if (opacity !== undefined) css.opacity = opacity;
  return css;
}

/** The complete CSS of a portable div. */
export function portableBoxStyle(style: StyleValue, hidden: boolean): CSSProperties {
  const defaults = PORTABLE_DEFAULTS.div;
  const side = (name: string) => px(num(style, name) ?? num(style, "padding") ?? defaults.padding);
  const css: CSSProperties = {
    ...ITEM_STYLE,
    display: hidden || style.display === "none" ? "none" : "flex",
    flexDirection: style.flexDirection === "row" ? "row" : defaults.flexDirection,
    flexWrap: "nowrap",
    alignItems: ALIGN[text(style, "alignItems") ?? defaults.alignItems],
    justifyContent: JUSTIFY[text(style, "justifyContent") ?? defaults.justifyContent],
    gap: px(num(style, "gap") ?? defaults.gap),
    paddingTop: side("paddingTop"),
    paddingRight: side("paddingRight"),
    paddingBottom: side("paddingBottom"),
    paddingLeft: side("paddingLeft"),
    borderStyle: "solid",
    borderWidth: px(num(style, "borderWidth") ?? defaults.borderWidth),
    opacity: num(style, "opacity") ?? defaults.opacity,
    ...portableTextStyle(style),
  };
  for (const name of ["width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight", "borderRadius"] as const) {
    const value = num(style, name);
    if (value !== undefined) css[name] = px(value);
  }
  const borderColor = text(style, "borderColor");
  if (borderColor !== undefined) css.borderColor = borderColor;
  const background = text(style, "backgroundColor");
  if (background !== undefined) css.backgroundColor = background;
  return css;
}

/**
 * The size of an svg root in CSS px (= user units when it has no viewBox). Neither side
 * given: 300 x 150. One side given: the other from the viewBox's aspect ratio, or the
 * default of that side without a viewBox. Nothing is scaled to fit the parent: what is
 * wider is cut by the surface's boundary.
 */
export function svgRootSize(props: Readonly<Record<string, unknown>>): { width: number; height: number } {
  const defaults = PORTABLE_DEFAULTS.svg;
  const width = typeof props.width === "number" ? props.width : undefined;
  const height = typeof props.height === "number" ? props.height : undefined;
  const box = typeof props.viewBox === "string" ? viewBoxNumbers(props.viewBox) : null;
  const ratio = box ? box[3] / box[2] : null;
  if (width !== undefined && height !== undefined) return { width, height };
  if (width !== undefined) return { width, height: ratio === null ? defaults.height : width * ratio };
  if (height !== undefined) return { width: ratio === null ? defaults.width : height / ratio, height };
  return { width: defaults.width, height: defaults.height };
}
