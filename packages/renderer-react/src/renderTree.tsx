/**
 * Validated tree -> React elements. Elements are made here and nowhere else, from what
 * the validator let through:
 *   - kind "c": the catalog's component implementation (the `components` map) with the
 *     node's validated props, and one function prop per event of the node;
 *   - kind "p": a portable primitive as the DOM / SVG element, with the props of the
 *     primitive schema only;
 *   - kind "h" (profile web-open/1 only): the HTML / SVG element itself with its
 *     validated attributes;
 *   - "$notice", a "c" this map has no implementation for, an "h" outside web-open: a
 *     notice with the fallback text.
 * No dangerouslySetInnerHTML anywhere; text is always a React text child.
 */
import { createElement } from "react";
import type { ComponentType, KeyboardEvent, ReactNode, SyntheticEvent } from "react";
import { NOTICE_TYPE, PORTABLE_DEFAULTS, PORTABLE_PRIMITIVES, portableItems } from "@genui/protocol";
import type { Catalog, DiagnosticCode, PrimitivesVersion, Profile, VElement, VNode } from "@genui/protocol";
import { VOID_ELEMENTS, eventArgumentsKind } from "@genui/validator";
import { eventArgument, handlerProp, kindOfEvent, toHandlerArgs } from "./events";
import { ITEM_STYLE, TEXT_ITEM_STYLE, portableBoxStyle, portableSpanStyle, portableTextStyle, svgRootSize } from "./portable";
import { GuardedTextInput } from "./textInput";

/** Catalog component name -> its implementation. Trusted host code, supplied by a catalog package. */
// oxlint-disable-next-line typescript/no-explicit-any -- Each implementation has its own props; the validator, not this type, is what checks them.
export type RendererMap = Readonly<Record<string, ComponentType<any>>>;

/** The handler's arguments: always an array (an event-like value in it is `{ $event }`). */
export interface DispatchPayload {
  args: readonly unknown[];
}
/** Returns false when the event was not delivered (stale, inert, or its arguments were
 *  refused as a whole): a text field then keeps what was typed and says so. */
export type Dispatch = (node: VElement, name: string, payload: DispatchPayload) => boolean;

export interface NoticeInfo {
  code: DiagnosticCode | string;
  /** The component or tag the notice stands for, when it is about one. */
  name?: string;
  /** The limit that was passed, for TREE_TOO_DEEP / TREE_TOO_LARGE. */
  limit?: number;
  /** The validator's English text. */
  fallback: string;
  nodeId: string;
}

export interface RenderContext {
  components: RendererMap;
  profile: Profile;
  /** The surface is a preview without a source revision: an `<a>` / `<area>` of the tree
   *  is drawn WITHOUT href and target (not drawn and then stripped), and the element is
   *  told to the surface with the address it stands for (`holdLink`). */
  linksHeld?: boolean;
  /** Explicit read-only tree mode: never wires event handlers, strips link targets,
   *  disables interactive controls, and strips external resource fetches. */
  readOnly?: boolean;
  holdLink?(element: Element | null, href: string | undefined): void;
  /** The primitives version of the surface (the host's choice; default
   *  "portable-primitives/1"). A span's opacity is drawn under /2 only: under /1 the
   *  validator dropped it, and a tree that carries one anyway is not drawn with it. */
  primitivesVersion?: PrimitivesVersion;
  dispatch: Dispatch;
  /** A host's own notice (localized). Default: the fallback text in a dashed box. */
  renderNotice?: (info: NoticeInfo) => ReactNode;
  /** The catalog: an event's argument kind may be the component's own (`eventArgs`). */
  catalog?: Catalog;
  /** A node the renderer could not draw though the validator passed it (no implementation). */
  onUndrawable(info: NoticeInfo): void;
  /** The host's motion policy says reduce: SVG SMIL elements are not drawn (the drawing
   *  shows its base values, a static pose) and a guest <style> stays below the host's
   *  motion rule (see GUEST_LAYER). */
  reducedMotion?: boolean;
  /** The element drawn for a node object: a node the session kept from the previous
   *  frame (shareTree) is the same element, and React skips it. */
  cache: WeakMap<object, ReactNode>;
}

/** Never props of an element made here, whatever a schema lets through. */
const NEVER_PROPS = new Set(["key", "ref", "children", "dangerouslySetInnerHTML"]);
const TEXT_ONLY = new Set(["style", "textarea", "title", "option"]);
/** SVG animation elements: not drawn while motion is reduced. */
const SMIL = new Set(["animate", "animateMotion", "animateTransform", "animateColor", "set"]);
/**
 * The cascade layers of a surface. A guest's <style> text is ALWAYS put in the layer
 * `sprout-guest` (a layer it declares itself is a sub-layer of that one and cannot leave
 * it). The host's motion rule is in `sprout-host`, declared FIRST: for `!important`
 * declarations an earlier layer wins over a later one and a layered one over an
 * unlayered one, so no selector, class or `!important` of the guest can take the
 * host's `animation: none` back. Guest inline styles are normal declarations (React
 * sets no `!important`), which any `!important` rule beats.
 */
export const HOST_LAYER = "sprout-host";
export const GUEST_LAYER = "sprout-guest";
export const REDUCED_MOTION_CSS = `@layer ${HOST_LAYER}, ${GUEST_LAYER};
@layer ${HOST_LAYER} {
[data-sprout-reduced-motion], [data-sprout-reduced-motion] *, [data-sprout-reduced-motion] *::before, [data-sprout-reduced-motion] *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; }
}`;
const TEXT_INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "password", "number"]);
/** Open HTML/SVG tags that could initiate a remote resource fetch if left unstripped in read-only mode. */
const READONLY_RESOURCE_TAGS = new Set(["img", "audio", "video", "source", "track", "image", "use", "link", "object", "iframe", "embed"]);
const READONLY_RESOURCE_ATTRS = ["src", "srcSet", "srcset", "poster", "data", "href", "xlinkHref", "xlink:href"] as const;
const READONLY_INTERACTIVE_TAGS = new Set(["button", "input", "textarea", "select", "fieldset"]);

const NOTICE_STYLE = { display: "inline-block", border: "1px dashed currentColor", borderRadius: 4, padding: "0 6px", fontSize: 12, opacity: 0.7 } as const;

function Notice({ info, render }: { info: NoticeInfo; render?: (info: NoticeInfo) => ReactNode }): ReactNode {
  const custom = render?.(info);
  if (custom !== undefined && custom !== null) return custom;
  return (
    <span data-sprout-notice="" data-code={info.code} style={NOTICE_STYLE}>
      {info.fallback}
    </span>
  );
}

const textOf = (children: readonly VNode[]): string => children.filter((c) => typeof c === "string").join("");

function noticeOf(node: VElement): NoticeInfo {
  const info: NoticeInfo = { code: typeof node.p.code === "string" ? node.p.code : "UNSUPPORTED_CAPABILITY", fallback: textOf(node.c), nodeId: node.i };
  if (typeof node.p.name === "string") info.name = node.p.name;
  if (typeof node.p.limit === "number") info.limit = node.p.limit;
  return info;
}

function undrawable(node: VElement, context: RenderContext): ReactNode {
  const info: NoticeInfo = { code: "UNSUPPORTED_CAPABILITY", name: node.t, fallback: `<${node.t}> is not supported here`, nodeId: node.i };
  context.onUndrawable(info);
  return <Notice key={node.i} info={info} render={context.renderNotice} />;
}

function children(node: VElement, context: RenderContext): ReactNode[] {
  return node.c.map((child) => renderNode(child, context));
}

/** A catalog component: validated props, and a function per event. */
function renderComponent(node: VElement, context: RenderContext): ReactNode {
  const implementation = Object.hasOwn(context.components, node.t) ? context.components[node.t] : undefined;
  if (!implementation) return undrawable(node, context);
  const props: Record<string, unknown> = { key: node.i };
  for (const name of Object.keys(node.p)) if (!NEVER_PROPS.has(name)) props[name] = node.p[name];
  if (!context.readOnly) {
    for (const name of Object.keys(node.e)) {
      const kind = context.catalog ? eventArgumentsKind(context.catalog, "c", node.t, name) : kindOfEvent(name);
      props[handlerProp(name)] = (...args: unknown[]) => context.dispatch(node, name, { args: toHandlerArgs(args, kind) });
    }
  }
  return createElement(implementation, props, ...children(node, context));
}

/** Enter and Space activate what a click activates (a click must never be mouse-only). */
function activation(node: VElement, context: RenderContext): Record<string, unknown> {
  if (context.readOnly || !Object.hasOwn(node.e, "click")) return {};
  // The DOM event stays on the host: the handler is called without arguments.
  const fire = () => void context.dispatch(node, "click", { args: [] });
  return {
    onClick: fire,
    role: "button",
    tabIndex: 0,
    onKeyDown: (event: KeyboardEvent) => {
      if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      fire();
    },
  };
}

/**
 * The items of a portable div (@genui/protocol portableItems): a run of neighbouring
 * strings and spans, in any mix, is ONE text item: a block holding the inline flow, the
 * spans inline in it (never flex items, no gap between the runs); a div or an svg is its
 * own item; anything else (a catalog component, a notice) is wrapped in an item box so
 * that it neither grows nor shrinks either.
 */
function boxItems(node: VElement, context: RenderContext): ReactNode[] {
  const list = node.c;
  return portableItems(list).map((item) => {
    if (item.kind === "text") {
      return (
        <div key={`text:${item.from}`} data-sprout-text="" style={TEXT_ITEM_STYLE}>
          {list.slice(item.from, item.to).map((part) => (typeof part === "string" ? part : renderNode(part, context)))}
        </div>
      );
    }
    const child = list[item.index] as VElement;
    if (child.g === "p" && child.t.charCodeAt(0) !== 36) return renderNode(child, context);
    return <div key={child.i} data-sprout-item="" style={ITEM_STYLE}>{renderNode(child, context)}</div>;
  });
}

/** A portable primitive: only what the primitive schema lists, mapped as portable.ts says. */
function renderPrimitive(node: VElement, context: RenderContext): ReactNode {
  const spec = Object.hasOwn(PORTABLE_PRIMITIVES, node.t) ? PORTABLE_PRIMITIVES[node.t] : undefined;
  if (!spec) return undrawable(node, context);
  const p = node.p;
  const props: Record<string, unknown> = { key: node.i, ...activation(node, context) };
  if (typeof p.id === "string") props.id = p.id;
  if (typeof p.ariaLabel === "string") props["aria-label"] = p.ariaLabel;
  const style = p.style !== null && typeof p.style === "object" ? p.style : {};
  const hidden = p.hidden === true;
  if (node.t === "div") {
    props.style = portableBoxStyle(style, hidden);
    props["data-sprout-box"] = "";
    return createElement("div", props, ...boxItems(node, context));
  }
  if (node.t === "span") {
    props.style = { display: hidden ? "none" : "inline", ...(context.primitivesVersion === "portable-primitives/2" ? portableSpanStyle(style) : portableTextStyle(style)) };
    return createElement("span", props, ...children(node, context));
  }
  for (const name of Object.keys(p)) {
    if (name === "id" || name === "ariaLabel" || name === "hidden" || name === "style" || !Object.hasOwn(spec.props, name)) continue;
    props[name] = p[name];
  }
  if (spec.svg === "root") {
    // An image to assistive technology (a button when it has a click). The size is
    // explicit (svgRootSize); the shapes' default fill is the text colour.
    if (props.role === undefined) props.role = "img";
    const size = svgRootSize(p);
    props.width = size.width;
    props.height = size.height;
    if (props.fill === undefined) props.fill = PORTABLE_DEFAULTS.shape.fill;
    props.style = { ...ITEM_STYLE, display: hidden ? "none" : "block", overflow: "hidden" };
  }
  return createElement(node.t, props, ...children(node, context));
}

/** A web-open element: the HTML / SVG element itself, with its validated attributes. */
function renderOpenElement(node: VElement, context: RenderContext): ReactNode {
  if (context.profile !== "web-open/1") return undrawable(node, context);
  const props: Record<string, unknown> = { key: node.i };
  for (const name of Object.keys(node.p)) {
    // `data-sprout-*` is the host's: its markers (the frame's state, a notice, a held
    // link) are what host code and host CSS act on. A guest element never carries one.
    if (NEVER_PROPS.has(name) || /^on/i.test(name) || /^data-sprout-/i.test(name)) continue;
    const value = node.p[name]!;
    props[name] = typeof value === "object" ? { ...value } : value;
  }
  const handlers: Record<string, (event: SyntheticEvent) => boolean | void> = {};
  if (!context.readOnly) {
    for (const name of Object.keys(node.e)) {
      const kind = kindOfEvent(name);
      handlers[handlerProp(name)] = (event: SyntheticEvent) => context.dispatch(node, name, { args: [eventArgument(event, kind)] });
    }
  }
  const tag = node.t;
  const linksHeld = context.linksHeld === true || context.readOnly === true;
  if (linksHeld && (tag === "a" || tag === "area")) {
    // A preview or explicit read-only tree: the link is never in the document. Decided here, at render.
    const href = typeof props.href === "string" ? props.href : typeof props.xlinkHref === "string" ? props.xlinkHref : typeof props["xlink:href"] === "string" ? (props["xlink:href"] as string) : undefined;
    delete props.href;
    delete props.xlinkHref;
    delete props["xlink:href"];
    delete props.target;
    if (href !== undefined) {
      props["data-sprout-link-held"] = "";
      const hold = context.holdLink;
      if (hold) props.ref = (element: Element | null) => hold(element, href);
    }
  }
  if (context.readOnly) {
    // Defense-in-depth: read-only rendering never triggers remote fetches or interactive controls.
    if (READONLY_RESOURCE_TAGS.has(tag)) {
      if (tag === "img") {
        const alt = typeof props.alt === "string" ? props.alt : "";
        return (
          <span key={node.i} data-sprout-readonly-media="" role={alt ? "img" : undefined} aria-label={alt || undefined}>
            {alt}
          </span>
        );
      }
      for (const attr of READONLY_RESOURCE_ATTRS) {
        const val = props[attr];
        if (typeof val === "string" && !(tag === "use" && val.startsWith("#"))) {
          delete props[attr];
        }
      }
    }
    if (READONLY_INTERACTIVE_TAGS.has(tag)) {
      props.disabled = true;
      props.tabIndex = -1;
    }
  }
  if (tag === "form") {
    // A form never submits; its submit handler still runs in the guest.
    const agentSubmit = handlers.onSubmit;
    handlers.onSubmit = (event) => {
      event.preventDefault();
      return agentSubmit?.(event);
    };
  }
  if (tag === "button" && props.type === undefined) props.type = "button";
  if (tag === "textarea" || (tag === "input" && TEXT_INPUT_TYPES.has(typeof props.type === "string" ? props.type.toLowerCase() : ""))) {
    if (context.readOnly) {
      const attributes: Record<string, unknown> = { ...props, disabled: true, readOnly: true, tabIndex: -1 };
      delete attributes.key;
      if (tag === "textarea" && attributes.value === undefined && attributes.defaultValue === undefined) attributes.defaultValue = textOf(node.c);
      return createElement(tag, { key: node.i, ...attributes });
    }
    // Text fields are under the input-method rule (textInput.tsx).
    const { onChange, onInput, ...rest } = handlers;
    const attributes = { ...props, ...rest };
    delete attributes.key;
    if (tag === "textarea" && attributes.value === undefined && attributes.defaultValue === undefined) attributes.defaultValue = textOf(node.c);
    return <GuardedTextInput key={node.i} tag={tag} attributes={attributes} onChange={onChange} onInput={onInput} />;
  }
  Object.assign(props, handlers);
  // A checked / value without a handler would be a React warning and a field that cannot change: it is read-only.
  if ((props.checked !== undefined || props.value !== undefined) && (tag === "input" || tag === "select") && !handlers.onChange) props.readOnly = true;
  if (VOID_ELEMENTS.includes(tag)) return createElement(tag, props);
  if (tag === "style") return createElement(tag, props, `@layer ${GUEST_LAYER} {\n${textOf(node.c)}\n}`);
  if (TEXT_ONLY.has(tag)) return createElement(tag, props, textOf(node.c));
  return createElement(tag, props, ...children(node, context));
}

function renderElement(node: VElement, context: RenderContext): ReactNode {
  if (node.t === NOTICE_TYPE || node.t.charCodeAt(0) === 36) return <Notice key={node.i} info={noticeOf(node)} render={context.renderNotice} />;
  // Reduced motion: an SVG animation element is not drawn, whichever catalog or profile it is of.
  if (context.reducedMotion && SMIL.has(node.t)) return null;
  if (node.g === "c") return renderComponent(node, context);
  if (node.g === "p") return renderPrimitive(node, context);
  if (node.g === "h") return renderOpenElement(node, context);
  return undrawable(node, context);
}

/** Keys are the node ids: the same logical node keeps its DOM element (focus, caret,
 *  scroll) across frames even when siblings appear or vanish. */
export function renderNode(node: VNode, context: RenderContext): ReactNode {
  if (typeof node === "string") return node;
  const hit = context.cache.get(node);
  if (hit !== undefined) return hit;
  const element = renderElement(node, context);
  context.cache.set(node, element);
  return element;
}

export function renderTree(tree: readonly VNode[], context: RenderContext): ReactNode[] {
  return tree.map((node) => renderNode(node, context));
}
