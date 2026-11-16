/**
 * The one way an agent can move something: `transform="translate(12 4) rotate(30)"` on
 * a layout primitive or an SVG element. The text is never passed through: it is parsed
 * into a short list of translate / translateX / translateY / rotate / scale with plain
 * numbers and written out again by the host, once as CSS and once as an SVG attribute.
 * Anything else (matrix, skew, perspective, var(), calc(), a unit other than px / deg)
 * makes the whole value invalid, and the prop is dropped.
 */
export interface ParsedTransform {
  /** For `style.transform` of an HTML element. */
  css: string;
  /** For the `transform` attribute of an SVG element. */
  svg: string;
}

const MAX_TEXT = 400;
const MAX_FUNCTIONS = 8;
const MAX_ABS = 100000;
const FUNCTION = /([A-Za-z]+)\s*\(([^()]*)\)/g;
const NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(px|deg)?$/i;

const round = (n: number) => Number(n.toFixed(3));

function parseArguments(text: string, unit: "px" | "deg" | ""): number[] | null {
  const parts = text.trim().split(/[\s,]+/).filter(Boolean);
  const out: number[] = [];
  for (const part of parts) {
    const match = NUMBER.exec(part);
    if (!match) return null;
    const suffix = (match[1] ?? "").toLowerCase();
    if (suffix && suffix !== unit) return null;
    const value = Number.parseFloat(part);
    if (!Number.isFinite(value) || Math.abs(value) > MAX_ABS) return null;
    out.push(round(value));
  }
  return out;
}

export function parseTransform(value: unknown): ParsedTransform | null {
  if (typeof value !== "string" || value.length > MAX_TEXT) return null;
  const text = value.trim();
  if (text === "") return null;
  // Everything outside the function calls must be separators.
  if (text.replace(FUNCTION, "").replace(/[\s,]/g, "") !== "") return null;
  const css: string[] = [];
  const svg: string[] = [];
  for (const match of text.matchAll(FUNCTION)) {
    if (css.length >= MAX_FUNCTIONS) return null;
    const name = match[1]!;
    const body = match[2]!;
    if (name === "translate" || name === "translateX" || name === "translateY") {
      const a = parseArguments(body, "px");
      if (!a || a.length < 1 || a.length > (name === "translate" ? 2 : 1)) return null;
      const x = name === "translateY" ? 0 : a[0]!;
      const y = name === "translateY" ? a[0]! : name === "translate" ? a[1] ?? 0 : 0;
      css.push(`translate(${x}px, ${y}px)`);
      svg.push(`translate(${x} ${y})`);
    } else if (name === "rotate") {
      const a = parseArguments(body, "deg");
      if (!a || (a.length !== 1 && a.length !== 3)) return null;
      if (a.length === 1) {
        css.push(`rotate(${a[0]}deg)`);
        svg.push(`rotate(${a[0]})`);
      } else {
        // SVG's rotate(angle cx cy): about a point.
        css.push(`translate(${a[1]}px, ${a[2]}px) rotate(${a[0]}deg) translate(${-a[1]!}px, ${-a[2]!}px)`);
        svg.push(`rotate(${a[0]} ${a[1]} ${a[2]})`);
      }
    } else if (name === "scale") {
      const a = parseArguments(body, "");
      if (!a || a.length < 1 || a.length > 2) return null;
      const x = a[0]!;
      const y = a[1] ?? x;
      css.push(`scale(${x}, ${y})`);
      svg.push(`scale(${x} ${y})`);
    } else {
      return null;
    }
  }
  return css.length ? { css: css.join(" "), svg: svg.join(" ") } : null;
}
