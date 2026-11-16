import { describe, expect, it } from "vitest";
import type { Catalog, VNode } from "@genui/protocol";
import { TreeRefs, validateFrame } from "../src/index";
import catalog from "../../protocol/vectors/catalog.basic.json";
import invalid from "../../protocol/vectors/invalid.json";
import limits from "../../protocol/vectors/limits.json";
import open from "../../protocol/vectors/open.json";
import references from "../../protocol/vectors/references.json";
import portable from "../../protocol/vectors/portable.json";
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
const FILES: Record<string, { cases: Case[] }> = { valid, invalid, references, portable, open, limits } as unknown as Record<string, { cases: Case[] }>;
const full = catalog as unknown as Catalog;

describe.each(Object.entries(FILES))("vectors/%s.json", (_file, { cases }) => {
  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const refs = c.references ? new TreeRefs() : undefined;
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
    }
  });
});
