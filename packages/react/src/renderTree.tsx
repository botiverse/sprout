/**
 * Pure JSON VNode tree -> React elements (ZERO QuickJS / compiler dependencies).
 * Used both by <Sprout> and directly via `@sprout/react/tree` for static/historical cards.
 */
import { createElement, useMemo } from "react";
import type { ComponentType, ReactNode, SyntheticEvent } from "react";
import { EVENT_FIELD_TYPES, VOID_ELEMENTS, isSafeHttpUrl } from "@sprout/core/types";
import type { EventArgument, EventFields, SurfaceFrame, VNode } from "@sprout/core/types";
import { SproutSurfaceContext } from "./context";
import { SproutFrame } from "./SproutFrame";
import type { SproutTheme } from "./SproutFrame";
import { GuardedTextInput } from "./textInput";

// oxlint-disable-next-line typescript/no-explicit-any -- Host components accept arbitrary validated props.
export type ComponentMap = Readonly<Record<string, ComponentType<any>>>;

export type EventDispatcher = (handlerId: number, args: readonly unknown[]) => boolean | void;

export interface RenderTreeOptions {
  components?: ComponentMap;
  dispatch?: EventDispatcher;
  readOnly?: boolean;
  linksHeld?: boolean;
  reducedMotion?: boolean;
  renderNotice?: (code: string, message: string, nodeId: string) => ReactNode;
}

export const REDUCED_MOTION_CSS = `@layer sprout-host, sprout-guest;
@layer sprout-host {
[data-sprout-reduced-motion], [data-sprout-reduced-motion] *, [data-sprout-reduced-motion] *::before, [data-sprout-reduced-motion] *::after {
  animation: none !important;
  transition: none !important;
  scroll-behavior: auto !important;
}
}`;

const NEVER_TAGS = new Set(["script", "iframe", "frame", "frameset", "object", "embed", "link", "meta", "base", "portal"]);
const SAFE_TAG_RE = /^[a-z][A-Za-z0-9]*$/;
const NEVER_PROPS = new Set([
  "key", "ref", "children", "dangerouslysetinnerhtml", "srcdoc", "innerhtml", "outerhtml",
  "formaction", "action", "ping", "download", "autofocus", "is", "nonce",
]);
const TEXT_ONLY = new Set(["style", "textarea", "title", "option"]);
const SMIL_TAGS = new Set(["animate", "animatemotion", "animatetransform", "animatecolor", "set"]);
const TEXT_INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "password", "number"]);
const READONLY_MEDIA_TAGS = new Set(["img", "audio", "video", "source", "track", "image", "feimage", "use", "link", "object", "iframe", "embed"]);
const READONLY_MEDIA_ATTRS = ["src", "srcSet", "srcset", "poster", "data", "href", "xlinkHref", "xlink:href"] as const;
const READONLY_INPUT_TAGS = new Set(["button", "input", "textarea", "select", "fieldset"]);

const NOTICE_STYLE = {
  display: "inline-block",
  border: "1px dashed currentColor",
  borderRadius: 4,
  padding: "1px 6px",
  fontSize: 12,
  opacity: 0.72,
} as const;

interface SyntheticEventLike {
  type?: unknown;
  nativeEvent?: unknown;
  target?: unknown;
}

function isSyntheticEvent(v: unknown): v is SyntheticEventLike {
  return v !== null && typeof v === "object" && "nativeEvent" in v && "target" in v && typeof (v as SyntheticEventLike).type === "string";
}

export function extractEventArgument(event: SyntheticEventLike): EventArgument {
  const fields: EventFields = {};
  const native = (event.nativeEvent ?? {}) as Record<string, unknown>;
  const target = event.target as { value?: unknown; checked?: unknown } | null;
  for (const [key, expectedType] of Object.entries(EVENT_FIELD_TYPES) as [keyof EventFields, "string" | "number" | "boolean"][]) {
    const val = key === "type" ? event.type : key === "value" || key === "checked" ? target?.[key] : native[key];
    if (typeof val === expectedType && (typeof val !== "number" || Number.isFinite(val))) {
      (fields as Record<string, string | number | boolean>)[key] = val as string | number | boolean;
    }
  }
  return { $event: fields };
}

function toSandboxArgs(args: readonly unknown[]): unknown[] {
  return args.map((arg) => (isSyntheticEvent(arg) ? extractEventArgument(arg) : arg));
}

function handlerPropName(name: string): string {
  return `on${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

function textOf(children: readonly VNode[]): string {
  return children.filter((c): c is string => typeof c === "string").join("");
}

function renderNode(node: VNode, opts: RenderTreeOptions): ReactNode {
  if (typeof node === "string") return node;
  if (node.kind === "notice") {
    const code = typeof node.props.code === "string" ? node.props.code : "NOTICE";
    const msg = textOf(node.children);
    if (opts.renderNotice) return opts.renderNotice(code, msg, node.id);
    return (
      <span key={node.id} data-sprout-notice="" data-code={code} style={NOTICE_STYLE}>
        {msg}
      </span>
    );
  }

  const readOnly = opts.readOnly === true;
  const dispatch = opts.dispatch;

  if (node.kind === "component") {
    const Comp = opts.components && Object.hasOwn(opts.components, node.tag) ? opts.components[node.tag] : undefined;
    if (!Comp) {
      const msg = `<${node.tag}> is not available`;
      if (opts.renderNotice) return opts.renderNotice("UNSUPPORTED_COMPONENT", msg, node.id);
      return (
        <span key={node.id} data-sprout-notice="" data-code="UNSUPPORTED_COMPONENT" style={NOTICE_STYLE}>
          {msg}
        </span>
      );
    }
    const props: Record<string, unknown> = { key: node.id };
    for (const [k, v] of Object.entries(node.props)) {
      const lowerK = k.toLowerCase();
      if (!NEVER_PROPS.has(lowerK) && !/^on/i.test(k) && !/^data-sprout-/i.test(k)) {
        if (lowerK === "href" && typeof v === "string" && !isSafeHttpUrl(v)) continue;
        props[k] = typeof v === "object" ? { ...v } : v;
      }
    }
    if (!readOnly && dispatch && node.events) {
      for (const [evName, handlerId] of Object.entries(node.events)) {
        props[handlerPropName(evName)] = (...args: unknown[]) => dispatch(handlerId, toSandboxArgs(args));
      }
    }
    const kids = node.children.map((c) => renderNode(c, opts));
    return kids.length > 0 ? createElement(Comp, props, ...kids) : createElement(Comp, props);
  }

  // Arbitrary safe HTML / SVG tag (defense-in-depth even for pre-stored frames)
  const tag = node.tag;
  const lowerTag = tag.toLowerCase();
  if (!SAFE_TAG_RE.test(tag) || NEVER_TAGS.has(lowerTag)) return null;
  if (opts.reducedMotion && SMIL_TAGS.has(lowerTag)) return null;

  const props: Record<string, unknown> = { key: node.id };
  for (const [k, v] of Object.entries(node.props)) {
    const lowerK = k.toLowerCase();
    if (NEVER_PROPS.has(lowerK) || /^on/i.test(k) || /^data-sprout-/i.test(k)) continue;
    props[k] = typeof v === "object" ? { ...v } : v;
  }

  const handlers: Record<string, (event: SyntheticEvent) => boolean | void> = {};
  if (!readOnly && dispatch && node.events) {
    for (const [evName, handlerId] of Object.entries(node.events)) {
      handlers[handlerPropName(evName)] = (event: SyntheticEvent) => dispatch(handlerId, [extractEventArgument(event)]);
    }
  }

  // Validate or strip link targets in readOnly / preview (linksHeld) / stored frames
  if (lowerTag === "a" || lowerTag === "area") {
    if (readOnly || opts.linksHeld) {
      for (const key of Object.keys(props)) {
        const lk = key.toLowerCase();
        if (lk === "href" || lk === "xlinkhref" || lk === "xlink:href" || lk === "target") delete props[key];
      }
    } else {
      for (const key of Object.keys(props)) {
        const lk = key.toLowerCase();
        if (lk === "href" || lk === "xlinkhref" || lk === "xlink:href") {
          const val = props[key];
          if (typeof val !== "string" || (!isSafeHttpUrl(val) && !val.startsWith("#"))) delete props[key];
        }
      }
      if (lowerTag === "a" && typeof props.href === "string") {
        props.target = "_blank";
        props.rel = "noopener noreferrer";
      }
    }
  }

  if (readOnly) {
    if (READONLY_MEDIA_TAGS.has(lowerTag)) {
      if (lowerTag === "img") {
        const alt = typeof props.alt === "string" ? props.alt : "";
        return (
          <span key={node.id} data-sprout-readonly-media="" role={alt ? "img" : undefined} aria-label={alt || undefined}>
            {alt}
          </span>
        );
      }
      for (const attr of READONLY_MEDIA_ATTRS) {
        const val = props[attr];
        if (typeof val === "string" && !(lowerTag === "use" && val.startsWith("#"))) delete props[attr];
      }
    }
    if (READONLY_INPUT_TAGS.has(lowerTag)) {
      props.disabled = true;
      props.tabIndex = -1;
    }
  }

  if (lowerTag === "form") {
    const guestSubmit = handlers.onSubmit;
    handlers.onSubmit = (event) => {
      event.preventDefault();
      return guestSubmit?.(event);
    };
  }
  if (lowerTag === "button" && props.type === undefined) props.type = "button";

  // CJK IME-safe input/textarea
  if (
    lowerTag === "textarea" ||
    (lowerTag === "input" && TEXT_INPUT_TYPES.has(typeof props.type === "string" ? props.type.toLowerCase() : ""))
  ) {
    if (readOnly) {
      const attrs: Record<string, unknown> = { ...props, disabled: true, readOnly: true, tabIndex: -1 };
      delete attrs.key;
      if (lowerTag === "textarea" && attrs.value === undefined && attrs.defaultValue === undefined) {
        attrs.defaultValue = textOf(node.children);
      }
      return createElement(lowerTag, { key: node.id, ...attrs });
    }
    const { onChange, onInput, ...restHandlers } = handlers;
    const attrs: Record<string, unknown> = { ...props, ...restHandlers };
    delete attrs.key;
    if (lowerTag === "textarea" && attrs.value === undefined && attrs.defaultValue === undefined) {
      const text = textOf(node.children);
      if (text) attrs.defaultValue = text;
    }
    return <GuardedTextInput key={node.id} tag={lowerTag} attributes={attrs} onChange={onChange} onInput={onInput} />;
  }

  Object.assign(props, handlers);
  if (VOID_ELEMENTS.has(lowerTag)) return createElement(tag, props);
  if (TEXT_ONLY.has(lowerTag)) {
    const text = textOf(node.children);
    return text ? createElement(tag, props, text) : createElement(tag, props);
  }
  const kids = node.children.map((c) => renderNode(c, opts));
  return kids.length > 0 ? createElement(tag, props, ...kids) : createElement(tag, props);
}

export function renderTree(frame: SurfaceFrame, options: RenderTreeOptions = {}): ReactNode[] {
  return frame.root.map((node) => renderNode(node, options));
}

export interface SproutTreeProps {
  /** Pre-computed sanitized JSON frame (no QuickJS required to display). */
  frame: SurfaceFrame;
  /** Host-registered React components. */
  components?: ComponentMap;
  /** Render in read-only mode (disables interactive controls and event dispatch; default true). */
  readOnly?: boolean;
  /** Optional interactive dispatcher (only used when readOnly=false). */
  dispatch?: EventDispatcher;
  /** Scope class matching the frame's scoped `<style>` selectors (if any). */
  scopeClass?: string;
  /** Optional trusted frame header label (pass `null` to omit frame chrome). */
  label?: ReactNode;
  theme?: SproutTheme | "light" | "dark";
  maxHeight?: string | number;
  reducedMotion?: boolean;
  framed?: boolean;
  className?: string;
}

/**
 * Lightweight zero-QuickJS tree renderer for static cards and historical snapshots.
 */
export function SproutTree({
  frame,
  components,
  readOnly = true,
  dispatch,
  scopeClass,
  label,
  theme,
  maxHeight,
  reducedMotion = false,
  framed = true,
  className,
}: SproutTreeProps): ReactNode {
  const ctxValue = useMemo(
    () => ({
      readOnly,
      linkProps: (href: string, target = "_blank") =>
        readOnly ? {} : { href, target, rel: "noopener noreferrer" },
    }),
    [readOnly],
  );

  const elements = renderTree(frame, { components, dispatch, readOnly, reducedMotion });
  const body = (
    <SproutSurfaceContext.Provider value={ctxValue}>
      {reducedMotion ? <style>{REDUCED_MOTION_CSS}</style> : null}
      <div className={scopeClass}>{elements}</div>
    </SproutSurfaceContext.Provider>
  );

  if (!framed) return body;
  return (
    <SproutFrame label={label} theme={theme} maxHeight={maxHeight} reducedMotion={reducedMotion} className={className}>
      {body}
    </SproutFrame>
  );
}
