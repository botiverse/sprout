import { MAX_VNODE_COUNT, MAX_VNODE_DEPTH } from "../constants.js";
import {
  MAX_STYLE_TEXT,
  canonicalizeInlineStyleKey,
  extractLocalCssUrlIds,
} from "../css.js";
import { isPlainObject } from "../value.js";
import {
  MAX_SCOPED_ELEMENT_ID_CHARS,
  MAX_SVG_TOTAL_GEOMETRY_CHARS,
  MAX_SVG_USE_EXPANDED,
  MAX_VNODE_KEYS_PER_MAP,
  SAFE_LOCAL_HASH_RE,
  SAFE_LOCAL_URL_REF_RE,
  SVG_CONTAINER_TAGS,
  SVG_FRAGMENT_REF_TAGS,
  SVG_GRADIENT_TAGS,
  SVG_PAINT_ATTR_NAMES,
  TEXT_ONLY_HTML_TAGS,
} from "./allowlists.js";
import {
  hasAnyOwnAccessor,
  hasArrayIndexAccessor,
  isSafeElementId,
  scopeElementId,
} from "./helpers.js";

export interface SvgRefAnalysis {
  readonly duplicateIds: ReadonlySet<string>;
  readonly duplicateIdNodes: WeakSet<object>;
  readonly unsafeUseNodes: WeakSet<object>;
  readonly unsafeProps: WeakMap<object, ReadonlySet<string>>;
  readonly unsafeStyleProps: WeakMap<object, ReadonlySet<string>>;
  readonly blockedStyleUrlIds: WeakMap<object, ReadonlySet<string>>;
  readonly issueCount: number;
  readonly hasDuplicateId: boolean;
  readonly hasUnsafeSvgRef: boolean;
}

const SVG_TEXT_TAGS: ReadonlySet<string> = new Set(["text", "tspan", "textPath"]);
const SVG_GLYPH_LIST_ATTRS: readonly string[] = ["x", "y", "dx", "dy", "rotate"];

function nodeGeometryCost(props: Record<string, unknown> | null): number {
  let cost = 1;
  if (!props) return cost;
  if (typeof props.d === "string") cost += Math.ceil(props.d.length / 32);
  if (typeof props.points === "string") cost += Math.ceil(props.points.length / 32);
  for (const attr of SVG_GLYPH_LIST_ATTRS) {
    const v = props[attr];
    if (typeof v === "string" && v.length > 32) {
      cost += Math.ceil(v.length / 4);
    }
  }
  return cost;
}

function isClipPathStyleKey(styleKey: string): boolean {
  const lower = styleKey.toLowerCase();
  return lower === "clippath" || lower === "clip-path" || lower === "-webkit-clip-path" || lower === "webkitclippath";
}

/**
 * Unified SVG reference graph & duplicate-ID analyzer across an entire card tree (HTML, SVG,
 * catalog components, slots, inline `style`, and `<style>` blocks).
 *
 * Enforces (after removing inherited container tags `pattern`/`mask`/`marker`):
 * 1. Unique element `id`s on the final prefixed DOM ID (zero hashing): keeps the FIRST owner
 *    in document order and strips duplicate `id`s from later owners (safe against decoy bombs
 *    while preserving legitimate repeated SVGO/Figma `<linearGradient id="paint0">` icons).
 * 2. `fill` / `stroke` / `stopColor` `url(#...)` may ONLY point to safe acyclic SVG gradients.
 * 3. `clipPath` / inline `style.clipPath` `url(#...)` may ONLY point to a leaf `<clipPath>`
 *    (no `<use>`, no nested `<clipPath>` or clip-path refs inside it).
 * 4. `<use href="#...">` targets may NOT contain `<use>`; they MAY reference safe gradients
 *    and safe leaf `<clipPath>` (or embed a leaf `<clipPath>`), with full geometry cost charged.
 * 5. `<style>` `url(#...)` may ONLY target safe acyclic SVG gradients.
 * 6. Combined expanded geometry/node cost across ALL `<use>` and `clipPath` references is capped
 *    at `maxUseExpanded` (default `MAX_SVG_USE_EXPANDED = 4,000`).
 */
export function analyzeSvgRefGraph(
  roots: unknown,
  scopePrefix = "",
  maxUseExpanded = MAX_SVG_USE_EXPANDED,
  maxScopedIdLen = MAX_SCOPED_ELEMENT_ID_CHARS,
): SvgRefAnalysis {
  const duplicateIds = new Set<string>();
  const duplicateIdNodes = new WeakSet<object>();
  const unsafeUseNodes = new WeakSet<object>();
  const unsafeProps = new WeakMap<object, Set<string>>();
  const unsafeStyleProps = new WeakMap<object, Set<string>>();
  const blockedStyleUrlIds = new WeakMap<object, Set<string>>();

  let issueCount = 0;
  let hasDuplicateId = false;
  let hasUnsafeSvgRef = false;

  interface IndexedNode {
    readonly el: Record<string, unknown>;
    readonly tag: string;
    readonly inSvg: boolean;
    readonly inClipPath: boolean;
    readonly parentEl: Record<string, unknown> | null;
    readonly props: Record<string, unknown> | null;
  }

  const entries: IndexedNode[] = [];
  const entryByEl = new WeakMap<object, IndexedNode>();
  const styleEntries: Array<{ readonly el: Record<string, unknown>; readonly css: string }> = [];
  const byId = new Map<string, IndexedNode>();
  const seenScopedIds = new Set<string>();
  const gradientHref = new Map<string, string>();

  let visited = 0;
  const indexTree = (
    node: unknown,
    depth: number,
    inSvg: boolean,
    inClipPath: boolean,
    parentEl: Record<string, unknown> | null,
  ): void => {
    if (depth > MAX_VNODE_DEPTH || ++visited > MAX_VNODE_COUNT * 2) {
      // P0-1: Fail closed on tree/visited overflow so blinder nodes can never silence SVG ref checks.
      hasUnsafeSvgRef = true;
      issueCount++;
      return;
    }
    if (!isPlainObject(node)) return;
    if (hasAnyOwnAccessor(node) !== null) return;
    const tag = typeof node.tag === "string" ? node.tag : "";
    const nowSvg = inSvg || tag === "svg";
    const nowClipPath = inClipPath || (nowSvg && SVG_CONTAINER_TAGS.has(tag));
    const props = isPlainObject(node.props) && hasAnyOwnAccessor(node.props) === null ? node.props : null;

    const entry: IndexedNode = { el: node, tag, inSvg: nowSvg, inClipPath: nowClipPath, parentEl, props };
    entries.push(entry);
    entryByEl.set(node, entry);

    if (props && typeof props.id === "string") {
      const rawId = props.id;
      const scoped = scopeElementId(scopePrefix, rawId, maxScopedIdLen);
      if (!scoped) {
        duplicateIdNodes.add(node);
        issueCount++;
        hasUnsafeSvgRef = true;
      } else if (byId.has(rawId) || seenScopedIds.has(scoped)) {
        // Keep FIRST occurrence in document order; strip duplicate `id` from later elements.
        duplicateIds.add(rawId);
        duplicateIdNodes.add(node);
        hasDuplicateId = true;
        issueCount++;
      } else {
        byId.set(rawId, entry);
        seenScopedIds.add(scoped);
        if (nowSvg && SVG_GRADIENT_TAGS.has(tag) && typeof props.href === "string") {
          const m = SAFE_LOCAL_HASH_RE.exec(props.href.trim());
          if (m && isSafeElementId(m[1]!)) {
            gradientHref.set(rawId, m[1]!);
          }
        }
      }
    }

    if (!nowSvg && tag === "style" && Array.isArray(node.children)) {
      let css = "";
      const lim = Math.min(node.children.length, MAX_VNODE_COUNT);
      for (let i = 0; i < lim; i++) {
        if (hasArrayIndexAccessor(node.children, i)) continue;
        const c = node.children[i];
        if (typeof c === "string") {
          css += c;
          if (css.length > MAX_STYLE_TEXT) break;
        }
      }
      if (css.length > 0 && css.length <= MAX_STYLE_TEXT) {
        styleEntries.push({ el: node, css });
      }
    }

    if (Array.isArray(node.children) && !( !nowSvg && TEXT_ONLY_HTML_TAGS.has(tag) )) {
      if (node.children.length > MAX_VNODE_COUNT) {
        hasUnsafeSvgRef = true;
        issueCount++;
      }
      const lim = Math.min(node.children.length, MAX_VNODE_COUNT);
      for (let i = 0; i < lim; i++) {
        if (visited > MAX_VNODE_COUNT * 2) {
          hasUnsafeSvgRef = true;
          issueCount++;
          break;
        }
        if (!hasArrayIndexAccessor(node.children, i)) {
          indexTree(node.children[i], depth + 1, nowSvg, nowClipPath, node);
        }
      }
    }
    if (!nowSvg && isPlainObject(node.slots) && hasAnyOwnAccessor(node.slots) === null) {
      const allSlotValues = Object.values(node.slots);
      if (allSlotValues.length > MAX_VNODE_KEYS_PER_MAP) {
        hasUnsafeSvgRef = true;
        issueCount++;
      }
      const slotLists = allSlotValues.slice(0, MAX_VNODE_KEYS_PER_MAP);
      for (const list of slotLists) {
        if (visited > MAX_VNODE_COUNT * 2) {
          hasUnsafeSvgRef = true;
          issueCount++;
          break;
        }
        if (Array.isArray(list)) {
          if (list.length > MAX_VNODE_COUNT) {
            hasUnsafeSvgRef = true;
            issueCount++;
          }
          const lim = Math.min(list.length, MAX_VNODE_COUNT);
          for (let i = 0; i < lim; i++) {
            if (visited > MAX_VNODE_COUNT * 2) {
              hasUnsafeSvgRef = true;
              issueCount++;
              break;
            }
            if (!hasArrayIndexAccessor(list, i)) {
              indexTree(list[i], depth + 1, false, false, node);
            }
          }
        }
      }
    }
  };

  if (Array.isArray(roots)) {
    if (roots.length > MAX_VNODE_COUNT) {
      hasUnsafeSvgRef = true;
      issueCount++;
    }
    const lim = Math.min(roots.length, MAX_VNODE_COUNT);
    for (let i = 0; i < lim; i++) {
      if (!hasArrayIndexAccessor(roots, i)) indexTree(roots[i], 0, false, false, null);
    }
  } else {
    indexTree(roots, 0, false, false, null);
  }

  const markProp = (el: object, key: string) => {
    let set = unsafeProps.get(el);
    if (!set) {
      set = new Set();
      unsafeProps.set(el, set);
    }
    if (!set.has(key)) {
      set.add(key);
      issueCount++;
      hasUnsafeSvgRef = true;
    }
  };
  const markStyleProp = (el: object, key: string) => {
    let set = unsafeStyleProps.get(el);
    if (!set) {
      set = new Set();
      unsafeStyleProps.set(el, set);
    }
    if (!set.has(key)) {
      set.add(key);
      issueCount++;
      hasUnsafeSvgRef = true;
    }
  };
  const markStyleUrlId = (el: object, id: string) => {
    let set = blockedStyleUrlIds.get(el);
    if (!set) {
      set = new Set();
      blockedStyleUrlIds.set(el, set);
    }
    if (!set.has(id)) {
      set.add(id);
      issueCount++;
      hasUnsafeSvgRef = true;
    }
  };

  const isAncestor = (maybeAnc: Record<string, unknown>, node: Record<string, unknown>): boolean => {
    let cur: Record<string, unknown> | null = node;
    for (let step = 0; cur && step <= MAX_VNODE_DEPTH; step++) {
      if (cur === maybeAnc) return true;
      cur = entryByEl.get(cur)?.parentEl ?? null;
    }
    return false;
  };

  const gradientSafeCache = new Map<string, boolean>();
  const isGradientChainSafe = (startId: string): boolean => {
    const cached = gradientSafeCache.get(startId);
    if (cached !== undefined) return cached;
    const seen = new Set<string>();
    let cur: string | undefined = startId;
    let ok = true;
    for (let hops = 0; cur !== undefined; hops++) {
      if (hops > 8 || seen.has(cur)) {
        ok = false;
        break;
      }
      seen.add(cur);
      const t = byId.get(cur);
      if (!t || !t.inSvg || !SVG_GRADIENT_TAGS.has(t.tag)) {
        ok = false;
        break;
      }
      cur = gradientHref.get(cur);
    }
    gradientSafeCache.set(startId, ok);
    return ok;
  };

  /** Inspects a `<clipPath>` subtree to verify it is a pure leaf clipPath (no `<use>`, no `<text>`, no clipPath refs). */
  const inspectLeafClipSubtree = (
    node: Record<string, unknown>,
    depth: number,
    isRootClip: boolean,
  ): { readonly safe: boolean; readonly cost: number } => {
    if (depth > MAX_VNODE_DEPTH) return { safe: false, cost: maxUseExpanded + 1 };
    const tag = typeof node.tag === "string" ? node.tag : "";
    if (tag === "use" || SVG_TEXT_TAGS.has(tag) || (!isRootClip && SVG_CONTAINER_TAGS.has(tag))) {
      return { safe: false, cost: 1 };
    }
    const props = isPlainObject(node.props) && hasAnyOwnAccessor(node.props) === null ? node.props : null;
    if (props) {
      if (typeof props.href === "string") {
        const m = SAFE_LOCAL_HASH_RE.exec(props.href.trim());
        if (!SVG_GRADIENT_TAGS.has(tag) || !m || !isSafeElementId(m[1]!) || !isGradientChainSafe(m[1]!)) {
          return { safe: false, cost: 1 };
        }
      }
      if (typeof props.clipPath === "string") return { safe: false, cost: 1 };
      for (const attr of SVG_PAINT_ATTR_NAMES) {
        const raw = props[attr];
        if (typeof raw !== "string") continue;
        const m = SAFE_LOCAL_URL_REF_RE.exec(raw.trim());
        if (m && (!isSafeElementId(m[1]!) || !isGradientChainSafe(m[1]!))) {
          return { safe: false, cost: 1 };
        }
      }
      if (isPlainObject(props.style) && hasAnyOwnAccessor(props.style) === null) {
        for (const sv of Object.values(props.style)) {
          if (typeof sv !== "string") continue;
          for (const refId of extractLocalCssUrlIds(sv)) {
            if (!isGradientChainSafe(refId)) return { safe: false, cost: 1 };
          }
        }
      }
    }
    let cost = nodeGeometryCost(props);
    if (cost > maxUseExpanded) return { safe: false, cost };
    if (Array.isArray(node.children)) {
      const lim = Math.min(node.children.length, MAX_VNODE_COUNT);
      for (let i = 0; i < lim; i++) {
        if (hasArrayIndexAccessor(node.children, i)) continue;
        const c = node.children[i];
        if (typeof c === "string") {
          cost += Math.ceil(c.length / 2);
          if (cost > maxUseExpanded) return { safe: false, cost };
          continue;
        }
        if (!isPlainObject(c)) continue;
        const sub = inspectLeafClipSubtree(c, depth + 1, false);
        if (!sub.safe) return { safe: false, cost };
        cost += sub.cost;
        if (cost > maxUseExpanded) return { safe: false, cost };
      }
    }
    return { safe: true, cost };
  };

  const clipPathCache = new Map<string, { readonly safe: boolean; readonly cost: number }>();
  const inspectClipPathById = (clipId: string): { readonly safe: boolean; readonly cost: number } => {
    const cached = clipPathCache.get(clipId);
    if (cached) return cached;
    const t = byId.get(clipId);
    const res =
      !t || !t.inSvg || t.tag !== "clipPath"
        ? { safe: false, cost: 1 }
        : inspectLeafClipSubtree(t.el, 0, true);
    clipPathCache.set(clipId, res);
    return res;
  };

  const useTargetCache = new Map<string, { readonly safe: boolean; readonly cost: number }>();
  const inspectUseTarget = (
    node: Record<string, unknown>,
    depth: number,
  ): { readonly safe: boolean; readonly cost: number } => {
    if (depth > MAX_VNODE_DEPTH) return { safe: false, cost: maxUseExpanded + 1 };
    const tag = typeof node.tag === "string" ? node.tag : "";
    if (tag === "use") return { safe: false, cost: 1 };
    // Inline `<clipPath>` inside a `<use>` target (common in SVGO/Figma exports) is allowed if leaf-only.
    if (tag === "clipPath") return inspectLeafClipSubtree(node, depth, true);

    const props = isPlainObject(node.props) && hasAnyOwnAccessor(node.props) === null ? node.props : null;
    let cost = nodeGeometryCost(props);
    if (cost > maxUseExpanded) return { safe: false, cost };

    if (props) {
      if (typeof props.href === "string") {
        const m = SAFE_LOCAL_HASH_RE.exec(props.href.trim());
        if (!SVG_GRADIENT_TAGS.has(tag) || !m || !isSafeElementId(m[1]!) || !isGradientChainSafe(m[1]!)) {
          return { safe: false, cost: 1 };
        }
      }
      if (typeof props.clipPath === "string") {
        const m = SAFE_LOCAL_URL_REF_RE.exec(props.clipPath.trim());
        if (!m || !isSafeElementId(m[1]!)) return { safe: false, cost: 1 };
        const cpTarget = byId.get(m[1]!);
        const cpInfo = inspectClipPathById(m[1]!);
        if (!cpTarget || !cpInfo.safe || isAncestor(cpTarget.el, node)) {
          return { safe: false, cost: 1 };
        }
        cost += cpInfo.cost;
        if (cost > maxUseExpanded) return { safe: false, cost };
      }
      for (const attr of SVG_PAINT_ATTR_NAMES) {
        const raw = props[attr];
        if (typeof raw !== "string") continue;
        const m = SAFE_LOCAL_URL_REF_RE.exec(raw.trim());
        if (m && (!isSafeElementId(m[1]!) || !isGradientChainSafe(m[1]!))) {
          return { safe: false, cost: 1 };
        }
      }
      if (isPlainObject(props.style) && hasAnyOwnAccessor(props.style) === null) {
        for (const [sk, sv] of Object.entries(props.style)) {
          if (typeof sv !== "string") continue;
          const isClip = isClipPathStyleKey(sk);
          for (const refId of extractLocalCssUrlIds(sv)) {
            if (isClip) {
              const cpTarget = byId.get(refId);
              const cpInfo = inspectClipPathById(refId);
              if (!cpTarget || !cpInfo.safe || isAncestor(cpTarget.el, node)) {
                return { safe: false, cost: 1 };
              }
              cost += cpInfo.cost;
              if (cost > maxUseExpanded) return { safe: false, cost };
            } else if (!isGradientChainSafe(refId)) {
              return { safe: false, cost: 1 };
            }
          }
        }
      }
    }
    if (Array.isArray(node.children)) {
      const lim = Math.min(node.children.length, MAX_VNODE_COUNT);
      for (let i = 0; i < lim; i++) {
        if (hasArrayIndexAccessor(node.children, i)) continue;
        const c = node.children[i];
        if (typeof c === "string") {
          cost += Math.ceil(c.length / 2);
          if (cost > maxUseExpanded) return { safe: false, cost };
          continue;
        }
        if (!isPlainObject(c)) continue;
        const sub = inspectUseTarget(c, depth + 1);
        if (!sub.safe) return { safe: false, cost };
        cost += sub.cost;
        if (cost > maxUseExpanded) return { safe: false, cost };
      }
    }
    return { safe: true, cost };
  };

  // Pass 2: validate `<use>`, SVG fragment refs, `clipPath`, paint attrs, geometry total cap, inline `style`, and `<style>`.
  let totalExpandedCost = 0;
  let totalGeometryChars = 0;
  for (const entry of entries) {
    const { el, tag, inSvg, inClipPath, props } = entry;
    if (inSvg && props) {
      if (typeof props.d === "string") {
        totalGeometryChars += props.d.length;
        if (totalGeometryChars > MAX_SVG_TOTAL_GEOMETRY_CHARS) markProp(el, "d");
      }
      if (typeof props.points === "string") {
        totalGeometryChars += props.points.length;
        if (totalGeometryChars > MAX_SVG_TOTAL_GEOMETRY_CHARS) markProp(el, "points");
      }
    }

    if (inSvg && tag === "use") {
      if (inClipPath) {
        unsafeUseNodes.add(el);
        issueCount++;
        hasUnsafeSvgRef = true;
        continue;
      } else {
        const rawHref = props && typeof props.href === "string" ? props.href.trim() : "";
        const m = SAFE_LOCAL_HASH_RE.exec(rawHref);
        const targetId = m && isSafeElementId(m[1]!) ? m[1]! : null;
        const target = targetId ? byId.get(targetId) : undefined;
        if (!targetId || !target || !target.inSvg || isAncestor(target.el, el)) {
          unsafeUseNodes.add(el);
          issueCount++;
          hasUnsafeSvgRef = true;
          continue;
        } else {
          let info = useTargetCache.get(targetId);
          if (!info) {
            info = inspectUseTarget(target.el, 0);
            useTargetCache.set(targetId, info);
          }
          if (!info.safe || totalExpandedCost + info.cost > maxUseExpanded) {
            unsafeUseNodes.add(el);
            issueCount++;
            hasUnsafeSvgRef = true;
            continue;
          } else {
            totalExpandedCost += info.cost;
          }
        }
      }
      // Fall through so safe `<use>` elements still have their own `clipPath`, paint attrs, and `style` checked.
    }

    if (!props) continue;

    if (inSvg) {
      // Non-`<use>` fragment `href` (`textPath`, `linearGradient`, `radialGradient`)
      if (tag !== "use" && typeof props.href === "string" && SVG_FRAGMENT_REF_TAGS.has(tag)) {
        const m = SAFE_LOCAL_HASH_RE.exec(props.href.trim());
        const targetId = m && isSafeElementId(m[1]!) ? m[1]! : null;
        const target = targetId ? byId.get(targetId) : undefined;
        if (!targetId || !target || !target.inSvg) {
          markProp(el, "href");
        } else if (SVG_GRADIENT_TAGS.has(tag)) {
          if (!isGradientChainSafe(targetId)) markProp(el, "href");
        } else if (tag === "textPath") {
          // P1-11: Charge target path geometry + glyph count against expanded SVG ref budget.
          const textLen = Array.isArray(el.children)
            ? el.children.reduce((acc: number, c: unknown) => acc + (typeof c === "string" ? c.length : 0), 0)
            : 0;
          const tpCost = nodeGeometryCost(target.props) + Math.ceil(textLen / 2);
          if (inClipPath || target.tag !== "path" || totalExpandedCost + tpCost > maxUseExpanded) {
            markProp(el, "href");
          } else {
            totalExpandedCost += tpCost;
          }
        } else {
          markProp(el, "href");
        }
      }

      // `clipPath="url(#...)"` — must target a safe leaf `<clipPath>` within card ref budget
      if (typeof props.clipPath === "string") {
        const m = SAFE_LOCAL_URL_REF_RE.exec(props.clipPath.trim());
        const targetId = m && isSafeElementId(m[1]!) ? m[1]! : null;
        const target = targetId ? byId.get(targetId) : undefined;
        const cpInfo = targetId ? inspectClipPathById(targetId) : null;
        if (
          inClipPath ||
          !targetId ||
          !target ||
          !cpInfo?.safe ||
          isAncestor(target.el, el) ||
          totalExpandedCost + cpInfo.cost > maxUseExpanded
        ) {
          markProp(el, "clipPath");
        } else {
          totalExpandedCost += cpInfo.cost;
        }
      }

      // `fill` / `stroke` / `stopColor` `url(#...)` — strictly acyclic SVG gradients only
      for (const attr of SVG_PAINT_ATTR_NAMES) {
        const raw = props[attr];
        if (typeof raw !== "string") continue;
        const m = SAFE_LOCAL_URL_REF_RE.exec(raw.trim());
        if (!m) continue;
        if (!isSafeElementId(m[1]!) || !isGradientChainSafe(m[1]!)) {
          markProp(el, attr);
        }
      }
    }

    // Inline `style={{ ... }}` `url(#...)` checks (applies to HTML, SVG, AND catalog elements!)
    if (isPlainObject(props.style) && hasAnyOwnAccessor(props.style) === null) {
      for (const [sk, sv] of Object.entries(props.style)) {
        if (typeof sv !== "string") continue;
        const ids = extractLocalCssUrlIds(sv);
        if (ids.length === 0) continue;
        const canonKey = canonicalizeInlineStyleKey(sk)?.outKey ?? sk;
        const isClip = isClipPathStyleKey(sk) || isClipPathStyleKey(canonKey);
        for (const targetId of ids) {
          if (isClip) {
            const target = byId.get(targetId);
            const cpInfo = inspectClipPathById(targetId);
            if (
              inClipPath ||
              !target ||
              !cpInfo.safe ||
              isAncestor(target.el, el) ||
              totalExpandedCost + cpInfo.cost > maxUseExpanded
            ) {
              markStyleProp(el, canonKey);
              break;
            }
            totalExpandedCost += cpInfo.cost;
          } else if (!isGradientChainSafe(targetId)) {
            markStyleProp(el, canonKey);
            break;
          }
        }
      }
    }
  }

  // Pass 3: `<style>` `url(#...)` rules — strictly acyclic SVG gradients only.
  for (const st of styleEntries) {
    for (const targetId of extractLocalCssUrlIds(st.css)) {
      if (!isGradientChainSafe(targetId)) {
        markStyleUrlId(st.el, targetId);
      }
    }
  }

  return {
    duplicateIds,
    duplicateIdNodes,
    unsafeUseNodes,
    unsafeProps,
    unsafeStyleProps,
    blockedStyleUrlIds,
    issueCount,
    hasDuplicateId,
    hasUnsafeSvgRef,
  };
}

/**
 * Compatibility wrapper returning unsafe `<use>` elements and total SVG reference issues from
 * `analyzeSvgRefGraph`.
 */
export function findUnsafeSvgUseNodes(
  roots: unknown,
  maxExpanded = MAX_SVG_USE_EXPANDED,
): { readonly unsafe: WeakSet<object>; readonly count: number } {
  const analysis = analyzeSvgRefGraph(roots, "", maxExpanded);
  return { unsafe: analysis.unsafeUseNodes, count: analysis.issueCount };
}

