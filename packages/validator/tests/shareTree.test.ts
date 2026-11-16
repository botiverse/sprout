import { describe, expect, it } from "vitest";
import type { EventBinding, VNode } from "@genui/protocol";
import { shareTree } from "../src/index";

// The prototype's describe("shareTree") of tests/genuiStreamCompiler.test.ts on the
// genui.tree/1 node: a handler is an event binding in `e`, not a `{ $fn }` prop.
describe("shareTree", () => {
  const node = (t: string, c: VNode[] = [], p: Record<string, string | number> = {}, e: Record<string, EventBinding> = {}): VNode => ({ i: "0", g: "c", t, p, e, c });
  it("keeps the objects of the subtrees that did not change", () => {
    const prev = [node("Stack", [node("Card", [node("Text", ["a"])]), node("Row", [node("Text", ["b"])])])];
    const next = [node("Stack", [node("Card", [node("Text", ["a"])]), node("Row", [node("Text", ["b"]), node("Badge", ["new"])])])];
    const { nodes, shared } = shareTree(prev, next);
    const prevStack = prev[0] as Exclude<VNode, string>;
    const stack = nodes[0] as Exclude<VNode, string>;
    expect(stack).not.toBe(prevStack);
    expect(stack.c[0]).toBe(prevStack.c[0]);
    expect(stack.c[1]).not.toBe(prevStack.c[1]);
    expect((stack.c[1] as Exclude<VNode, string>).c[0]).toBe((prevStack.c[1] as Exclude<VNode, string>).c[0]);
    expect(shared).toBe(3);
  });
  it("a changed prop or handler id is a change", () => {
    const prev = [node("Button", ["go"], { size: "sm" }, { click: { h: 1, e: 1 } })];
    expect(shareTree(prev, [node("Button", ["go"], { size: "sm" }, { click: { h: 1, e: 1 } })]).nodes[0]).toBe(prev[0]);
    expect(shareTree(prev, [node("Button", ["go"], { size: "sm" }, { click: { h: 2, e: 1 } })]).nodes[0]).not.toBe(prev[0]);
    expect(shareTree(prev, [node("Button", ["go"], { size: "md" }, { click: { h: 1, e: 1 } })]).nodes[0]).not.toBe(prev[0]);
  });
  it("a changed kind, id or handler epoch is a change (new with the encoding)", () => {
    const prev = [node("Button", ["go"], {}, { click: { h: 1, e: 1 } })];
    expect(shareTree(prev, [node("Button", ["go"], {}, { click: { h: 1, e: 2 } })]).nodes[0]).not.toBe(prev[0]);
    expect(shareTree(prev, [{ ...(node("Button", ["go"], {}, { click: { h: 1, e: 1 } }) as object), g: "p" } as VNode]).nodes[0]).not.toBe(prev[0]);
    expect(shareTree(prev, [{ ...(node("Button", ["go"], {}, { click: { h: 1, e: 1 } }) as object), i: "1" } as VNode]).nodes[0]).not.toBe(prev[0]);
  });
});
