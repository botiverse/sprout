/**
 * Pure Tier 1 V2 VNode -> React renderer (ZERO QuickJS, ZERO compiler dependencies).
 * Delegates all HTML/SVG/CSS/catalog validation, cloning, and scoping to `@sprout/protocol/vnode`.
 */
import { createElement } from "react";
import type { ChangeEvent, CompositionEvent, FormEvent, ReactNode, SyntheticEvent } from "react";
import {
  ALLOWED_HTML_TAGS,
  CONTROLLED_SVG_TAGS,
  bindVNodeEvents,
  capVNodeProps,
  extractVNodeEventArgument,
  isPlainObject as isPlain,
  isVNodeParentAllowed,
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
  SvgRefAnalysis,
  VNodeCatalogPolicy,
} from "@sprout/protocol";
import { DEFAULT_NODE_STATE, SproutNodeContext, nextSvgScopePrefix } from "./context";
import type {
  ConflictFieldMeta,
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
  /** Optional map of conflicting field node ID -> out-of-box host conflict explanation element ID (`aria-describedby`). */
  readonly conflictDescribedBy?: Readonly<Record<string, string>>;
  /** Optional map of conflicting field node ID -> `aria-describedby` + preserved user draft text. */
  readonly conflictFields?: Readonly<Record<string, ConflictFieldMeta>>;
  /** Called when the user edits a conflicting text field so `"Use mine"` sends live input text. */
  readonly onConflictDraftChange?: (nodeId: string, nextValue: string) => void;
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly renderNotice?: (code: string, message: string, nodeId: string) => ReactNode;
}

const PASCAL_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]{0,63}$/;
const SAFE_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const MAX_TEXT_NODE_CHARS = 16_384;
const MAX_FRAME_TEXT_CHARS = 131_072;

export function extractStaticEventArgument(event: StaticEventLike): StaticEventArgument {
  return extractVNodeEventArgument(event) as StaticEventArgument;
}

interface WalkState {
  n: number;
  tc: number;
  pc: number;
  readonly sr: SvgRefAnalysis;
  readonly bo: { readonly scopePrefix: string; readonly keyframes: readonly string[]; readonly svgRefs: SvgRefAnalysis };
  readonly mn: number;
  readonly md: number;
  readonly pol: VNodeCatalogPolicy;
  readonly cmp: V2ComponentMap;
  readonly ro: boolean;
  readonly lb: boolean;
  readonly o: RenderStaticTreeOptions;
}

function wireEvents(rawEvents: unknown, id: string, st: WalkState) {
  return st.ro ? {} : bindVNodeEvents(rawEvents, id, st.o.dispatch);
}

function takeText(s: string, max: number, st: WalkState): string {
  const lim = Math.min(max, MAX_FRAME_TEXT_CHARS - st.tc);
  if (lim <= 0) return "";
  const out = s.length > lim ? s.slice(0, lim) : s;
  st.tc += out.length;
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

function readNodeMeta(id: string, st: WalkState) {
  const { pendingNodeIds, stagePendingNodeIds, conflictNodeIds, conflictDescribedBy: cd, conflictFields } = st.o;
  const pending = pendingNodeIds?.has(id) === true;
  const stagePending = stagePendingNodeIds?.has(id) === true;
  const fm = conflictFields?.[id];
  const conflictDescribedBy = fm?.describedBy ?? cd?.[id];
  const conflict = conflictNodeIds?.has(id) === true || fm !== undefined || Boolean(conflictDescribedBy);
  return { nodeId: id, pending, stagePending, conflict, conflictDescribedBy, conflictDraft: fm?.draft };
}

function wrapMeta(element: ReactNode, id: string, st: WalkState): ReactNode {
  const m = readNodeMeta(id, st);
  return createElement(
    SproutNodeContext.Provider,
    { key: id, value: m.pending || m.stagePending || m.conflict ? m : DEFAULT_NODE_STATE },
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
    for (let i = 0; i < rawKids.length && st.n < st.mn; i++) {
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
  if (depth > st.md || ++st.n > st.mn) return null;
  if (typeof node === "string") {
    if (!prevalidated && !validateVNodeTree(node, st.pol).ok) return null;
    return takeText(node, MAX_TEXT_NODE_CHARS, st) || null;
  }
  if (!isPlain(node)) return null;

  const el = node as unknown as ProtocolVElement;
  const tag = typeof el.tag === "string" ? el.tag : "";
  const id = typeof el.id === "string" && SAFE_ID_RE.test(el.id) ? el.id : `n_${st.n}`;
  const rawKids = Array.isArray(el.children) ? el.children : undefined;
  const rawProps = isPlain(el.props) ? el.props : undefined;

  if (CONTROLLED_SVG_TAGS.has(tag)) {
    if (tag !== "svg" && !inSvg) return null;
    if (tag === "use" && st.sr.unsafeUseNodes.has(el)) return null;
    const svgProps = capVNodeProps(
      prepareSvgRenderProps(tag, rawProps, { ...st.bo, prevalidated, policy: st.pol, id, node: el }),
      id,
      st,
    );
    Object.assign(svgProps, wireEvents(el.events, id, st));
    return createElement(tag, svgProps, ...renderKids(rawKids, depth, st, prevalidated, true, null, ancestors, null));
  }

  if (inSvg) return null;

  if (ALLOWED_HTML_TAGS.has(tag)) {
    const inForm = ancestors.includes("form");
    if (tag === "form" && inForm) return null;
    if (tag === "style") {
      const css = scopeStyleChildren(rawKids, st.bo.scopePrefix, st.sr.blockedStyleUrlIds.get(el));
      if (!css || st.tc + css.length > MAX_FRAME_TEXT_CHARS) return null;
      st.tc += css.length;
      return createElement("style", { key: id }, css);
    }
    const prep = prepareHtmlRenderProps(tag, rawProps, {
      ...st.bo,
      readOnly: st.ro,
      linksBlocked: st.lb,
      inForm,
      allowedImageOrigins: st.o.allowedImageOrigins,
      node: el,
    });
    if (prep.dropElement) return null;
    if (prep.blockedImage && tag === "img") {
      const alt = prep.imageAlt;
      return createElement("span", { key: id, "data-sprout-readonly-media": "", role: alt ? "img" : undefined, "aria-label": alt || undefined }, alt);
    }
    const htmlProps = capVNodeProps(prep.props, id, st);
    const nm = readNodeMeta(id, st);
    if (nm.pending || nm.stagePending) htmlProps["data-sprout-pending"] = "";
    const inConflict = (tag === "input" || tag === "textarea") && nm.conflict;
    if (inConflict) {
      htmlProps["data-sprout-conflict-field"] = "";
      if (nm.conflictDescribedBy) {
        htmlProps["aria-describedby"] = htmlProps["aria-describedby"]
          ? `${htmlProps["aria-describedby"]} ${nm.conflictDescribedBy}`
          : nm.conflictDescribedBy;
      }
      if (nm.conflictDraft !== undefined) {
        htmlProps.value = nm.conflictDraft;
        delete htmlProps.defaultValue;
      }
    }
    const handlers = wireEvents(el.events, id, st);
    if (tag === "form") {
      const sub = handlers.onSubmit;
      handlers.onSubmit = (ev: unknown) => {
        (ev as SyntheticEvent | undefined)?.preventDefault?.();
        (ev as SyntheticEvent | undefined)?.stopPropagation?.();
        return sub?.(ev);
      };
    }
    if (prep.isTextInput) {
      const textTag = tag as "input" | "textarea";
      if (textTag === "textarea" && htmlProps.value === undefined && htmlProps.defaultValue === undefined) {
        const def = collectText(rawKids, st);
        if (def) htmlProps.defaultValue = def;
      }
      if (st.ro) return createElement(textTag, { ...htmlProps, readOnly: true });
      const { onChange, onInput, ...rest } = handlers;
      const attrs: Record<string, unknown> = { ...htmlProps, ...rest };
      delete attrs.key;
      const cdc = inConflict ? st.o.onConflictDraftChange : undefined;
      return createElement(GuardedTextInput, {
        key: id,
        tag: textTag,
        attributes: attrs,
        onChange: cdc
          ? (e) => (cdc(id, e.currentTarget.value), (onChange as ((ev: typeof e) => boolean | void) | undefined)?.(e))
          : (onChange as ((e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement> | CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => boolean | void) | undefined),
        onInput: onInput as ((e: FormEvent<HTMLInputElement | HTMLTextAreaElement> | CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => boolean | void) | undefined,
      });
    }
    Object.assign(htmlProps, handlers);
    if (prep.isVoid) return createElement(tag, htmlProps);
    if (prep.isTextOnly) {
      const txt = collectText(rawKids, st);
      return txt ? createElement(tag, htmlProps, txt) : createElement(tag, htmlProps);
    }
    return createElement(tag, htmlProps, ...renderKids(rawKids, depth, st, prevalidated, false, tag, [...ancestors, tag], null));
  }

  const schemaMap = Object.hasOwn(st.pol, tag) && isPlain(st.pol[tag]) ? st.pol[tag]! : null;
  const Comp = schemaMap && Object.hasOwn(st.cmp, tag) ? st.cmp[tag] : undefined;
  if (!Comp || !schemaMap) {
    if (!PASCAL_RE.test(tag)) return null;
    const msg = `<${tag}> is not available`;
    return st.o.renderNotice ? st.o.renderNotice("UNSUPPORTED_COMPONENT", msg, id) : createElement("span", { key: id, "data-sprout-notice": "", "data-code": "UNSUPPORTED_COMPONENT" }, msg);
  }

  if (!isVNodeParentAllowed(schemaMap, parentTag, ancestors)) return null;

  const nextAncestors = [...ancestors, tag];
  const kids = renderKids(rawKids, depth, st, prevalidated, false, tag, nextAncestors, Array.isArray(schemaMap.$children) ? schemaMap.$children : null);
  const outProps = capVNodeProps(
    prepareCatalogRenderProps(tag, rawProps, schemaMap, { ...st.bo, prevalidated, linksBlocked: st.lb, id, node: el }),
    id,
    st,
  );

  if (isPlain(el.slots)) {
    const allowedSlots = Array.isArray(schemaMap.$slots) ? schemaMap.$slots : null;
    let slots: Record<string, ReactNode> | undefined;
    for (const [slotName, slotNodes] of Object.entries(el.slots)) {
      if (st.n >= st.mn) break;
      if (!SAFE_KEY_RE.test(slotName) || !Array.isArray(slotNodes) || (allowedSlots !== null && !allowedSlots.includes(slotName))) continue;
      const rendered = renderKids(slotNodes as readonly ProtocolVNode[], depth, st, prevalidated, false, tag, nextAncestors, null);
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
  const { nodes: clonedList, keyframes, svgRefs } = snapshotVNodeList(nodes, { maxDepth, maxNodes });
  if (clonedList.length === 0) return [];
  const st: WalkState = {
    n: 0,
    tc: 0,
    pc: 0,
    sr: svgRefs,
    bo: { scopePrefix: options.scopePrefix ?? nextSvgScopePrefix(), keyframes, svgRefs },
    mn: maxNodes,
    md: maxDepth,
    pol: options.catalog.policy,
    cmp: options.catalog.components,
    ro: options.readOnly === true,
    lb: options.readOnly === true || options.linksHeld === true,
    o: options,
  };
  const allowExternalImageUrls = Boolean(options.allowedImageOrigins?.length);
  const out: ReactNode[] = [];
  for (let i = 0; i < clonedList.length && st.n < st.mn; i++) {
    const cloned = clonedList[i]!;
    const ok = validateVNodeTree(cloned, st.pol, {
      maxDepth: st.md,
      maxNodes: st.mn - st.n,
      allowExternalImageUrls,
    }).ok;
    out.push(renderNode(cloned, 0, st, ok, false, null, []));
  }
  return out;
}
