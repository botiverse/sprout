// vectors/controlled.json (hand-derived, DECISIONS-step5 item 4): a controlled value that
// does not fit refuses the whole frame with a field diagnostic; a display prop is
// dropped; the event's text limit is the controlled prop's. Only what the file states
// is compared.
import { describe, expect, it } from "vitest";
import type { Catalog, VNode } from "@genui/protocol";
import { checkHandlerArguments, eventArgumentsKind, eventTextLimit, validateFrame } from "../src/index";
import vectors from "../../protocol/vectors/controlled.json";

const catalog = vectors.catalog as unknown as Catalog;
interface FrameCase {
  name: string;
  frame: unknown;
  expect: { rejected: boolean; codes: string[]; field?: string; nodeId?: string; props?: Record<string, unknown> };
}
const propsOf = (tree: readonly VNode[], out: Record<string, unknown> = {}): Record<string, unknown> => {
  for (const node of tree) {
    if (typeof node === "string") continue;
    out[node.i] = node.p;
    propsOf(node.c, out);
  }
  return out;
};

describe("vectors/controlled.json: frames (hand-derived)", () => {
  expect(vectors.handDerived).toBe(true);
  it.each((vectors.frames as unknown as FrameCase[]).map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const result = validateFrame(c.frame, catalog, { profile: "portable/1" });
    expect(result.rejected).toBe(c.expect.rejected);
    expect(result.diagnostics.map((d) => d.code).sort()).toEqual([...c.expect.codes].sort());
    if (c.expect.rejected) {
      // Nothing to draw, and one diagnostic that names the node and the field.
      expect(result.tree).toEqual([]);
      expect(result.diagnostics).toMatchObject([{ field: c.expect.field, nodeId: c.expect.nodeId, origin: "host" }]);
    }
    if (c.expect.props) {
      const got = propsOf(result.tree);
      for (const [id, props] of Object.entries(c.expect.props)) expect(got[id], id).toEqual(props);
    }
  });
});

describe("vectors/controlled.json: events (hand-derived)", () => {
  it.each(vectors.events.map((c, index) => [index, c.component, c.event, c] as const))("case %i: %s %s", (_i, _c, _e, c) => {
    const limit = eventTextLimit(catalog, "c", c.component);
    expect(limit).toBe(c.limit);
    const checked = checkHandlerArguments(eventArgumentsKind(catalog, "c", c.component, c.event), c.args, limit);
    expect(checked.ok).toBe(c.valid);
    if (checked.ok) expect(checked.args).toEqual(c.args);
  });
  it("a node that is not a catalog component, and an unknown one, have the protocol's limit", () => {
    expect(eventTextLimit(catalog, "p", "div")).toBe(4000);
    expect(eventTextLimit(catalog, "c", "Nope")).toBe(4000);
    expect(eventTextLimit(catalog, "c", "constructor")).toBe(4000);
  });
});
