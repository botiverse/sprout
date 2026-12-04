/**
 * Pure Tier 1 V2 VNode -> React renderer (ZERO QuickJS, ZERO compiler dependencies).
 * Delegates all HTML/SVG/CSS/catalog validation, cloning, and scoping to `@sprout/protocol/vnode`.
 */
import { Fragment, createElement } from "react";
import type { ChangeEvent, CompositionEvent, FormEvent, ReactNode, SyntheticEvent } from "react";
import {
  ALLOWED_HTML_TAGS,
  CONTROLLED_SVG_TAGS,
  TEXT_ONLY_HTML_TAGS,
  VOID_HTML_TAGS,
  bindVNodeEvents,
  extractVNodeEventArgument,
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
  readonly inlineDelayedRemoves?: readonly HostDelayedRemoveItem[];
  readonly renderInlineRemoved?: (item: HostDelayedRemoveItem) => ReactNode;
  readonly inlineConflict?: HostConflictNotice | null;
  readonly inlineConflicts?: readonly HostConflictNotice[];
  readonly renderInlineConflict?: (conflict: HostConflictNotice) => ReactNode;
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
  return extractVNodeEventArgument(event) as { readonly $event: StaticEventFields };
}

interface WalkState {
  count: number;
  textChars: number;
  propChars: number;
  readonly keyframes: readonly string[];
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
  readonly inlineDelayedRemoves?: readonly HostDelayedRemoveItem[];
  readonly renderInlineRemoved?: (item: HostDelayedRemoveItem) => ReactNode;
  readonly inlineConflicts: readonly HostConflictNotice[];
  readonly renderInlineConflict?: (conflict: HostConflictNotice) => ReactNode;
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

function spliceInlineRemoved(
  renderedIds: string[],
  rendered: ReactNode[],
  parentId: string,
  st: WalkState,
): ReactNode[] {
  const fn = st.renderInlineRemoved;
  if (!fn || !st.inlineDelayedRemoves?.length) return rendered;
  const matching = st.inlineDelayedRemoves.filter((d) => d.anchorParentId === parentId);
  if (!matching.length) return rendered;
  const out = [...rendered];
  const ids = [...renderedIds];
  for (const item of matching) {
    let idx = item.anchorPrevSiblingId ? ids.indexOf(item.anchorPrevSiblingId) : -1;
    idx = idx !== -1 ? idx + 1 : item.anchorNextSiblingId ? ids.indexOf(item.anchorNextSiblingId) : -1;
    if (idx === -1) idx = Math.min(out.length, Math.max(0, item.anchorIndex ?? out.length));
    out.splice(idx, 0, fn(item));
    ids.splice(idx, 0, `__rm_${item.opId}`);
  }
  return out;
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
  let out = element;
  const pending = st.pendingNodeIds?.has(id) === true;
  const stagePending = st.stagePendingNodeIds?.has(id) === true;
  if (pending || stagePending) {
    out = createElement(SproutNodeContext.Provider, { key: id, value: { nodeId: id, pending, stagePending } }, out);
  }
  if (st.renderInlineConflict && st.inlineConflicts.length > 0) {
    const anchored = st.inlineConflicts.filter((c) => c.anchorNodeId === id);
    if (anchored.length > 0) {
      return createElement(Fragment, { key: id }, out, ...anchored.map((c) => st.renderInlineConflict!(c)));
    }
  }
  return out;
}

function renderKids(
  rawKids: readonly ProtocolVNode[] | undefined,
  depth: number,
  st: WalkState,
  prevalidated: boolean,
  inSvg: boolean,
  parentTag: string | null,
  ancestors: readonly string[],
  parentId: string,
  allowedChildren: readonly string[] | null,
): ReactNode[] {
  const allowText = allowedChildren?.includes("$text") === true;
  const kids: ReactNode[] = [];
  const renderedIds: string[] = [];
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
      if (rendered !== null) {
        kids.push(rendered);
        renderedIds.push(typeof rawChild === "object" && rawChild !== null && typeof rawChild.id === "string" ? rawChild.id : "");
      }
    }
  }
  return inSvg ? kids : spliceInlineRemoved(renderedIds, kids, parentId, st);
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
    const kids = renderKids(rawKids, depth, st, prevalidated, true, null, ancestors, id, null);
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
        return wrapMeta(createElement(textTag, { ...htmlProps, disabled: true, readOnly: true, tabIndex: -1, ...(def ? { defaultValue: def } : undefined) }), id, st);
      }
      const { onChange, onInput, ...rest } = handlers;
      const attrs: Record<string, unknown> = { ...htmlProps, ...rest, ...(def ? { defaultValue: def } : undefined) };
      delete attrs.key;
      return wrapMeta(
        createElement(GuardedTextInput, {
          key: id,
          tag: textTag,
          attributes: attrs,
          onChange: onChange as ((e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement> | CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => boolean | void) | undefined,
          onInput: onInput as ((e: FormEvent<HTMLInputElement | HTMLTextAreaElement> | CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => boolean | void) | undefined,
        }),
        id,
        st,
      );
    }
    Object.assign(htmlProps, handlers);
    if (VOID_HTML_TAGS.has(tag)) return wrapMeta(createElement(tag, htmlProps), id, st);
    if (TEXT_ONLY_HTML_TAGS.has(tag)) {
      const txt = collectText(rawKids, st);
      return wrapMeta(txt ? createElement(tag, htmlProps, txt) : createElement(tag, htmlProps), id, st);
    }
    const kids = renderKids(rawKids, depth, st, prevalidated, false, tag, [...ancestors, tag], id, null);
    return wrapMeta(createElement(tag, htmlProps, ...kids), id, st);
  }

  const schemaMap = Object.hasOwn(st.policy, tag) && isPlain(st.policy[tag]) ? st.policy[tag]! : null;
  const Comp = schemaMap && Object.hasOwn(st.components, tag) ? st.components[tag] : undefined;
  if (!Comp || !schemaMap) {
    if (!PASCAL_RE.test(tag)) return null;
    const msg = `<${tag}> is not available`;
    if (st.renderNotice) return st.renderNotice("UNSUPPORTED_COMPONENT", msg, id);
    return createElement(
      "span",
      {
        key: id,
        "data-sprout-notice": "",
        "data-code": "UNSUPPORTED_COMPONENT",
        style: { display: "inline-block", border: "1px dashed currentColor", borderRadius: 4, padding: "1px 6px", fontSize: 12, opacity: 0.72 },
      },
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
    id,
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
  const st: WalkState = {
    count: 0,
    textChars: 0,
    propChars: 0,
    keyframes,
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
    inlineDelayedRemoves: options.inlineDelayedRemoves,
    renderInlineRemoved: options.renderInlineRemoved,
    inlineConflicts: options.inlineConflicts?.length ? options.inlineConflicts : options.inlineConflict ? [options.inlineConflict] : [],
    renderInlineConflict: options.renderInlineConflict,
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
