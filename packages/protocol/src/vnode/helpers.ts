import {
  FORBIDDEN_IDENTIFIER_NAMES,
  MAX_JSON_PROP_DEPTH,
  MAX_JSON_PROP_NODES,
  MAX_VNODE_DEPTH,
} from "../constants.js";
import {
  MAX_STYLE_TEXT,
  extractStyleKeyframes,
  inlineImage,
  sanitizeStyleObject,
  scopeCss,
} from "../css.js";
import type { CssShapeBudget } from "../css.js";
import type { VJsonValue, VNode, VNodeComponentPolicy } from "../types.js";
import { hasLoneSurrogate, isPlainObject, setOwnProp } from "../value.js";
import {
  ALLOWED_HTML_ATTRS,
  ALLOWED_INPUT_TYPES,
  BUTTON_TYPES,
  CITE_TAGS,
  DANGEROUS_ATTR_SCHEME_RE,
  DIR_VALUES,
  FORBIDDEN_JSON_DATA_KEYS,
  FORBIDDEN_VNODE_PROPS,
  ID_LIST_HTML_ATTRS,
  MAX_FRAME_PROP_CHARS,
  MAX_SCOPED_ELEMENT_ID_CHARS,
  MAX_SVG_PATH_D_CHARS,
  MAX_SVG_PAINT_LENGTH,
  MAX_VNODE_ARRAY_PROP_LENGTH,
  MAX_VNODE_KEYS_PER_MAP,
  MAX_VNODE_STRING_PROP_LENGTH,
  NAME_SCOPED_HTML_TAGS,
  NUMERIC_HTML_ATTRS,
  OL_TYPES,
  SAFE_ARIA_ATTR_RE,
  SAFE_CLASS_TOKEN_RE,
  SAFE_COLOR_FUNC_BODY_RE,
  SAFE_ELEMENT_ID_RE,
  SAFE_HEX_COLOR_RE,
  SAFE_LOCAL_HASH_RE,
  SAFE_LOCAL_URL_REF_RE,
  SAFE_NAMED_COLOR_RE,
  SAFE_PROP_KEY_RE,
  SAFE_TOKEN_NAME_RE,
  STRING_ONLY_SVG_PROPS,
  SVG_FRAGMENT_REF_TAGS,
  TH_SCOPES,
} from "./allowlists.js";

export function readPlainArrayItem(
  arr: readonly unknown[],
  idx: number,
): { ok: true; value: unknown } | { ok: false } {
  if (!Object.prototype.hasOwnProperty.call(arr, idx)) return { ok: false };
  const desc = Object.getOwnPropertyDescriptor(arr, idx);
  if (!desc || "get" in desc || "set" in desc) return { ok: false };
  return { ok: true, value: desc.value };
}

export function cloneBoundedJsonValue(
  raw: unknown,
  budget: { nodes: number; chars: number },
  depth: number,
): VJsonValue | undefined {
  if (depth > MAX_JSON_PROP_DEPTH || ++budget.nodes > MAX_JSON_PROP_NODES) return undefined;
  if (raw === null || typeof raw === "boolean") return raw;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === "string") {
    if (raw.length > MAX_VNODE_STRING_PROP_LENGTH || hasLoneSurrogate(raw) || raw.includes("\u0000")) {
      return undefined;
    }
    if (budget.chars + raw.length > MAX_FRAME_PROP_CHARS) return undefined;
    budget.chars += raw.length;
    return raw;
  }
  if (Array.isArray(raw)) {
    if (raw.length > MAX_VNODE_ARRAY_PROP_LENGTH) return undefined;
    const out: VJsonValue[] = [];
    for (let i = 0; i < raw.length; i++) {
      const entry = readPlainArrayItem(raw, i);
      if (!entry.ok) return undefined;
      const cloned = cloneBoundedJsonValue(entry.value, budget, depth + 1);
      if (cloned === undefined && entry.value !== undefined) return undefined;
      out.push(cloned === undefined ? null : cloned);
    }
    return out;
  }
  if (isPlainObject(raw)) {
    const keys = Object.getOwnPropertyNames(raw);
    if (keys.length > MAX_VNODE_KEYS_PER_MAP) return undefined;
    const out: Record<string, VJsonValue> = {};
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const desc = Object.getOwnPropertyDescriptor(raw, k);
      if (!desc || !("value" in desc)) return undefined;
      if (
        FORBIDDEN_IDENTIFIER_NAMES.has(k) ||
        FORBIDDEN_JSON_DATA_KEYS.has(k.toLowerCase()) ||
        hasLoneSurrogate(k) ||
        k.includes("\u0000")
      ) {
        continue;
      }
      const cloned = cloneBoundedJsonValue(desc.value, budget, depth + 1);
      if (cloned === undefined && desc.value !== undefined) return undefined;
      if (cloned !== undefined) setOwnProp(out, k, cloned);
    }
    return out;
  }
  return undefined;
}

export function cloneBoundedJsonProp(raw: unknown): VJsonValue | undefined {
  const budget = { nodes: 0, chars: 0 };
  return cloneBoundedJsonValue(raw, budget, 0);
}

export function isValidBoundedJsonProp(raw: unknown): boolean {
  return cloneBoundedJsonProp(raw) !== undefined;
}

export function hasOwnAccessor(obj: Record<string, unknown>, key: string): boolean {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return Boolean(desc && !("value" in desc));
}

export function hasAnyOwnAccessor(obj: Record<string, unknown>): string | null {
  for (const k of Object.getOwnPropertyNames(obj)) {
    if (hasOwnAccessor(obj, k)) return k;
  }
  return null;
}

export function hasArrayIndexAccessor(arr: readonly unknown[], index: number): boolean {
  const desc = Object.getOwnPropertyDescriptor(arr, index);
  return Boolean(desc && !("value" in desc));
}

/** Deterministic zero-dependency 64-bit FNV-1a hex hash for binding static caches to card source text. */
export function computeSourceHash(source: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < source.length; i++) {
    const c = source.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export function isSafeHttpUrl(raw: string): boolean {
  if (raw.length === 0 || raw.length > 2_048 || hasLoneSurrogate(raw)) return false;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (
      code <= 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return false;
    }
  }
  const lower = raw.toLowerCase();
  return lower.startsWith("https://") || lower.startsWith("http://");
}

export function isSafeVNodePropKey(key: string): boolean {
  if (FORBIDDEN_IDENTIFIER_NAMES.has(key)) return false;
  if (!SAFE_PROP_KEY_RE.test(key)) return false;
  const lower = key.toLowerCase();
  if (FORBIDDEN_VNODE_PROPS.has(lower)) return false;
  // Block ALL event-handler-shaped keys (`onClick`, `onclick`, `onbegin`, etc.) everywhere.
  if (lower.startsWith("on")) return false;
  return true;
}

/**
 * Strictly O(n) zero-backtracking validator for SVG paint values (`fill`, `stroke`, `stopColor`).
 * Enforces `length <= 128` before inspection to prevent ReDoS.
 */
export function isSafeSvgPaintValue(raw: string, allowVarAndUrl = true): boolean {
  if (raw.length === 0 || raw.length > MAX_SVG_PAINT_LENGTH) return false;
  if (raw === "none" || raw === "transparent" || raw === "currentColor") return true;
  if (allowVarAndUrl) {
    const m = SAFE_LOCAL_URL_REF_RE.exec(raw);
    if (m && isSafeElementId(m[1]!)) return true;
  }
  if (SAFE_HEX_COLOR_RE.test(raw) || SAFE_NAMED_COLOR_RE.test(raw)) return true;

  for (const prefix of ["rgb(", "rgba(", "hsl(", "hsla("]) {
    if (raw.startsWith(prefix) && raw.endsWith(")")) {
      const inner = raw.slice(prefix.length, -1);
      return SAFE_COLOR_FUNC_BODY_RE.test(inner);
    }
  }

  if (allowVarAndUrl && raw.startsWith("var(") && raw.endsWith(")")) {
    const inner = raw.slice(4, -1);
    const comma = inner.indexOf(",");
    if (comma === -1) {
      return SAFE_TOKEN_NAME_RE.test(inner);
    }
    const token = inner.slice(0, comma).trim();
    const fallback = inner.slice(comma + 1).trim();
    return SAFE_TOKEN_NAME_RE.test(token) && isSafeSvgPaintValue(fallback, false);
  }

  return false;
}

export function isSafeHtmlAttrKey(key: string): boolean {
  if (FORBIDDEN_IDENTIFIER_NAMES.has(key)) return false;
  const lower = key.toLowerCase();
  if (FORBIDDEN_VNODE_PROPS.has(lower) || lower.startsWith("on") || lower.startsWith("data-sprout-")) {
    return false;
  }
  return ALLOWED_HTML_ATTRS.has(key) || SAFE_ARIA_ATTR_RE.test(key);
}

export function isSafeElementId(raw: string): boolean {
  return typeof raw === "string" && SAFE_ELEMENT_ID_RE.test(raw) && !raw.startsWith("ctl_");
}

export function isSafeLocalHashRef(raw: string): boolean {
  const m = SAFE_LOCAL_HASH_RE.exec(raw);
  return Boolean(m && isSafeElementId(m[1]!));
}

export function sanitizeClassName(
  raw: string,
  classOf?: (name: string) => string,
): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2_048 || hasLoneSurrogate(raw)) {
    return "";
  }
  const tokens = raw.split(/\s+/).filter((c) => SAFE_CLASS_TOKEN_RE.test(c)).slice(0, 32);
  if (tokens.length === 0) return "";
  return classOf ? tokens.map(classOf).join(" ") : tokens.join(" ");
}

/**
 * Strictly injective per-mount element ID prefixing (zero hashing — prevents birthday/FNV
 * collisions between distinct author IDs). Rejects IDs whose prefixed form exceeds `maxScopedLen`.
 */
export function scopeElementId(
  prefix: string,
  rawId: string,
  maxScopedLen = MAX_SCOPED_ELEMENT_ID_CHARS,
): string | null {
  if (!isSafeElementId(rawId)) return null;
  if (!prefix) return rawId.length <= maxScopedLen ? rawId : null;
  const scoped = `${prefix}${rawId}`;
  return scoped.length <= maxScopedLen ? scoped : null;
}

export function scopeIdList(
  raw: string,
  prefix: string,
  maxScopedLen = MAX_SCOPED_ELEMENT_ID_CHARS,
): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1_024 || hasLoneSurrogate(raw)) {
    return "";
  }
  const ids = raw.split(/\s+/).filter((id) => isSafeElementId(id)).slice(0, 16);
  if (ids.length === 0) return "";
  const out: string[] = [];
  let len = 0;
  for (const id of ids) {
    const mapped = prefix ? scopeElementId(prefix, id, maxScopedLen) : id;
    if (!mapped) continue;
    const extra = (out.length > 0 ? 1 : 0) + mapped.length;
    if (len + extra > 1_024) break;
    out.push(mapped);
    len += extra;
  }
  return out.join(" ");
}

export function hasDangerousScheme(raw: string): boolean {
  return DANGEROUS_ATTR_SCHEME_RE.test(raw.replace(/[\s\p{C}]/gu, ""));
}


export function isSafeSvgPropValue(
  key: string,
  value: unknown,
  tag?: string,
  shapeBudget?: CssShapeBudget,
): boolean {
  if (key === "style") {
    const res = sanitizeStyleObject(value, shapeBudget ? { shapeBudget } : undefined);
    return res !== null && !res.truncated && res.dropped.length === 0;
  }
  if (STRING_ONLY_SVG_PROPS.has(key) && typeof value !== "string") return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  if (typeof value !== "string") return false;
  const maxLen = key === "d" || key === "points" ? MAX_SVG_PATH_D_CHARS : 8_192;
  if (value.length > maxLen || hasLoneSurrogate(value)) return false;

  if (key === "d" || key === "points") {
    return !/url\s*\(/i.test(value) && !hasDangerousScheme(value);
  }
  if (key === "href") {
    return Boolean(tag && SVG_FRAGMENT_REF_TAGS.has(tag)) && isSafeLocalHashRef(value.trim());
  }
  if (key === "clipPath") {
    if (value.length > MAX_SVG_PAINT_LENGTH) return false;
    const m = SAFE_LOCAL_URL_REF_RE.exec(value.trim());
    return Boolean(m && isSafeElementId(m[1]!));
  }
  if (key === "fill" || key === "stroke" || key === "stopColor") {
    return isSafeSvgPaintValue(value, true);
  }
  if (key === "id") {
    return isSafeElementId(value);
  }
  if (key === "className") {
    return value.length <= 2_048;
  }
  // Reject any `url(...)` or `javascript:` outside explicit local-fragment props.
  if (/url\s*\(/i.test(value) || hasDangerousScheme(value)) {
    return false;
  }
  return true;
}

export function isSafeHtmlPropValue(
  tag: string,
  key: string,
  value: unknown,
  options: { readonly allowExternalImageUrls?: boolean; readonly shapeBudget?: CssShapeBudget } = {},
): boolean {
  if (!isSafeHtmlAttrKey(key)) return false;
  if (key === "style") {
    const res = sanitizeStyleObject(value, options.shapeBudget ? { shapeBudget: options.shapeBudget } : undefined);
    return res !== null && !res.truncated && res.dropped.length === 0;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return false;
    if (!NUMERIC_HTML_ATTRS.has(key)) return false;
    if (key === "tabIndex") return value === 0 || value === -1;
    return true;
  }
  if (typeof value === "boolean") {
    return (
      key === "disabled" ||
      key === "readOnly" ||
      key === "required" ||
      key === "checked" ||
      key === "defaultChecked" ||
      key === "hidden" ||
      key === "multiple" ||
      key === "selected" ||
      key === "open" ||
      key === "reversed" ||
      key === "noValidate" ||
      key.startsWith("aria-")
    );
  }
  if (
    tag === "select" &&
    (key === "value" || key === "defaultValue") &&
    Array.isArray(value)
  ) {
    if (value.length > MAX_VNODE_ARRAY_PROP_LENGTH) return false;
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (
        typeof item !== "string" ||
        item.length > MAX_VNODE_STRING_PROP_LENGTH ||
        hasLoneSurrogate(item) ||
        hasDangerousScheme(item)
      ) {
        return false;
      }
    }
    return true;
  }
  if (typeof value !== "string") return false;
  if (hasLoneSurrogate(value)) return false;
  if (key === "src") {
    if (tag !== "img") return false;
    if (inlineImage(value) !== undefined) return true;
    return options.allowExternalImageUrls === true && isSafeHttpUrl(value);
  }
  if (value.length > MAX_VNODE_STRING_PROP_LENGTH || hasDangerousScheme(value)) return false;
  if (key === "href") {
    return tag === "a" && (isSafeHttpUrl(value) || isSafeLocalHashRef(value));
  }
  if (key === "cite") {
    return CITE_TAGS.has(tag) && isSafeHttpUrl(value);
  }
  if (key === "id") return isSafeElementId(value);
  if (key === "name") return NAME_SCOPED_HTML_TAGS.has(tag) && isSafeElementId(value);
  if (key === "className") return value.length <= 2_048;
  if (ID_LIST_HTML_ATTRS.has(key)) {
    return (
      value.length <= 1_024 &&
      value.split(/\s+/).filter(Boolean).every((id) => isSafeElementId(id))
    );
  }
  if (key === "type") {
    if (tag === "input") return ALLOWED_INPUT_TYPES.has(value.toLowerCase());
    if (tag === "button") return BUTTON_TYPES.has(value.toLowerCase());
    if (tag === "ol") return OL_TYPES.has(value);
    return false;
  }
  if (key === "loading") return tag === "img" && value === "lazy";
  if (key === "decoding") return tag === "img" && value === "async";
  if (key === "autoComplete") return value === "off";
  if (key === "dir") return DIR_VALUES.has(value.toLowerCase());
  if (key === "wrap") return tag === "textarea" && (value === "soft" || value === "hard");
  if (key === "scope") return tag === "th" && TH_SCOPES.has(value.toLowerCase());
  return true;
}


/** Pre-scans a cloned VNode tree to collect all valid `@keyframes` names from `<style>` elements. */
export function collectVNodeStyleKeyframes(nodes: readonly VNode[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (n: VNode, depth: number) => {
    if (depth > MAX_VNODE_DEPTH || typeof n === "string") return;
    if (n.tag === "style" && Array.isArray(n.children)) {
      const css = n.children.filter((c): c is string => typeof c === "string").join("");
      for (const kf of extractStyleKeyframes(css)) {
        if (!seen.has(kf)) {
          seen.add(kf);
          out.push(kf);
        }
      }
      return;
    }
    if (Array.isArray(n.children)) {
      for (const c of n.children) walk(c, depth + 1);
    }
    if (n.slots) {
      for (const list of Object.values(n.slots)) {
        for (const c of list) walk(c, depth + 1);
      }
    }
  };
  for (const n of nodes) walk(n, 0);
  return out;
}

/** Copies validated props into a fresh React prop map (`{ key: id, ... }`) under one frame char budget. */
export function capVNodeProps(
  src: Record<string, unknown>,
  id: string,
  budget: { pc: number },
): Record<string, unknown> {
  const out: Record<string, unknown> = { key: id };
  for (const [k, v] of Object.entries(src)) {
    if (FORBIDDEN_IDENTIFIER_NAMES.has(k)) continue;
    const chars = measureVNodePropChars(v);
    if (budget.pc + chars > MAX_FRAME_PROP_CHARS) continue;
    budget.pc += chars;
    setOwnProp(out, k, v);
  }
  return out;
}

export function measureVNodePropChars(v: unknown): number {
  if (typeof v === "string") return v.length;
  if (Array.isArray(v)) {
    let total = 0;
    for (let i = 0; i < v.length; i++) {
      if (typeof v[i] === "string") total += (v[i] as string).length;
    }
    return total;
  }
  if (isPlainObject(v)) {
    let total = 0;
    for (const sv of Object.values(v)) {
      if (typeof sv === "string") total += sv.length;
    }
    return total;
  }
  return 0;
}

export function isVNodeParentAllowed(
  policy: VNodeComponentPolicy,
  parentTag: string | null,
  ancestors: readonly string[],
): boolean {
  if (Array.isArray(policy.$parent) && (!parentTag || !policy.$parent.includes(parentTag))) {
    return false;
  }
  if (Array.isArray(policy.$ancestor) && !policy.$ancestor.some((req) => ancestors.includes(req))) {
    return false;
  }
  return true;
}

/**
 * Concatenates `<style>` string children, sanitizes & scopes them into `.${scopePrefix}root`,
 * and wraps the result in `@layer sprout-guest { ... }` (or `""` when empty).
 */
export function scopeStyleChildren(
  rawKids: readonly VNode[] | undefined,
  scopePrefix: string,
  urlIdFilterOrBlocked?: ((rawId: string) => boolean) | ReadonlySet<string>,
  shapeBudget?: CssShapeBudget,
  extraKeyframes?: readonly string[],
): string {
  if (!rawKids) return "";
  let rawCss = "";
  for (let i = 0; i < rawKids.length; i++) {
    const c = rawKids[i];
    if (typeof c === "string") {
      rawCss += c;
      if (rawCss.length > MAX_STYLE_TEXT) break;
    }
  }
  const classOf = (c: string) => `${scopePrefix}c-${c}`;
  const idScope = (id: string) => scopeElementId(scopePrefix, id);
  const urlIdFilter =
    typeof urlIdFilterOrBlocked === "function"
      ? urlIdFilterOrBlocked
      : urlIdFilterOrBlocked
        ? (id: string) => !urlIdFilterOrBlocked.has(id)
        : undefined;
  const scoped = scopeCss(
    rawCss,
    `${scopePrefix}root`,
    scopePrefix,
    classOf,
    idScope,
    urlIdFilter,
    shapeBudget,
    extraKeyframes,
  );
  if (!scoped.css.trim()) return "";
  return `@layer sprout-host,sprout-guest;\n@layer sprout-guest{\n${scoped.css}\n}`;
}

