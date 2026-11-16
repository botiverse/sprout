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
import { NOTICE_TYPE, PORTABLE_DEFAULTS, PORTABLE_PRIMITIVES } from "@genui/protocol";
import type { Catalog, DiagnosticCode, Profile, VElement, VNode } from "@genui/protocol";
import { VOID_ELEMENTS, eventArgumentsKind } from "@genui/validator";
import { eventArgument, handlerProp, kindOfEvent, toHandlerArgs } from "./events";
import { ITEM_STYLE, TEXT_ITEM_STYLE, portableBoxStyle, portableTextStyle, svgRootSize } from "./portable";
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
  dispatch: Dispatch;
  /** A host's own notice (localized). Default: the fallback text in a dashed box. */
  renderNotice?: (info: NoticeInfo) => ReactNode;
  /** The catalog: an event's argument kind may be the component's own (`eventArgs`). */
  catalog?: Catalog;
  /** A node the renderer could not draw though the validator passed it (no implementation). */
  onUndrawable(info: NoticeInfo): void;
  /** The element drawn for a node object: a node the session kept from the previous
   *  frame (shareTree) is the same element, and React skips it. */
  cache: WeakMap<object, ReactNode>;
}

/** Never props of an element made here, whatever a schema lets through. */
const NEVER_PROPS = new Set(["key", "ref", "children", "dangerouslySetInnerHTML"]);
const TEXT_ONLY = new Set(["style", "textarea", "title", "option"]);
const TEXT_INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "password", "number"]);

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
  for (const name of Object.keys(node.e)) {
    const kind = context.catalog ? eventArgumentsKind(context.catalog, "c", node.t, name) : kindOfEvent(name);
    props[handlerProp(name)] = (...args: unknown[]) => context.dispatch(node, name, { args: toHandlerArgs(args, kind) });
  }
  return createElement(implementation, props, ...children(node, context));
}

/** Enter and Space activate what a click activates (a click must never be mouse-only). */
function activation(node: VElement, context: RenderContext): Record<string, unknown> {
  if (!Object.hasOwn(node.e, "click")) return {};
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

const isRun = (node: VNode): boolean => typeof node !== "string" && node.g === "p" && node.t === "span";

/**
 * The items of a portable div: neighbouring strings are ONE text item, neighbouring
 * spans are ONE text item (a block holding inline runs); a div or an svg is its own
 * item; anything else (a catalog component, a notice) is wrapped in an item box so that
 * it neither grows nor shrinks either.
 */
function boxItems(node: VElement, context: RenderContext): ReactNode[] {
  const items: ReactNode[] = [];
  const list = node.c;
  for (let i = 0; i < list.length; ) {
    const child = list[i]!;
    if (typeof child === "string" || isRun(child)) {
      const strings = typeof child === "string";
      let end = i + 1;
      while (end < list.length && (strings ? typeof list[end] === "string" : isRun(list[end]!))) end++;
      const run = list.slice(i, end);
      items.push(
        <div key={`text:${i}`} data-sprout-text="" style={TEXT_ITEM_STYLE}>
          {strings ? run.join("") : run.map((part) => renderNode(part, context))}
        </div>,
      );
      i = end;
      continue;
    }
    i++;
    if (child.g === "p" && child.t.charCodeAt(0) !== 36) items.push(renderNode(child, context));
    else items.push(<div key={child.i} data-sprout-item="" style={ITEM_STYLE}>{renderNode(child, context)}</div>);
  }
  return items;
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
    props.style = { display: hidden ? "none" : "inline", ...portableTextStyle(style) };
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
    if (NEVER_PROPS.has(name) || /^on/i.test(name)) continue;
    const value = node.p[name]!;
    props[name] = typeof value === "object" ? { ...value } : value;
  }
  const handlers: Record<string, (event: SyntheticEvent) => boolean | void> = {};
  for (const name of Object.keys(node.e)) {
    const kind = kindOfEvent(name);
    handlers[handlerProp(name)] = (event: SyntheticEvent) => context.dispatch(node, name, { args: [eventArgument(event, kind)] });
  }
  const tag = node.t;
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
  if (TEXT_ONLY.has(tag)) return createElement(tag, props, textOf(node.c));
  return createElement(tag, props, ...children(node, context));
}

function renderElement(node: VElement, context: RenderContext): ReactNode {
  if (node.t === NOTICE_TYPE || node.t.charCodeAt(0) === 36) return <Notice key={node.i} info={noticeOf(node)} render={context.renderNotice} />;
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
