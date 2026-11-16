import { describe, expect, it } from "vitest";
import type { Catalog } from "@genui/protocol";
import { CatalogError, canonicalColor, canonicalFontWeight, canonicalFraction, canonicalViewBox, capabilityManifest, isPathData, parseSvgTransform, validateFrame } from "../src/index";
import catalog from "../../protocol/vectors/catalog.basic.json";
import vectors from "../../protocol/vectors/portable-semantic.json";
import vectors2 from "../../protocol/vectors/portable-semantic.v2.json";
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

// vectors/portable-semantic.v2.json: portable-primitives/2 (a span's group opacity),
// hand-derived from the ruling. The /1 file above is untouched and is still run under /1.
describe("portable-semantic.v2.json: portable-primitives/2 (hand-derived)", () => {
  const options = { idPrefix: "t-", profile: "portable/1", primitivesVersion: vectors2.primitivesVersion } as const;
  it.each((vectors2.frames as unknown as Case[]).map((c) => [c.name, c] as const))("%s", (_name, c) => {
    for (const step of c.steps) {
      const r = validateFrame(step.frame, catalog as unknown as Catalog, options);
      expect(r.rejected).toBe(false);
      expect(r.diagnostics.map((d) => d.code).sort()).toEqual([...step.expect.codes].sort());
      expect(r.tree).toEqual(step.expect.tree);
    }
  });

  it("the same frames under /1 (the default, and named): every span opacity is dropped, as it always was", () => {
    for (const named of [{}, { primitivesVersion: "portable-primitives/1" }]) {
      for (const c of vectors2.frames as unknown as Case[]) {
        for (const step of c.steps) {
          const r = validateFrame(step.frame, catalog as unknown as Catalog, { idPrefix: "t-", profile: "portable/1", ...named });
          const spans: { p: { style?: Record<string, unknown> } }[] = [];
          const walk = (list: readonly VNode[]): void => {
            for (const node of list) {
              if (typeof node === "string") continue;
              if (node.t === "span") spans.push(node as never);
              walk(node.c);
            }
          };
          walk(r.tree);
          expect(spans.length, c.name).toBeGreaterThan(0);
          for (const span of spans) expect(span.p.style ?? {}, c.name).not.toHaveProperty("opacity");
        }
      }
    }
    // One of them exactly: nested 0.5 / 0.5 is two PROP_DROPPED under /1.
    const nested = (vectors2.frames as unknown as Case[])[0]!.steps[0]!;
    expect(validateFrame(nested.frame, catalog as unknown as Catalog, { profile: "portable/1" }).diagnostics.map((d) => d.code)).toEqual(["PROP_DROPPED", "PROP_DROPPED"]);
  });

  it("a version this validator does not know: the frame is refused, not drawn as /1 or /2", () => {
    const unknown = vectors2.unknownVersion;
    const r = validateFrame(unknown.frame, catalog as unknown as Catalog, { profile: "portable/1", primitivesVersion: unknown.primitivesVersion });
    expect(r.rejected).toBe(true);
    expect(r.tree).toEqual(unknown.expect.tree);
    expect(r.diagnostics.map((d) => d.code)).toEqual(unknown.expect.codes);
    expect(r.diagnostics[0]!.message).toContain("portable-primitives/3");
    // The profile that has no primitives does not look at the version.
    expect(validateFrame(unknown.frame, catalog as unknown as Catalog, { profile: "web-open/1", primitivesVersion: unknown.primitivesVersion }).rejected).toBe(false);
  });

  it("the manifest says the version the surface draws and the versions known here; an unknown one is an error", () => {
    expect(capabilityManifest(catalog as unknown as Catalog, "portable/1")).toMatchObject({ primitivesVersion: "portable-primitives/1", primitivesVersions: ["portable-primitives/1", "portable-primitives/2"] });
    const two = capabilityManifest(catalog as unknown as Catalog, "portable/1", null, "portable-primitives/2");
    expect(two.primitivesVersion).toBe("portable-primitives/2");
    expect((two.primitives.span!.props.style as { properties: object }).properties).toHaveProperty("opacity");
    expect(two.portable!.defaults).toMatchObject({ span: { opacity: 1 } });
    expect((capabilityManifest(catalog as unknown as Catalog, "portable/1").primitives.span!.props.style as { properties: object }).properties).not.toHaveProperty("opacity");
    expect(capabilityManifest(catalog as unknown as Catalog, "web-open/1", null, "portable-primitives/2")).toMatchObject({ primitivesVersion: null, primitivesVersions: null, primitives: {} });
    expect(() => capabilityManifest(catalog as unknown as Catalog, "portable/1", null, "portable-primitives/3")).toThrow(CatalogError);
    let refused: unknown;
    try {
      capabilityManifest(catalog as unknown as Catalog, "portable/1", null, "portable-primitives/3");
    } catch (e) {
      refused = e;
    }
    expect((refused as CatalogError).code).toBe("UNSUPPORTED_CAPABILITY");
  });
});
