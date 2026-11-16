/**
 * Open mode (a catalog with an `open` policy): any HTML or SVG element an agent writes in
 * lower case is drawn as that element, with its attributes, `style` and `className`.
 * Ported from the prototype's openMode.ts: the lists are now the policy's (WEB_OPEN_POLICY
 * holds the prototype's), every function takes the policy, and handlers are not
 * attributes any more (they arrive in the node's `e`, see openEvents). What stays is not a design rule but the one
 * floor: the tree is drawn in the reader's own signed-in page, so nothing in it may
 * run script outside the sandbox or load a document.
 *
 * The floor, exactly:
 *  - never drawn: neverElements; a tag that is not plain letters and digits (custom
 *    elements); a SMIL element that animates a URL or event attribute;
 *  - never passed: neverAttributes; any `on*` attribute (a string handler); an event
 *    whose name is not a plain event name or whose binding is not one; any attribute name that is not a plain name; any value that is not a string,
 *    number or boolean (except `style`, an object of such values); any string that
 *    contains `javascript:`, `vbscript:` or `data:text/html`;
 *  - URL attributes (urlAttributes) take `https:`, `http:` or `data:image/` only;
 *    `#id` only on the SVG elements that reference by fragment (fragmentRefElements),
 *    and `use` takes nothing else; `blob:`, relative and every other scheme are dropped;
 *  - a style value with a `url(` that is not `data:image/` (or `#id`), or `expression(`,
 *    is dropped; <style> text is scoped to the block (scopeCss.ts).
 * Ids are prefixed per block, and every reference to one is rewritten the same way.
 */
import { hasUnsafeCssValue, renameAnimations } from "./scopeCss";
import { RESERVED_KEYS, WEB_OPEN_EVENTS } from "@genui/protocol";
import type { EventBinding, OpenPolicy, StyleValue } from "@genui/protocol";

export const NEVER_ELEMENTS: readonly string[] = ["script", "iframe", "frame", "frameset", "object", "embed", "link", "meta", "base", "portal"];
export const NEVER_ATTRIBUTES: readonly string[] = ["dangerouslySetInnerHTML", "srcDoc", "srcdoc", "ref", "key", "innerHTML", "outerHTML", "autoFocus", "autofocus", "is", "nonce", "formAction", "formaction", "action", "ping", "download"];
export const URL_ATTRIBUTES: readonly string[] = ["href", "src", "xlinkHref", "xlink:href", "poster", "srcSet", "srcset", "background", "cite", "data", "manifest"];
export const FRAGMENT_REF_ELEMENTS: readonly string[] = ["use", "mpath", "textPath", "linearGradient", "radialGradient", "pattern", "filter", "animate", "animateTransform", "animateMotion", "set"];
export const SMIL_ELEMENTS: readonly string[] = ["animate", "animateTransform", "animateMotion", "set"];
/** Attributes whose value is one or more ids of the same block. */
export const ID_LIST_ATTRIBUTES: readonly string[] = ["htmlFor", "for", "aria-labelledby", "aria-describedby", "aria-controls", "aria-owns", "aria-activedescendant", "list", "form", "headers"];
/** Elements React refuses children on. */
export const VOID_ELEMENTS: readonly string[] = ["area", "br", "col", "hr", "img", "input", "source", "track", "wbr", "param", "keygen"];

/** The prototype's floor, as a policy. */
export const WEB_OPEN_POLICY: OpenPolicy = {
  neverElements: NEVER_ELEMENTS,
  neverAttributes: NEVER_ATTRIBUTES,
  urlAttributes: URL_ATTRIBUTES,
  fragmentRefElements: FRAGMENT_REF_ELEMENTS,
  smilElements: SMIL_ELEMENTS,
  idListAttributes: ID_LIST_ATTRIBUTES,
  events: WEB_OPEN_EVENTS,
};

export const MAX_ATTRIBUTE_TEXT = 8000;
const TAG = /^[a-z][A-Za-z0-9]*$/;
const ATTRIBUTE = /^[A-Za-z][A-Za-z0-9:_-]{0,60}$/;
const ID = /^[A-Za-z_][\w-]{0,80}$/;

export type OpenStyle = StyleValue;
export type OpenPropValue = string | number | boolean | OpenStyle;

export interface OpenContext {
  idPrefix: string;
  /** Inline styles with an animation, to be renamed once the block's keyframes are known. */
  animated: OpenStyle[];
}

/** Whether a lower-case tag may be drawn in open mode. */
export function isOpenElement(tag: string, policy: OpenPolicy): boolean {
  return TAG.test(tag) && tag.length <= 40 && !policy.neverElements.includes(tag.toLowerCase());
}

// Whitespace, control and invisible format characters do not stop a browser from reading a scheme.
const flat = (text: string) => text.replace(/[\s\p{C}]/gu, "").toLowerCase();

export function hasScriptUrl(text: string): boolean {
  const compact = flat(text);
  return compact.includes("javascript:") || compact.includes("vbscript:") || compact.includes("data:text/html");
}

/** A URL an element may load or link to: http(s) or an inline image. Returned as given. */
export function openUrl(value: string): string | undefined {
  const text = value.trim();
  if (text.length > MAX_ATTRIBUTE_TEXT || hasScriptUrl(text)) return undefined;
  const compact = flat(text);
  if (compact.startsWith("data:image/")) return text;
  if (!compact.startsWith("https://") && !compact.startsWith("http://")) return undefined;
  try {
    const parsed = new URL(text);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? text : undefined;
  } catch {
    return undefined;
  }
}

function openUrlAttribute(tag: string, name: string, value: string, ctx: OpenContext, policy: OpenPolicy): string | undefined {
  const text = value.trim();
  if (text.startsWith("#")) {
    return policy.fragmentRefElements.includes(tag) && ID.test(text.slice(1)) ? `#${ctx.idPrefix}${text.slice(1)}` : undefined;
  }
  if (tag === "use") return undefined; // a drawing is not loaded from elsewhere
  if (name === "srcSet" || name === "srcset") {
    const candidates = text.split(",").map((c) => c.trim()).filter(Boolean);
    return candidates.length && candidates.every((c) => /^https?:\/\//i.test(c) && openUrl(c.split(/\s+/)[0]!)) ? text : undefined;
  }
  return openUrl(text);
}

/** `url(#id)` references (fill, clip-path, mask, filter, marker) get the block's prefix;
 *  an inline image stays; with any other url() the whole value fails. */
function rewriteUrlReferences(value: string, ctx: OpenContext): string | undefined {
  const expected = (value.match(/url\(/gi) ?? []).length;
  if (expected === 0) return value;
  let rewritten = 0;
  let unsafe = false;
  const out = value.replace(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi, (_all, _quote: string, target: string) => {
    rewritten++;
    const text = target.trim();
    if (text.startsWith("#") && ID.test(text.slice(1))) return `url(#${ctx.idPrefix}${text.slice(1)})`;
    if (flat(text).startsWith("data:image/")) return `url("${text}")`;
    unsafe = true;
    return "none";
  });
  return unsafe || rewritten !== expected ? undefined : out;
}

function openStyle(value: unknown, ctx: OpenContext): OpenStyle | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: OpenStyle = {};
  let count = 0;
  for (const [property, raw] of Object.entries(value as Record<string, unknown>)) {
    if (++count > 200 || RESERVED_KEYS.includes(property) || !/^(?:--)?[A-Za-z][A-Za-z0-9-]{0,60}$/.test(property)) continue;
    if (typeof raw === "number" && Number.isFinite(raw)) {
      out[property] = raw;
      continue;
    }
    if (typeof raw !== "string" || raw.length > 2000 || hasScriptUrl(raw)) continue;
    const rewritten = rewriteUrlReferences(raw, ctx);
    if (rewritten === undefined || hasUnsafeCssValue(rewritten.replace(/url\(#[^)]*\)/gi, ""))) continue;
    out[property] = rewritten;
  }
  if ("animation" in out || "animationName" in out) ctx.animated.push(out);
  return out;
}

/** SMIL `begin` / `end`: "id.click", "id.end+1s" refer to elements of the block. */
const rewriteSmilTiming = (value: string, ctx: OpenContext) =>
  value.replace(/(^|[;\s])([A-Za-z_][\w-]*)\.(begin|end|click|mouseover|mouseout|mouseenter|mouseleave|focus|blur|repeat)/g, `$1${ctx.idPrefix}$2.$3`);

/** A SMIL element may animate anything but an attribute that holds a URL or a handler. */
function smilTargetsFloor(props: Record<string, unknown>): boolean {
  const name = typeof props.attributeName === "string" ? flat(props.attributeName) : "";
  return name === "href" || name === "xlink:href" || name === "src" || name === "action" || name === "formaction" || name === "srcdoc" || name.startsWith("on");
}

export interface OpenProps {
  props: Record<string, OpenPropValue>;
  /** Names of the attributes that were not passed. */
  dropped: string[];
}

/** A well-formed event binding, as a new object; undefined otherwise. */
export function checkBinding(value: unknown): EventBinding | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { h, e } = value as { h?: unknown; e?: unknown };
  // h: an opaque signed 32-bit id. e: a runtime epoch, an exact integer in 0..MAX_SAFE_INTEGER.
  return typeof h === "number" && Number.isInteger(h) && h >= -2147483648 && h <= 2147483647 && typeof e === "number" && Number.isSafeInteger(e) && e >= 0 ? { h, e } : undefined;
}

/** Whether an open-mode element may have an event of this name: it is on the policy's
 *  allow-list (WEB_OPEN_EVENTS when the policy has none). A name that only looks like an
 *  event is not one. */
export function isOpenEvent(name: string, policy?: OpenPolicy): boolean {
  return (policy?.events ?? WEB_OPEN_EVENTS).includes(name);
}

/** The attributes of one open-mode element, or null when the element itself is refused. */
export function openProps(tag: string, raw: Record<string, unknown>, ctx: OpenContext, policy: OpenPolicy): OpenProps | null {
  const smil = policy.smilElements.includes(tag);
  if (smil && smilTargetsFloor(raw)) return null;
  const props: Record<string, OpenPropValue> = {};
  const dropped: string[] = [];
  for (const name of Object.keys(raw)) {
    const value = raw[name];
    const keep = ((): OpenPropValue | undefined => {
      if (!ATTRIBUTE.test(name) || RESERVED_KEYS.includes(name) || policy.neverAttributes.includes(name)) return undefined;
      // A handler is never an attribute: the guest sends functions in `e`. What is left
      // under an `on*` name is a string handler.
      if (/^on/i.test(name)) return undefined;
      if (name === "style") return openStyle(value, ctx);
      if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
      if (typeof value === "boolean") return value;
      if (typeof value !== "string" || value.length > MAX_ATTRIBUTE_TEXT || hasScriptUrl(value)) return undefined;
      if (policy.urlAttributes.includes(name)) return openUrlAttribute(tag, name, value, ctx, policy);
      if (name === "id") return ID.test(value) ? ctx.idPrefix + value : undefined;
      if (policy.idListAttributes.includes(name)) {
        const ids = value.split(/\s+/).filter(Boolean);
        return ids.length && ids.every((i) => ID.test(i)) ? ids.map((i) => ctx.idPrefix + i).join(" ") : undefined;
      }
      if (smil && (name === "begin" || name === "end")) return rewriteSmilTiming(value, ctx);
      return rewriteUrlReferences(value, ctx);
    })();
    if (keep === undefined) dropped.push(name);
    else props[name] = keep;
  }
  if (tag === "a") {
    props.target = "_blank";
    props.rel = "noopener noreferrer";
  }
  return { props, dropped };
}

/** Once the block's <style> elements are scoped: the same names in inline styles. */
export function renameInlineAnimations(styles: OpenStyle[], names: readonly string[], prefix: string): void {
  for (const style of styles) {
    for (const property of ["animation", "animationName"]) {
      const value = style[property];
      if (typeof value === "string") style[property] = renameAnimations(value, names, prefix);
    }
  }
}
