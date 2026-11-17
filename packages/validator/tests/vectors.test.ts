import { describe, expect, it } from "vitest";
import type { Catalog, VNode } from "@genui/protocol";
import { TreeRefs, validateFrame } from "../src/index";
import catalog from "../../protocol/vectors/catalog.basic.json";
import catalogSvgExtras from "../../protocol/vectors/catalog.svg-extras.json";
import invalid from "../../protocol/vectors/invalid.json";
import limits from "../../protocol/vectors/limits.json";
import open from "../../protocol/vectors/open.json";
import references from "../../protocol/vectors/references.json";
import portable from "../../protocol/vectors/portable.json";
import svgDefsGradients from "../../protocol/vectors/svg-defs-gradients.json";
import valid from "../../protocol/vectors/valid.json";

// Runs the protocol's vector files the way packages/protocol/README.md says another
// implementation must.
interface Step {
  frame: unknown;
  expect: { rejected?: boolean; needsFullSnapshot?: boolean; tree?: unknown; codes?: string[]; stats?: Record<string, number> };
}
interface Case {
  name: string;
  profile?: "portable/1" | "web-open/1";
  idPrefix?: string;
  references?: boolean;
  steps: Step[];
}
const FILES: Record<string, { catalog?: string; cases: Case[] }> = {
  valid,
  invalid,
  references,
  portable,
  open,
  limits,
  "svg-defs-gradients": svgDefsGradients,
} as unknown as Record<string, { catalog?: string; cases: Case[] }>;
const CATALOGS: Record<string, Catalog> = {
  "catalog.basic.json": catalog as unknown as Catalog,
  "catalog.svg-extras.json": catalogSvgExtras as unknown as Catalog,
};

describe.each(Object.entries(FILES))("vectors/%s.json", (_file, { catalog: catalogName, cases }) => {
  const full = CATALOGS[catalogName ?? "catalog.basic.json"]!;
  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const refs = c.references ? new TreeRefs() : undefined;
    const priorTrees: { step: number; snapshot: string; live: VNode[] }[] = [];
    for (const [index, step] of c.steps.entries()) {
      const at = `step ${index + 1}`;
      const r = validateFrame(step.frame, full, { idPrefix: c.idPrefix ?? "t-", refs, profile: c.profile ?? "portable/1" });
      const { diagnosticsOmitted: _omitted, guestDiagnostics: _guest, hostDiagnostics: _host, ...stats } = r.stats;
      const result = { tree: r.tree, codes: r.diagnostics.map((d) => d.code).sort(), stats, rejected: r.rejected };
      expect(r.needsFullSnapshot === true, at).toBe(step.expect.needsFullSnapshot === true);
      if (step.expect.tree !== undefined) expect(result.tree, at).toEqual(step.expect.tree);
      expect(result.codes, at).toEqual([...step.expect.codes!].sort());
      expect(result.stats, at).toEqual(step.expect.stats);
      expect(result.rejected, at).toBe(step.expect.rejected === true);
      for (const prev of priorTrees) {
        expect(JSON.stringify(prev.live), `step ${prev.step} tree must stay immutable after ${at}`).toBe(prev.snapshot);
      }
      priorTrees.push({ step: index + 1, snapshot: JSON.stringify(r.tree), live: r.tree });
    }
    if (c.name === "reference-expanded shape mutated by svg root check preserves prior frame tree") {
      expect(refs?.unsafe).toBe(true);
    }
  });
});
