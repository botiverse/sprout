import {
  MAX_SVG_USE_EXPANDED,
  analyzeSvgRefGraph,
  canonicalizeInlineStyleKey,
  scopeCss,
} from "@sprout-build/protocol";
import type {
  VElement as ProtocolVElement,
  VNode as ProtocolVNode,
  VPropValue,
} from "@sprout-build/protocol";
import { MAX_SANITIZED_ID_CHARS, isPlainRecord } from "./types.js";
import type { AddDiag } from "./types.js";

/**
 * Unified SVG reference graph & duplicate-ID cleanup across an entire card
 * (keep first duplicate `id`, strip later duplicates; enforce safe gradient/clipPath/<use>
 * ref rules and expanded geometry cost cap) so emitted frames always pass `validateVNodeTree`.
 */
export function pruneSvgRefGraph(root: ProtocolVNode[], addDiag: AddDiag): void {
  const svgGraph = analyzeSvgRefGraph(root, "", MAX_SVG_USE_EXPANDED, MAX_SANITIZED_ID_CHARS);
  if (svgGraph.issueCount === 0) return;

  if (svgGraph.hasDuplicateId) {
    const sample = [...svgGraph.duplicateIds].slice(0, 3).join(", ");
    addDiag(
      "PROP_DROPPED",
      `Stripped duplicate element id attribute(s) (kept first occurrence): ${sample}`,
    );
  }
  if (svgGraph.hasUnsafeSvgRef) {
    addDiag(
      "TREE_LIMIT",
      `Pruned unsafe, unresolved, or oversized SVG <use>/clipPath reference(s) (max ${MAX_SVG_USE_EXPANDED} expanded cost)`,
    );
  }

  const cleanSvgGraph = (list: ProtocolVNode[]): ProtocolVNode[] => {
    const next: ProtocolVNode[] = [];
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]!;
      if (typeof entry === "string") {
        next.push(entry);
        continue;
      }
      if (svgGraph.unsafeUseNodes.has(entry)) continue;

      let updated: ProtocolVElement = entry;
      const dropId = svgGraph.duplicateIdNodes.has(entry);
      const dropProps = svgGraph.unsafeProps.get(entry);
      const dropStyleProps = svgGraph.unsafeStyleProps.get(entry);
      const blockedStyleUrls = svgGraph.blockedStyleUrlIds.get(entry);

      if (entry.tag === "style" && blockedStyleUrls && entry.children) {
        const cssRaw = entry.children.filter((c): c is string => typeof c === "string").join("");
        const refiltered = scopeCss(
          cssRaw,
          "",
          "",
          undefined,
          undefined,
          (id) => !blockedStyleUrls.has(id),
        );
        if (refiltered.droppedCount > 0) {
          addDiag("STYLE_DROPPED", `Dropped unsafe SVG url(#...) declaration in "<style>"`, entry.id);
        }
        if (!refiltered.css.trim()) continue;
        updated = { ...updated, children: [refiltered.css] };
      }

      if ((dropId || dropProps || dropStyleProps) && updated.props) {
        const nextProps: Record<string, VPropValue> = {};
        let changed = false;
        for (const [pk, pv] of Object.entries(updated.props)) {
          if (pk === "id" && dropId) {
            changed = true;
            continue;
          }
          if (dropProps?.has(pk)) {
            changed = true;
            continue;
          }
          if (pk === "style" && dropStyleProps && isPlainRecord(pv)) {
            const nextStyle: Record<string, string | number> = {};
            let styleChanged = false;
            for (const [sk, sv] of Object.entries(pv)) {
              const ck = canonicalizeInlineStyleKey(sk)?.outKey;
              if (dropStyleProps.has(sk) || (ck !== undefined && dropStyleProps.has(ck))) {
                styleChanged = true;
                continue;
              }
              if (typeof sv === "string" || typeof sv === "number") nextStyle[sk] = sv;
            }
            if (styleChanged) {
              changed = true;
              if (Object.keys(nextStyle).length > 0) nextProps.style = nextStyle;
              continue;
            }
          }
          nextProps[pk] = pv;
        }
        if (changed) {
          const { props: _old, ...rest } = updated;
          updated = Object.keys(nextProps).length > 0 ? { ...rest, props: nextProps } : rest;
        }
      }

      if (updated.children && updated.tag !== "style") {
        const nextKids = cleanSvgGraph(updated.children as ProtocolVNode[]);
        if (
          nextKids.length !== updated.children.length ||
          nextKids.some((c, idx) => c !== updated.children![idx])
        ) {
          const { children: _oldKids, ...rest } = updated;
          updated = nextKids.length > 0 ? { ...rest, children: nextKids } : rest;
        }
      }
      if (updated.slots) {
        let slotsChanged = false;
        const nextSlots: Record<string, readonly ProtocolVNode[]> = {};
        for (const [sn, sl] of Object.entries(updated.slots)) {
          const pruned = cleanSvgGraph(sl as ProtocolVNode[]);
          if (pruned.length !== sl.length || pruned.some((c, idx) => c !== sl[idx])) {
            slotsChanged = true;
          }
          if (pruned.length > 0) {
            nextSlots[sn] = pruned;
          } else {
            slotsChanged = true;
          }
        }
        if (slotsChanged) {
          const { slots: _oldSlots, ...rest } = updated;
          updated = Object.keys(nextSlots).length > 0 ? { ...rest, slots: nextSlots } : rest;
        }
      }
      next.push(updated);
    }
    return next;
  };

  const cleanedRoot = cleanSvgGraph(root);
  root.length = 0;
  root.push(...cleanedRoot);
}
