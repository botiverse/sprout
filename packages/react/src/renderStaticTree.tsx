/**
 * Pure Tier 1 V2 VNode -> React renderer (ZERO QuickJS, ZERO compiler dependencies).
 * Delegates all HTML/SVG/CSS/component validation, cloning, and scoping to `@sprout-build/protocol/vnode`.
 */
import { createElement } from "react";
import type { ChangeEvent, CompositionEvent, FormEvent, ReactNode, SyntheticEvent } from "react";
import {
  ALLOWED_HTML_TAGS,
  CONTROLLED_SVG_TAGS,
  MAX_CSS_SHAPE_TOTAL_CHARS,
  bindVNodeEvents,
  capVNodeProps,
  extractVNodeEventArgument,
  isPlainObject as isPlain,
  isVNodeParentAllowed,
  prepareComponentRenderProps,
  prepareHtmlRenderProps,
  prepareSvgRenderProps,
  scopeStyleChildren,
  snapshotVNodeList,
} from "@sprout-build/protocol/vnode";
import type {
  VElement as ProtocolVElement,
  VNode as ProtocolVNode,
  StaticEventLike,
} from "@sprout-build/protocol";
import { DEFAULT_NODE_STATE, SproutNodeContext, nextSvgScopePrefix } from "./context.js";
import { EMPTY_COMPONENT_REGISTRY } from "./staticTypes.js";
import type {
  ConflictFieldMeta,
  SproutComponentRegistry,
  StaticEventArgument,
  V2EventDispatcher,
} from "./staticTypes.js";
import { SPROUT_ID_ATTR, SPROUT_NODE_ATTR } from "./domIds.js";
import { GuardedTextInput } from "./textInput.js";

export interface RenderStaticTreeOptions {
  readonly components?: SproutComponentRegistry;
  readonly dispatch?: V2EventDispatcher;
  readonly readOnly?: boolean;
  readonly linksHeld?: boolean;
  /** Per-mount unique scope prefix matching the card root wrapper `.${scopePrefix}root`. */
  readonly scopePrefix?: string;
  /** Drop author `<style>` blocks (used during unseeded SSR to prevent cross-card CSS collision). */
  readonly dropAuthorStyle?: boolean;
  /** Optional explicit host allowlist of `http(s)://origin` strings permitted on `<img src>`. */
  readonly allowedImageOrigins?: readonly string[];
  readonly pendingNodeIds?: ReadonlySet<string>;
  readonly stagePendingNodeIds?: ReadonlySet<string>;
  readonly activatingNodeIds?: ReadonlySet<string>;
  /** Conflicting field node IDs marked passively inside the card (all action buttons live outside). */
  readonly conflictNodeIds?: ReadonlySet<string>;
  /** Optional map of conflicting field node ID -> out-of-box host conflict explanation element ID (`aria-describedby`). */
  readonly conflictDescribedBy?: Readonly<Record<string, string>>;
  /** Optional map of conflicting field node ID -> `aria-describedby` + preserved user draft text. */
  readonly conflictFields?: Readonly<Record<string, ConflictFieldMeta>>;
  /** Called when the user edits a conflicting text field so `"Use mine"` sends live input text. */
  readonly onConflictDraftChange?: (nodeId: string, nextValue: string) => void;
  /**
   * Write each HTML/SVG element's stable VNode id (e.g. `n0:r:n2:k_42`) to the DOM as
   * `data-sprout-node` (default `false`). Host-registered components are not annotated.
   */
  readonly nodeIds?: boolean;
  /**
   * Runtime author-id prefix carried by the frame/snapshot (`idScope`, e.g. `"spv2_1_"`). Elements
   * with an author `id` get `data-sprout-id="<author id>"` next to their scoped DOM `id`.
   */
  readonly idScope?: string;
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly renderNotice?: (code: string, message: string, nodeId: string) => ReactNode;
}

const PASCAL_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]{0,63}$/;
const SAFE_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const LEGACY_RUNTIME_ID_SCOPE_RE = /^spv2_\d+_/;
const MAX_TEXT_NODE_CHARS = 16_384;
const MAX_FRAME_TEXT_CHARS = 131_072;

export const extractStaticEventArgument = extractVNodeEventArgument as (
  event: StaticEventLike,
) => StaticEventArgument;

export function renderStaticVNode(node: ProtocolVNode, options: RenderStaticTreeOptions): ReactNode {
  return renderStaticTree([node], options)[0];
}

export function renderStaticTree(
  nodes: readonly ProtocolVNode[],
  options: RenderStaticTreeOptions,
): ReactNode[] {
  const maxNodes = options.maxNodes ?? 2_000;
  const maxDepth = options.maxDepth ?? 32;
  const scopePrefix = options.scopePrefix ?? nextSvgScopePrefix();
  const reg = options.components ?? EMPTY_COMPONENT_REGISTRY;
  const { rules: pol, components: cmp } = reg;
  const { nodes: clonedList, keyframes, svgRefs, prevalidated } = snapshotVNodeList(
    nodes,
    { maxDepth, maxNodes, allowExternalImageUrls: Boolean(options.allowedImageOrigins?.length), scopePrefix },
    pol,
  );
  if (clonedList.length === 0) return [];

  const ctr = { n: 0, tc: 0, pc: 0 };
  const dropAuthorStyle = options.dropAuthorStyle === true;
  const shapeBudget = { used: 0, limit: MAX_CSS_SHAPE_TOTAL_CHARS };
  const bo = { scopePrefix, keyframes, svgRefs, dropAuthorStyle, shapeBudget };
  const ro = options.readOnly === true;
  const lb = ro || options.linksHeld === true;
  const withNodeIds = options.nodeIds === true;
  const idScope = options.idScope;
  // Author id behind a scoped VNode id; frames/snapshots without `idScope` predate it and use the
  // default runtime prefix (`spv2_<n>_`) or none at all (hand-built snapshots).
  const authorIdOf = (rawProps: Record<string, unknown> | undefined): string | undefined => {
    const raw = rawProps?.id;
    if (typeof raw !== "string") return undefined;
    if (idScope) return raw.startsWith(idScope) && raw.length > idScope.length ? raw.slice(idScope.length) : undefined;
    return raw.replace(LEGACY_RUNTIME_ID_SCOPE_RE, "") || undefined;
  };
  const markIds = (props: Record<string, unknown>, rawProps: Record<string, unknown> | undefined, nodeAttr: string | undefined): void => {
    if (nodeAttr) props[SPROUT_NODE_ATTR] = nodeAttr;
    if (typeof props.id === "string") {
      const authorId = authorIdOf(rawProps);
      if (authorId) props[SPROUT_ID_ATTR] = authorId;
    }
  };
  const { dispatch } = options;

  const takeText = (s: string, max: number): string => {
    const lim = Math.min(max, MAX_FRAME_TEXT_CHARS - ctr.tc);
    if (lim <= 0) return "";
    const out = s.length > lim ? s.slice(0, lim) : s;
    ctr.tc += out.length;
    return out;
  };

  const collectText = (rawKids: readonly ProtocolVNode[] | undefined): string => {
    let out = "";
    if (rawKids) {
      for (const c of rawKids) {
        if (typeof c === "string") {
          const piece = takeText(c, MAX_TEXT_NODE_CHARS - out.length);
          if (!piece) break;
          out += piece;
        }
      }
    }
    return out;
  };

  const readNodeMeta = (id: string) => {
    const pending = options.pendingNodeIds?.has(id) === true;
    const stagePending = options.stagePendingNodeIds?.has(id) === true;
    const fm = options.conflictFields?.[id];
    const conflictDescribedBy = fm?.describedBy ?? options.conflictDescribedBy?.[id];
    const conflict = options.conflictNodeIds?.has(id) === true || fm !== undefined || Boolean(conflictDescribedBy);
    return pending || stagePending || conflict
      ? { nodeId: id, pending, stagePending, conflict, conflictDescribedBy, conflictDraft: fm?.draft }
      : DEFAULT_NODE_STATE;
  };

  const renderKids = (
    rawKids: readonly ProtocolVNode[] | undefined,
    depth: number,
    preval: boolean,
    inSvg: boolean,
    parentTag: string | null,
    ancestors: readonly string[],
    allowedChildren: readonly string[] | null,
  ): ReactNode[] => {
    const allowText = allowedChildren?.includes("$text") === true;
    const kids: ReactNode[] = [];
    if (rawKids) {
      for (let i = 0; i < rawKids.length && ctr.n < maxNodes; i++) {
        const rawChild = rawKids[i]!;
        if (allowedChildren !== null) {
          if (typeof rawChild === "string") {
            if (!allowText) continue;
          } else if (!isPlain(rawChild) || typeof rawChild.tag !== "string" || !allowedChildren.includes(rawChild.tag)) {
            continue;
          }
        }
        const rendered = renderNode(rawChild, depth + 1, preval, inSvg, parentTag, ancestors);
        if (rendered !== null) kids.push(rendered);
      }
    }
    return kids;
  };

  const renderNode = (
    node: ProtocolVNode,
    depth: number,
    preval: boolean,
    inSvg: boolean,
    parentTag: string | null,
    ancestors: readonly string[],
  ): ReactNode => {
    if (depth > maxDepth || ++ctr.n > maxNodes) return null;
    if (typeof node === "string") {
      return takeText(node, MAX_TEXT_NODE_CHARS) || null;
    }
    if (!isPlain(node)) return null;

    const el = node as unknown as ProtocolVElement;
    const tag = typeof el.tag === "string" ? el.tag : "";
    const stableId = typeof el.id === "string" && SAFE_ID_RE.test(el.id);
    const id = stableId ? (el.id as string) : `n_${ctr.n}`;
    const nodeAttr = withNodeIds && stableId ? id : undefined;
    const rawKids = Array.isArray(el.children) ? el.children : undefined;
    const rawProps = isPlain(el.props) ? el.props : undefined;

    if (CONTROLLED_SVG_TAGS.has(tag)) {
      if (tag !== "svg" && !inSvg) return null;
      if (tag === "use" && (dropAuthorStyle || svgRefs.unsafeUseNodes.has(el))) return null;
      const svgProps = capVNodeProps(
        prepareSvgRenderProps(tag, rawProps, { ...bo, prevalidated: preval, rules: pol, id, node: el }),
        id,
        ctr,
      );
      markIds(svgProps, rawProps, nodeAttr);
      if (!ro) Object.assign(svgProps, bindVNodeEvents(el.events, id, dispatch));
      return createElement(tag, svgProps, ...renderKids(rawKids, depth, preval, true, null, ancestors, null));
    }

    if (inSvg) return null;

    if (ALLOWED_HTML_TAGS.has(tag)) {
      const inForm = ancestors.includes("form");
      if (tag === "form" && inForm) return null;
      if (tag === "style") {
        if (dropAuthorStyle) return null;
        const css = scopeStyleChildren(rawKids, scopePrefix, svgRefs.blockedStyleUrlIds.get(el), shapeBudget);
        if (!css || ctr.tc + css.length > MAX_FRAME_TEXT_CHARS) return null;
        ctr.tc += css.length;
        return createElement("style", { key: id }, css);
      }
      const prep = prepareHtmlRenderProps(tag, rawProps, {
        ...bo,
        readOnly: ro,
        linksBlocked: lb,
        inForm,
        allowedImageOrigins: options.allowedImageOrigins,
        node: el,
      });
      if (prep.dropElement) return null;
      if (prep.blockedImage && tag === "img") {
        const alt = prep.imageAlt;
        return createElement("span", { key: id, "data-sprout-readonly-media": "", [SPROUT_NODE_ATTR]: nodeAttr, role: alt ? "img" : undefined, "aria-label": alt || undefined }, alt);
      }
      const htmlProps = capVNodeProps(prep.props, id, ctr);
      markIds(htmlProps, rawProps, nodeAttr);
      const nm = readNodeMeta(id);
      if (nm.pending || nm.stagePending) htmlProps["data-sprout-pending"] = "";
      if (options.activatingNodeIds?.has(id)) {
        htmlProps["data-sprout-activating"] = "";
        htmlProps["aria-busy"] = true;
      }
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
      const handlers = ro ? {} : bindVNodeEvents(el.events, id, dispatch);
      if (tag === "form") {
        const sub = handlers.onSubmit;
        handlers.onSubmit = (ev: unknown) => {
          (ev as SyntheticEvent | undefined)?.preventDefault?.();
          (ev as SyntheticEvent | undefined)?.stopPropagation?.();
          return sub?.(ev);
        };
        handlers.onReset = (ev: unknown) => {
          (ev as SyntheticEvent | undefined)?.preventDefault?.();
        };
      }
      if (prep.isTextInput) {
        const textTag = tag as "input" | "textarea";
        if (textTag === "textarea" && htmlProps.value === undefined && htmlProps.defaultValue === undefined) {
          const def = collectText(rawKids);
          if (def) htmlProps.defaultValue = def;
        }
        if (ro) return createElement(textTag, { ...htmlProps, readOnly: true });
        const onChange = handlers.onChange as ((e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement> | CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => boolean | void) | undefined;
        const onInput = handlers.onInput as ((e: FormEvent<HTMLInputElement | HTMLTextAreaElement> | CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => boolean | void) | undefined;
        const attrs: Record<string, unknown> = { ...htmlProps, ...handlers };
        delete attrs.key;
        delete attrs.onChange;
        delete attrs.onInput;
        const cdc = inConflict ? options.onConflictDraftChange : undefined;
        return createElement(GuardedTextInput, {
          key: id,
          tag: textTag,
          attributes: attrs,
          onChange: cdc ? (e) => (cdc(id, e.currentTarget.value), onChange?.(e)) : onChange,
          onInput,
        });
      }
      Object.assign(htmlProps, handlers);
      if (prep.isVoid) return createElement(tag, htmlProps);
      if (prep.isTextOnly) {
        const txt = collectText(rawKids);
        return txt ? createElement(tag, htmlProps, txt) : createElement(tag, htmlProps);
      }
      return createElement(tag, htmlProps, ...renderKids(rawKids, depth, preval, false, tag, [...ancestors, tag], null));
    }

    const compRules = Object.hasOwn(pol, tag) && isPlain(pol[tag]) ? pol[tag]! : null;
    const Comp = compRules && Object.hasOwn(cmp, tag) ? cmp[tag] : undefined;
    if (!Comp || !compRules) {
      if (!PASCAL_RE.test(tag)) return null;
      return options.renderNotice ? options.renderNotice("UNSUPPORTED_COMPONENT", `<${tag}> is not available`, id) : null;
    }

    if (!isVNodeParentAllowed(compRules, parentTag, ancestors)) return null;

    const nextAncestors = [...ancestors, tag];
    const kids = renderKids(rawKids, depth, preval, false, tag, nextAncestors, Array.isArray(compRules.$children) ? compRules.$children : null);
    const outProps = capVNodeProps(
      prepareComponentRenderProps(tag, rawProps, compRules, { ...bo, linksBlocked: lb, id, node: el }),
      id,
      ctr,
    );

    if (isPlain(el.slots)) {
      const allowedSlots = Array.isArray(compRules.$slots) ? compRules.$slots : null;
      for (const [slotName, slotNodes] of Object.entries(el.slots)) {
        if (ctr.n >= maxNodes) break;
        if (!SAFE_KEY_RE.test(slotName) || !Array.isArray(slotNodes) || (allowedSlots !== null && !allowedSlots.includes(slotName))) continue;
        const rendered = renderKids(slotNodes as readonly ProtocolVNode[], depth, preval, false, tag, nextAncestors, null);
        if (rendered.length > 0) {
          const slotNode = rendered.length === 1 ? rendered[0] : rendered;
          // Pass rendered JSX prop directly by name (`<Card title={...} headerExtra={...}>`,
          // `<Empty icon={...}>`) without injecting a synthetic `slots` prop that crashes
          // thin-passthrough DOM spreaders (`<section {...props}>`).
          outProps[slotName] ??= slotNode;
        }
      }
    }

    if (!ro) Object.assign(outProps, bindVNodeEvents(el.events, id, dispatch));
    return createElement(SproutNodeContext.Provider, { key: id, value: readNodeMeta(id) }, createElement(Comp, outProps, ...kids));
  };

  const out: ReactNode[] = [];
  for (let i = 0; i < clonedList.length && ctr.n < maxNodes; i++) {
    out.push(renderNode(clonedList[i]!, 0, prevalidated[i] === true, false, null, []));
  }
  return out;
}
