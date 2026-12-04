/**
 * Pure Tier 1 V2 VNode -> React renderer (ZERO QuickJS, ZERO compiler dependencies).
 * Delegates all tag, prop, SVG paint, URL, slot, and event security validation directly
 * to `@sprout/protocol/vnode` (`validateVNodeTree`) as the single source of truth.
 */
import { createElement } from "react";
import type { ReactNode } from "react";
import { CONTROLLED_SVG_TAGS, validateVNodeTree } from "@sprout/protocol/vnode";
import type {
  VElement as ProtocolVElement,
  VNode as ProtocolVNode,
  VNodeCatalogPolicy,
} from "@sprout/protocol";
import { SproutNodeContext } from "./context";
import type {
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
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly renderNotice?: (code: string, message: string, nodeId: string) => ReactNode;
}

const PASCAL_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]{0,63}$/;
const SAFE_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const FORBIDDEN_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
]);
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

function isPlain(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

interface WalkState {
  count: number;
  readonly maxNodes: number;
  readonly maxDepth: number;
  readonly policy: VNodeCatalogPolicy;
  readonly components: V2ComponentMap;
  readonly readOnly: boolean;
  readonly linksBlocked: boolean;
  readonly dispatch?: V2EventDispatcher;
  readonly pendingNodeIds?: ReadonlySet<string>;
  readonly stagePendingNodeIds?: ReadonlySet<string>;
  readonly renderNotice?: (code: string, message: string, nodeId: string) => ReactNode;
}

function renderNodeInternal(
  node: ProtocolVNode,
  depth: number,
  st: WalkState,
  prevalidated: boolean,
): ReactNode {
  if (depth > st.maxDepth || ++st.count > st.maxNodes) return null;
  if (typeof node === "string") {
    return prevalidated || validateVNodeTree(node, st.policy).ok ? node : null;
  }
  if (!isPlain(node)) return null;

  const el = node as unknown as ProtocolVElement;
  const tag = typeof el.tag === "string" ? el.tag : "";
  const id = typeof el.id === "string" && SAFE_ID_RE.test(el.id) ? el.id : `n_${st.count}`;
  const kids = Array.isArray(el.children)
    ? el.children.map((c) => renderNodeInternal(c, depth + 1, st, prevalidated))
    : [];

  const isSvg = CONTROLLED_SVG_TAGS.has(tag);
  if (isSvg) {
    const svgProps: Record<string, unknown> = { key: id };
    if (isPlain(el.props)) {
      for (const [k, v] of Object.entries(el.props)) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        if (prevalidated || validateVNodeTree({ id, tag, props: { [k]: v } }, st.policy).ok) {
          svgProps[k] = v;
        }
      }
    }
    return kids.length > 0 ? createElement(tag, svgProps, ...kids) : createElement(tag, svgProps);
  }

  const schemaMap = Object.hasOwn(st.policy, tag) && isPlain(st.policy[tag]) ? st.policy[tag] : null;
  const Comp = schemaMap && Object.hasOwn(st.components, tag) ? st.components[tag] : undefined;
  if (!Comp) {
    if (!PASCAL_RE.test(tag) || FORBIDDEN_KEYS.has(tag)) return null;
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

  const outProps: Record<string, unknown> = { key: id };
  if (isPlain(el.props)) {
    for (const [k, v] of Object.entries(el.props)) {
      if (FORBIDDEN_KEYS.has(k) || !Object.hasOwn(schemaMap!, k)) continue;
      if (st.linksBlocked && schemaMap![k] === "url") continue;
      if (prevalidated || validateVNodeTree({ id, tag, props: { [k]: v } }, st.policy).ok) {
        outProps[k] = Array.isArray(v) ? [...v] : v;
      }
    }
  }

  if (isPlain(el.slots)) {
    let slots: Record<string, ReactNode> | undefined;
    for (const [slotName, slotNodes] of Object.entries(el.slots)) {
      if (!SAFE_KEY_RE.test(slotName) || FORBIDDEN_KEYS.has(slotName) || !Array.isArray(slotNodes)) {
        continue;
      }
      const rendered = slotNodes
        .map((s) => renderNodeInternal(s as ProtocolVNode, depth + 1, st, prevalidated))
        .filter((r) => r !== null && r !== undefined);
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
      if (
        SAFE_KEY_RE.test(ev) &&
        !FORBIDDEN_KEYS.has(ev) &&
        typeof handlerId === "string" &&
        SAFE_ID_RE.test(handlerId)
      ) {
        outProps[`on${ev.charAt(0).toUpperCase()}${ev.slice(1)}`] = (...args: unknown[]) =>
          dispatch(handlerId, toSandboxArgs(args), id);
      }
    }
  }

  const element = kids.length > 0 ? createElement(Comp, outProps, ...kids) : createElement(Comp, outProps);
  const pending = st.pendingNodeIds?.has(id) === true;
  const stagePending = st.stagePendingNodeIds?.has(id) === true;
  if (!pending && !stagePending) return element;

  return createElement(
    SproutNodeContext.Provider,
    { key: id, value: { nodeId: id, pending, stagePending } },
    element,
  );
}

function makeWalkState(o: RenderStaticTreeOptions): WalkState {
  return {
    count: 0,
    maxNodes: o.maxNodes ?? 2_000,
    maxDepth: o.maxDepth ?? 32,
    policy: o.catalog.policy,
    components: o.catalog.components,
    readOnly: o.readOnly === true,
    linksBlocked: o.readOnly === true || o.linksHeld === true,
    dispatch: o.dispatch,
    pendingNodeIds: o.pendingNodeIds,
    stagePendingNodeIds: o.stagePendingNodeIds,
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
  const st = makeWalkState(options);
  return nodes.map((n) => {
    const ok = validateVNodeTree(n, st.policy, { maxDepth: st.maxDepth, maxNodes: st.maxNodes }).ok;
    return renderNodeInternal(n, 0, st, ok);
  });
}
