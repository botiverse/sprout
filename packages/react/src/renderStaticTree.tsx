/**
 * Pure Tier 1 V2 VNode -> React renderer (ZERO QuickJS, ZERO compiler dependencies).
 * Delegates all HTML/SVG/CSS/catalog validation, cloning, and scoping to `@sprout/protocol/vnode`.
 */
import { createElement } from "react";
import type { ChangeEvent, CompositionEvent, FormEvent, ReactNode, SyntheticEvent } from "react";
import {
  ALLOWED_HTML_TAGS,
  CONTROLLED_SVG_TAGS,
  TEXT_ONLY_HTML_TAGS,
  VOID_HTML_TAGS,
  bindVNodeEvents,
  extractVNodeEventArgument,
  findUnsafeSvgUseNodes,
  isPlainObject as isPlain,
  isVNodeParentAllowed,
  measureVNodePropChars,
  prepareCatalogRenderProps,
  prepareHtmlRenderProps,
  prepareSvgRenderProps,
  scopeStyleChildren,
  snapshotVNodeList,
  validateVNodeTree,
} from "@sprout/protocol/vnode";
import type {
  VElement as ProtocolVElement,
  VNode as ProtocolVNode,
  StaticEventLike,
  VNodeCatalogPolicy,
} from "@sprout/protocol";
import { DEFAULT_NODE_STATE, SproutNodeContext, nextSvgScopePrefix } from "./context";
import type {
  SproutCatalog,
  StaticEventArgument,
  V2ComponentMap,
  V2EventDispatcher,
} from "./staticTypes";
import { GuardedTextInput } from "./textInput";

export interface RenderStaticTreeOptions {
  readonly catalog: SproutCatalog;
  readonly dispatch?: V2EventDispatcher;
  readonly readOnly?: boolean;
  readonly linksHeld?: boolean;
  /** Per-mount unique scope prefix matching the card root wrapper `.${scopePrefix}root`. */
  readonly scopePrefix?: string;
  /** Optional explicit host allowlist of `http(s)://origin` strings permitted on `<img src>`. */
  readonly allowedImageOrigins?: readonly string[];
  readonly pendingNodeIds?: ReadonlySet<string>;
  readonly stagePendingNodeIds?: ReadonlySet<string>;
  /** Conflicting field node IDs marked passively inside the card (all action buttons live outside). */
  readonly conflictNodeIds?: ReadonlySet<string>;
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly renderNotice?: (code: string, message: string, nodeId: string) => ReactNode;
}

const PASCAL_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]{0,63}$/;
const SAFE_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const MAX_TEXT_NODE_CHARS = 16_384;
const MAX_FRAME_TEXT_CHARS = 131_072;
const MAX_FRAME_PROP_CHARS = 262_144;

export function extractStaticEventArgument(event: StaticEventLike): StaticEventArgument {
  return extractVNodeEventArgument(event) as StaticEventArgument;
}

interface WalkState {
  count: number;
  textChars: number;
  propChars: number;
  readonly keyframes: readonly string[];
  readonly unsafeSvgUses: WeakSet<object>;
  readonly scopePrefix: string;
  readonly allowedImageOrigins?: readonly string[];
  readonly maxNodes: number;
  readonly maxDepth: number;
  readonly policy: VNodeCatalogPolicy;
  readonly components: V2ComponentMap;
  readonly readOnly: boolean;
  readonly linksBlocked: boolean;
  readonly dispatch?: V2EventDispatcher;
  readonly pendingNodeIds?: ReadonlySet<string>;
  readonly stagePendingNodeIds?: ReadonlySet<string>;
  readonly conflictNodeIds?: ReadonlySet<string>;
  readonly renderNotice?: (code: string, message: string, nodeId: string) => ReactNode;
}

function copyBoundedProps(src: Record<string, unknown>, id: string, st: WalkState): Record<string, unknown> {
  const out: Record<string, unknown> = { key: id };
  for (const [k, v] of Object.entries(src)) {
    const chars = measureVNodePropChars(v);
    if (st.propChars + chars > MAX_FRAME_PROP_CHARS) continue;
    st.propChars += chars;
    out[k] = v;
  }
  return out;
}

function wireEvents(rawEvents: unknown, id: string, st: WalkState) {
  return st.readOnly ? {} : bindVNodeEvents(rawEvents, id, st.dispatch);
}

function takeText(s: string, max: number, st: WalkState): string {
  const lim = Math.min(max, MAX_FRAME_TEXT_CHARS - st.textChars);
  if (lim <= 0) return "";
  const out = s.length > lim ? s.slice(0, lim) : s;
  st.textChars += out.length;
  return out;
}

function collectText(rawKids: readonly ProtocolVNode[] | undefined, st: WalkState): string {
  let out = "";
  if (rawKids) {
    for (const c of rawKids) {
      if (typeof c === "string") {
        const piece = takeText(c, MAX_TEXT_NODE_CHARS - out.length, st);
        if (!piece) break;
        out += piece;
      }
    }
  }
  return out;
}

function wrapMeta(element: ReactNode, id: string, st: WalkState): ReactNode {
  const pending = st.pendingNodeIds?.has(id) === true;
  const stagePending = st.stagePendingNodeIds?.has(id) === true;
  const conflict = st.conflictNodeIds?.has(id) === true;
  // Always keep a stable `SproutNodeContext.Provider` wrapper so toggling pending/conflict
  // never unmounts stateful controls (preserving input focus, IME composition, and conflict drafts).
  return createElement(
    SproutNodeContext.Provider,
    {
      key: id,
      value: pending || stagePending || conflict ? { nodeId: id, pending, stagePending, conflict } : DEFAULT_NODE_STATE,
    },
    element,
  );
}

function renderKids(
  rawKids: readonly ProtocolVNode[] | undefined,
  depth: number,
  st: WalkState,
  prevalidated: boolean,
  inSvg: boolean,
  parentTag: string | null,
  ancestors: readonly string[],
  allowedChildren: readonly string[] | null,
): ReactNode[] {
  const allowText = allowedChildren?.includes("$text") === true;
  const kids: ReactNode[] = [];
  if (rawKids) {
    for (let i = 0; i < rawKids.length && st.count < st.maxNodes; i++) {
      const rawChild = rawKids[i]!;
      if (allowedChildren !== null) {
        if (typeof rawChild === "string") {
          if (!allowText) continue;
        } else if (!isPlain(rawChild) || typeof rawChild.tag !== "string" || !allowedChildren.includes(rawChild.tag)) {
          continue;
        }
      }
      const rendered = renderNode(rawChild, depth + 1, st, prevalidated, inSvg, parentTag, ancestors);
      if (rendered !== null) kids.push(rendered);
    }
  }
  return kids;
}

function renderNode(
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
    return takeText(node, MAX_TEXT_NODE_CHARS, st) || null;
  }
  if (!isPlain(node)) return null;

  const el = node as unknown as ProtocolVElement;
  const tag = typeof el.tag === "string" ? el.tag : "";
  const id = typeof el.id === "string" && SAFE_ID_RE.test(el.id) ? el.id : `n_${st.count}`;
  const rawKids = Array.isArray(el.children) ? el.children : undefined;
  const rawProps = isPlain(el.props) ? el.props : undefined;

  if (CONTROLLED_SVG_TAGS.has(tag)) {
    if (tag !== "svg" && !inSvg) return null;
    if (tag === "use" && st.unsafeSvgUses.has(el)) return null;
    const svgProps = copyBoundedProps(
      prepareSvgRenderProps(tag, rawProps, {
        scopePrefix: st.scopePrefix,
        keyframes: st.keyframes,
        prevalidated,
        policy: st.policy,
        id,
      }),
      id,
      st,
    );
    Object.assign(svgProps, wireEvents(el.events, id, st));
    const kids = renderKids(rawKids, depth, st, prevalidated, true, null, ancestors, null);
    return createElement(tag, svgProps, ...kids);
  }

  if (inSvg) return null;

  if (ALLOWED_HTML_TAGS.has(tag)) {
    if (tag === "style") {
      const css = scopeStyleChildren(rawKids, st.scopePrefix);
      if (!css || st.textChars + css.length > MAX_FRAME_TEXT_CHARS) return null;
      st.textChars += css.length;
      return createElement("style", { key: id }, css);
    }
    const prep = prepareHtmlRenderProps(tag, rawProps, {
      scopePrefix: st.scopePrefix,
      keyframes: st.keyframes,
      readOnly: st.readOnly,
      linksBlocked: st.linksBlocked,
      inForm: ancestors.includes("form"),
      allowedImageOrigins: st.allowedImageOrigins,
    });
    if (prep.dropElement) return null;
    if (prep.blockedImage && tag === "img") {
      return createElement(
        "span",
        { key: id, "data-sprout-readonly-media": "", role: prep.imageAlt ? "img" : undefined, "aria-label": prep.imageAlt || undefined },
        prep.imageAlt,
      );
    }
    const htmlProps = copyBoundedProps(prep.props, id, st);
    if (st.pendingNodeIds?.has(id) || st.stagePendingNodeIds?.has(id)) {
      htmlProps["data-sprout-pending"] = "";
    }
    if ((tag === "input" || tag === "textarea") && st.conflictNodeIds?.has(id)) {
      htmlProps["data-sprout-conflict-field"] = "";
      htmlProps["aria-invalid"] = true;
    }
    const handlers = wireEvents(el.events, id, st);
    if (tag === "form") {
      const sub = handlers.onSubmit;
      handlers.onSubmit = (ev: unknown) => {
        (ev as SyntheticEvent | undefined)?.preventDefault?.();
        return sub?.(ev);
      };
    }
    if (prep.isTextInput) {
      const textTag = tag as "input" | "textarea";
      const def = textTag === "textarea" && htmlProps.value === undefined && htmlProps.defaultValue === undefined ? collectText(rawKids, st) : "";
      if (st.readOnly) {
        return createElement(textTag, { ...htmlProps, disabled: true, readOnly: true, tabIndex: -1, ...(def ? { defaultValue: def } : undefined) });
      }
      const { onChange, onInput, ...rest } = handlers;
      const attrs: Record<string, unknown> = { ...htmlProps, ...rest, ...(def ? { defaultValue: def } : undefined) };
      delete attrs.key;
      return createElement(GuardedTextInput, {
        key: id,
        tag: textTag,
        attributes: attrs,
        onChange: onChange as ((e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement> | CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => boolean | void) | undefined,
        onInput: onInput as ((e: FormEvent<HTMLInputElement | HTMLTextAreaElement> | CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => boolean | void) | undefined,
      });
    }
    Object.assign(htmlProps, handlers);
    if (VOID_HTML_TAGS.has(tag)) return createElement(tag, htmlProps);
    if (TEXT_ONLY_HTML_TAGS.has(tag)) {
      const txt = collectText(rawKids, st);
      return txt ? createElement(tag, htmlProps, txt) : createElement(tag, htmlProps);
    }
    const kids = renderKids(rawKids, depth, st, prevalidated, false, tag, [...ancestors, tag], null);
    return createElement(tag, htmlProps, ...kids);
  }

  const schemaMap = Object.hasOwn(st.policy, tag) && isPlain(st.policy[tag]) ? st.policy[tag]! : null;
  const Comp = schemaMap && Object.hasOwn(st.components, tag) ? st.components[tag] : undefined;
  if (!Comp || !schemaMap) {
    if (!PASCAL_RE.test(tag)) return null;
    const msg = `<${tag}> is not available`;
    if (st.renderNotice) return st.renderNotice("UNSUPPORTED_COMPONENT", msg, id);
    return createElement(
      "span",
      { key: id, "data-sprout-notice": "", "data-code": "UNSUPPORTED_COMPONENT" },
      msg,
    );
  }

  if (!isVNodeParentAllowed(schemaMap, parentTag, ancestors)) return null;

  const nextAncestors = [...ancestors, tag];
  const kids = renderKids(
    rawKids,
    depth,
    st,
    prevalidated,
    false,
    tag,
    nextAncestors,
    Array.isArray(schemaMap.$children) ? schemaMap.$children : null,
  );
  const outProps = copyBoundedProps(
    prepareCatalogRenderProps(tag, rawProps, schemaMap, {
      scopePrefix: st.scopePrefix,
      keyframes: st.keyframes,
      prevalidated,
      linksBlocked: st.linksBlocked,
      id,
    }),
    id,
    st,
  );

  if (isPlain(el.slots)) {
    const allowedSlots = Array.isArray(schemaMap.$slots) ? schemaMap.$slots : null;
    let slots: Record<string, ReactNode> | undefined;
    for (const [slotName, slotNodes] of Object.entries(el.slots)) {
      if (st.count >= st.maxNodes) break;
      if (!SAFE_KEY_RE.test(slotName) || !Array.isArray(slotNodes) || (allowedSlots !== null && !allowedSlots.includes(slotName))) continue;
      const rendered: ReactNode[] = [];
      for (let i = 0; i < slotNodes.length && st.count < st.maxNodes; i++) {
        const r = renderNode(slotNodes[i] as ProtocolVNode, depth + 1, st, prevalidated, false, tag, nextAncestors);
        if (r !== null && r !== undefined) rendered.push(r);
      }
      if (rendered.length > 0) {
        slots ??= Object.create(null) as Record<string, ReactNode>;
        slots[slotName] = rendered.length === 1 ? rendered[0] : rendered;
      }
    }
    if (slots) outProps.slots = slots;
  }

  Object.assign(outProps, wireEvents(el.events, id, st));
  return wrapMeta(createElement(Comp, outProps, ...kids), id, st);
}

export function renderStaticVNode(node: ProtocolVNode, options: RenderStaticTreeOptions): ReactNode {
  return renderStaticTree([node], options)[0];
}

export function renderStaticTree(
  nodes: readonly ProtocolVNode[],
  options: RenderStaticTreeOptions,
): ReactNode[] {
  const maxNodes = options.maxNodes ?? 2_000;
  const maxDepth = options.maxDepth ?? 32;
  const { nodes: clonedList, keyframes } = snapshotVNodeList(nodes, { maxDepth, maxNodes });
  if (clonedList.length === 0) return [];
  const { unsafe: unsafeSvgUses } = findUnsafeSvgUseNodes(clonedList);
  const st: WalkState = {
    count: 0,
    textChars: 0,
    propChars: 0,
    keyframes,
    unsafeSvgUses,
    scopePrefix: options.scopePrefix ?? nextSvgScopePrefix(),
    allowedImageOrigins: options.allowedImageOrigins,
    maxNodes,
    maxDepth,
    policy: options.catalog.policy,
    components: options.catalog.components,
    readOnly: options.readOnly === true,
    linksBlocked: options.readOnly === true || options.linksHeld === true,
    dispatch: options.dispatch,
    pendingNodeIds: options.pendingNodeIds,
    stagePendingNodeIds: options.stagePendingNodeIds,
    conflictNodeIds: options.conflictNodeIds,
    renderNotice: options.renderNotice,
  };
  const allowExternalImageUrls = Boolean(st.allowedImageOrigins?.length);
  const out: ReactNode[] = [];
  for (let i = 0; i < clonedList.length && st.count < st.maxNodes; i++) {
    const cloned = clonedList[i]!;
    const ok = validateVNodeTree(cloned, st.policy, {
      maxDepth: st.maxDepth,
      maxNodes: st.maxNodes - st.count,
      allowExternalImageUrls,
    }).ok;
    out.push(renderNode(cloned, 0, st, ok, false, null, []));
  }
  return out;
}
