/**
 * portable-primitives/1: the value forms the ruled contract names (SPEC section 15, item
 * 9; @genui/protocol primitives.ts has the prose), each as one function that either gives
 * the canonical value or nothing. Nothing here clamps, cuts or repairs: a value that does
 * not fit is not the value.
 *
 * Another implementation (Kotlin) must give the same canonical values; the hand-derived
 * vectors in packages/protocol/vectors/portable-semantic.json are the check.
 */
import { MAX_BOX_LENGTH, MAX_TRANSFORM_CHARS, MAX_TRANSFORM_FUNCTIONS } from "@genui/protocol";
import type { VElement, VNode } from "@genui/protocol";
import { codePoints } from "./text";

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const NAMED: Record<string, string> = { transparent: "#00000000", black: "#000000ff", white: "#ffffffff" };

/**
 * A colour: #RGB / #RGBA / #RRGGBB / #RRGGBBAA in any case, or exactly `transparent`,
 * `black`, `white` -> lower-case "#rrggbbaa" (a short form doubles each digit, a form
 * without alpha gets "ff"); or exactly `currentColor`. No surrounding space, no other
 * name, no function, no var(), no url().
 */
export function canonicalColor(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  if (v === "currentColor") return v;
  if (Object.hasOwn(NAMED, v)) return NAMED[v];
  if (!HEX.test(v)) return undefined;
  let digits = v.slice(1).toLowerCase();
  if (digits.length <= 4) digits = [...digits].map((d) => d + d).join("");
  return `#${digits.length === 6 ? `${digits}ff` : digits}`;
}

const LOCAL_REFERENCE = /^url\(#([A-Za-z][\w-]{0,40})\)$/;

/** An SVG fill / stroke: a colour, `none`, or `url(#id)` (written out with the block's prefix). */
export function canonicalSvgPaint(v: unknown, idPrefix: string): string | undefined {
  if (v === "none") return "none";
  const reference = typeof v === "string" ? LOCAL_REFERENCE.exec(v) : null;
  return reference ? `url(#${idPrefix}${reference[1]})` : canonicalColor(v);
}

const NUMBER_SOURCE = "[-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?";
const NUMBER = new RegExp(`^${NUMBER_SOURCE}$`);
const finite = (text: string): number | undefined => {
  if (!NUMBER.test(text)) return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
};

/** "x y w h": exactly four finite numbers separated by spaces and / or single commas, w and h > 0. */
export function canonicalViewBox(v: unknown): string | undefined {
  if (typeof v !== "string" || v.length > 200) return undefined;
  const parts = v.trim().split(/\s*,\s*|\s+/);
  if (parts.length !== 4) return undefined;
  const numbers = parts.map(finite);
  if (numbers.some((n) => n === undefined)) return undefined;
  const [, , w, h] = numbers as number[];
  return w! > 0 && h! > 0 ? (numbers as number[]).map((n) => String(n === 0 ? 0 : n)).join(" ") : undefined;
}

/** The viewBox numbers of a canonical viewBox text. */
export function viewBoxNumbers(text: string): [number, number, number, number] {
  return text.split(" ").map(Number) as [number, number, number, number];
}

/** `normal` -> 400, `bold` -> 700, a number 100, 200 ... 900 -> itself. */
export function canonicalFontWeight(v: unknown): number | undefined {
  if (v === "normal") return 400;
  if (v === "bold") return 700;
  return typeof v === "number" && v >= 100 && v <= 900 && v % 100 === 0 ? v : undefined;
}

const PERCENT = new RegExp(`^(${NUMBER_SOURCE})%$`);

/** A number in 0..1, or "0%" .. "100%" -> the number in 0..1. */
export function canonicalFraction(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 && v <= 1 ? v : undefined;
  const match = typeof v === "string" ? PERCENT.exec(v) : null;
  const percent = match ? finite(match[1]!) : undefined;
  return percent !== undefined && percent >= 0 && percent <= 100 ? percent / 100 : undefined;
}

/** A gradient coordinate: a finite number (kept), or a number with "%" (written out as "<number>%"). */
export function canonicalCoordinate(v: unknown): number | string | undefined {
  if (typeof v === "number") return Number.isFinite(v) && Math.abs(v) <= MAX_BOX_LENGTH ? v : undefined;
  const match = typeof v === "string" ? PERCENT.exec(v) : null;
  const percent = match ? finite(match[1]!) : undefined;
  return percent !== undefined && Math.abs(percent) <= MAX_BOX_LENGTH ? `${percent === 0 ? 0 : percent}%` : undefined;
}

// ---- path data -------------------------------------------------------------------------

/** Numbers each command takes per repetition. */
const PATH_ARITY: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };
const PATH_NUMBER = new RegExp(NUMBER_SOURCE, "y");

/**
 * Whether `text` is SVG path data, parsed as a whole: commands M m Z z L l H h V v C c S s
 * Q q T t A a; the first command is M or m; every command has one or more complete groups
 * of its numbers (Z none); numbers are finite; in an arc the two flags are each exactly
 * 0 or 1 (they need no separator after them); numbers are separated by spaces and at
 * most one comma. Empty (or blank) data is valid and draws nothing.
 */
export function isPathData(text: string): boolean {
  let at = 0;
  const end = text.length;
  const space = (): void => {
    while (at < end && /\s/.test(text[at]!)) at++;
  };
  /** Between two numbers: spaces with at most one comma. */
  const separator = (): void => {
    space();
    if (text[at] === ",") {
      at++;
      space();
    }
  };
  const number = (): boolean => {
    PATH_NUMBER.lastIndex = at;
    const match = PATH_NUMBER.exec(text);
    if (!match || !Number.isFinite(Number(match[0]))) return false;
    at += match[0].length;
    return true;
  };
  const flag = (): boolean => {
    if (text[at] !== "0" && text[at] !== "1") return false;
    at++;
    return true;
  };
  space();
  let first = true;
  while (at < end) {
    const command = text[at]!.toLowerCase();
    if (!Object.hasOwn(PATH_ARITY, command) || !/[A-Za-z]/.test(text[at]!)) return false;
    if (first && command !== "m") return false;
    first = false;
    at++;
    space();
    const arity = PATH_ARITY[command]!;
    if (arity > 0) {
      let groups = 0;
      for (;;) {
        for (let i = 0; i < arity; i++) {
          if (i > 0) separator();
          if (!(command === "a" && (i === 3 || i === 4) ? flag() : number())) return false;
        }
        groups++;
        // Another group of the same command follows when a number does.
        const before = at;
        separator();
        if (at >= end || /[A-Za-z]/.test(text[at]!)) {
          // A comma may not end a command.
          if (text.slice(before, at).includes(",")) return false;
          break;
        }
      }
      if (groups === 0) return false;
    }
    space();
  }
  return true;
}

export function canonicalPathData(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  if (v.length > max && codePoints(v) > max) return undefined;
  return isPathData(v) ? v : undefined;
}

// ---- transforms ------------------------------------------------------------------------

export type Matrix = [a: number, b: number, c: number, d: number, e: number, f: number];
export interface SvgTransform {
  /** Written out again: "translate(tx ty) scale(sx sy) rotate(angle)" / "rotate(angle cx cy)". */
  text: string;
  /** The SVG matrix [a b c d e f] (x' = a x + c y + e, y' = b x + d y + f) of the whole
   *  list, the functions multiplied left to right (column vectors: the last function is
   *  applied to a point first). */
  matrix: Matrix;
}

const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const TRANSFORM_FUNCTION = /([A-Za-z]+)\s*\(([^()]*)\)/g;
const show = (n: number) => String(n === 0 ? 0 : n);

/**
 * translate(tx[, ty = 0]), scale(sx[, sy = sx]), rotate(angle[, cx, cy]) with plain finite
 * numbers (no unit; the angle is in degrees), at most MAX_TRANSFORM_FUNCTIONS of them in
 * MAX_TRANSFORM_CHARS characters. Anything else (matrix, skew, translateX, "10px",
 * "30deg", var(), calc()) makes the whole value invalid.
 */
export function parseSvgTransform(v: unknown): SvgTransform | undefined {
  if (typeof v !== "string" || v.length > MAX_TRANSFORM_CHARS) return undefined;
  const text = v.trim();
  if (text === "" || text.replace(TRANSFORM_FUNCTION, "").replace(/[\s,]/g, "") !== "") return undefined;
  const out: string[] = [];
  let matrix: Matrix = [1, 0, 0, 1, 0, 0];
  for (const match of text.matchAll(TRANSFORM_FUNCTION)) {
    if (out.length >= MAX_TRANSFORM_FUNCTIONS) return undefined;
    const body = match[2]!.trim();
    const parts = body === "" ? [] : body.split(/\s*,\s*|\s+/);
    const a = parts.map(finite);
    if (a.some((n) => n === undefined || Math.abs(n) > MAX_BOX_LENGTH)) return undefined;
    const n = a as number[];
    const name = match[1]!;
    if (name === "translate" && (n.length === 1 || n.length === 2)) {
      const ty = n[1] ?? 0;
      out.push(`translate(${show(n[0]!)} ${show(ty)})`);
      matrix = multiply(matrix, [1, 0, 0, 1, n[0]!, ty]);
    } else if (name === "scale" && (n.length === 1 || n.length === 2)) {
      const sy = n[1] ?? n[0]!;
      out.push(`scale(${show(n[0]!)} ${show(sy)})`);
      matrix = multiply(matrix, [n[0]!, 0, 0, sy, 0, 0]);
    } else if (name === "rotate" && (n.length === 1 || n.length === 3)) {
      const radians = (n[0]! * Math.PI) / 180;
      const cos = Math.cos(radians);
      const sin = Math.sin(radians);
      const rotation: Matrix = [cos, sin, -sin, cos, 0, 0];
      if (n.length === 1) {
        out.push(`rotate(${show(n[0]!)})`);
        matrix = multiply(matrix, rotation);
      } else {
        out.push(`rotate(${show(n[0]!)} ${show(n[1]!)} ${show(n[2]!)})`);
        matrix = multiply(multiply(multiply(matrix, [1, 0, 0, 1, n[1]!, n[2]!]), rotation), [1, 0, 0, 1, -n[1]!, -n[2]!]);
      }
    } else return undefined;
  }
  return out.length ? { text: out.join(" "), matrix } : undefined;
}

// ---- one style object --------------------------------------------------------------------

/** The id of the PORTABLE_STYLE_RULES entry a validated style breaks, or null. */
export function brokenStyleRule(style: Record<string, string | number>): string | null {
  const n = (name: string): number | undefined => (typeof style[name] === "number" ? (style[name] as number) : undefined);
  const over = (a: number | undefined, b: number | undefined) => a !== undefined && b !== undefined && a > b;
  if (over(n("minWidth"), n("maxWidth"))) return "min-max-width";
  if (over(n("minHeight"), n("maxHeight"))) return "min-max-height";
  if (over(n("fontSize"), n("lineHeight"))) return "line-height";
  const side = (name: string) => n(name) ?? n("padding") ?? 0;
  const across = side("paddingLeft") + side("paddingRight");
  if (over(across, n("width")) || over(across, n("maxWidth"))) return "padding-width";
  const along = side("paddingTop") + side("paddingBottom");
  if (over(along, n("height")) || over(along, n("maxHeight"))) return "padding-height";
  return null;
}

// ---- one svg root --------------------------------------------------------------------------

export interface SvgFinding {
  code: "PROP_DROPPED" | "INVALID_NODE";
  message: string;
  nodeId: string;
}

/**
 * PORTABLE_SVG_RULES on a validated svg root (kind "p"); returns findings and, when any
 * prop or stop was adjusted, rewrites `root` while cloning modified descendant `VElement`s
 * so shared reference-table (`TreeRefs`) nodes from earlier frames are never mutated in place.
 */
export function checkSvgRoot(root: VElement): SvgFinding[] {
  const findings: SvgFinding[] = [];
  const nodes: VElement[] = [];
  // Every element in the drawing (portable primitives and catalog SVG elements such as
  // <defs>, <radialGradient>, <clipPath>, <mask>) shares one <svg> root ID namespace;
  // portable nodes under catalog containers such as <defs> belong to this root too.
  const collect = (node: VElement): void => {
    nodes.push(node);
    for (const child of node.c) if (typeof child !== "string") collect(child);
  };
  collect(root);

  // unique-id: the first node with an id keeps it.
  const ids = new Set<string>();
  const gradients = new Set<string>();
  // An id that two nodes of the root asked for names neither of them for a reference.
  const ambiguous = new Set<string>();
  const dropDuplicateId = new Set<VElement>();
  for (const node of nodes) {
    const id = node.p.id;
    if (typeof id !== "string") continue;
    if (ids.has(id)) {
      ambiguous.add(id);
      dropDuplicateId.add(node);
      findings.push({ code: "PROP_DROPPED", message: `<${node.t}>: prop "id" was dropped: the id is already used in this svg`, nodeId: node.i });
      continue;
    }
    ids.add(id);
    if ((node.g === "p" && node.t === "linearGradient") || (node.g === "c" && node.t === "radialGradient")) {
      gradients.add(id);
    }
  }

  const propPatches = new Map<VElement, Record<string, VElement["p"][string] | undefined>>();
  const childPatches = new Map<VElement, VNode[]>();
  const patchProp = (node: VElement, key: string, value: VElement["p"][string] | undefined): void => {
    let entry = propPatches.get(node);
    if (!entry) {
      entry = {};
      propPatches.set(node, entry);
    }
    entry[key] = value;
  };

  for (const node of nodes) {
    if (dropDuplicateId.has(node)) patchProp(node, "id", undefined);

    if (node.g === "p") {
      // local-gradient-reference
      for (const name of ["fill", "stroke"]) {
        const value = node.p[name];
        if (typeof value !== "string" || !value.startsWith("url(#")) continue;
        const id = value.slice(5, -1);
        if (gradients.has(id) && !ambiguous.has(id)) continue;
        // DECISIONS-step5 item 9: nothing is painted. Leaving the prop out would paint the
        // shape in the default colour (an opaque block nobody asked for), and a reference
        // that is not exactly one gradient of this root must not reach another one.
        patchProp(node, name, "none");
        findings.push({ code: "PROP_DROPPED", message: `<${node.t}>: prop "${name}" was set to "none": ${ambiguous.has(id) ? "its id is used more than once in this svg" : "it names no linearGradient of this svg"}`, nodeId: node.i });
      }
      // bounding-box-coordinates
      if (node.t === "linearGradient" && node.p.gradientUnits !== "userSpaceOnUse") {
        for (const name of ["x1", "y1", "x2", "y2"]) {
          const value = node.p[name];
          if (typeof value !== "number" || (value >= 0 && value <= 1)) continue;
          patchProp(node, name, undefined);
          findings.push({ code: "PROP_DROPPED", message: `<linearGradient>: prop "${name}" was dropped: with objectBoundingBox units a number is in 0..1`, nodeId: node.i });
        }
      }
    }

    // stop-order (portable <linearGradient> and catalog <radialGradient>)
    if ((node.g === "p" && node.t === "linearGradient") || (node.g === "c" && node.t === "radialGradient")) {
      let last = 0;
      const kept: VNode[] = [];
      for (const child of node.c) {
        if (typeof child !== "string" && child.g === "p" && child.t === "stop") {
          const offset = typeof child.p.offset === "number" ? child.p.offset : 0;
          if (offset < last) {
            findings.push({ code: "INVALID_NODE", message: "<stop> was left out: the offsets of a gradient's stops must not decrease", nodeId: child.i });
            continue;
          }
          last = offset;
        }
        kept.push(child);
      }
      if (kept.length !== node.c.length) childPatches.set(node, kept);
    }
  }

  if (propPatches.size > 0 || childPatches.size > 0) {
    const rewrite = (node: VElement): VElement => {
      const baseChildren = childPatches.get(node) ?? node.c;
      let childrenChanged = baseChildren !== node.c;
      const nextChildren = baseChildren.map((child) => {
        if (typeof child === "string") return child;
        const nextChild = rewrite(child);
        if (nextChild !== child) childrenChanged = true;
        return nextChild;
      });
      const patch = propPatches.get(node);
      if (!patch && !childrenChanged) return node;
      let nextProps = node.p;
      if (patch) {
        nextProps = { ...node.p };
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined) delete nextProps[k];
          else nextProps[k] = v;
        }
      }
      if (node === root) {
        root.p = nextProps;
        root.c = nextChildren;
        return root;
      }
      return { ...node, p: nextProps, c: nextChildren };
    };
    rewrite(root);
  }

  return findings;
}
