/**
 * What a prop of a catalog component may be (the schema model is in @genui/protocol,
 * catalog.ts), and the one function that decides whether a value from the guest is
 * that. A value that does not fit is dropped, never repaired into something else: a text
 * over its limit is not cut and a number outside its range is not clamped (SPEC section
 * 15, item 9). A few kinds are written out in one canonical form (a colour, a transform,
 * a font weight), and an id gets the block's prefix.
 *
 * Ported from the prototype's propSchema.ts. Differences: no "handler" kind (handlers are
 * not props any more, they are in the node's `e`); a pattern's `chars` is the source text
 * of the regular expression, so that a catalog is JSON; no React type.
 */
import type { ComponentSpec, PropSchema } from "@genui/protocol";
import { parseTransform } from "./motion";
import { resolveResourceUrl } from "./openMode";
import type { ResolveResource } from "./openMode";
import type { ResourcePolicy } from "./resources";
import { canonicalColor, canonicalCoordinate, canonicalFontWeight, canonicalFraction, canonicalPathData, canonicalSvgPaint, canonicalViewBox, parseSvgTransform } from "./portable";
import { codePoints } from "./text";

/** A validated prop of a catalog component (an open-mode `style` is the one object, see openMode.ts). */
export type CheckedProp = string | number | boolean;

export interface CheckContext {
  /** Put in front of every id and id reference, so two blocks never share or reach an id. */
  idPrefix: string;
  /** The host's decision about a URL the page would load (openMode.ts, RESOURCES). */
  resolveResource?: ResolveResource;
  resourcePolicy?: ResourcePolicy;
}

export const en = <T extends string>(...values: T[]): PropSchema => ({ kind: "enum", values });
export const str = (max = 500): PropSchema => ({ kind: "string", max });
export const num = (min: number, max: number): PropSchema => ({ kind: "number", min, max });
export const bool: PropSchema = { kind: "boolean" };
export const url: PropSchema = { kind: "url" };
export const length: PropSchema = { kind: "length" };
export const paint: PropSchema = { kind: "paint" };
export const pattern = (chars: RegExp | string, max: number): PropSchema => ({ kind: "pattern", chars: typeof chars === "string" ? chars : chars.source, max });
export const id: PropSchema = { kind: "id" };
export const idRef: PropSchema = { kind: "idRef" };
/** A component entry: `component({ size: en("sm", "md") }, { events: ["click"] })`. */
export const component = (props: Record<string, PropSchema> = {}, rest: Omit<ComponentSpec, "props"> = {}): ComponentSpec => ({ props, ...rest });

export function isSafeUrl(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 2000) return false;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

const MAX_COORDINATE = 100000;
const LENGTH = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:px|%|em)?$/;
const ID = /^[A-Za-z][\w-]{0,40}$/;
const ID_REF = /^url\(\s*#([A-Za-z][\w-]{0,40})\s*\)$/;
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
/** rgb() / rgba() / hsl() / hsla() / oklch() with plain numbers: digits, %, deg, separators. */
const FUNCTION_COLOR = /^(?:rgba?|hsla?|oklch)\(\s*[-+]?[\d.]+(?:%|deg)?(?:[\s,/]+[-+]?[\d.]+(?:%|deg)?){2,3}\s*\)$/i;
export const NAMED_COLORS: readonly string[] = [
  "black", "white", "gray", "grey", "silver", "red", "orange", "yellow", "gold", "green", "lime", "teal", "cyan",
  "blue", "navy", "purple", "magenta", "pink", "brown", "tan", "beige", "salmon", "coral", "crimson", "tomato",
  "skyblue", "steelblue", "royalblue", "indigo", "violet", "orchid", "olive", "khaki", "ivory", "lightgray",
  "lightgrey", "darkgray", "darkgrey", "dimgray", "slategray", "transparent",
];

/**
 * A colour for fill / stroke / stop-color: `currentColor`, `none`, a hex colour, a colour
 * function with plain numbers, one of NAMED_COLORS, or `url(#id)` for a gradient of the
 * same block (rewritten with the block's prefix). No other url(), no var(), no image.
 */
export function checkPaint(v: unknown, ctx: CheckContext): string | undefined {
  if (typeof v !== "string" || v.length > 80) return undefined;
  const text = v.trim();
  const lower = text.toLowerCase();
  if (lower === "currentcolor") return "currentColor";
  if (lower === "none") return "none";
  if (HEX_COLOR.test(text) || FUNCTION_COLOR.test(text)) return text;
  if (NAMED_COLORS.includes(lower)) return lower;
  const ref = ID_REF.exec(text);
  return ref ? `url(#${ctx.idPrefix}${ref[1]})` : undefined;
}

/** Pattern sources are compiled once. A source that is not a regular expression matches nothing. */
const patterns = new Map<string, RegExp | null>();
function compiled(source: string): RegExp | null {
  let re = patterns.get(source);
  if (re === undefined) {
    try {
      re = new RegExp(source);
    } catch {
      re = null;
    }
    patterns.set(source, re);
  }
  return re;
}

export function checkProp(schema: PropSchema, v: unknown, ctx: CheckContext): CheckedProp | undefined {
  switch (schema.kind) {
    case "enum":
      return typeof v === "string" && schema.values.includes(v) ? v : undefined;
    case "string":
      // A text over the limit is dropped whole: cut, it would be another text.
      if (typeof v === "number") return Number.isFinite(v) ? String(v) : undefined;
      return typeof v === "string" && (v.length <= schema.max || codePoints(v) <= schema.max) ? v : undefined;
    case "number":
      // Out of range is dropped, never clamped (two hosts must not show two values).
      return typeof v === "number" && Number.isFinite(v) && v >= schema.min && v <= schema.max ? v : undefined;
    case "boolean":
      return typeof v === "boolean" ? v : undefined;
    case "url":
      return isSafeUrl(v) ? (v as string) : undefined;
    case "resource":
      return typeof v === "string" ? resolveResourceUrl(v, schema.resource, ctx.resolveResource, ctx.resourcePolicy) : undefined;
    case "length":
      if (typeof v === "number") return Number.isFinite(v) && Math.abs(v) <= MAX_COORDINATE ? v : undefined;
      return typeof v === "string" && v.length <= 20 && LENGTH.test(v.trim()) ? v.trim() : undefined;
    case "paint":
      return checkPaint(v, ctx);
    case "pattern": {
      const text = typeof v === "number" && Number.isFinite(v) ? String(v) : v;
      return typeof text === "string" && (text.length <= schema.max || codePoints(text) <= schema.max) && compiled(schema.chars)?.test(text) ? text : undefined;
    }
    case "transform": {
      const parsed = parseTransform(v);
      return parsed ? parsed[schema.target] : undefined;
    }
    case "id":
      return typeof v === "string" && ID.test(v) ? ctx.idPrefix + v : undefined;
    case "idRef": {
      const ref = typeof v === "string" ? ID_REF.exec(v.trim()) : null;
      return ref ? `url(#${ctx.idPrefix}${ref[1]})` : undefined;
    }
    case "color":
      return canonicalColor(v);
    case "svgPaint":
      return canonicalSvgPaint(v, ctx.idPrefix);
    case "viewBox":
      return canonicalViewBox(v);
    case "pathData":
      return canonicalPathData(v, schema.max);
    case "fontWeight":
      return canonicalFontWeight(v);
    case "fraction":
      return canonicalFraction(v);
    case "coordinate":
      return canonicalCoordinate(v);
    case "svgTransform":
      return parseSvgTransform(v)?.text;
    default:
      // A kind this validator does not know (a newer catalog): the prop is dropped.
      return undefined;
  }
}
