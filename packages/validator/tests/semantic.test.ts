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

describe("an explicit null item", () => {
  const frame = (root: unknown[]) => ({ protocol: "genui.tree/1", runtimeEpoch: 1, frameRevision: 1, root });
  it("in root: left out and reported as INVALID_NODE", () => {
    const r = validateFrame(frame(["a", null, "b"]), { components: {} }, { profile: "portable/1" });
    expect(r.rejected).toBe(false);
    expect(r.tree).toEqual(["a", "b"]);
    expect(r.diagnostics.map((d) => [d.code, d.message])).toEqual([["INVALID_NODE", "An item of type null was left out"]]);
  });
  it("in a node's c: the same, and the node is kept", () => {
    const r = validateFrame(frame([{ i: "/n:0", g: "p", t: "div", c: [null, "x", null] }]), { components: {} }, { profile: "portable/1" });
    expect(r.tree).toEqual([{ i: "/n:0", g: "p", t: "div", p: {}, e: {}, c: ["x"] }]);
    expect(r.diagnostics.map((d) => d.code)).toEqual(["INVALID_NODE", "INVALID_NODE"]);
  });
});

// Hand-derived (ruling 11): the complete frame's envelope.
interface EnvelopeCase {
  name: string;
  frame: unknown;
  host?: { surfaceId?: string; surfaceGeneration?: number; sourceRevision?: number; stateRevision?: number };
  expect: { envelope?: unknown; rejected?: boolean; codes?: string[] };
}
describe("vectors/semantic.json: envelopes (hand-derived)", () => {
  it.each((semantic.envelopes.cases as unknown as EnvelopeCase[]).map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const r = validateFrame(c.frame, catalog as unknown as Catalog, { idPrefix: "t-", profile: "portable/1", ...(c.host ? { envelope: c.host } : {}) });
    expect(r.rejected).toBe(c.expect.rejected === true);
    if (c.expect.envelope !== undefined) expect(r.envelope).toEqual(c.expect.envelope);
    else expect(r.envelope).toBeNull();
    if (c.expect.codes) expect(r.diagnostics.map((d) => d.code)).toEqual(c.expect.codes);
  });
});
