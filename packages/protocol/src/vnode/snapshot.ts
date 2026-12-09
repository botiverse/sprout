import {
  CATALOG_VERSION_RELATION,
  FORBIDDEN_IDENTIFIER_NAMES,
  MAX_VNODE_COUNT,
  MAX_VNODE_DEPTH,
} from "../constants.js";
import { MAX_CSS_SHAPE_TOTAL_CHARS, MAX_STYLE_PROPS } from "../css.js";
import type { CssShapeBudget } from "../css.js";
import type { VElement, VNode, VNodeCatalogPolicy } from "../types.js";
import { compareCodePoints, hasLoneSurrogate, isPlainObject, setOwnProp } from "../value.js";
import { MAX_VNODE_KEYS_PER_MAP } from './allowlists.js';
import type { VNodeLimits } from './allowlists.js';
import { cloneBoundedJsonValue, collectVNodeStyleKeyframes, hasAnyOwnAccessor } from "./helpers.js";
import { analyzeSvgRefGraph } from './svgRefs.js';
import type { SvgRefAnalysis } from './svgRefs.js';
import { validateVNodeTree } from "./validateTree.js";

export type CatalogVersionComparison = (typeof CATALOG_VERSION_RELATION)[keyof typeof CATALOG_VERSION_RELATION];

const CATALOG_VERSION_RE =
  /^([a-z0-9][a-z0-9._-]{0,47})@(0|[1-9]\d{0,5})(?:\.(0|[1-9]\d{0,5}))?(?:\.(0|[1-9]\d{0,5}))?$/i;

/**
 * Compares a declared `catalogVersion` against the active host catalog (`name@major[.minor[.patch]]`).
 * Within the same major version, older or equal minor/patch versions are backwards-compatible (`CATALOG_VERSION_RELATION.MATCH`).
 */
export function compareCatalogVersions(
  required: string,
  current: string,
): CatalogVersionComparison {
  if (typeof required !== "string" || typeof current !== "string") return CATALOG_VERSION_RELATION.INCOMPATIBLE;
  const reqM = CATALOG_VERSION_RE.exec(required);
  const curM = CATALOG_VERSION_RE.exec(current);
  if (!reqM || !curM || reqM[1]!.toLowerCase() !== curM[1]!.toLowerCase()) return CATALOG_VERSION_RELATION.INCOMPATIBLE;
  if (required === current) return CATALOG_VERSION_RELATION.MATCH;
  const reqMaj = Number(reqM[2]);
  const curMaj = Number(curM[2]);
  if (reqMaj > curMaj) return CATALOG_VERSION_RELATION.NEWER;
  if (reqMaj < curMaj) return CATALOG_VERSION_RELATION.OLDER;
  const reqMin = Number(reqM[3] ?? 0);
  const curMin = Number(curM[3] ?? 0);
  if (reqMin > curMin) return CATALOG_VERSION_RELATION.NEWER;
  if (reqMin < curMin) return CATALOG_VERSION_RELATION.MATCH;
  const reqPat = Number(reqM[4] ?? 0);
  const curPat = Number(curM[4] ?? 0);
  return reqPat > curPat ? CATALOG_VERSION_RELATION.NEWER : CATALOG_VERSION_RELATION.MATCH;
}

export function extractSlotNames(element: VElement): string[] {
  return element.slots ? Object.keys(element.slots).sort(compareCodePoints) : [];
}

function readPlainArrayItem(arr: readonly unknown[], idx: number): { ok: true; value: unknown } | { ok: false } {
  const desc = Object.getOwnPropertyDescriptor(arr, idx);
  if (!desc) return { ok: true, value: undefined };
  if (!("value" in desc)) return { ok: false };
  return { ok: true, value: desc.value };
}

function snapshotVNodeWithState(
  raw: unknown,
  state: { nodes: number; readonly maxDepth: number; readonly maxNodes: number; readonly limits: VNodeLimits },
): VNode | null {
  function clone(node: unknown, depth: number): VNode | null {
    if (depth > state.maxDepth || ++state.nodes > state.maxNodes) return null;
    if (typeof node === "string") return hasLoneSurrogate(node) ? null : node;
    if (!isPlainObject(node)) return null;
    try {
      if (hasAnyOwnAccessor(node) !== null) return null;

      const out: Record<string, unknown> = {};
      const rawId = node.id;
      if (typeof rawId === "string") out.id = rawId;
      const rawTag = node.tag;
      if (typeof rawTag === "string") out.tag = rawTag;

      const rawProps = node.props;
      if (rawProps !== undefined) {
        if (!isPlainObject(rawProps)) return null;
        const propKeys = Object.getOwnPropertyNames(rawProps);
        if (propKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          state.limits.onTruncated?.("props", propKeys.length, MAX_VNODE_KEYS_PER_MAP);
          return null;
        }
        const props: Record<string, unknown> = {};
        for (let i = 0; i < propKeys.length; i++) {
          const k = propKeys[i]!;
          const desc = Object.getOwnPropertyDescriptor(rawProps, k);
          if (!desc || !("value" in desc)) return null;
          if (FORBIDDEN_IDENTIFIER_NAMES.has(k)) continue;
          const v = desc.value;
          if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
            props[k] = v;
          } else if (k === "style" && isPlainObject(v)) {
            const styleKeys = Object.getOwnPropertyNames(v);
            if (styleKeys.length > MAX_STYLE_PROPS) {
              state.limits.onTruncated?.("props", styleKeys.length, MAX_STYLE_PROPS);
              return null;
            }
            const clonedStyle: Record<string, string | number> = {};
            for (let si = 0; si < styleKeys.length; si++) {
              const sk = styleKeys[si]!;
              const sDesc = Object.getOwnPropertyDescriptor(v, sk);
              if (!sDesc || !("value" in sDesc)) return null;
              if (FORBIDDEN_IDENTIFIER_NAMES.has(sk)) continue;
              const sv = sDesc.value;
              if (typeof sv === "string" || (typeof sv === "number" && Number.isFinite(sv))) {
                clonedStyle[sk] = sv;
              }
            }
            props.style = clonedStyle;
          } else if (Array.isArray(v) || isPlainObject(v)) {
            const clonedJson = cloneBoundedJsonValue(v, { nodes: 0, chars: 0 }, 0);
            if (clonedJson !== undefined) setOwnProp(props, k, clonedJson);
          }
        }
        out.props = props;
      }

      const rawEvents = node.events;
      if (rawEvents !== undefined) {
        if (!isPlainObject(rawEvents)) return null;
        const evKeys = Object.getOwnPropertyNames(rawEvents);
        if (evKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          state.limits.onTruncated?.("events", evKeys.length, MAX_VNODE_KEYS_PER_MAP);
          return null;
        }
        const events: Record<string, string> = {};
        for (let i = 0; i < evKeys.length; i++) {
          const k = evKeys[i]!;
          const desc = Object.getOwnPropertyDescriptor(rawEvents, k);
          if (!desc || !("value" in desc)) return null;
          if (FORBIDDEN_IDENTIFIER_NAMES.has(k)) continue;
          const v = desc.value;
          if (typeof v === "string") events[k] = v;
        }
        out.events = events;
      }

      const rawSlots = node.slots;
      if (rawSlots !== undefined) {
        if (!isPlainObject(rawSlots)) return null;
        const slotKeys = Object.getOwnPropertyNames(rawSlots);
        if (slotKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          state.limits.onTruncated?.("slots", slotKeys.length, MAX_VNODE_KEYS_PER_MAP);
          return null;
        }
        const slots: Record<string, VNode[]> = {};
        for (let s = 0; s < slotKeys.length; s++) {
          if (state.nodes >= state.maxNodes) break;
          const slotName = slotKeys[s]!;
          const desc = Object.getOwnPropertyDescriptor(rawSlots, slotName);
          if (!desc || !("value" in desc)) return null;
          if (FORBIDDEN_IDENTIFIER_NAMES.has(slotName)) continue;
          const list = desc.value;
          if (!Array.isArray(list)) continue;
          const clonedList: VNode[] = [];
          const listLim = Math.min(list.length, state.maxNodes);
          for (let i = 0; i < listLim; i++) {
            if (state.nodes >= state.maxNodes) break;
            const entry = readPlainArrayItem(list, i);
            if (!entry.ok) {
              state.nodes++;
              continue;
            }
            const c = clone(entry.value, depth + 1);
            if (c !== null) clonedList.push(c);
          }
          slots[slotName] = clonedList;
        }
        out.slots = slots;
      }

      const rawChildren = node.children;
      if (rawChildren !== undefined && Array.isArray(rawChildren)) {
        const clonedKids: VNode[] = [];
        const kidLim = Math.min(rawChildren.length, state.maxNodes);
        for (let i = 0; i < kidLim; i++) {
          if (state.nodes >= state.maxNodes) break;
          const entry = readPlainArrayItem(rawChildren, i);
          if (!entry.ok) {
            state.nodes++;
            continue;
          }
          const c = clone(entry.value, depth + 1);
          if (c !== null) clonedKids.push(c);
        }
        out.children = clonedKids;
      }

      return out as unknown as VNode;
    } catch {
      return null;
    }
  }

  return clone(raw, 0);
}

/**
 * Single-pass bounded snapshot clone that converts untrusted/live JS objects into fresh plain
 * data structures, reading every property and array index at most once and rejecting any
 * getter/accessor (enumerable or non-enumerable) or over-limit (>256 keys) map to defeat
 * validate->render TOCTOU and silent key-order truncation.
 */
export function snapshotVNodeTree(raw: unknown, limits: VNodeLimits = {}): VNode | null {
  return snapshotVNodeWithState(raw, {
    nodes: 0,
    maxDepth: limits.maxDepth ?? MAX_VNODE_DEPTH,
    maxNodes: limits.maxNodes ?? MAX_VNODE_COUNT,
    limits,
  });
}

/**
 * Safely clones a top-level VNode array under one shared `maxNodes` budget and extracts all
 * declared `@keyframes` names for style/animation scoping.
 */
export function snapshotVNodeList(
  rawNodes: unknown,
  limits: VNodeLimits = {},
  catalog?: VNodeCatalogPolicy,
): {
  readonly nodes: VNode[];
  readonly keyframes: string[];
  readonly unsafeSvgUses: WeakSet<object>;
  readonly svgRefs: SvgRefAnalysis;
  readonly prevalidated: boolean[];
} {
  const maxDepth = limits.maxDepth ?? MAX_VNODE_DEPTH;
  const maxNodes = limits.maxNodes ?? MAX_VNODE_COUNT;
  let len = 0;
  try {
    if (!Array.isArray(rawNodes)) {
      const empty = analyzeSvgRefGraph([]);
      return { nodes: [], keyframes: [], unsafeSvgUses: empty.unsafeUseNodes, svgRefs: empty, prevalidated: [] };
    }
    len = Math.min(rawNodes.length, maxNodes);
  } catch {
    const empty = analyzeSvgRefGraph([]);
    return { nodes: [], keyframes: [], unsafeSvgUses: empty.unsafeUseNodes, svgRefs: empty, prevalidated: [] };
  }
  const state = { nodes: 0, maxDepth, maxNodes, limits };
  const out: VNode[] = [];
  for (let i = 0; i < len && state.nodes < maxNodes; i++) {
    const entry = readPlainArrayItem(rawNodes, i);
    if (!entry.ok) continue;
    const cloned = snapshotVNodeWithState(entry.value, state);
    if (cloned !== null) out.push(cloned);
  }
  const svgRefs = analyzeSvgRefGraph(out, limits.scopePrefix ?? "");
  // Clone validation shape budget separately so validation never double-counts against render budget (P2-5).
  const validationShapeBudget: CssShapeBudget = {
    used: 0,
    limit: limits.shapeBudget?.limit ?? MAX_CSS_SHAPE_TOTAL_CHARS,
  };
  const prevalidated = catalog
    ? out.map(
        (n) =>
          validateVNodeTree(n, catalog, {
            maxDepth,
            maxNodes,
            scopePrefix: limits.scopePrefix,
            allowExternalImageUrls: limits.allowExternalImageUrls,
            skipSvgRefGraph: true,
            shapeBudget: validationShapeBudget,
          }).ok,
      )
    : [];
  return {
    nodes: out,
    keyframes: collectVNodeStyleKeyframes(out),
    unsafeSvgUses: svgRefs.unsafeUseNodes,
    svgRefs,
    prevalidated,
  };
}

export function collectVNodeIds(root: VNode): string[] {
  const ids: string[] = [];
  function walk(node: VNode): void {
    if (typeof node === "string") return;
    ids.push(node.id);
    if (node.slots) {
      for (const slotName of Object.keys(node.slots).sort(compareCodePoints)) {
        for (const child of node.slots[slotName]!) walk(child);
      }
    }
    if (node.children) {
      for (const child of node.children) walk(child);
    }
  }
  walk(root);
  return ids;
}

