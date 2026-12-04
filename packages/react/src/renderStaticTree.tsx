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
  /** Optional map of conflicting field node ID -> out-of-box host conflict explanation element ID (`aria-describedby`). */
  readonly conflictDescribedBy?: Readonly<Record<string, string>>;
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
  n: number;
  tc: number;
  pc: number;
  readonly kf: readonly string[];
  readonly uu: WeakSet<object>;
  readonly pre: string;
  readonly img?: readonly string[];
  readonly mn: number;
  readonly md: number;
  readonly pol: VNodeCatalogPolicy;
  readonly cmp: V2ComponentMap;
  readonly ro: boolean;
  readonly lb: boolean;
  readonly dsp?: V2EventDispatcher;
  readonly p?: ReadonlySet<string>;
  readonly sp?: ReadonlySet<string>;
  readonly cf?: ReadonlySet<string>;
  readonly cd?: Readonly<Record<string, string>>;
  readonly rn?: (code: string, message: string, nodeId: string) => ReactNode;
}

function copyBoundedProps(src: Record<string, unknown>, id: string, st: WalkState): Record<string, unknown> {
  const out: Record<string, unknown> = { key: id };
  for (const [k, v] of Object.entries(src)) {
    const chars = measureVNodePropChars(v);
    if (st.pc + chars > MAX_FRAME_PROP_CHARS) continue;
    st.pc += chars;
    out[k] = v;
  }
  return out;
}

function wireEvents(rawEvents: unknown, id: string, st: WalkState) {
  return st.ro ? {} : bindVNodeEvents(rawEvents, id, st.dsp);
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

function wrapMeta(element: ReactNode, id: string, st: WalkState): ReactNode {
  const pending = st.p?.has(id) === true;
  const stagePending = st.sp?.has(id) === true;
  const conflictDescribedBy = st.cd?.[id];
  const conflict = st.cf?.has(id) === true || Boolean(conflictDescribedBy);
  // Always keep a stable `SproutNodeContext.Provider` wrapper so toggling pending/conflict
  // never unmounts stateful controls (preserving input focus, IME composition, and conflict drafts).
  return createElement(
    SproutNodeContext.Provider,
    {
      key: id,
      value:
        pending || stagePending || conflict
          ? { nodeId: id, pending, stagePending, conflict, conflictDescribedBy }
          : DEFAULT_NODE_STATE,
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
    if (tag === "use" && st.uu.has(el)) return null;
    const svgProps = copyBoundedProps(
      prepareSvgRenderProps(tag, rawProps, {
        scopePrefix: st.pre,
        keyframes: st.kf,
        prevalidated,
        policy: st.pol,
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
      const css = scopeStyleChildren(rawKids, st.pre);
      if (!css || st.tc + css.length > MAX_FRAME_TEXT_CHARS) return null;
      st.tc += css.length;
      return createElement("style", { key: id }, css);
    }
    const prep = prepareHtmlRenderProps(tag, rawProps, {
      scopePrefix: st.pre,
      keyframes: st.kf,
      readOnly: st.ro,
      linksBlocked: st.lb,
      inForm: ancestors.includes("form"),
      allowedImageOrigins: st.img,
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
    if (st.p?.has(id) || st.sp?.has(id)) {
      htmlProps["data-sprout-pending"] = "";
    }
    const descId = st.cd?.[id];
    if ((tag === "input" || tag === "textarea") && (st.cf?.has(id) || descId)) {
      htmlProps["data-sprout-conflict-field"] = "";
      if (descId) {
        htmlProps["aria-describedby"] = htmlProps["aria-describedby"]
          ? `${htmlProps["aria-describedby"]} ${descId}`
          : descId;
      }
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
      if (st.ro) {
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

  const schemaMap = Object.hasOwn(st.pol, tag) && isPlain(st.pol[tag]) ? st.pol[tag]! : null;
  const Comp = schemaMap && Object.hasOwn(st.cmp, tag) ? st.cmp[tag] : undefined;
  if (!Comp || !schemaMap) {
    if (!PASCAL_RE.test(tag)) return null;
    const msg = `<${tag}> is not available`;
    if (st.rn) return st.rn("UNSUPPORTED_COMPONENT", msg, id);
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
      scopePrefix: st.pre,
      keyframes: st.kf,
      prevalidated,
      linksBlocked: st.lb,
      id,
    }),
    id,
    st,
  );

  if (isPlain(el.slots)) {
    const allowedSlots = Array.isArray(schemaMap.$slots) ? schemaMap.$slots : null;
    let slots: Record<string, ReactNode> | undefined;
    for (const [slotName, slotNodes] of Object.entries(el.slots)) {
      if (st.n >= st.mn) break;
      if (!SAFE_KEY_RE.test(slotName) || !Array.isArray(slotNodes) || (allowedSlots !== null && !allowedSlots.includes(slotName))) continue;
      const rendered: ReactNode[] = [];
      for (let i = 0; i < slotNodes.length && st.n < st.mn; i++) {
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
  const { nodes: clonedList, keyframes, unsafeSvgUses } = snapshotVNodeList(nodes, { maxDepth, maxNodes });
  if (clonedList.length === 0) return [];
  const st: WalkState = {
    n: 0,
    tc: 0,
    pc: 0,
    kf: keyframes,
    uu: unsafeSvgUses,
    pre: options.scopePrefix ?? nextSvgScopePrefix(),
    img: options.allowedImageOrigins,
    mn: maxNodes,
    md: maxDepth,
    pol: options.catalog.policy,
    cmp: options.catalog.components,
    ro: options.readOnly === true,
    lb: options.readOnly === true || options.linksHeld === true,
    dsp: options.dispatch,
    p: options.pendingNodeIds,
    sp: options.stagePendingNodeIds,
    cf: options.conflictNodeIds,
    cd: options.conflictDescribedBy,
    rn: options.renderNotice,
  };
  const allowExternalImageUrls = Boolean(st.img?.length);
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
