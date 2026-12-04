/**
 * Unified security sanitizer for arbitrary safe HTML, CSS, SVG, and host components.
 *
 * No artificial 27-property CSS subset: any safe HTML/SVG tag and any safe CSS layout,
 * typography, gradient, shadow, transform, transition, media/container query, or scoped
 * <style> rule is allowed.
 *
 * Hard security floor:
 * - Blocks script/iframe/object/embed/link/meta/base/portal elements.
 * - Blocks dangerouslySetInnerHTML, innerHTML, srcDoc, on*, data-sprout-*, formAction, etc.
 * - Blocks javascript:/vbscript:/data:text/html schemes everywhere.
 * - Blocks external resource fetches (img/media/CSS url) by default unless bounded inline
 *   PNG/JPEG/WebP or approved by host `resolveResource` + `ResourcePolicy`.
 * - Scopes `<style>` selectors, class names, element IDs, and `@keyframes` per surface.
 * - Enforces node count and tree depth bounds.
 */
import { checkResolvedResource, guestResourceUrl, inlineImage } from "./resources";
import type { ResourcePolicy } from "./resources";
import { hasUnsafeCssValue, renameAnimations, scopeCss } from "./scopeCss";
import {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_NODES,
  MAX_ATTRIBUTE_TEXT,
  VOID_ELEMENTS,
  isSafeHttpUrl,
} from "./types";
import type {
  Diagnostic,
  PropValue,
  ResolveResource,
  ResourceKind,
  StyleObject,
  SurfaceFrame,
  VElement,
  VNode,
} from "./types";

export const NEVER_ELEMENTS: ReadonlySet<string> = new Set([
  "script", "iframe", "frame", "frameset", "object", "embed", "link", "meta", "base", "portal",
]);

export const NEVER_ATTRIBUTES: ReadonlySet<string> = new Set([
  "dangerouslysetinnerhtml", "srcdoc", "ref", "key", "innerhtml", "outerhtml",
  "autofocus", "is", "nonce", "formaction", "action", "ping", "download",
]);

const URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  "href", "src", "xlinkhref", "xlink:href", "poster", "srcset", "background", "cite", "data", "manifest",
]);

const FRAGMENT_REF_ELEMENTS: ReadonlySet<string> = new Set([
  "use", "mpath", "textpath", "lineargradient", "radialgradient", "pattern", "filter",
  "animate", "animatetransform", "animatemotion", "set",
]);

const SMIL_ELEMENTS: ReadonlySet<string> = new Set([
  "animate", "animatetransform", "animatemotion", "animatecolor", "set",
]);

const ID_LIST_ATTRIBUTES: ReadonlySet<string> = new Set([
  "htmlfor", "for", "aria-labelledby", "aria-describedby", "aria-controls",
  "aria-owns", "aria-activedescendant", "list", "form", "headers",
]);

const LINK_TAGS: ReadonlySet<string> = new Set(["a", "area"]);
const IMAGE_TAGS: ReadonlySet<string> = new Set(["img", "image", "feimage"]);
const MEDIA_TAGS: ReadonlySet<string> = new Set(["video", "audio", "source", "track"]);

const TAG_RE = /^[a-z][A-Za-z0-9]*$/;
const ATTR_RE = /^[A-Za-z][A-Za-z0-9:_-]{0,60}$/;
const STYLE_PROP_RE = /^(?:--)?[A-Za-z][A-Za-z0-9-]{0,60}$/;
const CLASS_NAME_RE = /^-?[A-Za-z_][\w-]*$/;
const ID_RE = /^[A-Za-z_][\w-]{0,80}$/;
const HASH_URL_RE = /^url\(\s*['"]?#([A-Za-z_][\w-]{0,80})['"]?\s*\)$/i;
const DANGEROUS_SCHEME_RE = /(?:javascript|vbscript)\s*:|data\s*:\s*text\/html/i;

export interface SanitizeOptions {
  /** Allowed PascalCase host component names. Omit to allow HTML/SVG only. */
  components?: readonly string[] | ReadonlySet<string>;
  /** Unique per-surface prefix (e.g. "sp1_"). */
  scopeId: string;
  /** Optional host class allowlist mapping guest className -> host className(s). */
  publicClasses?: Readonly<Record<string, string>>;
  /** Optional host resolver for remote http(s) images/media. */
  resolveResource?: ResolveResource;
  resourcePolicy?: ResourcePolicy;
  maxNodes?: number;
  maxDepth?: number;
}

export function scopeClassName(name: string, scopeId: string, publicClasses?: Readonly<Record<string, string>>): string {
  const published = publicClasses && Object.hasOwn(publicClasses, name) ? publicClasses[name] : undefined;
  if (typeof published === "string") {
    const valid = published.split(/\s+/).filter(Boolean);
    if (valid.length > 0 && valid.every((part) => CLASS_NAME_RE.test(part))) return valid.join(" ");
  }
  return `${scopeId}c-${name}`;
}

function isDangerousString(value: string): boolean {
  const compact = value.replace(/[\s\p{C}]/gu, "");
  return DANGEROUS_SCHEME_RE.test(compact);
}

function noticeNode(id: string, code: string, message: string): VElement {
  return { id, kind: "notice", tag: "$notice", props: { code }, children: [message] };
}

function resourceKindOf(lowerTag: string): ResourceKind {
  if (IMAGE_TAGS.has(lowerTag)) return "image";
  if (MEDIA_TAGS.has(lowerTag)) return "media";
  return "embed";
}

function sanitizeStyleObject(
  raw: Record<string, unknown>,
  scopeId: string,
  animatedStyles: StyleObject[],
  addDiag: (code: Diagnostic["code"], msg: string) => void,
): StyleObject {
  const out: StyleObject = {};
  let hasAnim = false;
  for (const [key, value] of Object.entries(raw)) {
    if (!STYLE_PROP_RE.test(key)) continue;
    if (typeof value === "number") {
      if (Number.isFinite(value)) out[key] = value;
      continue;
    }
    if (typeof value !== "string" || value.length > MAX_ATTRIBUTE_TEXT) continue;
    if (isDangerousString(value)) {
      addDiag("STYLE_DROPPED", `Blocked unsafe CSS value in "${key}"`);
      continue;
    }
    // Rewrite local SVG/filter fragment url(#id) to scoped prefix.
    const localHash = HASH_URL_RE.exec(value.trim());
    if (localHash) {
      out[key] = `url(#${scopeId}${localHash[1]})`;
      continue;
    }
    if (hasUnsafeCssValue(value)) {
      addDiag("STYLE_DROPPED", `Blocked unsafe or remote CSS value in "${key}"`);
      continue;
    }
    out[key] = value;
    if (/^(?:webkit)?animation(?:Name)?$/i.test(key)) hasAnim = true;
  }
  if (hasAnim) animatedStyles.push(out);
  return out;
}

export function sanitizeFrame(
  raw: { revision: number; root: VNode[]; diagnostics?: { code: string; message: string; nodeId?: string }[] },
  options: SanitizeOptions,
): SurfaceFrame {
  const allowedComponents = options.components instanceof Set ? options.components : new Set(options.components ?? []);
  const scopeId = options.scopeId;
  const scopeClass = `${scopeId}root`;
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;

  const diagnostics: Diagnostic[] = [];
  const addDiag = (code: Diagnostic["code"], message: string, nodeId?: string) => {
    if (diagnostics.length < 32) diagnostics.push(nodeId ? { code, message, nodeId } : { code, message });
  };
  if (Array.isArray(raw.diagnostics)) {
    for (const d of raw.diagnostics) {
      if (!d || typeof d !== "object") continue;
      if (typeof d.code !== "string" || typeof d.message !== "string") continue;
      const code =
        d.code === "PROP_DROPPED" || d.code === "DUPLICATE_KEY" || d.code === "TREE_LIMIT"
          ? d.code
          : "PROP_DROPPED";
      addDiag(
        code,
        d.message.slice(0, 300),
        typeof d.nodeId === "string" ? d.nodeId.slice(0, 128) : undefined,
      );
    }
  }

  let nodes = 0;
  let maxSeenDepth = 0;
  const keyframes: string[] = [];
  const animatedStyles: StyleObject[] = [];
  const classOf = (name: string) => scopeClassName(name, scopeId, options.publicClasses);

  const checkResourceUrl = (rawUrl: string, lowerTag: string, attr: string, nodeId: string): string | undefined => {
    const trimmed = rawUrl.trim();
    if (isDangerousString(trimmed)) {
      addDiag("RESOURCE_BLOCKED", `Blocked dangerous URL on <${lowerTag} ${attr}>`, nodeId);
      return undefined;
    }
    // Local #id reference on SVG fragment-referencing elements (<use>, <linearGradient>, etc.).
    if (trimmed.startsWith("#") && FRAGMENT_REF_ELEMENTS.has(lowerTag)) {
      const targetId = trimmed.slice(1);
      return ID_RE.test(targetId) ? `#${scopeId}${targetId}` : undefined;
    }
    if (lowerTag === "use") {
      addDiag("RESOURCE_BLOCKED", "SVG <use> only permits local #id references", nodeId);
      return undefined;
    }
    // Bounded inline static PNG / JPEG / WebP images need no resolver.
    const kind = resourceKindOf(lowerTag);
    if (kind === "image" && trimmed.toLowerCase().startsWith("data:")) {
      const ok = inlineImage(trimmed);
      if (!ok) addDiag("RESOURCE_BLOCKED", `Blocked inline image on <${lowerTag}>`, nodeId);
      return ok;
    }
    // Remote resource requires explicit host resolver + policy validation.
    if (options.resolveResource) {
      const candidate = guestResourceUrl(trimmed, options.resourcePolicy);
      if (candidate) {
        const resolved = options.resolveResource(candidate, kind);
        const safe = checkResolvedResource(resolved, kind, options.resourcePolicy);
        if (safe) return safe;
      }
    }
    addDiag("RESOURCE_BLOCKED", `Blocked external resource on <${lowerTag} ${attr}>`, nodeId);
    return undefined;
  };

  const walk = (node: VNode, depth: number): VNode | null => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return null;
    if (depth > maxDepth) {
      addDiag("TREE_LIMIT", `Tree depth exceeded limit (${maxDepth})`, node.id);
      return noticeNode(node.id, "TREE_LIMIT", "Tree depth limit reached");
    }
    if (++nodes > maxNodes) {
      if (nodes === maxNodes + 1) addDiag("TREE_LIMIT", `Tree node count exceeded limit (${maxNodes})`, node.id);
      return null;
    }
    if (depth > maxSeenDepth) maxSeenDepth = depth;

    const tag = node.tag;

    // 1. Host-registered React component
    if (node.kind === "component") {
      if (!allowedComponents.has(tag)) {
        addDiag("UNSUPPORTED_COMPONENT", `<${tag}> is not registered in host components`, node.id);
        return noticeNode(node.id, "UNSUPPORTED_COMPONENT", `<${tag}> is not available`);
      }
      const props: Record<string, PropValue> = {};
      for (const [key, val] of Object.entries(node.props ?? {})) {
        const lowerKey = key.toLowerCase();
        if (NEVER_ATTRIBUTES.has(lowerKey) || /^on/i.test(key) || /^data-sprout-/i.test(key) || !ATTR_RE.test(key)) continue;
        if (lowerKey === "style" && val && typeof val === "object") {
          const style = sanitizeStyleObject(val as Record<string, unknown>, scopeId, animatedStyles, (c, m) => addDiag(c, m, node.id));
          if (Object.keys(style).length > 0) props.style = style;
        } else if (typeof val === "string") {
          if (val.length > MAX_ATTRIBUTE_TEXT || isDangerousString(val)) {
            addDiag("PROP_DROPPED", `Dropped unsafe prop "${key}" on <${tag}>`, node.id);
            continue;
          }
          if (lowerKey === "href" && !isSafeHttpUrl(val)) {
            addDiag("RESOURCE_BLOCKED", `Blocked non-http(s) href on <${tag}>`, node.id);
            continue;
          }
          props[key] = val;
        } else if (typeof val === "number") {
          if (Number.isFinite(val)) props[key] = val;
        } else if (typeof val === "boolean") {
          props[key] = val;
        }
      }
      const children: VNode[] = [];
      for (const child of node.children ?? []) {
        const clean = walk(child, depth + 1);
        if (clean !== null) children.push(clean);
      }
      const out: VElement = { id: node.id, kind: "component", tag, props, children };
      if (node.events && Object.keys(node.events).length > 0) out.events = node.events;
      return out;
    }

    // 2. Arbitrary safe HTML / SVG element (case-insensitive security checks; SVG camelCase preserved)
    const lowerTag = tag.toLowerCase();
    if (!TAG_RE.test(tag) || NEVER_ELEMENTS.has(lowerTag)) {
      addDiag("TAG_BLOCKED", `Blocked disallowed tag <${tag}>`, node.id);
      return null;
    }

    // Special case: <style> (any casing) always scoped into @layer sprout-guest
    if (lowerTag === "style") {
      const rawCss = (node.children ?? []).filter((c): c is string => typeof c === "string").join("");
      const scoped = scopeCss(rawCss, scopeClass, scopeId, classOf);
      for (const kf of scoped.keyframes) keyframes.push(kf);
      if (!scoped.css.trim()) return null;
      return { id: node.id, kind: "html", tag: "style", props: {}, children: [`@layer sprout-guest {\n${scoped.css}\n}`] };
    }

    // Special case: SVG SMIL animation must not animate URL or event attributes
    if (SMIL_ELEMENTS.has(lowerTag)) {
      let attrName = "";
      for (const [k, v] of Object.entries(node.props ?? {})) {
        if (k.toLowerCase() === "attributename" && typeof v === "string") attrName = v;
      }
      if (URL_ATTRIBUTES.has(attrName.toLowerCase()) || /^on/i.test(attrName)) {
        addDiag("TAG_BLOCKED", `Blocked SMIL animation targeting "${attrName}"`, node.id);
        return null;
      }
    }

    const props: Record<string, PropValue> = {};
    let blockedImage = false;
    let imageAlt = "";

    for (const [key, val] of Object.entries(node.props ?? {})) {
      const lowerKey = key.toLowerCase();
      if (NEVER_ATTRIBUTES.has(lowerKey) || /^on/i.test(key) || /^data-sprout-/i.test(key) || !ATTR_RE.test(key)) continue;

      if (lowerKey === "style" && val && typeof val === "object") {
        const style = sanitizeStyleObject(val as Record<string, unknown>, scopeId, animatedStyles, (c, m) => addDiag(c, m, node.id));
        if (Object.keys(style).length > 0) props.style = style;
        continue;
      }

      if (typeof val === "number") {
        if (Number.isFinite(val)) props[key] = val;
        continue;
      }
      if (typeof val === "boolean") {
        props[key] = val;
        continue;
      }
      if (typeof val !== "string" || val.length > MAX_ATTRIBUTE_TEXT) continue;
      if (isDangerousString(val)) {
        addDiag("PROP_DROPPED", `Blocked unsafe attribute "${key}" on <${tag}>`, node.id);
        continue;
      }

      if (lowerKey === "alt" && IMAGE_TAGS.has(lowerTag)) imageAlt = val;

      // Scope class names so guest CSS cannot clash with host CSS
      if (lowerKey === "classname" || lowerKey === "class") {
        const classes = val
          .split(/\s+/)
          .filter((c) => CLASS_NAME_RE.test(c))
          .slice(0, 32)
          .map(classOf);
        if (classes.length > 0) props.className = classes.join(" ");
        continue;
      }

      // Prefix element IDs & ID-list references
      if (lowerKey === "id") {
        if (ID_RE.test(val)) props.id = `${scopeId}${val}`;
        continue;
      }
      if (ID_LIST_ATTRIBUTES.has(lowerKey)) {
        const ids = val.split(/\s+/).filter((id) => ID_RE.test(id)).map((id) => `${scopeId}${id}`);
        if (ids.length > 0) props[lowerKey === "for" || lowerKey === "htmlfor" ? "htmlFor" : lowerKey] = ids.join(" ");
        continue;
      }

      // Rewrite SVG url(#id) references (fill, stroke, clipPath, mask, filter, marker*)
      const localHash = HASH_URL_RE.exec(val.trim());
      if (localHash) {
        props[key] = `url(#${scopeId}${localHash[1]})`;
        continue;
      }

      // URL attributes: links vs fetched resources
      if (URL_ATTRIBUTES.has(lowerKey)) {
        const isLinkAttr = (lowerKey === "href" || lowerKey === "xlinkhref" || lowerKey === "xlink:href") && LINK_TAGS.has(lowerTag);
        if (isLinkAttr || lowerKey === "cite") {
          const outKey = lowerKey === "href" ? "href" : lowerKey === "cite" ? "cite" : key;
          if (isSafeHttpUrl(val)) props[outKey] = val;
          else if (val.startsWith("#") && ID_RE.test(val.slice(1))) props[outKey] = `#${scopeId}${val.slice(1)}`;
          else addDiag("RESOURCE_BLOCKED", `Blocked unsafe link URL on <${tag} ${key}>`, node.id);
        } else {
          const safe = checkResourceUrl(val, lowerTag, key, node.id);
          if (safe) props[lowerKey === "src" ? "src" : key] = safe;
          else if (IMAGE_TAGS.has(lowerTag)) blockedImage = true;
        }
        continue;
      }

      props[key] = val;
    }

    // Blocked <img> falls back to accessible alt text instead of broken image
    if (blockedImage && lowerTag === "img") {
      return {
        id: node.id,
        kind: "html",
        tag: "span",
        props: { role: "img", ...(imageAlt ? { "aria-label": imageAlt } : {}) },
        children: imageAlt ? [imageAlt] : [],
      };
    }

    const children: VNode[] = [];
    if (!VOID_ELEMENTS.has(lowerTag)) {
      for (const child of node.children ?? []) {
        const clean = walk(child, depth + 1);
        if (clean !== null) children.push(clean);
      }
    }

    const out: VElement = { id: node.id, kind: "html", tag, props, children };
    if (node.events && Object.keys(node.events).length > 0) out.events = node.events;
    return out;
  };

  const root: VNode[] = [];
  const rawRoot = Array.isArray(raw.root) ? raw.root : [];
  for (const item of rawRoot) {
    const clean = walk(item, 1);
    if (clean !== null) root.push(clean);
  }

  // Rewrite inline animation/animationName references to prefixed @keyframes names
  if (keyframes.length > 0 && animatedStyles.length > 0) {
    for (const style of animatedStyles) {
      for (const key of Object.keys(style)) {
        if (/^(?:webkit)?animation(?:Name)?$/i.test(key) && typeof style[key] === "string") {
          style[key] = renameAnimations(style[key], keyframes, scopeId);
        }
      }
    }
  }

  return {
    revision:
      typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0
        ? raw.revision
        : 0,
    root,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    stats: { nodes, maxDepth: maxSeenDepth },
  };
}
