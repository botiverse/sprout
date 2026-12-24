import {
  ALLOWED_HTML_TAGS,
  CONTROLLED_SVG_TAGS,
  FORBIDDEN_IDENTIFIER_NAMES,
  MAX_CSS_SHAPE_TOTAL_CHARS,
  MAX_STYLE_TEXT,
  MAX_VNODE_COUNT,
  MAX_VNODE_DEPTH,
  MAX_VNODE_KEYS_PER_MAP,
  TEXT_ONLY_HTML_TAGS,
  VOID_HTML_TAGS,
  cloneBoundedJsonProp,
  hasLoneSurrogate,
  isAllowedVNodeEvent,
  scopeCss,
} from "@sprout-build/protocol";
import type {
  CssShapeBudget,
  HostComponentRules,
  VElement as ProtocolVElement,
  VNode as ProtocolVNode,
  StaticTreeSnapshot,
  VJsonValue,
  VPropValue,
} from "@sprout-build/protocol";
import { ALLOWED_INBOUND_GUEST_DIAG_CODE_SET } from "../constants.js";
import type { Diagnostic } from "../types.js";
import {
  sanitizeComponentPropEntry,
  sanitizeHtmlPropEntry,
  sanitizeSvgPropEntry,
} from "./props.js";
import { pruneSvgRefGraph } from "./svgGraph.js";
import {
  BAD_DATA_PROP,
  MAX_FRAME_TEXT_CHARS,
  MAX_INBOUND_DIAG_MESSAGE_LEN,
  MAX_INBOUND_DIAG_NODE_ID_LEN,
  MAX_VNODE_TEXT_LENGTH,
  PASCAL_TAG_RE,
  SAFE_EVENT_KEY_RE,
  SAFE_ID_RE,
  SAFE_SLOT_KEY_RE,
  isPlainRecord,
  readOwnDataProp,
  safeIsArray,
  safeOwnKeys,
  sanitizeScopePrefix,
  scopeSvgId,
  truncateSafeUtf16,
} from "./types.js";
import type { V2SanitizeOptions, V2SurfaceFrame } from "./types.js";

export function sanitizeV2Frame(
  raw: {
    revision: number;
    root: unknown[];
    diagnostics?: { code: string; message: string; nodeId?: string }[];
    semanticValues?: Record<string, unknown>;
  },
  options: V2SanitizeOptions,
): V2SurfaceFrame {
  const maxNodes = options.maxNodes ?? MAX_VNODE_COUNT;
  const maxDepth = options.maxDepth ?? MAX_VNODE_DEPTH;
  const maxTextLength = options.maxTextLength ?? MAX_VNODE_TEXT_LENGTH;
  const maxFrameTextChars = options.maxFrameTextChars ?? MAX_FRAME_TEXT_CHARS;
  const scopePrefix = sanitizeScopePrefix(options.scopeId);

  const diagnostics: Diagnostic[] = [];
  const addDiag = (code: Diagnostic["code"], message: string, nodeId?: string) => {
    if (diagnostics.length < 32) {
      diagnostics.push(nodeId ? { code, message, nodeId } : { code, message });
    }
  };
  if (Array.isArray(raw.diagnostics)) {
    for (const d of raw.diagnostics) {
      if (!isPlainRecord(d)) continue;
      if (typeof d.code !== "string" || !ALLOWED_INBOUND_GUEST_DIAG_CODE_SET.has(d.code)) {
        continue;
      }
      if (typeof d.message !== "string") continue;
      const nodeId =
        typeof d.nodeId === "string" && d.nodeId.length > 0
          ? d.nodeId.slice(0, MAX_INBOUND_DIAG_NODE_ID_LEN)
          : undefined;
      addDiag(d.code as Diagnostic["code"], d.message.slice(0, MAX_INBOUND_DIAG_MESSAGE_LEN), nodeId);
    }
  }

  let nodes = 0;
  let maxSeenDepth = 0;
  let totalTextChars = 0;
  let textLimitReported = false;
  const shapeBudget: CssShapeBudget = { used: 0, limit: MAX_CSS_SHAPE_TOTAL_CHARS };

  const walk = (
    node: unknown,
    depth: number,
    inSvg: boolean,
    inForm: boolean,
    parentTag: string | null,
    ancestors: readonly string[],
  ): ProtocolVNode | null => {
    if (depth > maxDepth) {
      addDiag("TREE_LIMIT", `VNode tree depth exceeded limit (${maxDepth})`);
      return null;
    }
    if (++nodes > maxNodes) {
      if (nodes === maxNodes + 1) {
        addDiag("TREE_LIMIT", `VNode tree node count exceeded limit (${maxNodes})`);
      }
      return null;
    }
    if (depth > maxSeenDepth) maxSeenDepth = depth;

    if (typeof node === "string") {
      if (hasLoneSurrogate(node)) {
        addDiag("PROP_DROPPED", "Dropped text node containing an unpaired UTF-16 surrogate");
        return null;
      }
      const remaining = maxFrameTextChars - totalTextChars;
      const limit = Math.min(maxTextLength, remaining);
      if (node.length > limit) {
        if (!textLimitReported) {
          textLimitReported = true;
          addDiag(
            "TREE_LIMIT",
            `Text content exceeded limit (${maxTextLength} chars/node, ${maxFrameTextChars} chars/frame) and was truncated`,
          );
        }
        if (limit <= 0) return null;
        const truncated = truncateSafeUtf16(node, limit);
        totalTextChars += truncated.length;
        return truncated.length > 0 ? truncated : null;
      }
      totalTextChars += node.length;
      return node;
    }

    if (!isPlainRecord(node)) return null;

    const rawIdVal = readOwnDataProp(node, "id");
    const rawTagVal = readOwnDataProp(node, "tag");
    if (rawIdVal === BAD_DATA_PROP || rawTagVal === BAD_DATA_PROP) return null;
    const rawId = typeof rawIdVal === "string" && SAFE_ID_RE.test(rawIdVal) ? rawIdVal : `n_fallback_${nodes}`;
    const rawTag = typeof rawTagVal === "string" ? rawTagVal : "";

    let isSvg = false;
    let isHtml = false;
    let componentRules: HostComponentRules | null = null;

    if (CONTROLLED_SVG_TAGS.has(rawTag)) {
      if (rawTag !== "svg" && !inSvg) {
        addDiag("TAG_BLOCKED", `Blocked SVG child tag <${rawTag}> outside <svg>`, rawId);
        return null;
      }
      isSvg = true;
    } else if (ALLOWED_HTML_TAGS.has(rawTag)) {
      if (inSvg) {
        addDiag("TAG_BLOCKED", `Blocked HTML tag <${rawTag}> inside <svg>`, rawId);
        return null;
      }
      if (rawTag === "form" && inForm) {
        addDiag("TAG_BLOCKED", "Blocked nested <form> inside <form>", rawId);
        return null;
      }
      isHtml = true;
    } else if (PASCAL_TAG_RE.test(rawTag) && !FORBIDDEN_IDENTIFIER_NAMES.has(rawTag)) {
      if (inSvg) {
        addDiag("TAG_BLOCKED", `Blocked component <${rawTag}> inside <svg>`, rawId);
        return null;
      }
      const componentRegistry = options.components ?? {};
      if (!Object.hasOwn(componentRegistry, rawTag) || !isPlainRecord(componentRegistry[rawTag])) {
        addDiag("UNSUPPORTED_COMPONENT", `<${rawTag}> is not registered by the host`, rawId);
        return null;
      }
      const rules = componentRegistry[rawTag]!;
      if (Array.isArray(rules.$parent) && (!parentTag || !rules.$parent.includes(parentTag))) {
        addDiag(
          "TAG_BLOCKED",
          `Blocked <${rawTag}> outside required parent (${rules.$parent.join(", ")})`,
          rawId,
        );
        return null;
      }
      if (Array.isArray(rules.$ancestor) && !rules.$ancestor.some((req) => ancestors.includes(req))) {
        addDiag(
          "TAG_BLOCKED",
          `Blocked <${rawTag}> outside required ancestor (${rules.$ancestor.join(", ")})`,
          rawId,
        );
        return null;
      }
      if (rules.$forbidFormAncestor === true && inForm) {
        addDiag(
          "TAG_BLOCKED",
          `Blocked <${rawTag}> inside <form> (forbidden form ancestor)`,
          rawId,
        );
        return null;
      }
      componentRules = rules;
    } else {
      addDiag(
        "TAG_BLOCKED",
        `Blocked disallowed tag <${rawTag || "?"}> (not in public HTML/SVG allowlist or host components)`,
        rawId,
      );
      return null;
    }

    // Special case: `<style>` is sanitized into canonical logical CSS (re-scoped per mount at render time).
    if (isHtml && rawTag === "style") {
      const rawStyleKids = readOwnDataProp(node, "children");
      if (rawStyleKids === BAD_DATA_PROP || !safeIsArray(rawStyleKids)) return null;
      let rawCss = "";
      let kidLen = 0;
      try {
        kidLen = Math.min(rawStyleKids.length, maxNodes);
      } catch {
        kidLen = 0;
      }
      for (let ci = 0; ci < kidLen; ci++) {
        const part = readOwnDataProp(rawStyleKids, ci);
        if (typeof part === "string" && !hasLoneSurrogate(part)) {
          rawCss += part;
          if (rawCss.length > MAX_STYLE_TEXT) break;
        }
      }
      const idScope = (id: string) => scopeSvgId(scopePrefix, id);
      const cleaned = scopeCss(rawCss, "", "", undefined, idScope, undefined, shapeBudget);
      if (cleaned.droppedCount > 0) {
        addDiag("STYLE_DROPPED", `Dropped unsafe or forbidden CSS rule in "<style>"`, rawId);
      }
      if (!cleaned.css.trim()) return null;
      if (totalTextChars + cleaned.css.length > maxFrameTextChars) {
        addDiag("TREE_LIMIT", `Stylesheet exceeded frame text budget (${maxFrameTextChars} chars)`, rawId);
        return null;
      }
      totalTextChars += cleaned.css.length;
      return { id: rawId, tag: "style", children: [cleaned.css] };
    }

    const rawPropsVal = readOwnDataProp(node, "props");
    if (rawPropsVal === BAD_DATA_PROP) return null;
    let cleanProps: Record<string, VPropValue> | undefined;
    let blockedImage = false;
    let imageAlt = "";
    const setCleanProp = (k: string, val: VPropValue) => {
      cleanProps ??= {};
      Object.defineProperty(cleanProps, k, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    };

    if (isPlainRecord(rawPropsVal)) {
      const propKeys = safeOwnKeys(rawPropsVal);
      if (!propKeys) return null;
      if (propKeys.length > MAX_VNODE_KEYS_PER_MAP) {
        addDiag("TREE_LIMIT", `Props on <${rawTag}> exceeded key limit (${MAX_VNODE_KEYS_PER_MAP})`, rawId);
        return null;
      }
      const propCtx = { rawTag, rawId, scopePrefix, options, shapeBudget, addDiag, setCleanProp };
      for (let pi = 0; pi < propKeys.length; pi++) {
        const rawKey = propKeys[pi]!;
        const v = readOwnDataProp(rawPropsVal, rawKey);
        if (v === BAD_DATA_PROP) continue;
        if (isSvg) {
          sanitizeSvgPropEntry(rawKey, v, propCtx);
        } else if (isHtml) {
          const outcome = sanitizeHtmlPropEntry(rawKey, v, propCtx);
          if (outcome.dropNode) return null;
          if (outcome.blockedImage) blockedImage = true;
          if (outcome.imageAlt !== undefined) imageAlt = outcome.imageAlt;
        } else {
          sanitizeComponentPropEntry(rawKey, v, componentRules, propCtx);
        }
      }
    }

    // Blocked `<img>` falls back cleanly to accessible alt text instead of a broken image.
    if (isHtml && blockedImage && rawTag === "img") {
      return {
        id: rawId,
        tag: "span",
        props: { role: "img", ...(imageAlt ? { "aria-label": imageAlt } : {}) },
        ...(imageAlt ? { children: [imageAlt] } : {}),
      };
    }

    const rawEventsVal = readOwnDataProp(node, "events");
    if (rawEventsVal === BAD_DATA_PROP) return null;
    let cleanEvents: Record<string, string> | undefined;
    if (isPlainRecord(rawEventsVal)) {
      const evKeys = safeOwnKeys(rawEventsVal);
      if (!evKeys) return null;
      if (evKeys.length > MAX_VNODE_KEYS_PER_MAP) {
        addDiag("TREE_LIMIT", `Events on <${rawTag}> exceeded key limit (${MAX_VNODE_KEYS_PER_MAP})`, rawId);
        return null;
      }
      for (let ei = 0; ei < evKeys.length; ei++) {
        const evKey = evKeys[ei]!;
        if (componentRules?.$forbidEvents === true) {
          addDiag("PROP_DROPPED", `Dropped forbidden event "${evKey}" on <${rawTag}>`, rawId);
          continue;
        }
        const handlerId = readOwnDataProp(rawEventsVal, evKey);
        if (handlerId === BAD_DATA_PROP) continue;
        if (!isAllowedVNodeEvent(evKey)) {
          addDiag("PROP_DROPPED", `Dropped disallowed event "${evKey}" on <${rawTag}>`, rawId);
          continue;
        }
        if (
          SAFE_EVENT_KEY_RE.test(evKey) &&
          !FORBIDDEN_IDENTIFIER_NAMES.has(evKey) &&
          typeof handlerId === "string" &&
          SAFE_ID_RE.test(handlerId)
        ) {
          cleanEvents ??= {};
          Object.defineProperty(cleanEvents, evKey, {
            value: handlerId,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
    }

    const nextInSvg = inSvg || isSvg;
    const nextInForm = inForm || (isHtml && rawTag === "form");
    const nextParentTag = isSvg ? null : rawTag;
    const nextAncestors = isSvg ? ancestors : [...ancestors, rawTag];

    const rawSlotsVal = readOwnDataProp(node, "slots");
    if (rawSlotsVal === BAD_DATA_PROP) return null;
    let cleanSlots: Record<string, ProtocolVNode[]> | undefined;
    if (!isSvg && !isHtml && isPlainRecord(rawSlotsVal)) {
      const slotKeys = safeOwnKeys(rawSlotsVal);
      if (!slotKeys) return null;
      if (slotKeys.length > MAX_VNODE_KEYS_PER_MAP) {
        addDiag("TREE_LIMIT", `Slots on <${rawTag}> exceeded key limit (${MAX_VNODE_KEYS_PER_MAP})`, rawId);
        return null;
      }
      const allowedSlots = Array.isArray(componentRules?.$slots) ? componentRules.$slots : null;
      for (let si = 0; si < slotKeys.length; si++) {
        if (nodes > maxNodes) break;
        const slotName = slotKeys[si]!;
        const slotItems = readOwnDataProp(rawSlotsVal, slotName);
        if (
          slotItems === BAD_DATA_PROP ||
          !SAFE_SLOT_KEY_RE.test(slotName) ||
          FORBIDDEN_IDENTIFIER_NAMES.has(slotName) ||
          !safeIsArray(slotItems) ||
          (allowedSlots !== null && !allowedSlots.includes(slotName))
        ) {
          addDiag("PROP_DROPPED", `Dropped invalid slot "${slotName}" on <${rawTag}>`, rawId);
          continue;
        }
        const sanitizedSlot: ProtocolVNode[] = [];
        let slotLen = 0;
        try {
          slotLen = Math.min(slotItems.length, maxNodes);
        } catch {
          slotLen = 0;
        }
        for (let idx = 0; idx < slotLen; idx++) {
          if (nodes > maxNodes) break;
          const item = readOwnDataProp(slotItems, idx);
          if (item === BAD_DATA_PROP) {
            nodes++;
            continue;
          }
          const clean = walk(item, depth + 1, false, nextInForm, nextParentTag, nextAncestors);
          if (clean !== null) sanitizedSlot.push(clean);
        }
        if (sanitizedSlot.length > 0) {
          cleanSlots ??= {};
          Object.defineProperty(cleanSlots, slotName, {
            value: sanitizedSlot,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
    }

    const rawChildrenVal = readOwnDataProp(node, "children");
    if (rawChildrenVal === BAD_DATA_PROP) return null;
    let cleanChildren: ProtocolVNode[] | undefined;
    if (safeIsArray(rawChildrenVal) && !(isHtml && VOID_HTML_TAGS.has(rawTag))) {
      const allowedChildren = Array.isArray(componentRules?.$children) ? componentRules.$children : null;
      const allowText = allowedChildren?.includes("$text") === true;
      const textOnlyHtml = isHtml && TEXT_ONLY_HTML_TAGS.has(rawTag);
      const kids: ProtocolVNode[] = [];
      let kidLen = 0;
      try {
        kidLen = Math.min(rawChildrenVal.length, maxNodes);
      } catch {
        kidLen = 0;
      }
      for (let ci = 0; ci < kidLen; ci++) {
        if (nodes > maxNodes) break;
        const child = readOwnDataProp(rawChildrenVal, ci);
        if (child === BAD_DATA_PROP) {
          nodes++;
          continue;
        }
        if (textOnlyHtml && typeof child !== "string") continue;
        if (allowedChildren !== null) {
          if (typeof child === "string") {
            if (!allowText) {
              addDiag(
                "TAG_BLOCKED",
                `Blocked disallowed text child inside <${rawTag}> (only ${allowedChildren.join(", ") || "no children"} allowed)`,
                rawId,
              );
              continue;
            }
          } else {
            const childTag = isPlainRecord(child) ? readOwnDataProp(child, "tag") : undefined;
            if (typeof childTag !== "string" || !allowedChildren.includes(childTag)) {
              addDiag(
                "TAG_BLOCKED",
                `Blocked disallowed child inside <${rawTag}> (only ${allowedChildren.join(", ") || "no children"} allowed)`,
                rawId,
              );
              continue;
            }
          }
        }
        const clean = walk(child, depth + 1, nextInSvg, nextInForm, nextParentTag, nextAncestors);
        if (clean !== null) kids.push(clean);
      }
      if (kids.length > 0) cleanChildren = kids;
    }

    const out: ProtocolVElement = {
      id: rawId,
      tag: rawTag,
      ...(cleanProps !== undefined ? { props: cleanProps } : {}),
      ...(cleanSlots !== undefined ? { slots: cleanSlots } : {}),
      ...(cleanEvents !== undefined ? { events: cleanEvents } : {}),
      ...(cleanChildren !== undefined ? { children: cleanChildren } : {}),
    };
    return out;
  };

  const root: ProtocolVNode[] = [];
  const rawRoot = safeIsArray(raw.root) ? raw.root : [];
  let rootLen = 0;
  try {
    rootLen = Math.min(rawRoot.length, maxNodes);
  } catch {
    rootLen = 0;
  }
  for (let ri = 0; ri < rootLen; ri++) {
    if (nodes > maxNodes) break;
    const item = readOwnDataProp(rawRoot, ri);
    if (item === BAD_DATA_PROP) {
      nodes++;
      continue;
    }
    const clean = walk(item, 0, false, false, null, []);
    if (clean !== null) root.push(clean);
  }

  pruneSvgRefGraph(root, addDiag);

  const safeRevision =
    typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0
      ? raw.revision
      : 0;

  let cleanSemanticValues: Record<string, VJsonValue> | undefined;
  if (isPlainRecord(raw.semanticValues)) {
    const semKeys = safeOwnKeys(raw.semanticValues);
    if (semKeys && semKeys.length > 0) {
      const cap = Math.min(semKeys.length, 16);
      for (let i = 0; i < cap; i++) {
        const sk = semKeys[i]!;
        if (!sk || sk.length > 64 || FORBIDDEN_IDENTIFIER_NAMES.has(sk)) continue;
        const sv = readOwnDataProp(raw.semanticValues, sk);
        if (sv === BAD_DATA_PROP || sv === undefined) continue;
        const cloned = cloneBoundedJsonProp(sv);
        if (cloned !== undefined) {
          cleanSemanticValues ??= {};
          cleanSemanticValues[sk] = cloned;
        }
      }
    }
  }

  return {
    protocolVersion: 2,
    revision: safeRevision,
    stateSeq: options.stateSeq,
    ...(options.messageId !== undefined ? { messageId: options.messageId } : {}),
    ...(options.sourceHash !== undefined ? { sourceHash: options.sourceHash } : {}),
    idScope: scopePrefix,
    root,
    pendingStates: options.pendingStates,
    pendingNodeIds: options.pendingNodeIds,
    lockedStates: options.lockedStates,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    ...(cleanSemanticValues ? { semanticValues: cleanSemanticValues } : {}),
    stats: { nodes, maxDepth: maxSeenDepth },
  };
}

/**
 * Extracts a protocol-level `StaticTreeSnapshot` for `/static` zero-JS local caching.
 * Multi-root fragment frames (e.g. `<><style>...</style><div>...</div></>`) are wrapped
 * in a layout-transparent `<div style={{ display: "contents" }}>` container so cards
 * using sibling `<style>` tags still hit Path A zero-JS static caching.
 */
export function toStaticTreeSnapshot(frame: V2SurfaceFrame): StaticTreeSnapshot | null {
  if (frame.root.length === 0) return null;
  let rootEl: ProtocolVElement;
  if (frame.root.length === 1) {
    const only = frame.root[0];
    if (typeof only === "string" || !only) return null;
    rootEl = only;
  } else {
    rootEl = {
      id: "sp_frag_root",
      tag: "div",
      props: { style: { display: "contents" } },
      children: frame.root,
    };
  }
  return {
    protocolVersion: 2,
    stateSeq: frame.stateSeq,
    ...(frame.messageId !== undefined ? { messageId: frame.messageId } : {}),
    ...(frame.sourceHash !== undefined ? { sourceHash: frame.sourceHash } : {}),
    ...(frame.idScope !== undefined ? { idScope: frame.idScope } : {}),
    root: rootEl,
  };
}
