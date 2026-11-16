import { describe, expect, it } from "vitest";
import type { Catalog } from "@genui/protocol";
import { TreeRefs, validateFrame } from "../src/index";
import catalog from "../../protocol/vectors/catalog.basic.json";
import semantic from "../../protocol/vectors/semantic.json";

// vectors/semantic.json is written by hand (its expected values are derived from the
// rules, not from this validator). Only what the file states is compared.
interface Step {
  frame: unknown;
  expect: { rejected?: boolean; needsFullSnapshot?: boolean; codes: string[]; tree?: unknown };
}
interface Case {
  name: string;
  references?: boolean;
  steps: Step[];
}

describe("vectors/semantic.json: frames (hand-derived)", () => {
  it.each((semantic.frames as unknown as Case[]).map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const refs = c.references ? new TreeRefs() : undefined;
    for (const [index, step] of c.steps.entries()) {
      const at = `step ${index + 1}`;
      const r = validateFrame(step.frame, catalog as unknown as Catalog, { idPrefix: "t-", refs, profile: "portable/1" });
      expect(r.rejected, at).toBe(step.expect.rejected === true);
      expect(r.needsFullSnapshot === true, at).toBe(step.expect.needsFullSnapshot === true);
      expect(r.diagnostics.map((d) => d.code).sort(), at).toEqual([...step.expect.codes].sort());
      if (step.expect.tree !== undefined) expect(r.tree, at).toEqual(step.expect.tree);
      // A rejected frame offers nothing to draw.
      if (step.expect.rejected) expect(r.tree, at).toEqual([]);
    }
  });
});
