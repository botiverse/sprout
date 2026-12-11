import {
  ALLOWED_INPUT_TYPES,
  ALLOWED_SVG_PROPS,
  ID_LIST_HTML_ATTRS,
  MAX_SVG_PATH_D_CHARS,
  NAME_SCOPED_HTML_TAGS,
  SVG_FRAGMENT_REF_TAGS,
  cloneBoundedJsonProp,
  hasLoneSurrogate,
  inlineImage,
  isSafeHtmlAttrKey,
  isSafeHtmlPropValue,
  isSafeHttpUrl as isProtocolSafeHttpUrl,
  isSafeLocalHashRef,
  isSafeSvgPaintValue,
  isSafeVNodePropKey,
  sanitizeClassName,
  sanitizeStyleObject,
  scopeIdList,
} from "@sprout-build/protocol";
import type { CssShapeBudget, HostComponentRules, VPropValue } from "@sprout-build/protocol";
import { COMPONENT_IMAGE_PROPS, COMPONENT_URL_PROPS } from "../constants.js";
import { checkResolvedResource, guestResourceUrl } from "../resources.js";
import { isSafeHttpUrl as isCoreSafeHttpUrl } from "../types.js";
import {
  MAX_SANITIZED_ID_CHARS,
  MAX_SVG_PAINT_LENGTH,
  MAX_VNODE_STRING_PROP_LENGTH,
  SAFE_LOCAL_URL_REF_RE,
  scopeSvgId,
} from "./types.js";
import type { AddDiag, V2SanitizeOptions } from "./types.js";

const STRING_ONLY_SVG_PROPS: ReadonlySet<string> = new Set([
  "id",
  "className",
  "href",
  "clipPath",
  "fill",
  "stroke",
  "stopColor",
  "d",
  "points",
]);

function resolveImagePropValue(v: unknown, options: V2SanitizeOptions): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  const okInline = inlineImage(trimmed);
  if (okInline) return okInline;
  if (options.resolveResource) {
    const candidate = guestResourceUrl(trimmed, options.resourcePolicy);
    if (candidate) {
      let resolved: string | null | undefined;
      try {
        resolved = options.resolveResource(candidate, "image");
      } catch {
        resolved = null;
      }
      const safe = checkResolvedResource(resolved, "image", options.resourcePolicy);
      if (safe) return safe;
    }
  }
  return null;
}

export function sanitizeSvgPropValue(
  key: string,
  val: unknown,
  scopePrefix: string,
  tag: string,
  nodeId: string,
  addDiag: AddDiag,
  shapeBudget: CssShapeBudget,
): VPropValue | undefined {
  if (key === "style") {
    const idScope = (id: string) => scopeSvgId(scopePrefix, id);
    const res = sanitizeStyleObject(val, { idScope, shapeBudget });
    if (!res || res.truncated) {
      addDiag("STYLE_DROPPED", `Dropped invalid style object on <${tag}>`, nodeId);
      return undefined;
    }
    if (res.dropped.length > 0) {
      addDiag("STYLE_DROPPED", `Dropped unsafe CSS property in "${res.dropped[0]!}" on <${tag}>`, nodeId);
    }
    return Object.keys(res.style).length > 0 ? res.style : undefined;
  }
  // ID, href, clipPath, geometry, and paint attributes MUST be strings so non-string values
  // can never bypass per-surface ID prefixing or paint URL validation.
  if (STRING_ONLY_SVG_PROPS.has(key) && typeof val !== "string") {
    addDiag("PROP_DROPPED", `Dropped non-string SVG prop "${key}" on <${tag}>`, nodeId);
    return undefined;
  }
  if (typeof val === "number") {
    return Number.isFinite(val) ? val : undefined;
  }
  if (typeof val === "boolean") return val;
  const maxLen = key === "d" || key === "points" ? MAX_SVG_PATH_D_CHARS : 8_192;
  if (typeof val !== "string" || val.length > maxLen || hasLoneSurrogate(val)) {
    addDiag("PROP_DROPPED", `Dropped unsafe or oversized SVG prop "${key}" on <${tag}>`, nodeId);
    return undefined;
  }

  if (key === "className") {
    const clean = sanitizeClassName(val);
    return clean || undefined;
  }

  if (key === "id") {
    const scoped = scopeSvgId(scopePrefix, val);
    if (!scoped) {
      addDiag("PROP_DROPPED", `Dropped invalid SVG id on <${tag}>`, nodeId);
      return undefined;
    }
    return scoped;
  }

  if (key === "href") {
    if (!SVG_FRAGMENT_REF_TAGS.has(tag) || !isSafeLocalHashRef(val.trim())) {
      addDiag("RESOURCE_BLOCKED", `Blocked unsafe SVG href on <${tag}> (local #id only)`, nodeId);
      return undefined;
    }
    const scoped = scopeSvgId(scopePrefix, val.trim().slice(1));
    if (!scoped) {
      addDiag("RESOURCE_BLOCKED", `Blocked unsafe SVG href on <${tag}>`, nodeId);
      return undefined;
    }
    return `#${scoped}`;
  }

  if (key === "clipPath") {
    const m = SAFE_LOCAL_URL_REF_RE.exec(val.trim());
    if (!m) {
      addDiag("RESOURCE_BLOCKED", `Blocked unsafe SVG ${key} on <${tag}>`, nodeId);
      return undefined;
    }
    const scoped = scopeSvgId(scopePrefix, m[1]!);
    if (!scoped || `url(#${scoped})`.length > MAX_SVG_PAINT_LENGTH) {
      addDiag("RESOURCE_BLOCKED", `Blocked unsafe SVG ${key} on <${tag}>`, nodeId);
      return undefined;
    }
    return `url(#${scoped})`;
  }

  if (key === "fill" || key === "stroke" || key === "stopColor") {
    const trimmed = val.trim();
    const localRef = SAFE_LOCAL_URL_REF_RE.exec(trimmed);
    if (localRef) {
      const scoped = scopeSvgId(scopePrefix, localRef[1]!);
      if (scoped && `url(#${scoped})`.length <= MAX_SVG_PAINT_LENGTH) {
        return `url(#${scoped})`;
      }
      addDiag("RESOURCE_BLOCKED", `Blocked unsafe SVG paint "${key}" on <${tag}>`, nodeId);
      return undefined;
    }
    if (isSafeSvgPaintValue(trimmed, true)) return trimmed;
    addDiag("RESOURCE_BLOCKED", `Blocked unsafe SVG paint "${key}" on <${tag}>`, nodeId);
    return undefined;
  }

  if (/url\s*\(/i.test(val) || /javascript\s*:/i.test(val)) {
    addDiag("RESOURCE_BLOCKED", `Blocked unsafe SVG attribute "${key}" on <${tag}>`, nodeId);
    return undefined;
  }

  return val;
}

export interface SanitizePropContext {
  readonly rawTag: string;
  readonly rawId: string;
  readonly scopePrefix: string;
  readonly options: V2SanitizeOptions;
  readonly shapeBudget: CssShapeBudget;
  readonly addDiag: AddDiag;
  readonly setCleanProp: (key: string, val: VPropValue) => void;
}

export function sanitizeSvgPropEntry(
  rawKey: string,
  v: unknown,
  ctx: SanitizePropContext,
): void {
  const k = rawKey === "class" ? "className" : rawKey;
  if (!ALLOWED_SVG_PROPS.has(k) || (ctx.rawTag === "svg" && k === "transform")) {
    ctx.addDiag("PROP_DROPPED", `Dropped disallowed SVG prop "${rawKey}" on <${ctx.rawTag}>`, ctx.rawId);
    return;
  }
  const safeSvg = sanitizeSvgPropValue(
    k,
    v,
    ctx.scopePrefix,
    ctx.rawTag,
    ctx.rawId,
    ctx.addDiag,
    ctx.shapeBudget,
  );
  if (safeSvg !== undefined) ctx.setCleanProp(k, safeSvg);
}

export interface HtmlPropOutcome {
  readonly dropNode?: boolean;
  readonly blockedImage?: boolean;
  readonly imageAlt?: string;
}

export function sanitizeHtmlPropEntry(
  rawKey: string,
  v: unknown,
  ctx: SanitizePropContext,
): HtmlPropOutcome {
  const { rawTag, rawId, scopePrefix, options, shapeBudget, addDiag, setCleanProp } = ctx;
  const k = rawKey === "class" ? "className" : rawKey === "for" ? "htmlFor" : rawKey;
  if (rawTag === "input" && k === "type") {
    if (typeof v !== "string" || !ALLOWED_INPUT_TYPES.has(v.toLowerCase())) {
      addDiag("TAG_BLOCKED", `Blocked disallowed <input type="${String(v)}">`, rawId);
      return { dropNode: true };
    }
    setCleanProp("type", v.toLowerCase());
    return {};
  }
  if (!isSafeHtmlAttrKey(k)) {
    addDiag("PROP_DROPPED", `Dropped disallowed HTML attribute "${rawKey}" on <${rawTag}>`, rawId);
    return {};
  }
  if (k === "style") {
    const idScope = (id: string) => scopeSvgId(scopePrefix, id);
    const res = sanitizeStyleObject(v, { idScope, shapeBudget });
    if (!res || res.truncated) {
      addDiag("STYLE_DROPPED", `Dropped invalid style object on <${rawTag}>`, rawId);
      return {};
    }
    if (res.dropped.length > 0) {
      addDiag("STYLE_DROPPED", `Dropped unsafe CSS property in "${res.dropped[0]!}" on <${rawTag}>`, rawId);
    }
    if (Object.keys(res.style).length > 0) setCleanProp("style", res.style);
    return {};
  }
  if (k === "className") {
    if (typeof v === "string") {
      const cleanCls = sanitizeClassName(v);
      if (cleanCls) setCleanProp("className", cleanCls);
    } else {
      addDiag("PROP_DROPPED", `Dropped non-string className on <${rawTag}>`, rawId);
    }
    return {};
  }
  if (k === "id") {
    const scoped = typeof v === "string" ? scopeSvgId(scopePrefix, v) : null;
    if (scoped) setCleanProp("id", scoped);
    else addDiag("PROP_DROPPED", `Dropped invalid or overlong id on <${rawTag}>`, rawId);
    return {};
  }
  if (k === "name") {
    if (!NAME_SCOPED_HTML_TAGS.has(rawTag)) {
      addDiag("PROP_DROPPED", `Dropped disallowed name attribute on <${rawTag}>`, rawId);
      return {};
    }
    const scoped = typeof v === "string" ? scopeSvgId(scopePrefix, v) : null;
    if (scoped) setCleanProp("name", scoped);
    else addDiag("PROP_DROPPED", `Dropped invalid or overlong name on <${rawTag}>`, rawId);
    return {};
  }
  if (ID_LIST_HTML_ATTRS.has(k)) {
    if (typeof v === "string") {
      const cleanIds = scopeIdList(v, scopePrefix, MAX_SANITIZED_ID_CHARS);
      if (cleanIds) setCleanProp(k, cleanIds);
    }
    return {};
  }
  if (k === "alt" && rawTag === "img" && isSafeHtmlPropValue("img", "alt", v)) {
    const imageAlt = (v as string).slice(0, MAX_VNODE_STRING_PROP_LENGTH);
    setCleanProp("alt", imageAlt);
    return { imageAlt };
  }
  if (k === "href" && rawTag === "a") {
    if (typeof v === "string" && isProtocolSafeHttpUrl(v) && isCoreSafeHttpUrl(v)) {
      setCleanProp("href", v);
    } else if (typeof v === "string" && isSafeLocalHashRef(v)) {
      const scoped = scopeSvgId(scopePrefix, v.slice(1));
      if (scoped) setCleanProp("href", `#${scoped}`);
      else addDiag("RESOURCE_BLOCKED", `Blocked unsafe link URL on <a href>`, rawId);
    } else {
      addDiag("RESOURCE_BLOCKED", `Blocked unsafe link URL on <a href>`, rawId);
    }
    return {};
  }
  if (k === "cite") {
    if (typeof v === "string" && isSafeHtmlPropValue(rawTag, "cite", v) && isCoreSafeHttpUrl(v)) {
      setCleanProp("cite", v);
    } else {
      addDiag("RESOURCE_BLOCKED", `Blocked unsafe or disallowed cite attribute on <${rawTag}>`, rawId);
    }
    return {};
  }
  if (k === "src" && rawTag === "img") {
    const safeImg = resolveImagePropValue(v, options);
    if (safeImg) {
      setCleanProp("src", safeImg);
      return {};
    }
    addDiag("RESOURCE_BLOCKED", `Blocked external or unsupported image on <img src>`, rawId);
    return { blockedImage: true };
  }
  if (isSafeHtmlPropValue(rawTag, k, v)) {
    setCleanProp(k, v as VPropValue);
  } else {
    addDiag("PROP_DROPPED", `Dropped invalid HTML attribute "${rawKey}" on <${rawTag}>`, rawId);
  }
  return {};
}

export function sanitizeComponentPropEntry(
  rawKey: string,
  v: unknown,
  componentRules: HostComponentRules | null,
  ctx: SanitizePropContext,
): void {
  const { rawTag, rawId, scopePrefix, options, shapeBudget, addDiag, setCleanProp } = ctx;
  const k = rawKey === "class" ? "className" : rawKey;
  if (!isSafeVNodePropKey(k)) {
    addDiag("PROP_DROPPED", `Dropped unsafe prop "${rawKey}" on <${rawTag}>`, rawId);
    return;
  }
  if (componentRules?.$forbidAuthorStyle === true && (k === "style" || k === "className")) {
    addDiag(
      k === "style" ? "STYLE_DROPPED" : "PROP_DROPPED",
      `Dropped author ${k} on <${rawTag}> (author styling forbidden)`,
      rawId,
    );
    return;
  }
  if (Array.isArray(componentRules?.$slots) && componentRules.$slots.includes(k) && (v === null || v === false)) {
    // Silently omit conditional empty slot props (`<Popover content={open ? <div/> : null} />`).
    return;
  }
  if (k === "type" && typeof v === "string" && v.toLowerCase() === "password") {
    addDiag("PROP_DROPPED", `Dropped forbidden password prop "type" on <${rawTag}>; use <HostSecretInput>`, rawId);
    return;
  }
  if (k === "style") {
    const idScope = (id: string) => scopeSvgId(scopePrefix, id);
    const res = sanitizeStyleObject(v, { idScope, shapeBudget });
    if (!res || res.truncated) {
      addDiag("STYLE_DROPPED", `Dropped invalid style object on <${rawTag}>`, rawId);
      return;
    }
    if (res.dropped.length > 0) {
      addDiag("STYLE_DROPPED", `Dropped unsafe CSS property in "${res.dropped[0]!}" on <${rawTag}>`, rawId);
    }
    if (Object.keys(res.style).length > 0) setCleanProp("style", res.style);
    return;
  }
  if (k === "className") {
    if (typeof v === "string") {
      const cleanCls = sanitizeClassName(v);
      if (cleanCls) setCleanProp("className", cleanCls);
    } else {
      addDiag("PROP_DROPPED", `Dropped non-string className on <${rawTag}>`, rawId);
    }
    return;
  }
  if (COMPONENT_URL_PROPS.has(k)) {
    if (typeof v === "string" && isProtocolSafeHttpUrl(v) && isCoreSafeHttpUrl(v)) {
      setCleanProp(k, v);
    } else {
      addDiag("RESOURCE_BLOCKED", `Blocked unsafe URL prop "${rawKey}" on <${rawTag}>`, rawId);
    }
    return;
  }
  if (COMPONENT_IMAGE_PROPS.has(k)) {
    const safeImg = resolveImagePropValue(v, options);
    if (safeImg) {
      setCleanProp(k, safeImg);
    } else {
      addDiag("RESOURCE_BLOCKED", `Blocked external or unsupported image prop "${rawKey}" on <${rawTag}>`, rawId);
    }
    return;
  }
  if (v === null) return;
  const cloned = cloneBoundedJsonProp(v);
  if (cloned !== undefined) {
    setCleanProp(k, cloned);
  } else {
    addDiag("PROP_DROPPED", `Dropped invalid prop "${rawKey}" on <${rawTag}>`, rawId);
  }
}
