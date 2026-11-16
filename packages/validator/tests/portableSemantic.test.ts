import { describe, expect, it } from "vitest";
import type { Catalog } from "@genui/protocol";
import { canonicalColor, canonicalFontWeight, canonicalFraction, canonicalViewBox, isPathData, parseSvgTransform, validateFrame } from "../src/index";
import catalog from "../../protocol/vectors/catalog.basic.json";
import vectors from "../../protocol/vectors/portable-semantic.json";
import { portableItems } from "@genui/protocol";
import type { VNode } from "@genui/protocol";

// vectors/portable-semantic.json is hand-derived from the ruling (SPEC section 15, item
// 9): nothing in it was produced by this validator. Only what the file states is compared.
describe("portable-semantic.json: value forms (hand-derived)", () => {
  it.each(vectors.colors.map((c) => [JSON.stringify(c.in), c] as const))("colour %s", (_n, c) => expect(canonicalColor(c.in) ?? null).toBe(c.out));
  it.each(vectors.viewBoxes.map((c) => [JSON.stringify(c.in), c] as const))("viewBox %s", (_n, c) => expect(canonicalViewBox(c.in) ?? null).toBe(c.out));
  it.each(vectors.fontWeights.map((c) => [JSON.stringify(c.in), c] as const))("fontWeight %s", (_n, c) => expect(canonicalFontWeight(c.in) ?? null).toBe(c.out));
  it.each(vectors.fractions.map((c) => [JSON.stringify(c.in), c] as const))("fraction %s", (_n, c) => expect(canonicalFraction(c.in) ?? null).toBe(c.out));
  it.each(vectors.paths.map((c) => [JSON.stringify(c.d), c] as const))("path %s", (_n, c) => expect(isPathData(c.d)).toBe(c.valid));
  it.each((vectors.transforms as { in: string; text: string | null; points?: { from: number[]; to: number[] }[] }[]).map((c) => [JSON.stringify(c.in), c] as const))("transform %s", (_n, c) => {
    const parsed = parseSvgTransform(c.in);
    expect(parsed?.text ?? null).toBe(c.text);
    for (const point of c.points ?? []) {
      const [a, b, cc, d, e, f] = parsed!.matrix;
      const [x, y] = point.from as [number, number];
      expect(a * x + cc * y + e).toBeCloseTo(point.to[0]!, 9);
      expect(b * x + d * y + f).toBeCloseTo(point.to[1]!, 9);
    }
  });
});

interface Case {
  name: string;
  steps: { frame: unknown; expect: { codes: string[]; tree?: unknown } }[];
}
describe("portable-semantic.json: frames (hand-derived)", () => {
  it.each((vectors.frames as unknown as Case[]).map((c) => [c.name, c] as const))("%s", (_name, c) => {
    for (const step of c.steps) {
      const r = validateFrame(step.frame, catalog as unknown as Catalog, { idPrefix: "t-", profile: "portable/1" });
      expect(r.rejected).toBe(false);
      expect(r.diagnostics.map((d) => d.code).sort()).toEqual([...step.expect.codes].sort());
      if (step.expect.tree !== undefined) expect(r.tree).toEqual(step.expect.tree);
    }
  });
});

// DECISIONS-step5 item 3: which children of a div are one text item.
describe("portable-semantic.json: text items (hand-derived)", () => {
  const cases = (vectors as unknown as { textItems: { cases: { name: string; children: VNode[]; expect: [string, number, number?][] }[] } }).textItems.cases;
  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(portableItems(c.children).map((item) => (item.kind === "text" ? ["text", item.from, item.to] : ["node", item.index]))).toEqual(c.expect);
  });
  it("covers every child exactly once, in order, and no two text items touch", () => {
    for (const c of cases) {
      const items = portableItems(c.children);
      const covered = items.flatMap((item) => (item.kind === "text" ? Array.from({ length: item.to - item.from }, (_, k) => item.from + k) : [item.index]));
      expect(covered, c.name).toEqual(c.children.map((_, index) => index));
      for (let i = 1; i < items.length; i++) expect(items[i - 1]!.kind === "text" && items[i]!.kind === "text", c.name).toBe(false);
    }
  });
});
