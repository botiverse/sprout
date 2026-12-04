/**
 * Pure Tier 1 V2 VNode -> React renderer (ZERO QuickJS, ZERO compiler dependencies).
 * Delegates all tag, prop, SVG paint, URL, slot, parent, and event security validation directly
 * to `@sprout/protocol/vnode` (`validateVNodeTree`) as the single source of truth.
 */
import { Fragment, createElement } from "react";
import type { ReactNode } from "react";
import {
  ALLOWED_SVG_PROPS,
  CONTROLLED_SVG_TAGS,
  computeSourceHash,
  isPlainObject as isPlain,
  isSafeHttpUrl,
  isSafeVNodePropKey,
  snapshotVNodeTree,
  validateVNodeTree,
} from "@sprout/protocol/vnode";
import type {
  VElement as ProtocolVElement,
  VNode as ProtocolVNode,
  VNodeCatalogPolicy,
  VNodeComponentPolicy,
} from "@sprout/protocol";
import { SproutNodeContext, nextSvgScopePrefix } from "./context";
import type {
  HostConflictNotice,
  HostDelayedRemoveItem,
  SproutCatalog,
  StaticEventArgument,
  StaticEventFields,
  V2ComponentMap,
  V2EventDispatcher,
} from "./staticTypes";

export interface RenderStaticTreeOptions {
  readonly catalog: SproutCatalog;
  readonly dispatch?: V2EventDispatcher;
  readonly readOnly?: boolean;
  readonly linksHeld?: boolean;
  readonly pendingNodeIds?: ReadonlySet<string>;
  readonly stagePendingNodeIds?: ReadonlySet<string>;
  /** Host-owned delayed-remove placeholders spliced back into their original list position. */
  readonly inlineDelayedRemoves?: readonly HostDelayedRemoveItem[];
  readonly renderInlineRemoved?: (item: HostDelayedRemoveItem) => ReactNode;
  /** Host-owned conflict row(s) rendered directly underneath their anchored input control(s). */
  readonly inlineConflict?: HostConflictNotice | null;
  readonly inlineConflicts?: readonly HostConflictNotice[];
  readonly renderInlineConflict?: (conflict: HostConflictNotice) => ReactNode;
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly renderNotice?: (code: string, message: string, nodeId: string) => ReactNode;
}

const PASCAL_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]{0,63}$/;
const SAFE_SVG_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const LOCAL_URL_REF_RE = /^url\(#([A-Za-z_][A-Za-z0-9_-]{0,63})\)$/;
const SAFE_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const MAX_TEXT_NODE_CHARS = 16_384;
const MAX_FRAME_TEXT_CHARS = 131_072;
const MAX_FRAME_PROP_CHARS = 262_144;
const STR_EV = ["key", "code"] as const;
const BOOL_EV = ["altKey", "ctrlKey", "metaKey", "shiftKey", "repeat"] as const;
const NUM_EV = ["button", "clientX", "clientY"] as const;

interface SyntheticEventLike {
  type?: unknown;
  nativeEvent?: unknown;
  target?: unknown;
}

export function extractStaticEventArgument(event: SyntheticEventLike): StaticEventArgument {
  const f: Record<string, string | number | boolean> = {};
  const native = (event.nativeEvent ?? {}) as Record<string, unknown>;
  const target = event.target as { value?: unknown; checked?: unknown } | null;
  if (typeof event.type === "string") f.type = event.type;
  if (typeof target?.value === "string") f.value = target.value;
  if (typeof target?.checked === "boolean") f.checked = target.checked;
  for (const k of STR_EV) if (typeof native[k] === "string") f[k] = native[k] as string;
  for (const k of BOOL_EV) if (typeof native[k] === "boolean") f[k] = native[k] as boolean;
  for (const k of NUM_EV) {
    const v = native[k];
    if (typeof v === "number" && Number.isFinite(v)) f[k] = v;
  }
  return { $event: f as StaticEventFields };
}

function toSandboxArgs(args: readonly unknown[]): unknown[] {
  return args.map((a) =>
    a !== null &&
    typeof a === "object" &&
    "nativeEvent" in a &&
    "target" in a &&
    typeof (a as SyntheticEventLike).type === "string"
      ? extractStaticEventArgument(a as SyntheticEventLike)
      : a,
  );
}

const BAD_INDEX = Symbol();

function readDataIndex(arr: readonly unknown[], idx: number): unknown {
  try {
    const d = Object.getOwnPropertyDescriptor(arr, idx);
    return !d ? undefined : "value" in d ? d.value : BAD_INDEX;
  } catch {
    return BAD_INDEX;
  }
}

function scopeStaticSvgId(prefix: string, rawId: string): string | null {
  if (!SAFE_SVG_ID_RE.test(rawId)) return null;
  const scoped = `${prefix}${rawId}`;
  if (scoped.length <= 64) return scoped;
  return `${prefix}h_${computeSourceHash(rawId)}`;
}

function measurePropChars(v: unknown): number {
  if (typeof v === "string") return v.length;
  if (Array.isArray(v)) {
    let total = 0;
    for (let i = 0; i < v.length; i++) {
      if (typeof v[i] === "string") total += (v[i] as string).length;
    }
    return total;
  }
  return 0;
}

interface WalkState {
  count: number;
  textChars: number;
  propChars: number;
  readonly svgPrefix: string;
  readonly maxNodes: number;
  readonly maxDepth: number;
  readonly policy: VNodeCatalogPolicy;
  readonly components: V2ComponentMap;
  readonly readOnly: boolean;
  readonly linksBlocked: boolean;
  readonly dispatch?: V2EventDispatcher;
  readonly pendingNodeIds?: ReadonlySet<string>;
  readonly stagePendingNodeIds?: ReadonlySet<string>;
  readonly inlineDelayedRemoves?: readonly HostDelayedRemoveItem[];
  readonly renderInlineRemoved?: (item: HostDelayedRemoveItem) => ReactNode;
  readonly inlineConflicts: readonly HostConflictNotice[];
  readonly renderInlineConflict?: (conflict: HostConflictNotice) => ReactNode;
  readonly renderNotice?: (code: string, message: string, nodeId: string) => ReactNode;
}

function spliceInlineRemoved(
  renderedIds: string[],
  rendered: ReactNode[],
  parentId: string,
  st: WalkState,
): ReactNode[] {
  if (!st.inlineDelayedRemoves?.length || !st.renderInlineRemoved) return rendered;
  const matching = st.inlineDelayedRemoves.filter((d) => d.anchorParentId === parentId);
  if (matching.length === 0) return rendered;

  const out = [...rendered];
  const outIds = [...renderedIds];

  for (const item of matching) {
    let idx = -1;
    if (item.anchorPrevSiblingId) {
      const p = outIds.indexOf(item.anchorPrevSiblingId);
      if (p !== -1) idx = p + 1;
    }
    if (idx === -1 && item.anchorNextSiblingId) {
      const n = outIds.indexOf(item.anchorNextSiblingId);
      if (n !== -1) idx = n;
    }
    if (idx === -1) {
      idx = Math.min(out.length, Math.max(0, item.anchorIndex ?? out.length));
    }
    out.splice(idx, 0, st.renderInlineRemoved(item));
    outIds.splice(idx, 0, `__rm_${item.opId}`);
  }
  return out;
}

function parentAllowed(
  policy: VNodeComponentPolicy,
  parentTag: string | null,
  ancestors: readonly string[],
): boolean {
  if (Array.isArray(policy.$parent) && (!parentTag || !policy.$parent.includes(parentTag))) {
    return false;
  }
  if (Array.isArray(policy.$ancestor) && !policy.$ancestor.some((req) => ancestors.includes(req))) {
    return false;
  }
  return true;
}

function renderNodeInternal(
  node: ProtocolVNode,
  depth: number,
  st: WalkState,
  prevalidated: boolean,
  inSvg: boolean,
  parentTag: string | null,
  ancestors: readonly string[],
): ReactNode {
  if (depth > st.maxDepth || ++st.count > st.maxNodes) return null;
  if (typeof node === "string") {
    if (!prevalidated && !validateVNodeTree(node, st.policy).ok) return null;
    const rem = MAX_FRAME_TEXT_CHARS - st.textChars;
    const lim = Math.min(MAX_TEXT_NODE_CHARS, rem);
    if (lim <= 0) return null;
    const out = node.length > lim ? node.slice(0, lim) : node;
    st.textChars += out.length;
    return out;
  }
  if (!isPlain(node)) return null;

  const el = node as unknown as ProtocolVElement;
  const tag = typeof el.tag === "string" ? el.tag : "";
  const id = typeof el.id === "string" && SAFE_ID_RE.test(el.id) ? el.id : `n_${st.count}`;

  const isSvg = CONTROLLED_SVG_TAGS.has(tag);
  if (isSvg) {
    // SVG child tags (e.g. `<title>`, `<rect>`, `<path>`) are NEVER permitted outside `<svg>`.
    if (tag !== "svg" && !inSvg) return null;
    const svgProps: Record<string, unknown> = { key: id };
    if (isPlain(el.props)) {
      for (const [k, rawVal] of Object.entries(el.props)) {
        if (!ALLOWED_SVG_PROPS.has(k) || (tag === "svg" && k === "transform")) {
          continue;
        }
        const propCheck =
          prevalidated ||
          validateVNodeTree(
            tag === "svg"
              ? { id, tag, props: { [k]: rawVal } }
              : { id: "_s", tag: "svg", children: [{ id, tag, props: { [k]: rawVal } }] },
            st.policy,
          ).ok;
        if (!propCheck) continue;
        let v = rawVal;
        if (k === "id" && typeof v === "string") {
          const scoped = scopeStaticSvgId(st.svgPrefix, v);
          if (!scoped) continue;
          v = scoped;
        } else if ((k === "fill" || k === "stroke" || k === "stopColor" || k === "clipPath") && typeof v === "string") {
          const m = LOCAL_URL_REF_RE.exec(v.trim());
          if (m) {
            const scoped = scopeStaticSvgId(st.svgPrefix, m[1]!);
            if (!scoped) continue;
            v = `url(#${scoped})`;
          }
        }
        svgProps[k] = v;
      }
    }
    const rawKids = Array.isArray(el.children) ? el.children : undefined;
    const kids: ReactNode[] = [];
    if (rawKids) {
      for (let i = 0; i < rawKids.length; i++) {
        if (st.count >= st.maxNodes) break;
        const child = renderNodeInternal(rawKids[i]!, depth + 1, st, prevalidated, true, null, ancestors);
        if (child !== null) kids.push(child);
      }
    }
    return kids.length > 0 ? createElement(tag, svgProps, ...kids) : createElement(tag, svgProps);
  }

  // Never mount PascalCase components inside `<svg>`.
  if (inSvg) return null;

  const schemaMap = Object.hasOwn(st.policy, tag) && isPlain(st.policy[tag]) ? st.policy[tag]! : null;
  const Comp = schemaMap && Object.hasOwn(st.components, tag) ? st.components[tag] : undefined;
  if (!Comp || !schemaMap) {
    if (!PASCAL_RE.test(tag)) return null;
    const msg = `<${tag}> is not available`;
    if (st.renderNotice) return st.renderNotice("UNSUPPORTED_COMPONENT", msg, id);
    return (
      <span
        key={id}
        data-sprout-notice=""
        data-code="UNSUPPORTED_COMPONENT"
        style={{
          display: "inline-block",
          border: "1px dashed currentColor",
          borderRadius: 4,
          padding: "1px 6px",
          fontSize: 12,
          opacity: 0.72,
        }}
      >
        {msg}
      </span>
    );
  }

  if (!parentAllowed(schemaMap, parentTag, ancestors)) return null;

  const nextAncestors = [...ancestors, tag];
  const allowedChildren = Array.isArray(schemaMap.$children) ? schemaMap.$children : null;
  const allowText = allowedChildren?.includes("$text") === true;
  const rawKids = Array.isArray(el.children) ? el.children : undefined;
  let kids: ReactNode[] = [];
  const renderedIds: string[] = [];
  if (rawKids) {
    for (let i = 0; i < rawKids.length; i++) {
      if (st.count >= st.maxNodes) break;
      const rawChild = rawKids[i]!;
      if (allowedChildren !== null) {
        if (typeof rawChild === "string") {
          if (!allowText) continue;
        } else if (!isPlain(rawChild) || typeof rawChild.tag !== "string" || !allowedChildren.includes(rawChild.tag)) {
          continue;
        }
      }
      const rendered = renderNodeInternal(rawChild, depth + 1, st, prevalidated, false, tag, nextAncestors);
      if (rendered !== null) {
        kids.push(rendered);
        const childId =
          typeof rawChild === "object" &&
          rawChild !== null &&
          typeof (rawChild as Record<string, unknown>).id === "string"
            ? ((rawChild as Record<string, unknown>).id as string)
            : "";
        renderedIds.push(childId);
      }
    }
  }
  kids = spliceInlineRemoved(renderedIds, kids, id, st);

  const outProps: Record<string, unknown> = { key: id };
  if (isPlain(el.props)) {
    for (const [k, v] of Object.entries(el.props)) {
      if (k.startsWith("$") || !isSafeVNodePropKey(k) || !Object.hasOwn(schemaMap, k)) continue;
      const propSchema = schemaMap[k];
      if (!propSchema || Array.isArray(propSchema)) continue;
      if (propSchema === "url") {
        if (st.linksBlocked || typeof v !== "string" || !isSafeHttpUrl(v)) continue;
      }
      if (!prevalidated) {
        const singleCheck = validateVNodeTree(
          { id, tag, props: { [k]: v } },
          { [tag]: { [k]: propSchema } },
        ).ok;
        if (!singleCheck) continue;
      }
      const chars = measurePropChars(v);
      if (st.propChars + chars > MAX_FRAME_PROP_CHARS) continue;
      st.propChars += chars;
      outProps[k] = Array.isArray(v) ? [...v] : v;
    }
  }

  if (isPlain(el.slots)) {
    const allowedSlots = Array.isArray(schemaMap.$slots) ? schemaMap.$slots : null;
    let slots: Record<string, ReactNode> | undefined;
    for (const [slotName, slotNodes] of Object.entries(el.slots)) {
      if (st.count >= st.maxNodes) break;
      if (
        !SAFE_KEY_RE.test(slotName) ||
        !Array.isArray(slotNodes) ||
        (allowedSlots !== null && !allowedSlots.includes(slotName))
      ) {
        continue;
      }
      const rendered: ReactNode[] = [];
      for (let i = 0; i < slotNodes.length; i++) {
        if (st.count >= st.maxNodes) break;
        const r = renderNodeInternal(
          slotNodes[i] as ProtocolVNode,
          depth + 1,
          st,
          prevalidated,
          false,
          tag,
          nextAncestors,
        );
        if (r !== null && r !== undefined) rendered.push(r);
      }
      if (rendered.length > 0) {
        slots ??= Object.create(null) as Record<string, ReactNode>;
        slots[slotName] = rendered.length === 1 ? rendered[0] : rendered;
      }
    }
    if (slots) outProps.slots = slots;
  }

  if (!st.readOnly && st.dispatch && isPlain(el.events)) {
    const dispatch = st.dispatch;
    for (const [ev, handlerId] of Object.entries(el.events)) {
      if (SAFE_KEY_RE.test(ev) && typeof handlerId === "string" && SAFE_ID_RE.test(handlerId)) {
        outProps[`on${ev.charAt(0).toUpperCase()}${ev.slice(1)}`] = (...args: unknown[]) =>
          dispatch(handlerId, toSandboxArgs(args), id);
      }
    }
  }

  let element: ReactNode =
    kids.length > 0 ? createElement(Comp, outProps, ...kids) : createElement(Comp, outProps);

  const pending = st.pendingNodeIds?.has(id) === true;
  const stagePending = st.stagePendingNodeIds?.has(id) === true;
  if (pending || stagePending) {
    element = createElement(
      SproutNodeContext.Provider,
      { key: id, value: { nodeId: id, pending, stagePending } },
      element,
    );
  }

  if (st.renderInlineConflict && st.inlineConflicts.length > 0) {
    const anchored = st.inlineConflicts.filter((c) => c.anchorNodeId === id);
    if (anchored.length > 0) {
      return createElement(
        Fragment,
        { key: id },
        element,
        ...anchored.map((c) => st.renderInlineConflict!(c)),
      );
    }
  }

  return element;
}

function makeWalkState(o: RenderStaticTreeOptions): WalkState {
  const inlineConflicts =
    o.inlineConflicts && o.inlineConflicts.length > 0
      ? o.inlineConflicts
      : o.inlineConflict
        ? [o.inlineConflict]
        : [];
  return {
    count: 0,
    textChars: 0,
    propChars: 0,
    svgPrefix: nextSvgScopePrefix(),
    maxNodes: o.maxNodes ?? 2_000,
    maxDepth: o.maxDepth ?? 32,
    policy: o.catalog.policy,
    components: o.catalog.components,
    readOnly: o.readOnly === true,
    linksBlocked: o.readOnly === true || o.linksHeld === true,
    dispatch: o.dispatch,
    pendingNodeIds: o.pendingNodeIds,
    stagePendingNodeIds: o.stagePendingNodeIds,
    inlineDelayedRemoves: o.inlineDelayedRemoves,
    renderInlineRemoved: o.renderInlineRemoved,
    inlineConflicts,
    renderInlineConflict: o.renderInlineConflict,
    renderNotice: o.renderNotice,
  };
}

export function renderStaticVNode(node: ProtocolVNode, options: RenderStaticTreeOptions): ReactNode {
  return renderStaticTree([node], options)[0];
}

export function renderStaticTree(
  nodes: readonly ProtocolVNode[],
  options: RenderStaticTreeOptions,
): ReactNode[] {
  let len = 0;
  try {
    if (!Array.isArray(nodes)) return [];
    len = Math.min(nodes.length, options.maxNodes ?? 2_000);
  } catch {
    return [];
  }
  const st = makeWalkState(options);
  const out: ReactNode[] = [];
  for (let i = 0; i < len; i++) {
    if (st.count >= st.maxNodes) break;
    const entry = readDataIndex(nodes, i);
    if (entry === BAD_INDEX) continue;
    const remaining = st.maxNodes - st.count;
    const cloned = snapshotVNodeTree(entry, { maxDepth: st.maxDepth, maxNodes: remaining });
    if (cloned === null) continue;
    const ok = validateVNodeTree(cloned, st.policy, { maxDepth: st.maxDepth, maxNodes: remaining }).ok;
    out.push(renderNodeInternal(cloned, 0, st, ok, false, null, []));
  }
  return out;
}
