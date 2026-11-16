import { describe, expect, it } from "vitest";
import type { Catalog, VNode } from "@genui/protocol";
import { MissingPartError, TreeRefs, validateFrame } from "../src/index";
import catalog from "../../protocol/vectors/catalog.basic.json";
import invalid from "../../protocol/vectors/invalid.json";
import limits from "../../protocol/vectors/limits.json";
import open from "../../protocol/vectors/open.json";
import references from "../../protocol/vectors/references.json";
import valid from "../../protocol/vectors/valid.json";

// Runs the protocol's vector files the way packages/protocol/README.md says another
// implementation must.
interface Step {
  frame: unknown;
  expect: { error?: string; rejected?: boolean; tree?: unknown; codes?: string[]; stats?: Record<string, number> };
}
interface Case {
  name: string;
  open?: boolean;
  idPrefix?: string;
  references?: boolean;
  steps: Step[];
}
const FILES: Record<string, { cases: Case[] }> = { valid, invalid, references, open, limits } as unknown as Record<string, { cases: Case[] }>;
const full = catalog as unknown as Catalog;

describe.each(Object.entries(FILES))("vectors/%s.json", (_file, { cases }) => {
  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const refs = c.references ? new TreeRefs() : undefined;
    const used: Catalog = c.open ? full : { components: full.components };
    for (const [index, step] of c.steps.entries()) {
      const at = `step ${index + 1}`;
      let result: { tree: VNode[]; codes: string[]; stats: Record<string, number>; rejected: boolean } | null = null;
      try {
        const r = validateFrame(step.frame, used, { idPrefix: c.idPrefix ?? "t-", refs });
        const { diagnosticsOmitted: _omitted, ...stats } = r.stats;
        result = { tree: r.tree, codes: r.diagnostics.map((d) => d.code).sort(), stats, rejected: r.rejected };
      } catch (e) {
        if (!(e instanceof MissingPartError)) throw e;
        expect(e.code, at).toBe("MISSING_REFERENCE");
      }
      if (step.expect.error) {
        expect(result, at).toBeNull();
        continue;
      }
      expect(result, at).not.toBeNull();
      if (step.expect.tree !== undefined) expect(result!.tree, at).toEqual(step.expect.tree);
      expect(result!.codes, at).toEqual([...step.expect.codes!].sort());
      expect(result!.stats, at).toEqual(step.expect.stats);
      expect(result!.rejected, at).toBe(step.expect.rejected === true);
    }
  });
});
