/**
 * Keep the identity of what did not change between two trees of a block.
 *
 * Every render of the sandbox comes back as fresh JSON, so every node is a new object
 * even when nothing about it changed, and a renderer would draw every component of the
 * block again. While a block streams, only the path to the element being written
 * changes; a subtree that is deep-equal to the one already on screen is replaced by that
 * one (the same object), so a renderer that compares by identity skips it.
 * Ported from the prototype's shareTree.ts (keys: k -> i, o -> g; events are compared too).
 */
import type { VNode } from "@genui/protocol";
import type { TreeRefs } from "./treeRefs";

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  for (const key of keysA) {
    if (!sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
  }
  return true;
}

/** Sizes of the subtrees that were kept: they are counted again on every tree. */
const sizes = new WeakMap<object, number>();

function countNodes(node: VNode): number {
  if (typeof node === "string") return 0;
  const known = sizes.get(node);
  if (known !== undefined) return known;
  let n = 1;
  for (const child of node.c) n += countNodes(child);
  sizes.set(node, n);
  return n;
}

function shareNode(prev: VNode | undefined, next: VNode, refs: TreeRefs | undefined): VNode {
  // The same object: a part the host was referred to (TreeRefs).
  if (prev === next || typeof next === "string" || typeof prev !== "object") return next;
  if (prev.t !== next.t || prev.i !== next.i || prev.g !== next.g) return next;
  let same = prev.c.length === next.c.length;
  for (let i = 0; i < next.c.length; i++) {
    const child = shareNode(prev.c[i], next.c[i]!, refs);
    if (child !== prev.c[i]) same = false;
    next.c[i] = child;
  }
  if (!same || !sameValue(prev.p, next.p) || !sameValue(prev.e, next.e)) return next;
  refs?.repoint(next, prev);
  return prev;
}

/**
 * `next` with every subtree that equals its counterpart in `prev` replaced by it. With
 * `refs`, a part of `next` that is replaced is the replacement from then on.
 */
export function shareTree(prev: VNode[] | null, next: VNode[], refs?: TreeRefs): { nodes: VNode[]; shared: number } {
  if (!prev) return { nodes: next, shared: 0 };
  let shared = 0;
  const nodes = next.map((node, i) => {
    const kept = shareNode(prev[i], node, refs);
    if (kept === prev[i]) shared += countNodes(kept);
    else if (typeof kept !== "string") shared += countKept(prev[i], kept);
    return kept;
  });
  return { nodes, shared };
}

/** Nodes under `node` that are `prev`'s own objects. */
function countKept(prev: VNode | undefined, node: VNode): number {
  if (typeof node === "string" || typeof prev !== "object") return 0;
  let n = 0;
  for (let i = 0; i < node.c.length; i++) {
    const child = node.c[i]!;
    if (typeof child === "string") continue;
    n += child === prev.c[i] ? countNodes(child) : countKept(prev.c[i], child);
  }
  return n;
}
