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
 *
 * RESOURCES (step 5). A URL the page would FETCH never reaches the DOM by itself: that
 * request would go out with the reader's address and cookies without the host seeing
 * it. A URL attribute is a LINK only as `href` / `xlink:href` of `a` / `area`, and
 * `cite`; in every other place (img / video / audio / source / track / input `src`,
 * `srcSet`, `poster`, SVG image `href`, `background`, `data`, `manifest`) it is a resource
 * and is DENIED BY DEFAULT:
 *  - `#id` on a fragment-reference element stays (nothing is fetched);
 *  - a `data:image/` URL of at most MAX_DATA_IMAGE_CHARS characters stays (the
 *    prototype allowed inline images; nothing is fetched);
 *  - an absolute http(s) URL is handed to the host's `resolveResource(url, kind)`: what
 *    it returns (a string; never a script URL) is the URL that is emitted. No resolver,
 *    or null: RESOURCE_BLOCKED;
 *  - anything else (relative, blob:, another scheme): RESOURCE_BLOCKED.
 * An image element (img, SVG image) with a blocked URL is replaced by its text fallback
 * (`alt`); for another element the attribute is dropped. CSS never loads anything: a
 * `url()` that is not `#id` or `data:image/`, `@import` and `@font-face` are dropped
 * whatever the resolver says, and reported as RESOURCE_BLOCKED.
 */
import { checkResolvedResource, guestResourceUrl, inlineImage } from "./resources";
import type { ResourcePolicy } from "./resources";
import { cssResources, decodeCssEscapes } from "./cssText";
import { hasUnsafeCssValue, renameAnimations } from "./scopeCss";
import { MAX_DATA_IMAGE_CHARS, RESERVED_KEYS, WEB_OPEN_EVENTS } from "@genui/protocol";
import type { EventBinding, OpenPolicy, ResourceKind, StyleValue } from "@genui/protocol";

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

/** The host's decision about a URL the page would load: the URL to emit instead (its
 *  own proxy, the same URL when it allows it), or null / undefined to refuse. */
export type ResolveResource = (url: string, kind: ResourceKind) => string | null | undefined;

export interface OpenContext {
  idPrefix: string;
  /** Inline styles with an animation, to be renamed once the block's keyframes are known. */
  animated: OpenStyle[];
  resolveResource?: ResolveResource;
  resourcePolicy?: ResourcePolicy;
  /** Guest class name -> the host class(es) it stands for (ValidateOptions.publicClasses). */
  publicClasses?: Readonly<Record<string, string>>;
}

const CLASS_NAME = /^-?[A-Za-z_][\w-]*$/;
const MAX_CLASSES = 32;
/** The class a guest's class name becomes: the host's published class for it, else the
 *  name inside the surface's own namespace. Never the bare name (ruling 15(11)). */
export function scopedClass(name: string, idPrefix: string, publicClasses?: Readonly<Record<string, string>>): string {
  const published = publicClasses && Object.hasOwn(publicClasses, name) ? publicClasses[name] : undefined;
  if (typeof published === "string" && published.split(/\s+/).filter(Boolean).every((part) => CLASS_NAME.test(part))) return published.trim();
  return `${idPrefix}c-${name}`;
}
/** A `class` / `className` value of the guest, token by token; undefined when nothing is left. */
function scopedClassList(value: string, ctx: OpenContext): string | undefined {
  const names = value.split(/\s+/).filter((name) => CLASS_NAME.test(name)).slice(0, MAX_CLASSES);
  return names.length ? names.map((name) => scopedClass(name, ctx.idPrefix, ctx.publicClasses)).join(" ") : undefined;
}

const IMAGE_TAGS: readonly string[] = ["img", "image", "input", "feImage"];
const MEDIA_TAGS: readonly string[] = ["video", "audio", "source", "track"];
/** Elements that are a picture: with a blocked URL they are replaced by their text fallback. */
export const IMAGE_ELEMENTS: readonly string[] = ["img", "image"];
export const resourceKindOf = (tag: string): ResourceKind => (IMAGE_TAGS.includes(tag) ? "image" : MEDIA_TAGS.includes(tag) ? "media" : "other");
/** A URL attribute that links (the host is asked on activation) rather than loads. */
const isLink = (tag: string, name: string): boolean => name === "cite" || ((name === "href" || name === "xlinkHref" || name === "xlink:href") && (tag === "a" || tag === "area"));

/** Attributes a browser never reads as CSS: text for a person, where "image (1)" is just words. */
const PROSE_ATTRIBUTES = new Set(["alt", "title", "placeholder", "label", "value", "defaultValue", "aria-label", "aria-description", "aria-valuetext", "aria-placeholder", "aria-roledescription", "summary", "abbr"]);

/** Whether something the text would LOAD was the reason a CSS value fails (for the
 *  diagnostic's code): a url() that is not a local #id or an inline image, a function
 *  that takes a URL (image-set ...), @import / @font-face / @namespace. */
export function cssLoadsResources(text: string): boolean {
  // On the decoded text: `u\72l(https://...)` is url() to a browser (cssText.ts).
  const found = cssResources(text);
  if (found.atRule || found.resourceFunction) return true;
  return found.urls.some((target) => !target.startsWith("#") && !target.toLowerCase().startsWith("data:image/"));
}

/**
 * One URL the page would load -> the URL to emit, or undefined (blocked). See RESOURCES
 * at the top of this file. Shared by the open-mode attributes and the catalog prop kind
 * "resource".
 */
export function resolveResourceUrl(value: string, kind: ResourceKind, resolve: ResolveResource | undefined, policy?: ResourcePolicy): string | undefined {
  const text = value.trim();
  if (text === "" || text.length > MAX_ATTRIBUTE_TEXT || hasScriptUrl(text)) return undefined;
  // Inline: a bounded static PNG / JPEG / WebP for an image, nothing else (resources.ts).
  if (flat(text).startsWith("data:")) return kind === "image" ? inlineImage(text) : undefined;
  // What the resolver is asked about: an absolute http(s) URL without credentials (or a
  // relative path under the host's resourceBase). Anything else is never shown to it.
  const asked = guestResourceUrl(text, policy);
  if (!resolve || asked === undefined) return undefined;
  let answer: unknown;
  try {
    answer = resolve(asked, kind);
  } catch {
    return undefined;
  }
  // The answer is checked by use, protocol and scope: a string is not an authorisation.
  return checkResolvedResource(answer, kind, policy);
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

/** The answer for an attribute that would load something and may not. */
const BLOCKED = Symbol("blocked");

function openUrlAttribute(tag: string, name: string, value: string, ctx: OpenContext, policy: OpenPolicy): string | undefined | typeof BLOCKED {
  const text = value.trim();
  if (text.startsWith("#")) {
    return policy.fragmentRefElements.includes(tag) && ID.test(text.slice(1)) ? `#${ctx.idPrefix}${text.slice(1)}` : undefined;
  }
  if (tag === "use") return undefined; // a drawing is not loaded from elsewhere
  // A link: the host is asked when it is activated; nothing is fetched for it.
  if (isLink(tag, name)) return openUrl(text);
  if (text.length > MAX_ATTRIBUTE_TEXT) return BLOCKED;
  // Everything else is a resource: denied unless it is inline or the host's resolver returns a URL.
  const kind = resourceKindOf(tag);
  if (name === "srcSet" || name === "srcset") {
    const out: string[] = [];
    for (const candidate of text.split(",").map((c) => c.trim()).filter(Boolean)) {
      const [url, ...descriptors] = candidate.split(/\s+/);
      // Every candidate is a remote resource of its own (no inline data in a list); one
      // that is refused refuses the whole picture (ruling 11).
      const resolved = /^data:/i.test(url!) ? undefined : resolveResourceUrl(url!, kind, ctx.resolveResource, ctx.resourcePolicy);
      if (resolved === undefined || /[\s,]/.test(resolved)) return BLOCKED;
      out.push([resolved, ...descriptors].join(" "));
    }
    return out.length ? out.join(", ") : BLOCKED;
  }
  return resolveResourceUrl(text, kind, ctx.resolveResource, ctx.resourcePolicy) ?? BLOCKED;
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
    if (inlineImage(text) !== undefined) return `url("${text}")`;
    unsafe = true;
    return "none";
  });
  return unsafe || rewritten !== expected ? undefined : out;
}

function openStyle(value: unknown, ctx: OpenContext, blocked: string[]): OpenStyle | undefined {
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
    if (rewritten === undefined || hasUnsafeCssValue(rewritten.replace(/url\(#[^)]*\)/gi, ""))) {
      // A url() that would load something: CSS never does, whatever the resolver says.
      if (cssLoadsResources(raw)) blocked.push(`style.${property}`);
      continue;
    }
    out[property] = rewritten;
  }
  if ("animation" in out || "animationName" in out) ctx.animated.push(out);
  return out;
}

/** SMIL `begin` / `end`: "id.click", "id.end+1s" refer to elements of the block. */
const rewriteSmilTiming = (value: string, ctx: OpenContext) =>
  value.replace(/(^|[;\s])([A-Za-z_][\w-]*)\.(begin|end|click|mouseover|mouseout|mouseenter|mouseleave|focus|blur|repeat)/g, `$1${ctx.idPrefix}$2.$3`);

/** A SMIL element may animate anything but an attribute that holds a URL, a handler, or a host-reserved `data-sprout-*` marker. */
function smilTargetsFloor(props: Record<string, unknown>): boolean {
  const name = typeof props.attributeName === "string" ? flat(props.attributeName) : "";
  return name === "href" || name === "xlink:href" || name === "src" || name === "action" || name === "formaction" || name === "srcdoc" || name.startsWith("on") || name.startsWith("data-sprout-");
}

export interface OpenProps {
  props: Record<string, OpenPropValue>;
  /** Names of the attributes that were not passed. */
  dropped: string[];
  /** Of what was not passed: the attributes (and `style.<property>` values) that would
   *  have loaded a resource (RESOURCE_BLOCKED; they are not in `dropped`). */
  blocked: string[];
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
  const blocked: string[] = [];
  for (const name of Object.keys(raw)) {
    const value = raw[name];
    const keep = ((): OpenPropValue | undefined | typeof BLOCKED => {
      if (!ATTRIBUTE.test(name) || RESERVED_KEYS.includes(name) || policy.neverAttributes.includes(name)) return undefined;
      // A handler is never an attribute: the guest sends functions in `e`. What is left
      // under an `on*` name is a string handler.
      if (/^on/i.test(name)) return undefined;
      // Host-reserved markers (`data-sprout-*`, any case) are never passed from guest trees.
      if (/^data-sprout-/i.test(name)) return undefined;
      if (name === "style") return openStyle(value, ctx, blocked);
      if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
      if (typeof value === "boolean") return value;
      if (typeof value !== "string") return undefined;
      // A URL attribute is decided as a URL first: one that would load something is
      // BLOCKED (not merely dropped) also when it is too long or holds a script URL.
      if (policy.urlAttributes.includes(name)) return openUrlAttribute(tag, name, value, ctx, policy);
      if (value.length > MAX_ATTRIBUTE_TEXT || hasScriptUrl(value)) return undefined;
      if (name === "id") return ID.test(value) ? ctx.idPrefix + value : undefined;
      // A guest's class is never the host's global class of that name (ruling 15(11)).
      if (name === "className" || name === "class") return scopedClassList(value, ctx);
      if (policy.idListAttributes.includes(name)) {
        const ids = value.split(/\s+/).filter(Boolean);
        return ids.length && ids.every((i) => ID.test(i)) ? ids.map((i) => ctx.idPrefix + i).join(" ") : undefined;
      }
      if (smil && (name === "begin" || name === "end")) return rewriteSmilTiming(value, ctx);
      // A presentation attribute is CSS to the browser (fill, filter, mask, cursor ...):
      // a CSS escape that hides a resource function (`u\72l(...)`) is that function.
      if (decodeCssEscapes(value) !== value && cssLoadsResources(value)) return BLOCKED;
      const rewritten = rewriteUrlReferences(value, ctx);
      // A url() that would load something, or (outside the attributes that are prose for
      // a person) a function that takes a URL as a bare string: image-set("https://...").
      if (rewritten === undefined) return cssLoadsResources(value) ? BLOCKED : undefined;
      return !PROSE_ATTRIBUTES.has(name) && cssLoadsResources(value) ? BLOCKED : rewritten;
    })();
    if (keep === BLOCKED) blocked.push(name);
    else if (keep === undefined) dropped.push(name);
    else props[name] = keep;
  }
  if (tag === "a") {
    props.target = "_blank";
    props.rel = "noopener noreferrer";
  }
  return { props, dropped, blocked };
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
