import {
  FORBIDDEN_IDENTIFIER_NAMES,
  MAX_VNODE_COUNT,
  MAX_VNODE_DEPTH,
} from "./constants.js";
import type { SchemaDiagnostic, SchemaValidationResult, VElement, VNode } from "./types.js";
import { isPlainObject } from "./value.js";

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

/** Props forbidden everywhere in Tier 1 VNode trees (top-level or nested). */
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

const URL_PROP_KEYS: ReadonlySet<string> = new Set([
  "href",
  "src",
  "url",
  "to",
  "poster",
  "xlinkhref",
  "xlink:href",
  "background",
  "cite",
  "data",
  "manifest",
]);

const PASCAL_TAG_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
const SAFE_PROP_KEY_RE = /^(?:[a-zA-Z][a-zA-Z0-9]{0,47}|aria-[a-z][a-z0-9-]{0,31}|data-testid)$/;
const SAFE_EVENT_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const SAFE_SLOT_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]{0,63}$/;
const SAFE_LOCAL_URL_REF_RE = /^url\(#([A-Za-z_][A-Za-z0-9_-]{0,63})\)$/;
const SAFE_SVG_PAINT_RE =
  /^(?:none|transparent|currentColor|#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9.,%\s/+-]+\)|var\(--sprout-[a-z0-9-]{1,48}(?:,\s*[#a-zA-Z0-9(),.\s%-]+)?\)|[a-z]{3,20})$/;

const ALLOWED_VNODE_ELEMENT_KEYS: ReadonlySet<string> = new Set([
  "id",
  "tag",
  "props",
  "slots",
  "events",
  "children",
]);

const MAX_PROP_NESTING_DEPTH = 6;

export function isSafeHttpUrl(raw: string): boolean {
  // Reject control characters and leading/trailing tricks before inspecting scheme.
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  const lower = raw.toLowerCase();
  return (lower.startsWith("https://") || lower.startsWith("http://")) && raw.length <= 2_048;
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

export interface VNodeLimits {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  /** Optional explicit catalog whitelist of allowed PascalCase host component names. */
  readonly allowedComponents?: ReadonlySet<string>;
}

function isSafeSvgPropValue(key: string, value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  if (typeof value !== "string") return false;
  if (value.length > 8_192) return false;

  if (key === "clipPath") {
    return SAFE_LOCAL_URL_REF_RE.test(value);
  }
  if (key === "fill" || key === "stroke" || key === "stopColor") {
    return SAFE_LOCAL_URL_REF_RE.test(value) || SAFE_SVG_PAINT_RE.test(value);
  }
  if (key === "id") {
    return SAFE_ID_RE.test(value);
  }
  // Reject any `url(...)` outside explicit local-fragment props (blocks external SVG resource fetches).
  if (/url\s*\(/i.test(value) || /javascript\s*:/i.test(value)) {
    return false;
  }
  return true;
}

function validatePropValue(
  key: string,
  value: unknown,
  path: string,
  depth: number,
  diagnostics: SchemaDiagnostic[],
): void {
  if (diagnostics.length >= 20) return;
  if (depth > MAX_PROP_NESTING_DEPTH) {
    diagnostics.push({
      path,
      code: "VNODE_PROP_TOO_DEEP",
      message: `Prop value nesting exceeds max depth ${MAX_PROP_NESTING_DEPTH}.`,
    });
    return;
  }

  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      diagnostics.push({
        path,
        code: "INVALID_VNODE_PROP_VALUE",
        message: "Numeric prop values must be finite.",
      });
    }
    return;
  }

  if (typeof value === "string") {
    if (URL_PROP_KEYS.has(key.toLowerCase()) && !isSafeHttpUrl(value)) {
      diagnostics.push({
        path,
        code: "UNSAFE_VNODE_URL",
        message: `Prop "${key}" requires a safe http(s) URL.`,
      });
    }
    return;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      validatePropValue(key, value[i], `${path}[${i}]`, depth + 1, diagnostics);
    }
    return;
  }

  if (isPlainObject(value)) {
    for (const [subKey, subVal] of Object.entries(value)) {
      if (!isSafeVNodePropKey(subKey)) {
        diagnostics.push({
          path: `${path}.${subKey}`,
          code: "FORBIDDEN_VNODE_PROP",
          message: `Nested prop key "${subKey}" is forbidden in VElement props.`,
        });
        continue;
      }
      validatePropValue(subKey, subVal, `${path}.${subKey}`, depth + 1, diagnostics);
    }
    return;
  }

  diagnostics.push({
    path,
    code: "INVALID_VNODE_PROP_VALUE",
    message: "VElement props must contain only JSON-serializable primitives, arrays, or plain objects.",
  });
}

/**
 * Strict whitelist validator for Tier 1 VNode trees (including recursive named `slots`,
 * controlled SVG attributes, safe URL checks, and recursive prop-value checks).
 */
export function validateVNodeTree(
  root: unknown,
  limits: VNodeLimits = {},
): SchemaValidationResult {
  const maxDepth = limits.maxDepth ?? MAX_VNODE_DEPTH;
  const maxNodes = limits.maxNodes ?? MAX_VNODE_COUNT;
  const allowedComponents = limits.allowedComponents;
  const diagnostics: SchemaDiagnostic[] = [];
  let nodeCount = 0;

  function visit(node: unknown, path: string, depth: number): void {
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

    if (typeof node === "string") return;

    if (!isPlainObject(node)) {
      diagnostics.push({
        path,
        code: "INVALID_VNODE",
        message: "VNode must be a string or VElement object.",
      });
      return;
    }

    for (const k of Object.keys(node)) {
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
    if (typeof node.tag !== "string" || node.tag.length === 0) {
      diagnostics.push({
        path: `${path}.tag`,
        code: "INVALID_VNODE_TAG",
        message: "VElement requires a non-empty string `tag`.",
      });
    } else if (CONTROLLED_SVG_TAGS.has(node.tag)) {
      isSvgTag = true;
    } else if (PASCAL_TAG_RE.test(node.tag) && !FORBIDDEN_IDENTIFIER_NAMES.has(node.tag)) {
      if (allowedComponents && !allowedComponents.has(node.tag)) {
        diagnostics.push({
          path: `${path}.tag`,
          code: "UNREGISTERED_VNODE_TAG",
          message: `Component "${node.tag}" is not registered in the active catalog.`,
        });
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
        for (const [key, val] of Object.entries(node.props)) {
          if (isSvgTag) {
            if (!ALLOWED_SVG_PROPS.has(key)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: "FORBIDDEN_VNODE_PROP",
                message: `SVG prop "${key}" is not in the controlled SVG whitelist.`,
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
            validatePropValue(key, val, `${path}.props.${key}`, 0, diagnostics);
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
        for (const [evKey, handlerId] of Object.entries(node.events)) {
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

    if (node.slots !== undefined) {
      if (!isPlainObject(node.slots)) {
        diagnostics.push({
          path: `${path}.slots`,
          code: "INVALID_VNODE_SLOTS",
          message: "`slots` must be a map of slotName -> VNode[].",
        });
      } else {
        for (const [slotName, slotNodes] of Object.entries(node.slots)) {
          if (
            !SAFE_SLOT_KEY_RE.test(slotName) ||
            FORBIDDEN_IDENTIFIER_NAMES.has(slotName) ||
            !Array.isArray(slotNodes)
          ) {
            diagnostics.push({
              path: `${path}.slots.${slotName}`,
              code: "INVALID_VNODE_SLOTS",
              message: `Slot "${slotName}" must be a valid slot identifier mapping to VNode[].`,
            });
            continue;
          }
          for (let i = 0; i < slotNodes.length; i++) {
            visit(slotNodes[i], `${path}.slots.${slotName}[${i}]`, depth + 1);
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
        for (let i = 0; i < node.children.length; i++) {
          visit(node.children[i], `${path}.children[${i}]`, depth + 1);
        }
      }
    }
  }

  visit(root, "$", 0);

  return diagnostics.length === 0
    ? { ok: true, diagnostics: [] }
    : { ok: false, diagnostics };
}

export function extractSlotNames(element: VElement): string[] {
  return element.slots
    ? Object.keys(element.slots).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    : [];
}

export function collectVNodeIds(root: VNode): string[] {
  const ids: string[] = [];
  function walk(node: VNode): void {
    if (typeof node === "string") return;
    ids.push(node.id);
    if (node.slots) {
      for (const slotName of Object.keys(node.slots).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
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
