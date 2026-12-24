/**
 * Stable DOM anchors for host features (comments, highlights, deep links) inside rendered cards.
 * Zero-QuickJS: safe to import from `@sprout-build/react/static`.
 */

/** Attribute carrying an element's stable VNode id (`n0:r:n2:k_42`) when `nodeIds` is enabled. */
export const SPROUT_NODE_ATTR = "data-sprout-node";

function findByAttr(container: ParentNode, attr: string, value: string): Element | null {
  if (typeof value !== "string" || value.length === 0) return null;
  for (const el of container.querySelectorAll(`[${attr}]`)) {
    if (el.getAttribute(attr) === value) return el;
  }
  return null;
}

/**
 * Finds the element rendered for a stable VNode id (as written to `data-sprout-node` by
 * `<SproutView nodeIds>` / `<SproutStaticView nodeIds>`) inside `container` (any ancestor of the
 * card, e.g. the host wrapper or `[data-sprout-content]`). Returns `null` when not rendered.
 */
export function findSproutNode(container: ParentNode, nodeId: string): Element | null {
  return findByAttr(container, SPROUT_NODE_ATTR, nodeId);
}

/** Stable VNode id of `el` or of its nearest annotated ancestor inside a card, else `null`. */
export function getSproutNodeId(el: Element | null | undefined): string | null {
  const hit = el?.closest?.(`[${SPROUT_NODE_ATTR}]`);
  return hit && hit.closest("[data-sprout-root]") ? hit.getAttribute(SPROUT_NODE_ATTR) : null;
}
