/**
 * Strict Tier 1 V2 VNode sanitizer backed by `@sprout/protocol` whitelist policies.
 *
 * Security invariants:
 * - Zero arbitrary HTML tags, zero `<style>`, zero `style={{}}` objects, zero external URLs.
 * - Only PascalCase components registered in the mandatory `catalog: VNodeCatalogPolicy`
 *   plus controlled SVG tags (`CONTROLLED_SVG_TAGS`) with `ALLOWED_SVG_PROPS` survive.
 * - Scopes SVG `id` and local `url(#id)` references safely per surface while strictly
 *   preserving `SAFE_ID_RE` / `SAFE_LOCAL_URL_REF_RE` compliance.
 * - Every surviving root VNode emitted here is guaranteed to pass
 *   `@sprout/protocol`'s `validateVNodeTree(node, catalog, limits)` with `ok === true`.
 */
import {
  ALLOWED_SVG_PROPS,
  CONTROLLED_SVG_TAGS,
  FORBIDDEN_IDENTIFIER_NAMES,
  MAX_VNODE_COUNT,
  MAX_VNODE_DEPTH,
  MAX_VNODE_KEYS_PER_MAP,
  hasLoneSurrogate,
  isSafeHttpUrl as isProtocolSafeHttpUrl,
  isSafeSvgPaintValue,
  isSafeVNodePropKey,
} from "@sprout/protocol";
import type {
  VElement as ProtocolVElement,
  VNode as ProtocolVNode,
  StaticTreeSnapshot,
  VNodeCatalogPolicy,
  VNodeComponentPolicy,
  VNodePropSchema,
  VPropPrimitive,
  VPropValue,
} from "@sprout/protocol";
import { isSafeHttpUrl as isCoreSafeHttpUrl } from "./types";
import type { Diagnostic } from "./types";

const PASCAL_TAG_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]{0,63}$/;
const SAFE_SVG_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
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
  "clipPath",
  "fill",
  "stroke",
  "stopColor",
]);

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
  if (!SAFE_SVG_ID_RE.test(rawId)) return null;
  const scoped = `${prefix}${rawId}`;
  if (scoped.length <= 64 && SAFE_SVG_ID_RE.test(scoped)) return scoped;
  // Deterministic collision-resistant hash preserving the per-surface prefix when >64 chars.
  return `${prefix}h_${fnvHashHex(rawId)}`;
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
): VPropPrimitive | undefined {
  // ID, clipPath, and paint attributes MUST be strings so non-string values (e.g. `id={5}`)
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
  if (typeof val !== "string" || val.length > 8_192 || hasLoneSurrogate(val)) {
    addDiag("PROP_DROPPED", `Dropped unsafe SVG prop "${key}" on <${tag}>`, nodeId);
    return undefined;
  }

  if (key === "id") {
    const scoped = scopeSvgId(scopePrefix, val);
    if (!scoped) {
      addDiag("PROP_DROPPED", `Dropped invalid SVG id on <${tag}>`, nodeId);
      return undefined;
    }
    return scoped;
  }

  if (key === "clipPath") {
    const m = SAFE_LOCAL_URL_REF_RE.exec(val.trim());
    if (!m) {
      addDiag("RESOURCE_BLOCKED", `Blocked unsafe SVG clipPath on <${tag}>`, nodeId);
      return undefined;
    }
    const scoped = scopeSvgId(scopePrefix, m[1]!);
    if (!scoped || `url(#${scoped})`.length > MAX_SVG_PAINT_LENGTH) {
      addDiag("RESOURCE_BLOCKED", `Blocked unsafe SVG clipPath on <${tag}>`, nodeId);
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

  const walk = (
    node: unknown,
    depth: number,
    inSvg: boolean,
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
      componentPolicy = policy;
    } else {
      addDiag(
        "TAG_BLOCKED",
        `Blocked disallowed tag <${rawTag || "?"}> (Tier 1 permits only registered catalog components and controlled SVG)`,
        rawId,
      );
      return null;
    }

    const rawPropsVal = readOwnDataProp(node, "props");
    if (rawPropsVal === BAD_DATA_PROP) return null;
    let cleanProps: Record<string, VPropValue> | undefined;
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
        const k = propKeys[pi]!;
        const v = readOwnDataProp(rawPropsVal, k);
        if (v === BAD_DATA_PROP) continue;
        if (isSvg) {
          if (!ALLOWED_SVG_PROPS.has(k) || (rawTag === "svg" && k === "transform")) {
            addDiag("PROP_DROPPED", `Dropped disallowed SVG prop "${k}" on <${rawTag}>`, rawId);
            continue;
          }
          const safeSvg = sanitizeSvgPropValue(k, v, scopePrefix, rawTag, rawId, addDiag);
          if (safeSvg !== undefined) {
            cleanProps ??= {};
            Object.defineProperty(cleanProps, k, {
              value: safeSvg,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        } else {
          if (!isSafeVNodePropKey(k)) {
            addDiag("PROP_DROPPED", `Dropped unsafe prop "${k}" on <${rawTag}>`, rawId);
            continue;
          }
          if (!componentPolicy || !Object.hasOwn(componentPolicy, k)) {
            addDiag("PROP_DROPPED", `Dropped undeclared prop "${k}" on <${rawTag}>`, rawId);
            continue;
          }
          const propSchema = componentPolicy[k];
          if (!propSchema || Array.isArray(propSchema)) {
            addDiag("PROP_DROPPED", `Dropped invalid schema prop "${k}" on <${rawTag}>`, rawId);
            continue;
          }
          const safeVal = sanitizeCatalogPropValue(k, v, propSchema as VNodePropSchema, rawTag, rawId, addDiag);
          if (safeVal !== undefined) {
            cleanProps ??= {};
            Object.defineProperty(cleanProps, k, {
              value: safeVal,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }
      }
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
        const handlerId = readOwnDataProp(rawEventsVal, evKey);
        if (handlerId === BAD_DATA_PROP) continue;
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
    const nextParentTag = isSvg ? null : rawTag;
    const nextAncestors = isSvg ? ancestors : [...ancestors, rawTag];

    const rawSlotsVal = readOwnDataProp(node, "slots");
    if (rawSlotsVal === BAD_DATA_PROP) return null;
    let cleanSlots: Record<string, ProtocolVNode[]> | undefined;
    if (!isSvg && isPlainRecord(rawSlotsVal)) {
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
          const clean = walk(item, depth + 1, false, nextParentTag, nextAncestors);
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
    if (safeIsArray(rawChildrenVal)) {
      const allowedChildren = Array.isArray(componentPolicy?.$children)
        ? componentPolicy.$children
        : null;
      const allowText = allowedChildren?.includes("$text") === true;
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
        const clean = walk(child, depth + 1, nextInSvg, nextParentTag, nextAncestors);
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
    const clean = walk(item, 0, false, null, []);
    if (clean !== null) root.push(clean);
  }

  const safeRevision =
    typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0
      ? raw.revision
      : 0;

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
    stats: { nodes, maxDepth: maxSeenDepth },
  };
}

/**
 * Extracts a protocol-level `StaticTreeSnapshot` for `/static` zero-JS local caching
 * when the rendered frame has a single root `VElement`.
 */
export function toStaticTreeSnapshot(frame: V2SurfaceFrame): StaticTreeSnapshot | null {
  if (frame.root.length !== 1) return null;
  const only = frame.root[0];
  if (typeof only === "string" || !only) return null;
  return {
    protocolVersion: 2,
    catalogVersion: frame.catalogVersion,
    stateSeq: frame.stateSeq,
    ...(frame.messageId !== undefined ? { messageId: frame.messageId } : {}),
    ...(frame.sourceHash !== undefined ? { sourceHash: frame.sourceHash } : {}),
    root: only,
  };
}
