import { describe, expect, it } from "vitest";
import type { Catalog } from "@genui/protocol";
import { canonicalColor, canonicalFontWeight, canonicalFraction, canonicalViewBox, isPathData, parseSvgTransform, validateFrame } from "../src/index";
import catalog from "../../protocol/vectors/catalog.basic.json";
import vectors from "../../protocol/vectors/portable-semantic.json";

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
