/**
 * Strict Sprout V2 VNode sanitizer backed by `@sprout/protocol` public allowlists.
 *
 * Security invariants:
 * - Only allowlisted standard HTML tags (`ALLOWED_HTML_TAGS`), controlled SVG tags
 *   (`CONTROLLED_SVG_TAGS`), and registered PascalCase catalog components survive.
 * - `<script>`, `<iframe>`, `<object>`, `<embed>`, `<dialog>`, `<title>` outside `<svg>`,
 *   `<input type="password">`, `popover*`, `autofocus`, `on*`, `data-sprout-*`, unsafe URLs,
 *   and unsafe/forbidden CSS properties & at-rules are stripped with structured diagnostics.
 * - `<style>` blocks are sanitized into canonical logical CSS (re-scoped per mount inside
 *   `@layer sprout-guest` by `@sprout/react/static` so cached snapshots never collide).
 * - Every surviving root VNode emitted here passes `@sprout/protocol`'s `validateVNodeTree`.
 */
import {
  ALLOWED_HTML_TAGS,
  ALLOWED_INPUT_TYPES,
  ALLOWED_SVG_PROPS,
  CONTROLLED_SVG_TAGS,
  FORBIDDEN_IDENTIFIER_NAMES,
  ID_LIST_HTML_ATTRS,
  MAX_CSS_SHAPE_TOTAL_CHARS,
  MAX_STYLE_TEXT,
  MAX_SVG_PATH_D_CHARS,
  MAX_SVG_USE_EXPANDED,
  MAX_VNODE_COUNT,
  MAX_VNODE_DEPTH,
  MAX_VNODE_KEYS_PER_MAP,
  NAME_SCOPED_HTML_TAGS,
  SVG_FRAGMENT_REF_TAGS,
  TEXT_ONLY_HTML_TAGS,
  VOID_HTML_TAGS,
  analyzeSvgRefGraph,
  canonicalizeInlineStyleKey,
  cloneBoundedJsonProp,
  hasLoneSurrogate,
  inlineImage,
  isAllowedVNodeEvent,
  isSafeHtmlAttrKey,
  isSafeHtmlPropValue,
  isSafeHttpUrl as isProtocolSafeHttpUrl,
  isSafeLocalHashRef,
  isSafeSvgPaintValue,
  isSafeVNodePropKey,
  sanitizeClassName,
  sanitizeStyleObject,
  scopeCss,
  scopeElementId,
  scopeIdList,
} from "@sprout/protocol";
import type {
  CssShapeBudget,
  VElement as ProtocolVElement,
  VNode as ProtocolVNode,
  StaticTreeSnapshot,
  VNodeCatalogPolicy,
  VNodeComponentPolicy,
  VNodePropSchema,
  VJsonValue,
  VPropPrimitive,
  VPropValue,
} from "@sprout/protocol";
import { checkResolvedResource, guestResourceUrl } from "./resources";
import type { ResourcePolicy } from "./resources";
import { isSafeHttpUrl as isCoreSafeHttpUrl } from "./types";
import type { Diagnostic, ResolveResource } from "./types";

const PASCAL_TAG_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]{0,63}$/;
const SAFE_EVENT_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const SAFE_SLOT_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const SAFE_LOCAL_URL_REF_RE = /^url\(#([A-Za-z_][A-Za-z0-9_-]{0,63})\)$/;
const MAX_VNODE_STRING_PROP_LENGTH = 4_096;
const MAX_VNODE_ARRAY_PROP_LENGTH = 256;
const MAX_SVG_PAINT_LENGTH = 128;
export const MAX_VNODE_TEXT_LENGTH = 16_384;
export const MAX_FRAME_TEXT_CHARS = 131_072;

export interface V2SanitizeOptions {
  readonly catalog: VNodeCatalogPolicy;
  readonly catalogVersion: string;
  readonly stateSeq: number;
  /** Safe per-surface SVG ID prefix matching `/^[A-Za-z_][A-Za-z0-9_-]{0,15}$/`. */
  readonly scopeId: string;
  readonly messageId?: string;
  readonly sourceHash?: string;
  readonly pendingStates: readonly string[];
  readonly pendingNodeIds: readonly string[];
  readonly lockedStates: readonly string[];
  readonly maxNodes?: number;
  readonly maxDepth?: number;
  readonly maxTextLength?: number;
  readonly maxFrameTextChars?: number;
  /** Optional host resolver for remote http(s) images (default: only bounded inline PNG/JPEG/WebP). */
  readonly resolveResource?: ResolveResource;
  readonly resourcePolicy?: ResourcePolicy;
}

export interface V2SurfaceFrame {
  readonly protocolVersion: 2;
  readonly revision: number;
  readonly catalogVersion: string;
  readonly stateSeq: number;
  readonly messageId?: string;
  readonly sourceHash?: string;
  readonly root: readonly ProtocolVNode[];
  readonly pendingStates: readonly string[];
  readonly pendingNodeIds: readonly string[];
  readonly lockedStates: readonly string[];
  readonly diagnostics?: readonly Diagnostic[];
  readonly semanticValues?: Readonly<Record<string, unknown>>;
  readonly stats: {
    readonly nodes: number;
    readonly maxDepth: number;
  };
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  try {
    if (Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeIsArray(v: unknown): v is readonly unknown[] {
  try {
    return Array.isArray(v);
  } catch {
    return false;
  }
}

const BAD_DATA_PROP = Symbol();

function readOwnDataProp(obj: object, key: PropertyKey): unknown {
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) return undefined;
    return "value" in desc ? desc.value : BAD_DATA_PROP;
  } catch {
    return BAD_DATA_PROP;
  }
}

function safeOwnKeys(obj: object): string[] | null {
  try {
    return Object.getOwnPropertyNames(obj);
  } catch {
    return null;
  }
}

const ALLOWED_INBOUND_DIAG_CODES: ReadonlySet<Diagnostic["code"]> = new Set([
  "PROP_DROPPED",
  "DUPLICATE_KEY",
  "TREE_LIMIT",
]);
const MAX_INBOUND_DIAG_MESSAGE_LEN = 300;
const MAX_INBOUND_DIAG_NODE_ID_LEN = 128;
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
const MAX_SANITIZED_ID_CHARS = 64;

function fnvHashHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function sanitizeScopePrefix(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) return "sp_";
  if (/^[A-Za-z_][A-Za-z0-9_-]{0,15}$/.test(raw)) return raw;
  // Deterministic 48-bit hash prefix (16 chars, matches SAFE_SVG_ID_RE) so UUIDs,
  // digit-leading IDs, and >16-char scopeIds remain isolated instead of colliding on "sp_".
  return `sp_${fnvHashHex(raw).slice(0, 12)}_`;
}

function scopeSvgId(prefix: string, rawId: string): string | null {
  return scopeElementId(prefix, rawId, MAX_SANITIZED_ID_CHARS);
}

function sanitizeCatalogPropValue(
  key: string,
  val: unknown,
  schema: VNodePropSchema,
  tag: string,
  nodeId: string,
  addDiag: (code: Diagnostic["code"], message: string, nodeId?: string) => void,
): VPropValue | undefined {
  if (val === null) {
    // `validateVNodeTree` only permits matching schema primitives (not null); drop cleanly.
    addDiag("PROP_DROPPED", `Dropped null prop "${key}" on <${tag}>`, nodeId);
    return undefined;
  }

  if (schema === "string") {
    if (typeof val === "string" && val.length <= MAX_VNODE_STRING_PROP_LENGTH && !hasLoneSurrogate(val)) {
      return val;
    }
    addDiag("PROP_DROPPED", `Dropped invalid string prop "${key}" on <${tag}>`, nodeId);
    return undefined;
  }

  if (schema === "number") {
    if (typeof val === "number" && Number.isFinite(val)) return val;
    addDiag("PROP_DROPPED", `Dropped invalid number prop "${key}" on <${tag}>`, nodeId);
    return undefined;
  }

  if (schema === "boolean") {
    if (typeof val === "boolean") return val;
    addDiag("PROP_DROPPED", `Dropped invalid boolean prop "${key}" on <${tag}>`, nodeId);
    return undefined;
  }

  if (schema === "url") {
    if (typeof val === "string" && isProtocolSafeHttpUrl(val) && isCoreSafeHttpUrl(val)) return val;
    addDiag("RESOURCE_BLOCKED", `Blocked unsafe URL prop "${key}" on <${tag}>`, nodeId);
    return undefined;
  }

  if (schema === "json") {
    const cloned = cloneBoundedJsonProp(val);
    if (cloned !== undefined) return cloned;
    addDiag("PROP_DROPPED", `Dropped invalid JSON prop "${key}" on <${tag}>`, nodeId);
    return undefined;
  }

  if ("enum" in schema) {
    if (typeof val === "string" && schema.enum.includes(val)) return val;
    addDiag("PROP_DROPPED", `Dropped invalid enum prop "${key}" on <${tag}>`, nodeId);
    return undefined;
  }

  if ("arrayOf" in schema) {
    const elemType = schema.arrayOf;
    let len = -1;
    if (safeIsArray(val)) {
      try {
        len = val.length;
      } catch {
        len = -1;
      }
    }
    if (len < 0 || len > MAX_VNODE_ARRAY_PROP_LENGTH) {
      addDiag("PROP_DROPPED", `Dropped invalid array prop "${key}" on <${tag}>`, nodeId);
      return undefined;
    }
    if (elemType === "json") {
      const outJson: VJsonValue[] = [];
      for (let i = 0; i < len; i++) {
        const item = readOwnDataProp(val as readonly unknown[], i);
        if (item === BAD_DATA_PROP) {
          addDiag("PROP_DROPPED", `Dropped invalid array item in prop "${key}" on <${tag}>`, nodeId);
          return undefined;
        }
        const cloned = cloneBoundedJsonProp(item);
        if (cloned === undefined) {
          addDiag("PROP_DROPPED", `Dropped invalid array item in prop "${key}" on <${tag}>`, nodeId);
          return undefined;
        }
        outJson.push(cloned);
      }
      return outJson;
    }
    const out: VPropPrimitive[] = [];
    for (let i = 0; i < len; i++) {
      const item = readOwnDataProp(val as readonly unknown[], i);
      if (item === BAD_DATA_PROP) {
        addDiag("PROP_DROPPED", `Dropped invalid array item in prop "${key}" on <${tag}>`, nodeId);
        return undefined;
      }
      const ok =
        elemType === "string"
          ? typeof item === "string" &&
            item.length <= MAX_VNODE_STRING_PROP_LENGTH &&
            !hasLoneSurrogate(item)
          : elemType === "number"
            ? typeof item === "number" && Number.isFinite(item)
            : typeof item === "boolean";
      if (!ok) {
        addDiag("PROP_DROPPED", `Dropped invalid array item in prop "${key}" on <${tag}>`, nodeId);
        return undefined;
      }
      out.push(item as VPropPrimitive);
    }
    return out;
  }

  addDiag("PROP_DROPPED", `Dropped unsupported prop "${key}" on <${tag}>`, nodeId);
  return undefined;
}

function sanitizeSvgPropValue(
  key: string,
  val: unknown,
  scopePrefix: string,
  tag: string,
  nodeId: string,
  addDiag: (code: Diagnostic["code"], message: string, nodeId?: string) => void,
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
    if (Number.isFinite(val)) return val;
    return undefined;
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

function truncateSafeUtf16(str: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (str.length <= maxLen) return str;
  let end = maxLen;
  // Never split a UTF-16 surrogate pair at the truncation boundary.
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}

export function sanitizeV2Frame(
  raw: {
    revision: number;
    root: unknown[];
    diagnostics?: { code: string; message: string; nodeId?: string }[];
    semanticValues?: Record<string, unknown>;
  },
  options: V2SanitizeOptions,
): V2SurfaceFrame {
  const maxNodes = options.maxNodes ?? MAX_VNODE_COUNT;
  const maxDepth = options.maxDepth ?? MAX_VNODE_DEPTH;
  const maxTextLength = options.maxTextLength ?? MAX_VNODE_TEXT_LENGTH;
  const maxFrameTextChars = options.maxFrameTextChars ?? MAX_FRAME_TEXT_CHARS;
  const scopePrefix = sanitizeScopePrefix(options.scopeId);

  const diagnostics: Diagnostic[] = [];
  const addDiag = (code: Diagnostic["code"], message: string, nodeId?: string) => {
    if (diagnostics.length < 32) {
      diagnostics.push(nodeId ? { code, message, nodeId } : { code, message });
    }
  };
  if (Array.isArray(raw.diagnostics)) {
    for (const d of raw.diagnostics) {
      if (!isPlainRecord(d)) continue;
      if (typeof d.code !== "string" || !ALLOWED_INBOUND_DIAG_CODES.has(d.code as Diagnostic["code"])) {
        continue;
      }
      if (typeof d.message !== "string") continue;
      const nodeId =
        typeof d.nodeId === "string" && d.nodeId.length > 0
          ? d.nodeId.slice(0, MAX_INBOUND_DIAG_NODE_ID_LEN)
          : undefined;
      addDiag(d.code as Diagnostic["code"], d.message.slice(0, MAX_INBOUND_DIAG_MESSAGE_LEN), nodeId);
    }
  }

  let nodes = 0;
  let maxSeenDepth = 0;
  let totalTextChars = 0;
  let textLimitReported = false;
  const shapeBudget: CssShapeBudget = { used: 0, limit: MAX_CSS_SHAPE_TOTAL_CHARS };

  const walk = (
    node: unknown,
    depth: number,
    inSvg: boolean,
    inForm: boolean,
    parentTag: string | null,
    ancestors: readonly string[],
  ): ProtocolVNode | null => {
    if (depth > maxDepth) {
      addDiag("TREE_LIMIT", `VNode tree depth exceeded limit (${maxDepth})`);
      return null;
    }
    if (++nodes > maxNodes) {
      if (nodes === maxNodes + 1) {
        addDiag("TREE_LIMIT", `VNode tree node count exceeded limit (${maxNodes})`);
      }
      return null;
    }
    if (depth > maxSeenDepth) maxSeenDepth = depth;

    if (typeof node === "string") {
      if (hasLoneSurrogate(node)) {
        addDiag("PROP_DROPPED", "Dropped text node containing an unpaired UTF-16 surrogate");
        return null;
      }
      const remaining = maxFrameTextChars - totalTextChars;
      const limit = Math.min(maxTextLength, remaining);
      if (node.length > limit) {
        if (!textLimitReported) {
          textLimitReported = true;
          addDiag(
            "TREE_LIMIT",
            `Text content exceeded limit (${maxTextLength} chars/node, ${maxFrameTextChars} chars/frame) and was truncated`,
          );
        }
        if (limit <= 0) return null;
        const truncated = truncateSafeUtf16(node, limit);
        totalTextChars += truncated.length;
        return truncated.length > 0 ? truncated : null;
      }
      totalTextChars += node.length;
      return node;
    }

    if (!isPlainRecord(node)) return null;

    const rawIdVal = readOwnDataProp(node, "id");
    const rawTagVal = readOwnDataProp(node, "tag");
    if (rawIdVal === BAD_DATA_PROP || rawTagVal === BAD_DATA_PROP) return null;
    const rawId = typeof rawIdVal === "string" && SAFE_ID_RE.test(rawIdVal) ? rawIdVal : `n_fallback_${nodes}`;
    const rawTag = typeof rawTagVal === "string" ? rawTagVal : "";

    let isSvg = false;
    let isHtml = false;
    let componentPolicy: VNodeComponentPolicy | null = null;

    if (CONTROLLED_SVG_TAGS.has(rawTag)) {
      if (rawTag !== "svg" && !inSvg) {
        addDiag(
          "TAG_BLOCKED",
          `Blocked SVG child tag <${rawTag}> outside <svg>`,
          rawId,
        );
        return null;
      }
      isSvg = true;
    } else if (ALLOWED_HTML_TAGS.has(rawTag)) {
      if (inSvg) {
        addDiag(
          "TAG_BLOCKED",
          `Blocked HTML tag <${rawTag}> inside <svg>`,
          rawId,
        );
        return null;
      }
      if (rawTag === "form" && inForm) {
        addDiag(
          "TAG_BLOCKED",
          "Blocked nested <form> inside <form>",
          rawId,
        );
        return null;
      }
      isHtml = true;
    } else if (PASCAL_TAG_RE.test(rawTag) && !FORBIDDEN_IDENTIFIER_NAMES.has(rawTag)) {
      if (inSvg) {
        addDiag(
          "TAG_BLOCKED",
          `Blocked component <${rawTag}> inside <svg>`,
          rawId,
        );
        return null;
      }
      if (!Object.hasOwn(options.catalog, rawTag) || !isPlainRecord(options.catalog[rawTag])) {
        addDiag("UNSUPPORTED_COMPONENT", `<${rawTag}> is not registered in catalog`, rawId);
        return null;
      }
      const policy = options.catalog[rawTag]!;
      if (Array.isArray(policy.$parent) && (!parentTag || !policy.$parent.includes(parentTag))) {
        addDiag(
          "TAG_BLOCKED",
          `Blocked <${rawTag}> outside required parent (${policy.$parent.join(", ")})`,
          rawId,
        );
        return null;
      }
      if (Array.isArray(policy.$ancestor) && !policy.$ancestor.some((req) => ancestors.includes(req))) {
        addDiag(
          "TAG_BLOCKED",
          `Blocked <${rawTag}> outside required ancestor (${policy.$ancestor.join(", ")})`,
          rawId,
        );
        return null;
      }
      if (policy.$forbidFormAncestor === true && inForm) {
        addDiag(
          "TAG_BLOCKED",
          `Blocked <${rawTag}> inside <form> (forbidden form ancestor)`,
          rawId,
        );
        return null;
      }
      componentPolicy = policy;
    } else {
      addDiag(
        "TAG_BLOCKED",
        `Blocked disallowed tag <${rawTag || "?"}> (not in public HTML/SVG allowlist or catalog)`,
        rawId,
      );
      return null;
    }

    // Special case: `<style>` is sanitized into canonical logical CSS (re-scoped per mount at render time).
    if (isHtml && rawTag === "style") {
      const rawStyleKids = readOwnDataProp(node, "children");
      if (rawStyleKids === BAD_DATA_PROP || !safeIsArray(rawStyleKids)) return null;
      let rawCss = "";
      let kidLen = 0;
      try {
        kidLen = Math.min(rawStyleKids.length, maxNodes);
      } catch {
        kidLen = 0;
      }
      for (let ci = 0; ci < kidLen; ci++) {
        const part = readOwnDataProp(rawStyleKids, ci);
        if (typeof part === "string" && !hasLoneSurrogate(part)) {
          rawCss += part;
          if (rawCss.length > MAX_STYLE_TEXT) break;
        }
      }
      const idScope = (id: string) => scopeSvgId(scopePrefix, id);
      const cleaned = scopeCss(rawCss, "", "", undefined, idScope, undefined, shapeBudget);
      if (cleaned.droppedCount > 0) {
        addDiag("STYLE_DROPPED", `Dropped unsafe or forbidden CSS rule in "<style>"`, rawId);
      }
      if (!cleaned.css.trim()) return null;
      if (totalTextChars + cleaned.css.length > maxFrameTextChars) {
        addDiag("TREE_LIMIT", `Stylesheet exceeded frame text budget (${maxFrameTextChars} chars)`, rawId);
        return null;
      }
      totalTextChars += cleaned.css.length;
      return { id: rawId, tag: "style", children: [cleaned.css] };
    }

    const rawPropsVal = readOwnDataProp(node, "props");
    if (rawPropsVal === BAD_DATA_PROP) return null;
    let cleanProps: Record<string, VPropValue> | undefined;
    let blockedImage = false;
    let imageAlt = "";
    const setCleanProp = (k: string, val: VPropValue) => {
      cleanProps ??= {};
      Object.defineProperty(cleanProps, k, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    };

    if (isPlainRecord(rawPropsVal)) {
      const propKeys = safeOwnKeys(rawPropsVal);
      if (!propKeys) return null;
      if (propKeys.length > MAX_VNODE_KEYS_PER_MAP) {
        addDiag(
          "TREE_LIMIT",
          `Props on <${rawTag}> exceeded key limit (${MAX_VNODE_KEYS_PER_MAP})`,
          rawId,
        );
        return null;
      }
      for (let pi = 0; pi < propKeys.length; pi++) {
        const rawKey = propKeys[pi]!;
        const v = readOwnDataProp(rawPropsVal, rawKey);
        if (v === BAD_DATA_PROP) continue;
        if (isSvg) {
          const k = rawKey === "class" ? "className" : rawKey;
          if (!ALLOWED_SVG_PROPS.has(k) || (rawTag === "svg" && k === "transform")) {
            addDiag("PROP_DROPPED", `Dropped disallowed SVG prop "${rawKey}" on <${rawTag}>`, rawId);
            continue;
          }
          const safeSvg = sanitizeSvgPropValue(k, v, scopePrefix, rawTag, rawId, addDiag, shapeBudget);
          if (safeSvg !== undefined) setCleanProp(k, safeSvg);
        } else if (isHtml) {
          const k = rawKey === "class" ? "className" : rawKey === "for" ? "htmlFor" : rawKey;
          if (rawTag === "input" && k === "type") {
            if (typeof v !== "string" || !ALLOWED_INPUT_TYPES.has(v.toLowerCase())) {
              addDiag("TAG_BLOCKED", `Blocked disallowed <input type="${String(v)}">`, rawId);
              return null;
            }
            setCleanProp("type", v.toLowerCase());
            continue;
          }
          if (!isSafeHtmlAttrKey(k)) {
            addDiag("PROP_DROPPED", `Dropped disallowed HTML attribute "${rawKey}" on <${rawTag}>`, rawId);
            continue;
          }
          if (k === "style") {
            const idScope = (id: string) => scopeSvgId(scopePrefix, id);
            const res = sanitizeStyleObject(v, { idScope, shapeBudget });
            if (!res || res.truncated) {
              addDiag("STYLE_DROPPED", `Dropped invalid style object on <${rawTag}>`, rawId);
              continue;
            }
            if (res.dropped.length > 0) {
              addDiag("STYLE_DROPPED", `Dropped unsafe CSS property in "${res.dropped[0]!}" on <${rawTag}>`, rawId);
            }
            if (Object.keys(res.style).length > 0) setCleanProp("style", res.style);
            continue;
          }
          if (k === "className") {
            if (typeof v === "string") {
              const cleanCls = sanitizeClassName(v);
              if (cleanCls) setCleanProp("className", cleanCls);
            } else {
              addDiag("PROP_DROPPED", `Dropped non-string className on <${rawTag}>`, rawId);
            }
            continue;
          }
          if (k === "id") {
            const scoped = typeof v === "string" ? scopeSvgId(scopePrefix, v) : null;
            if (scoped) {
              setCleanProp("id", scoped);
            } else {
              addDiag("PROP_DROPPED", `Dropped invalid or overlong id on <${rawTag}>`, rawId);
            }
            continue;
          }
          if (k === "name") {
            if (!NAME_SCOPED_HTML_TAGS.has(rawTag)) {
              addDiag("PROP_DROPPED", `Dropped disallowed name attribute on <${rawTag}>`, rawId);
              continue;
            }
            const scoped = typeof v === "string" ? scopeSvgId(scopePrefix, v) : null;
            if (scoped) {
              setCleanProp("name", scoped);
            } else {
              addDiag("PROP_DROPPED", `Dropped invalid or overlong name on <${rawTag}>`, rawId);
            }
            continue;
          }
          if (ID_LIST_HTML_ATTRS.has(k)) {
            if (typeof v === "string") {
              const cleanIds = scopeIdList(v, scopePrefix, MAX_SANITIZED_ID_CHARS);
              if (cleanIds) setCleanProp(k, cleanIds);
            }
            continue;
          }
          if (k === "alt" && rawTag === "img" && isSafeHtmlPropValue("img", "alt", v)) {
            imageAlt = (v as string).slice(0, MAX_VNODE_STRING_PROP_LENGTH);
            setCleanProp("alt", imageAlt);
            continue;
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
            continue;
          }
          if (k === "cite") {
            if (typeof v === "string" && isSafeHtmlPropValue(rawTag, "cite", v) && isCoreSafeHttpUrl(v)) {
              setCleanProp("cite", v);
            } else {
              addDiag("RESOURCE_BLOCKED", `Blocked unsafe or disallowed cite attribute on <${rawTag}>`, rawId);
            }
            continue;
          }
          if (k === "src" && rawTag === "img") {
            if (typeof v === "string") {
              const trimmed = v.trim();
              const okInline = inlineImage(trimmed);
              if (okInline) {
                setCleanProp("src", okInline);
                continue;
              }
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
                  if (safe) {
                    setCleanProp("src", safe);
                    continue;
                  }
                }
              }
            }
            blockedImage = true;
            addDiag("RESOURCE_BLOCKED", `Blocked external or unsupported image on <img src>`, rawId);
            continue;
          }
          if (isSafeHtmlPropValue(rawTag, k, v)) {
            setCleanProp(k, v as VPropValue);
          } else {
            addDiag("PROP_DROPPED", `Dropped invalid HTML attribute "${rawKey}" on <${rawTag}>`, rawId);
          }
        } else {
          const k = rawKey === "class" ? "className" : rawKey;
          if (!isSafeVNodePropKey(k)) {
            addDiag("PROP_DROPPED", `Dropped unsafe prop "${rawKey}" on <${rawTag}>`, rawId);
            continue;
          }
          if (componentPolicy?.$forbidAuthorStyle === true && (k === "style" || k === "className")) {
            addDiag(
              k === "style" ? "STYLE_DROPPED" : "PROP_DROPPED",
              `Dropped author ${k} on <${rawTag}> (author styling forbidden)`,
              rawId,
            );
            continue;
          }
          if (Array.isArray(componentPolicy?.$slots) && componentPolicy.$slots.includes(k) && (v === null || v === false)) {
            // Silently omit conditional empty slot props (`<Popover content={open ? <div/> : null} />`).
            continue;
          }
          if (k === "style" && (!componentPolicy || !Object.hasOwn(componentPolicy, "style"))) {
            const idScope = (id: string) => scopeSvgId(scopePrefix, id);
            const res = sanitizeStyleObject(v, { idScope, shapeBudget });
            if (!res || res.truncated) {
              addDiag("STYLE_DROPPED", `Dropped invalid style object on <${rawTag}>`, rawId);
              continue;
            }
            if (res.dropped.length > 0) {
              addDiag("STYLE_DROPPED", `Dropped unsafe CSS property in "${res.dropped[0]!}" on <${rawTag}>`, rawId);
            }
            if (Object.keys(res.style).length > 0) setCleanProp("style", res.style);
            continue;
          }
          if (k === "className" && (!componentPolicy || !Object.hasOwn(componentPolicy, "className"))) {
            if (typeof v === "string") {
              const cleanCls = sanitizeClassName(v);
              if (cleanCls) setCleanProp("className", cleanCls);
            } else {
              addDiag("PROP_DROPPED", `Dropped non-string className on <${rawTag}>`, rawId);
            }
            continue;
          }
          if (!componentPolicy || !Object.hasOwn(componentPolicy, k)) {
            if (componentPolicy?.$passthrough === true) {
              if (v === null) continue;
              const cloned = cloneBoundedJsonProp(v);
              if (cloned !== undefined) {
                setCleanProp(k, cloned);
              } else {
                addDiag("PROP_DROPPED", `Dropped invalid passthrough prop "${rawKey}" on <${rawTag}>`, rawId);
              }
              continue;
            }
            addDiag("PROP_DROPPED", `Dropped undeclared prop "${rawKey}" on <${rawTag}>`, rawId);
            continue;
          }
          const propSchema = componentPolicy[k];
          if (!propSchema || Array.isArray(propSchema) || typeof propSchema === "boolean") {
            addDiag("PROP_DROPPED", `Dropped invalid schema prop "${rawKey}" on <${rawTag}>`, rawId);
            continue;
          }
          const safeVal = sanitizeCatalogPropValue(k, v, propSchema as VNodePropSchema, rawTag, rawId, addDiag);
          if (safeVal !== undefined) setCleanProp(k, safeVal);
        }
      }
    }

    // Blocked `<img>` falls back cleanly to accessible alt text instead of a broken image.
    if (isHtml && blockedImage && rawTag === "img") {
      return {
        id: rawId,
        tag: "span",
        props: { role: "img", ...(imageAlt ? { "aria-label": imageAlt } : {}) },
        ...(imageAlt ? { children: [imageAlt] } : {}),
      };
    }

    const rawEventsVal = readOwnDataProp(node, "events");
    if (rawEventsVal === BAD_DATA_PROP) return null;
    let cleanEvents: Record<string, string> | undefined;
    if (isPlainRecord(rawEventsVal)) {
      const evKeys = safeOwnKeys(rawEventsVal);
      if (!evKeys) return null;
      if (evKeys.length > MAX_VNODE_KEYS_PER_MAP) {
        addDiag(
          "TREE_LIMIT",
          `Events on <${rawTag}> exceeded key limit (${MAX_VNODE_KEYS_PER_MAP})`,
          rawId,
        );
        return null;
      }
      for (let ei = 0; ei < evKeys.length; ei++) {
        const evKey = evKeys[ei]!;
        if (componentPolicy?.$forbidEvents === true) {
          addDiag("PROP_DROPPED", `Dropped forbidden event "${evKey}" on <${rawTag}>`, rawId);
          continue;
        }
        const handlerId = readOwnDataProp(rawEventsVal, evKey);
        if (handlerId === BAD_DATA_PROP) continue;
        if (!isAllowedVNodeEvent(evKey)) {
          addDiag("PROP_DROPPED", `Dropped disallowed event "${evKey}" on <${rawTag}>`, rawId);
          continue;
        }
        if (
          SAFE_EVENT_KEY_RE.test(evKey) &&
          !FORBIDDEN_IDENTIFIER_NAMES.has(evKey) &&
          typeof handlerId === "string" &&
          SAFE_ID_RE.test(handlerId)
        ) {
          cleanEvents ??= {};
          Object.defineProperty(cleanEvents, evKey, {
            value: handlerId,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
    }

    const nextInSvg = inSvg || isSvg;
    const nextInForm = inForm || (isHtml && rawTag === "form");
    const nextParentTag = isSvg ? null : rawTag;
    const nextAncestors = isSvg ? ancestors : [...ancestors, rawTag];

    const rawSlotsVal = readOwnDataProp(node, "slots");
    if (rawSlotsVal === BAD_DATA_PROP) return null;
    let cleanSlots: Record<string, ProtocolVNode[]> | undefined;
    if (!isSvg && !isHtml && isPlainRecord(rawSlotsVal)) {
      const slotKeys = safeOwnKeys(rawSlotsVal);
      if (!slotKeys) return null;
      if (slotKeys.length > MAX_VNODE_KEYS_PER_MAP) {
        addDiag(
          "TREE_LIMIT",
          `Slots on <${rawTag}> exceeded key limit (${MAX_VNODE_KEYS_PER_MAP})`,
          rawId,
        );
        return null;
      }
      const allowedSlots = Array.isArray(componentPolicy?.$slots) ? componentPolicy.$slots : null;
      for (let si = 0; si < slotKeys.length; si++) {
        if (nodes > maxNodes) break;
        const slotName = slotKeys[si]!;
        const slotItems = readOwnDataProp(rawSlotsVal, slotName);
        if (
          slotItems === BAD_DATA_PROP ||
          !SAFE_SLOT_KEY_RE.test(slotName) ||
          FORBIDDEN_IDENTIFIER_NAMES.has(slotName) ||
          !safeIsArray(slotItems) ||
          (allowedSlots !== null && !allowedSlots.includes(slotName))
        ) {
          addDiag("PROP_DROPPED", `Dropped invalid slot "${slotName}" on <${rawTag}>`, rawId);
          continue;
        }
        const sanitizedSlot: ProtocolVNode[] = [];
        let slotLen = 0;
        try {
          slotLen = Math.min(slotItems.length, maxNodes);
        } catch {
          slotLen = 0;
        }
        for (let idx = 0; idx < slotLen; idx++) {
          if (nodes > maxNodes) break;
          const item = readOwnDataProp(slotItems, idx);
          if (item === BAD_DATA_PROP) {
            nodes++;
            continue;
          }
          const clean = walk(item, depth + 1, false, nextInForm, nextParentTag, nextAncestors);
          if (clean !== null) sanitizedSlot.push(clean);
        }
        if (sanitizedSlot.length > 0) {
          cleanSlots ??= {};
          Object.defineProperty(cleanSlots, slotName, {
            value: sanitizedSlot,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
    }

    const rawChildrenVal = readOwnDataProp(node, "children");
    if (rawChildrenVal === BAD_DATA_PROP) return null;
    let cleanChildren: ProtocolVNode[] | undefined;
    if (safeIsArray(rawChildrenVal) && !(isHtml && VOID_HTML_TAGS.has(rawTag))) {
      const allowedChildren = Array.isArray(componentPolicy?.$children)
        ? componentPolicy.$children
        : null;
      const allowText = allowedChildren?.includes("$text") === true;
      const textOnlyHtml = isHtml && TEXT_ONLY_HTML_TAGS.has(rawTag);
      const kids: ProtocolVNode[] = [];
      let kidLen = 0;
      try {
        kidLen = Math.min(rawChildrenVal.length, maxNodes);
      } catch {
        kidLen = 0;
      }
      for (let ci = 0; ci < kidLen; ci++) {
        if (nodes > maxNodes) break;
        const child = readOwnDataProp(rawChildrenVal, ci);
        if (child === BAD_DATA_PROP) {
          nodes++;
          continue;
        }
        if (textOnlyHtml && typeof child !== "string") continue;
        if (allowedChildren !== null) {
          if (typeof child === "string") {
            if (!allowText) {
              addDiag(
                "TAG_BLOCKED",
                `Blocked disallowed text child inside <${rawTag}> (only ${allowedChildren.join(", ") || "no children"} allowed)`,
                rawId,
              );
              continue;
            }
          } else {
            const childTag = isPlainRecord(child) ? readOwnDataProp(child, "tag") : undefined;
            if (typeof childTag !== "string" || !allowedChildren.includes(childTag)) {
              addDiag(
                "TAG_BLOCKED",
                `Blocked disallowed child inside <${rawTag}> (only ${allowedChildren.join(", ") || "no children"} allowed)`,
                rawId,
              );
              continue;
            }
          }
        }
        const clean = walk(child, depth + 1, nextInSvg, nextInForm, nextParentTag, nextAncestors);
        if (clean !== null) kids.push(clean);
      }
      if (kids.length > 0) cleanChildren = kids;
    }

    const out: ProtocolVElement = {
      id: rawId,
      tag: rawTag,
      ...(cleanProps !== undefined ? { props: cleanProps } : {}),
      ...(cleanSlots !== undefined ? { slots: cleanSlots } : {}),
      ...(cleanEvents !== undefined ? { events: cleanEvents } : {}),
      ...(cleanChildren !== undefined ? { children: cleanChildren } : {}),
    };
    return out;
  };

  const root: ProtocolVNode[] = [];
  const rawRoot = safeIsArray(raw.root) ? raw.root : [];
  let rootLen = 0;
  try {
    rootLen = Math.min(rawRoot.length, maxNodes);
  } catch {
    rootLen = 0;
  }
  for (let ri = 0; ri < rootLen; ri++) {
    if (nodes > maxNodes) break;
    const item = readOwnDataProp(rawRoot, ri);
    if (item === BAD_DATA_PROP) {
      nodes++;
      continue;
    }
    const clean = walk(item, 0, false, false, null, []);
    if (clean !== null) root.push(clean);
  }

  // Unified SVG reference graph & duplicate-ID cleanup across the entire card (keep first
  // duplicate `id`, strip later duplicates; enforce safe gradient/clipPath/<use> ref rules and
  // expanded geometry cost cap) so emitted frames always pass `validateVNodeTree`.
  const svgGraph = analyzeSvgRefGraph(root, "", MAX_SVG_USE_EXPANDED, MAX_SANITIZED_ID_CHARS);
  if (svgGraph.issueCount > 0) {
    if (svgGraph.hasDuplicateId) {
      const sample = [...svgGraph.duplicateIds].slice(0, 3).join(", ");
      addDiag(
        "PROP_DROPPED",
        `Stripped duplicate element id attribute(s) (kept first occurrence): ${sample}`,
      );
    }
    if (svgGraph.hasUnsafeSvgRef) {
      addDiag(
        "TREE_LIMIT",
        `Pruned unsafe, unresolved, or oversized SVG <use>/clipPath reference(s) (max ${MAX_SVG_USE_EXPANDED} expanded cost)`,
      );
    }
    const cleanSvgGraph = (list: ProtocolVNode[]): ProtocolVNode[] => {
      const next: ProtocolVNode[] = [];
      for (let i = 0; i < list.length; i++) {
        const entry = list[i]!;
        if (typeof entry === "string") {
          next.push(entry);
          continue;
        }
        if (svgGraph.unsafeUseNodes.has(entry)) continue;

        let updated: ProtocolVElement = entry;
        const dropId = svgGraph.duplicateIdNodes.has(entry);
        const dropProps = svgGraph.unsafeProps.get(entry);
        const dropStyleProps = svgGraph.unsafeStyleProps.get(entry);
        const blockedStyleUrls = svgGraph.blockedStyleUrlIds.get(entry);

        if (entry.tag === "style" && blockedStyleUrls && entry.children) {
          const cssRaw = entry.children.filter((c): c is string => typeof c === "string").join("");
          const refiltered = scopeCss(
            cssRaw,
            "",
            "",
            undefined,
            undefined,
            (id) => !blockedStyleUrls.has(id),
          );
          if (refiltered.droppedCount > 0) {
            addDiag("STYLE_DROPPED", `Dropped unsafe SVG url(#...) declaration in "<style>"`, entry.id);
          }
          if (!refiltered.css.trim()) continue;
          updated = { ...updated, children: [refiltered.css] };
        }

        if ((dropId || dropProps || dropStyleProps) && updated.props) {
          const nextProps: Record<string, VPropValue> = {};
          let changed = false;
          for (const [pk, pv] of Object.entries(updated.props)) {
            if (pk === "id" && dropId) {
              changed = true;
              continue;
            }
            if (dropProps?.has(pk)) {
              changed = true;
              continue;
            }
            if (pk === "style" && dropStyleProps && isPlainRecord(pv)) {
              const nextStyle: Record<string, string | number> = {};
              let styleChanged = false;
              for (const [sk, sv] of Object.entries(pv)) {
                const ck = canonicalizeInlineStyleKey(sk)?.outKey;
                if (dropStyleProps.has(sk) || (ck !== undefined && dropStyleProps.has(ck))) {
                  styleChanged = true;
                  continue;
                }
                if (typeof sv === "string" || typeof sv === "number") nextStyle[sk] = sv;
              }
              if (styleChanged) {
                changed = true;
                if (Object.keys(nextStyle).length > 0) nextProps.style = nextStyle;
                continue;
              }
            }
            nextProps[pk] = pv;
          }
          if (changed) {
            const { props: _old, ...rest } = updated;
            updated = Object.keys(nextProps).length > 0 ? { ...rest, props: nextProps } : rest;
          }
        }

        if (updated.children && updated.tag !== "style") {
          const nextKids = cleanSvgGraph(updated.children as ProtocolVNode[]);
          if (
            nextKids.length !== updated.children.length ||
            nextKids.some((c, idx) => c !== updated.children![idx])
          ) {
            const { children: _oldKids, ...rest } = updated;
            updated = nextKids.length > 0 ? { ...rest, children: nextKids } : rest;
          }
        }
        if (updated.slots) {
          let slotsChanged = false;
          const nextSlots: Record<string, readonly ProtocolVNode[]> = {};
          for (const [sn, sl] of Object.entries(updated.slots)) {
            const pruned = cleanSvgGraph(sl as ProtocolVNode[]);
            if (pruned.length !== sl.length || pruned.some((c, idx) => c !== sl[idx])) {
              slotsChanged = true;
            }
            if (pruned.length > 0) {
              nextSlots[sn] = pruned;
            } else {
              slotsChanged = true;
            }
          }
          if (slotsChanged) {
            const { slots: _oldSlots, ...rest } = updated;
            updated = Object.keys(nextSlots).length > 0 ? { ...rest, slots: nextSlots } : rest;
          }
        }
        next.push(updated);
      }
      return next;
    };
    const cleanedRoot = cleanSvgGraph(root);
    root.length = 0;
    root.push(...cleanedRoot);
  }

  const safeRevision =
    typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0
      ? raw.revision
      : 0;

  let cleanSemanticValues: Record<string, VJsonValue> | undefined;
  if (isPlainRecord(raw.semanticValues)) {
    const semKeys = safeOwnKeys(raw.semanticValues);
    if (semKeys && semKeys.length > 0) {
      const cap = Math.min(semKeys.length, 16);
      for (let i = 0; i < cap; i++) {
        const sk = semKeys[i]!;
        if (!sk || sk.length > 64 || FORBIDDEN_IDENTIFIER_NAMES.has(sk)) continue;
        const sv = readOwnDataProp(raw.semanticValues, sk);
        if (sv === BAD_DATA_PROP || sv === undefined) continue;
        const cloned = cloneBoundedJsonProp(sv);
        if (cloned !== undefined) {
          cleanSemanticValues ??= {};
          cleanSemanticValues[sk] = cloned;
        }
      }
    }
  }

  return {
    protocolVersion: 2,
    revision: safeRevision,
    catalogVersion: options.catalogVersion,
    stateSeq: options.stateSeq,
    ...(options.messageId !== undefined ? { messageId: options.messageId } : {}),
    ...(options.sourceHash !== undefined ? { sourceHash: options.sourceHash } : {}),
    root,
    pendingStates: options.pendingStates,
    pendingNodeIds: options.pendingNodeIds,
    lockedStates: options.lockedStates,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    ...(cleanSemanticValues ? { semanticValues: cleanSemanticValues } : {}),
    stats: { nodes, maxDepth: maxSeenDepth },
  };
}

/**
 * Extracts a protocol-level `StaticTreeSnapshot` for `/static` zero-JS local caching.
 * Multi-root fragment frames (e.g. `<><style>...</style><div>...</div></>`) are wrapped
 * in a layout-transparent `<div style={{ display: "contents" }}>` container so cards
 * using sibling `<style>` tags still hit Path A zero-JS static caching.
 */
export function toStaticTreeSnapshot(frame: V2SurfaceFrame): StaticTreeSnapshot | null {
  if (frame.root.length === 0) return null;
  let rootEl: ProtocolVElement;
  if (frame.root.length === 1) {
    const only = frame.root[0];
    if (typeof only === "string" || !only) return null;
    rootEl = only;
  } else {
    rootEl = {
      id: "sp_frag_root",
      tag: "div",
      props: { style: { display: "contents" } },
      children: frame.root,
    };
  }
  return {
    protocolVersion: 2,
    catalogVersion: frame.catalogVersion,
    stateSeq: frame.stateSeq,
    ...(frame.messageId !== undefined ? { messageId: frame.messageId } : {}),
    ...(frame.sourceHash !== undefined ? { sourceHash: frame.sourceHash } : {}),
    root: rootEl,
  };
}
