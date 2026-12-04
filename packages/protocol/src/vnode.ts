import {
  FORBIDDEN_IDENTIFIER_NAMES,
  MAX_VNODE_COUNT,
  MAX_VNODE_DEPTH,
} from "./constants.js";
import type {
  SchemaDiagnostic,
  SchemaValidationResult,
  VElement,
  VNode,
  VNodeCatalogPolicy,
  VNodeComponentPolicy,
  VNodePropSchema,
} from "./types.js";
import { compareCodePoints, hasLoneSurrogate, isPlainObject } from "./value.js";
export { isPlainObject };

/** Controlled SVG tags permitted in Tier 1 VNode trees (no script/foreignObject/use/SMIL/image). */
export const CONTROLLED_SVG_TAGS: ReadonlySet<string> = new Set([
  "svg",
  "g",
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "defs",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
  "title",
  "desc",
]);

/** SVG child tags that are ONLY valid inside an `<svg>` ancestor (never as HTML elements). */
export const CONTROLLED_SVG_CHILD_TAGS: ReadonlySet<string> = new Set(
  [...CONTROLLED_SVG_TAGS].filter((t) => t !== "svg"),
);

/** Explicit attribute whitelist for controlled SVG tags (no on* events, no external URL refs). */
export const ALLOWED_SVG_PROPS: ReadonlySet<string> = new Set([
  "id",
  "viewBox",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "dx",
  "dy",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "fill",
  "stroke",
  "strokeWidth",
  "strokeLinecap",
  "strokeLinejoin",
  "strokeDasharray",
  "strokeDashoffset",
  "opacity",
  "fillOpacity",
  "strokeOpacity",
  "fillRule",
  "clipRule",
  "clipPath",
  "transform",
  "textAnchor",
  "dominantBaseline",
  "fontSize",
  "fontWeight",
  "offset",
  "stopColor",
  "stopOpacity",
  "gradientUnits",
  "preserveAspectRatio",
  "role",
  "aria-label",
  "aria-hidden",
]);

/** Defense-in-depth prop names forbidden everywhere even if misconfigured in a catalog. */
export const FORBIDDEN_VNODE_PROPS: ReadonlySet<string> = new Set([
  "dangerouslysetinnerhtml",
  "innerhtml",
  "outerhtml",
  "srcdoc",
  "formaction",
  "action",
  "nonce",
  "is",
  "autofocus",
]);

const PASCAL_TAG_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
const SAFE_PROP_KEY_RE = /^(?:[a-zA-Z][a-zA-Z0-9]{0,47}|aria-[a-z][a-z0-9-]{0,31}|data-testid)$/;
const SAFE_EVENT_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const SAFE_SLOT_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]{0,63}$/;
const SAFE_LOCAL_URL_REF_RE = /^url\(#([A-Za-z_][A-Za-z0-9_-]{0,63})\)$/;
const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SAFE_NAMED_COLOR_RE = /^[a-z]{3,20}$/;
const SAFE_COLOR_FUNC_BODY_RE = /^[0-9.,% /+-]{1,96}$/;
const SAFE_TOKEN_NAME_RE = /^--sprout-[a-z0-9-]{1,48}$/;

const MAX_SVG_PAINT_LENGTH = 128;
const MAX_VNODE_STRING_PROP_LENGTH = 4_096;
const MAX_VNODE_ARRAY_PROP_LENGTH = 256;

function hasOwnAccessor(obj: Record<string, unknown>, key: string): boolean {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return Boolean(desc && !("value" in desc));
}

function hasAnyOwnAccessor(obj: Record<string, unknown>): string | null {
  for (const k of Object.getOwnPropertyNames(obj)) {
    if (hasOwnAccessor(obj, k)) return k;
  }
  return null;
}

function hasArrayIndexAccessor(arr: readonly unknown[], index: number): boolean {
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

const ALLOWED_VNODE_ELEMENT_KEYS: ReadonlySet<string> = new Set([
  "id",
  "tag",
  "props",
  "slots",
  "events",
  "children",
]);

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
  if (allowVarAndUrl && SAFE_LOCAL_URL_REF_RE.test(raw)) return true;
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

export interface VNodeLimits {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly onTruncated?: (kind: "props" | "events" | "slots", count: number, limit: number) => void;
}

const STRING_ONLY_SVG_PROPS: ReadonlySet<string> = new Set([
  "id",
  "clipPath",
  "fill",
  "stroke",
  "stopColor",
]);

function isSafeSvgPropValue(key: string, value: unknown): boolean {
  if (STRING_ONLY_SVG_PROPS.has(key) && typeof value !== "string") return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  if (typeof value !== "string") return false;
  if (value.length > 8_192 || hasLoneSurrogate(value)) return false;

  if (key === "clipPath") {
    return value.length <= MAX_SVG_PAINT_LENGTH && SAFE_LOCAL_URL_REF_RE.test(value);
  }
  if (key === "fill" || key === "stroke" || key === "stopColor") {
    return isSafeSvgPaintValue(value, true);
  }
  if (key === "id") {
    return SAFE_ID_RE.test(value);
  }
  // Reject any `url(...)` or `javascript:` outside explicit local-fragment props.
  if (/url\s*\(/i.test(value) || /javascript\s*:/i.test(value)) {
    return false;
  }
  return true;
}

function validateCatalogPropValue(
  key: string,
  value: unknown,
  propSchema: VNodePropSchema,
  path: string,
  diagnostics: SchemaDiagnostic[],
): void {
  if (propSchema === "string") {
    if (
      typeof value !== "string" ||
      value.length > MAX_VNODE_STRING_PROP_LENGTH ||
      hasLoneSurrogate(value)
    ) {
      diagnostics.push({
        path,
        code: "INVALID_VNODE_PROP_VALUE",
        message: `Prop "${key}" must be a valid Unicode string (<= ${MAX_VNODE_STRING_PROP_LENGTH} chars).`,
      });
    }
    return;
  }

  if (propSchema === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      diagnostics.push({
        path,
        code: "INVALID_VNODE_PROP_VALUE",
        message: `Prop "${key}" must be a finite number.`,
      });
    }
    return;
  }

  if (propSchema === "boolean") {
    if (typeof value !== "boolean") {
      diagnostics.push({
        path,
        code: "INVALID_VNODE_PROP_VALUE",
        message: `Prop "${key}" must be a boolean.`,
      });
    }
    return;
  }

  if (propSchema === "url") {
    if (typeof value !== "string" || !isSafeHttpUrl(value)) {
      diagnostics.push({
        path,
        code: "UNSAFE_VNODE_URL",
        message: `Prop "${key}" requires a safe http(s) URL string.`,
      });
    }
    return;
  }

  if (isPlainObject(propSchema) && "enum" in propSchema && Array.isArray(propSchema.enum)) {
    if (typeof value !== "string" || !propSchema.enum.includes(value)) {
      diagnostics.push({
        path,
        code: "INVALID_VNODE_PROP_VALUE",
        message: `Prop "${key}" must be one of the declared enum values.`,
      });
    }
    return;
  }

  if (isPlainObject(propSchema) && "arrayOf" in propSchema && typeof propSchema.arrayOf === "string") {
    const elemType = propSchema.arrayOf;
    if (
      !Array.isArray(value) ||
      value.length > MAX_VNODE_ARRAY_PROP_LENGTH ||
      (elemType !== "string" && elemType !== "number" && elemType !== "boolean")
    ) {
      diagnostics.push({
        path,
        code: "INVALID_VNODE_PROP_VALUE",
        message: `Prop "${key}" must be an array of ${elemType} values.`,
      });
      return;
    }
    for (let i = 0; i < value.length; i++) {
      if (hasArrayIndexAccessor(value, i)) {
        diagnostics.push({
          path: `${path}[${i}]`,
          code: "INVALID_VNODE_PROP_VALUE",
          message: `Prop "${key}[${i}]" must be a plain data element.`,
        });
        return;
      }
      const item = value[i];
      const valid =
        elemType === "string"
          ? typeof item === "string" &&
            item.length <= MAX_VNODE_STRING_PROP_LENGTH &&
            !hasLoneSurrogate(item)
          : elemType === "number"
            ? typeof item === "number" && Number.isFinite(item)
            : typeof item === "boolean";
      if (!valid) {
        diagnostics.push({
          path: `${path}[${i}]`,
          code: "INVALID_VNODE_PROP_VALUE",
          message: `Prop "${key}[${i}]" must be a valid ${elemType}.`,
        });
        if (diagnostics.length >= 20) return;
      }
    }
    return;
  }

  diagnostics.push({
    path,
    code: "INVALID_VNODE_CATALOG",
    message: `Catalog prop schema for "${key}" is invalid.`,
  });
}

/**
 * Strict fail-closed whitelist validator for Tier 1 VNode trees.
 *
 * Requires an explicit `catalog` mapping every allowed PascalCase component name to its
 * declared prop whitelist (`VNodePropSchema`). Any unregistered tag, undeclared prop
 * (e.g. `style`, `srcSet`, `html`, `as`), unsafe URL (`data:`, `javascript:`, objects),
 * or forbidden SVG attribute is rejected.
 */
export function validateVNodeTree(
  root: unknown,
  catalog: VNodeCatalogPolicy,
  limits: VNodeLimits = {},
): SchemaValidationResult {
  if (!isPlainObject(catalog)) {
    return {
      ok: false,
      diagnostics: [
        {
          path: "$",
          code: "MISSING_VNODE_CATALOG",
          message: "An explicit component `catalog` policy is required to validate VNode trees.",
        },
      ],
    };
  }

  const maxDepth = limits.maxDepth ?? MAX_VNODE_DEPTH;
  const maxNodes = limits.maxNodes ?? MAX_VNODE_COUNT;
  const diagnostics: SchemaDiagnostic[] = [];
  let nodeCount = 0;

  function visit(
    node: unknown,
    path: string,
    depth: number,
    inSvg: boolean,
    parentTag: string | null,
    ancestors: readonly string[],
  ): void {
    if (diagnostics.length >= 20) return;
    if (depth > maxDepth) {
      diagnostics.push({
        path,
        code: "VNODE_MAX_DEPTH",
        message: `VNode tree exceeds max depth ${maxDepth}.`,
      });
      return;
    }

    nodeCount++;
    if (nodeCount > maxNodes) {
      diagnostics.push({
        path,
        code: "VNODE_MAX_NODES",
        message: `VNode tree exceeds max node count ${maxNodes}.`,
      });
      return;
    }

    if (typeof node === "string") {
      if (hasLoneSurrogate(node)) {
        diagnostics.push({
          path,
          code: "INVALID_VNODE",
          message: "Text VNode contains an unpaired UTF-16 surrogate.",
        });
      }
      return;
    }

    if (!isPlainObject(node)) {
      diagnostics.push({
        path,
        code: "INVALID_VNODE",
        message: "VNode must be a string or VElement object.",
      });
      return;
    }

    for (const k of Object.getOwnPropertyNames(node)) {
      if (hasOwnAccessor(node, k)) {
        diagnostics.push({
          path: `${path}.${k}`,
          code: "INVALID_VNODE",
          message: `VElement property "${k}" must be a plain data property.`,
        });
        return;
      }
      if (!ALLOWED_VNODE_ELEMENT_KEYS.has(k)) {
        diagnostics.push({
          path: `${path}.${k}`,
          code: "UNKNOWN_VNODE_KEY",
          message: `Unknown VElement property "${k}".`,
        });
      }
    }

    if (typeof node.id !== "string" || !SAFE_ID_RE.test(node.id)) {
      diagnostics.push({
        path: `${path}.id`,
        code: "INVALID_VNODE_ID",
        message: "VElement requires a valid identifier `id`.",
      });
    }

    let isSvgTag = false;
    let componentPolicy: VNodeComponentPolicy | null = null;
    let validTagForAncestry: string | null = null;

    if (typeof node.tag !== "string" || node.tag.length === 0) {
      diagnostics.push({
        path: `${path}.tag`,
        code: "INVALID_VNODE_TAG",
        message: "VElement requires a non-empty string `tag`.",
      });
    } else if (CONTROLLED_SVG_TAGS.has(node.tag)) {
      if (node.tag !== "svg" && !inSvg) {
        diagnostics.push({
          path: `${path}.tag`,
          code: "FORBIDDEN_VNODE_TAG",
          message: `SVG child tag "${node.tag}" is only allowed inside <svg>.`,
        });
      } else {
        isSvgTag = true;
      }
    } else if (PASCAL_TAG_RE.test(node.tag) && !FORBIDDEN_IDENTIFIER_NAMES.has(node.tag)) {
      if (inSvg) {
        diagnostics.push({
          path: `${path}.tag`,
          code: "FORBIDDEN_VNODE_TAG",
          message: `Component "${node.tag}" is not allowed inside <svg>.`,
        });
      } else if (!Object.hasOwn(catalog, node.tag) || !isPlainObject(catalog[node.tag])) {
        diagnostics.push({
          path: `${path}.tag`,
          code: "UNREGISTERED_VNODE_TAG",
          message: `Component "${node.tag}" is not registered in the active catalog.`,
        });
      } else {
        const policy = catalog[node.tag]!;
        componentPolicy = policy;
        let parentOk = true;
        if (Array.isArray(policy.$parent)) {
          if (!parentTag || !policy.$parent.includes(parentTag)) {
            parentOk = false;
            diagnostics.push({
              path: `${path}.tag`,
              code: "INVALID_VNODE_PARENT",
              message: `Component "${node.tag}" requires a direct parent of: ${policy.$parent.join(", ")}.`,
            });
          }
        }
        if (Array.isArray(policy.$ancestor)) {
          if (!policy.$ancestor.some((req) => ancestors.includes(req))) {
            parentOk = false;
            diagnostics.push({
              path: `${path}.tag`,
              code: "INVALID_VNODE_PARENT",
              message: `Component "${node.tag}" requires an ancestor of: ${policy.$ancestor.join(", ")}.`,
            });
          }
        }
        if (parentOk) {
          validTagForAncestry = node.tag;
        }
      }
    } else {
      diagnostics.push({
        path: `${path}.tag`,
        code: "FORBIDDEN_VNODE_TAG",
        message: `Tag "${node.tag}" is not allowed in Tier 1 VNode trees.`,
      });
    }

    if (node.props !== undefined) {
      if (!isPlainObject(node.props)) {
        diagnostics.push({
          path: `${path}.props`,
          code: "INVALID_VNODE_PROPS",
          message: "`props` must be a plain object.",
        });
      } else {
        const propKeys = Object.getOwnPropertyNames(node.props);
        if (propKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          diagnostics.push({
            path: `${path}.props`,
            code: "INVALID_VNODE_PROPS",
            message: `Props exceed maximum key limit (${MAX_VNODE_KEYS_PER_MAP}).`,
          });
        }
        const propLimit = Math.min(propKeys.length, MAX_VNODE_KEYS_PER_MAP);
        for (let pi = 0; pi < propLimit; pi++) {
          if (diagnostics.length >= 20) break;
          const key = propKeys[pi]!;
          if (hasOwnAccessor(node.props, key)) {
            diagnostics.push({
              path: `${path}.props.${key}`,
              code: "INVALID_VNODE_PROPS",
              message: `Prop "${key}" must be a plain data property.`,
            });
            continue;
          }
          const val = node.props[key];
          if (isSvgTag) {
            if (!ALLOWED_SVG_PROPS.has(key) || (node.tag === "svg" && key === "transform")) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "FORBIDDEN_VNODE_PROP",
                message: `SVG prop "${key}" is not allowed on <${String(node.tag)}>.`,
              });
              continue;
            }
            if (!isSafeSvgPropValue(key, val)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "INVALID_VNODE_PROP_VALUE",
                message: `SVG prop "${key}" has an unsafe or unsupported value.`,
              });
            }
          } else {
            if (!isSafeVNodePropKey(key)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "FORBIDDEN_VNODE_PROP",
                message: `Prop "${key}" is forbidden on VElement.`,
              });
              continue;
            }
            if (!componentPolicy) {
              continue;
            }
            if (!Object.hasOwn(componentPolicy, key)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "UNDECLARED_VNODE_PROP",
                message: `Prop "${key}" is not declared in catalog schema for "${String(node.tag)}".`,
              });
              continue;
            }
            const propSchema = componentPolicy[key];
            if (!propSchema || Array.isArray(propSchema)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "INVALID_VNODE_CATALOG",
                message: `Catalog prop schema for "${key}" is invalid.`,
              });
              continue;
            }
            validateCatalogPropValue(
              key,
              val,
              propSchema as VNodePropSchema,
              `${path}.props.${key}`,
              diagnostics,
            );
          }
        }
      }
    }

    if (node.events !== undefined) {
      if (!isPlainObject(node.events)) {
        diagnostics.push({
          path: `${path}.events`,
          code: "INVALID_VNODE_EVENTS",
          message: "`events` must be a plain map of eventName -> handlerId.",
        });
      } else {
        const evKeys = Object.getOwnPropertyNames(node.events);
        if (evKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          diagnostics.push({
            path: `${path}.events`,
            code: "INVALID_VNODE_EVENTS",
            message: `Events exceed maximum key limit (${MAX_VNODE_KEYS_PER_MAP}).`,
          });
        }
        const evLimit = Math.min(evKeys.length, MAX_VNODE_KEYS_PER_MAP);
        for (let ei = 0; ei < evLimit; ei++) {
          if (diagnostics.length >= 20) break;
          const evKey = evKeys[ei]!;
          if (hasOwnAccessor(node.events, evKey)) {
            diagnostics.push({
              path: `${path}.events.${evKey}`,
              code: "INVALID_VNODE_EVENTS",
              message: `Event "${evKey}" must be a plain data property.`,
            });
            continue;
          }
          const handlerId = node.events[evKey];
          if (
            !SAFE_EVENT_KEY_RE.test(evKey) ||
            FORBIDDEN_IDENTIFIER_NAMES.has(evKey) ||
            typeof handlerId !== "string" ||
            !SAFE_ID_RE.test(handlerId)
          ) {
            diagnostics.push({
              path: `${path}.events.${evKey}`,
              code: "INVALID_VNODE_EVENTS",
              message: `Event "${evKey}" must map to a valid handlerId.`,
            });
          }
        }
      }
    }

    const nextInSvg = inSvg || isSvgTag;
    const nextParentTag = validTagForAncestry;
    const nextAncestors = validTagForAncestry ? [...ancestors, validTagForAncestry] : ancestors;

    if (node.slots !== undefined) {
      if (isSvgTag || !isPlainObject(node.slots)) {
        diagnostics.push({
          path: `${path}.slots`,
          code: "INVALID_VNODE_SLOTS",
          message: "`slots` must be a map of slotName -> VNode[].",
        });
      } else {
        const allowedSlots = Array.isArray(componentPolicy?.$slots) ? componentPolicy.$slots : null;
        const slotKeys = Object.getOwnPropertyNames(node.slots);
        if (slotKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          diagnostics.push({
            path: `${path}.slots`,
            code: "INVALID_VNODE_SLOTS",
            message: `Slots exceed maximum key limit (${MAX_VNODE_KEYS_PER_MAP}).`,
          });
        }
        const slotLimit = Math.min(slotKeys.length, MAX_VNODE_KEYS_PER_MAP);
        for (let si = 0; si < slotLimit; si++) {
          if (diagnostics.length >= 20 || nodeCount > maxNodes) break;
          const slotName = slotKeys[si]!;
          if (hasOwnAccessor(node.slots, slotName)) {
            diagnostics.push({
              path: `${path}.slots.${slotName}`,
              code: "INVALID_VNODE_SLOTS",
              message: `Slot "${slotName}" must be a plain data property.`,
            });
            continue;
          }
          const slotNodes = node.slots[slotName];
          if (
            !SAFE_SLOT_KEY_RE.test(slotName) ||
            FORBIDDEN_IDENTIFIER_NAMES.has(slotName) ||
            !Array.isArray(slotNodes) ||
            (allowedSlots !== null && !allowedSlots.includes(slotName))
          ) {
            diagnostics.push({
              path: `${path}.slots.${slotName}`,
              code: "INVALID_VNODE_SLOTS",
              message: `Slot "${slotName}" is not permitted or must map to VNode[].`,
            });
            continue;
          }
          for (let i = 0; i < slotNodes.length; i++) {
            if (diagnostics.length >= 20 || nodeCount > maxNodes) break;
            if (hasArrayIndexAccessor(slotNodes, i)) {
              diagnostics.push({
                path: `${path}.slots.${slotName}[${i}]`,
                code: "INVALID_VNODE",
                message: `Slot "${slotName}[${i}]" must be a plain data element.`,
              });
              continue;
            }
            visit(
              slotNodes[i],
              `${path}.slots.${slotName}[${i}]`,
              depth + 1,
              false,
              nextParentTag,
              nextAncestors,
            );
          }
        }
      }
    }

    if (node.children !== undefined) {
      if (!Array.isArray(node.children)) {
        diagnostics.push({
          path: `${path}.children`,
          code: "INVALID_VNODE_CHILDREN",
          message: "`children` must be an array of VNodes.",
        });
      } else {
        const allowedChildren = Array.isArray(componentPolicy?.$children)
          ? componentPolicy.$children
          : null;
        for (let i = 0; i < node.children.length; i++) {
          if (diagnostics.length >= 20 || nodeCount > maxNodes) break;
          if (hasArrayIndexAccessor(node.children, i)) {
            diagnostics.push({
              path: `${path}.children[${i}]`,
              code: "INVALID_VNODE",
              message: `Child at index ${i} must be a plain data element.`,
            });
            continue;
          }
          const child = node.children[i];
          if (allowedChildren !== null) {
            const allowText = allowedChildren.includes("$text");
            if (typeof child === "string") {
              if (!allowText) {
                diagnostics.push({
                  path: `${path}.children[${i}]`,
                  code: "FORBIDDEN_VNODE_CHILD",
                  message: `Text child is not allowed inside <${String(node.tag)}>.`,
                });
                continue;
              }
            } else if (
              !isPlainObject(child) ||
              hasAnyOwnAccessor(child) !== null ||
              typeof child.tag !== "string" ||
              !allowedChildren.includes(child.tag)
            ) {
              diagnostics.push({
                path: `${path}.children[${i}]`,
                code: "FORBIDDEN_VNODE_CHILD",
                message: `Child of <${String(node.tag)}> must be one of: ${allowedChildren.join(", ")}.`,
              });
              continue;
            }
          }
          visit(
            child,
            `${path}.children[${i}]`,
            depth + 1,
            nextInSvg,
            nextParentTag,
            nextAncestors,
          );
        }
      }
    }
  }

  try {
    visit(root, "$", 0, false, null, []);
  } catch {
    diagnostics.push({
      path: "$",
      code: "INVALID_VNODE",
      message: "VNode threw during validation.",
    });
  }

  return diagnostics.length === 0
    ? { ok: true, diagnostics: [] }
    : { ok: false, diagnostics };
}

export type CatalogVersionComparison = "match" | "newer" | "older" | "incompatible";

const CATALOG_VERSION_RE =
  /^([a-z0-9][a-z0-9._-]{0,47})@(0|[1-9]\d{0,5})(?:\.(0|[1-9]\d{0,5}))?(?:\.(0|[1-9]\d{0,5}))?$/i;

/**
 * Compares a declared `catalogVersion` against the active host catalog (`name@major[.minor[.patch]]`).
 * Within the same major version, older or equal minor/patch versions are backwards-compatible (`"match"`).
 */
export function compareCatalogVersions(
  required: string,
  current: string,
): CatalogVersionComparison {
  if (typeof required !== "string" || typeof current !== "string") return "incompatible";
  const reqM = CATALOG_VERSION_RE.exec(required);
  const curM = CATALOG_VERSION_RE.exec(current);
  if (!reqM || !curM || reqM[1]!.toLowerCase() !== curM[1]!.toLowerCase()) return "incompatible";
  if (required === current) return "match";
  const reqMaj = Number(reqM[2]);
  const curMaj = Number(curM[2]);
  if (reqMaj > curMaj) return "newer";
  if (reqMaj < curMaj) return "older";
  const reqMin = Number(reqM[3] ?? 0);
  const curMin = Number(curM[3] ?? 0);
  if (reqMin > curMin) return "newer";
  if (reqMin < curMin) return "match";
  const reqPat = Number(reqM[4] ?? 0);
  const curPat = Number(curM[4] ?? 0);
  return reqPat > curPat ? "newer" : "match";
}

export function extractSlotNames(element: VElement): string[] {
  return element.slots ? Object.keys(element.slots).sort(compareCodePoints) : [];
}

function readPlainArrayItem(arr: readonly unknown[], idx: number): { ok: true; value: unknown } | { ok: false } {
  const desc = Object.getOwnPropertyDescriptor(arr, idx);
  if (!desc) return { ok: true, value: undefined };
  if (!("value" in desc)) return { ok: false };
  return { ok: true, value: desc.value };
}

function clonePlainPrimitiveArray(raw: readonly unknown[]): unknown[] | null {
  const len = Math.min(raw.length, MAX_VNODE_ARRAY_PROP_LENGTH);
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) {
    const entry = readPlainArrayItem(raw, i);
    if (!entry.ok) return null;
    const v = entry.value;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
      out.push(v);
    } else {
      return null;
    }
  }
  return out;
}

export const MAX_VNODE_KEYS_PER_MAP = 256;

/**
 * Single-pass bounded snapshot clone that converts untrusted/live JS objects into fresh plain
 * data structures, reading every property and array index at most once and rejecting any
 * getter/accessor (enumerable or non-enumerable) or over-limit (>256 keys) map to defeat
 * validate->render TOCTOU and silent key-order truncation.
 */
export function snapshotVNodeTree(raw: unknown, limits: VNodeLimits = {}): VNode | null {
  const maxDepth = limits.maxDepth ?? MAX_VNODE_DEPTH;
  const maxNodes = limits.maxNodes ?? MAX_VNODE_COUNT;
  let nodes = 0;

  function clone(node: unknown, depth: number): VNode | null {
    if (depth > maxDepth || ++nodes > maxNodes) return null;
    if (typeof node === "string") return node;
    if (!isPlainObject(node)) return null;
    try {
      if (hasAnyOwnAccessor(node) !== null) return null;

      const out: Record<string, unknown> = {};
      const rawId = node.id;
      if (typeof rawId === "string") out.id = rawId;
      const rawTag = node.tag;
      if (typeof rawTag === "string") out.tag = rawTag;

      const rawProps = node.props;
      if (rawProps !== undefined) {
        if (!isPlainObject(rawProps)) return null;
        const propKeys = Object.getOwnPropertyNames(rawProps);
        if (propKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          limits.onTruncated?.("props", propKeys.length, MAX_VNODE_KEYS_PER_MAP);
          return null;
        }
        const props: Record<string, unknown> = {};
        for (let i = 0; i < propKeys.length; i++) {
          const k = propKeys[i]!;
          const desc = Object.getOwnPropertyDescriptor(rawProps, k);
          if (!desc || !("value" in desc)) return null;
          if (FORBIDDEN_IDENTIFIER_NAMES.has(k)) continue;
          const v = desc.value;
          if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
            props[k] = v;
          } else if (Array.isArray(v)) {
            const clonedArr = clonePlainPrimitiveArray(v);
            if (clonedArr !== null) props[k] = clonedArr;
          }
        }
        out.props = props;
      }

      const rawEvents = node.events;
      if (rawEvents !== undefined) {
        if (!isPlainObject(rawEvents)) return null;
        const evKeys = Object.getOwnPropertyNames(rawEvents);
        if (evKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          limits.onTruncated?.("events", evKeys.length, MAX_VNODE_KEYS_PER_MAP);
          return null;
        }
        const events: Record<string, string> = {};
        for (let i = 0; i < evKeys.length; i++) {
          const k = evKeys[i]!;
          const desc = Object.getOwnPropertyDescriptor(rawEvents, k);
          if (!desc || !("value" in desc)) return null;
          if (FORBIDDEN_IDENTIFIER_NAMES.has(k)) continue;
          const v = desc.value;
          if (typeof v === "string") events[k] = v;
        }
        out.events = events;
      }

      const rawSlots = node.slots;
      if (rawSlots !== undefined) {
        if (!isPlainObject(rawSlots)) return null;
        const slotKeys = Object.getOwnPropertyNames(rawSlots);
        if (slotKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          limits.onTruncated?.("slots", slotKeys.length, MAX_VNODE_KEYS_PER_MAP);
          return null;
        }
        const slots: Record<string, VNode[]> = {};
        for (let s = 0; s < slotKeys.length; s++) {
          if (nodes >= maxNodes) break;
          const slotName = slotKeys[s]!;
          const desc = Object.getOwnPropertyDescriptor(rawSlots, slotName);
          if (!desc || !("value" in desc)) return null;
          if (FORBIDDEN_IDENTIFIER_NAMES.has(slotName)) continue;
          const list = desc.value;
          if (!Array.isArray(list)) continue;
          const clonedList: VNode[] = [];
          const listLim = Math.min(list.length, maxNodes);
          for (let i = 0; i < listLim; i++) {
            if (nodes >= maxNodes) break;
            const entry = readPlainArrayItem(list, i);
            if (!entry.ok) {
              nodes++;
              continue;
            }
            const c = clone(entry.value, depth + 1);
            if (c !== null) clonedList.push(c);
          }
          slots[slotName] = clonedList;
        }
        out.slots = slots;
      }

      const rawChildren = node.children;
      if (rawChildren !== undefined && Array.isArray(rawChildren)) {
        const clonedKids: VNode[] = [];
        const kidLim = Math.min(rawChildren.length, maxNodes);
        for (let i = 0; i < kidLim; i++) {
          if (nodes >= maxNodes) break;
          const entry = readPlainArrayItem(rawChildren, i);
          if (!entry.ok) {
            nodes++;
            continue;
          }
          const c = clone(entry.value, depth + 1);
          if (c !== null) clonedKids.push(c);
        }
        out.children = clonedKids;
      }

      return out as unknown as VNode;
    } catch {
      return null;
    }
  }

  return clone(raw, 0);
}

export function collectVNodeIds(root: VNode): string[] {
  const ids: string[] = [];
  function walk(node: VNode): void {
    if (typeof node === "string") return;
    ids.push(node.id);
    if (node.slots) {
      for (const slotName of Object.keys(node.slots).sort(compareCodePoints)) {
        for (const child of node.slots[slotName]!) walk(child);
      }
    }
    if (node.children) {
      for (const child of node.children) walk(child);
    }
  }
  walk(root);
  return ids;
}
