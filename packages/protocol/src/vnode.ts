import { MAX_VNODE_COUNT, MAX_VNODE_DEPTH } from "./constants.js";
import type { SchemaDiagnostic, SchemaValidationResult, VElement, VNode } from "./types.js";
import { isPlainObject, isSafeRecordKey } from "./value.js";

/** Tags forbidden in Tier 1 VNode trees (no arbitrary raw HTML/CSS/script injection). */
export const FORBIDDEN_VNODE_TAGS: ReadonlySet<string> = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "link",
  "meta",
  "base",
  "portal",
  "style",
]);

/** Props forbidden in Tier 1 VNode trees. */
export const FORBIDDEN_VNODE_PROPS: ReadonlySet<string> = new Set([
  "dangerouslysetinnerhtml",
  "innerhtml",
  "outerhtml",
  "srcdoc",
  "formaction",
  "action",
  "nonce",
]);

const CAMEL_EVENT_PROP_RE = /^on[A-Z]/;
const HTML_EVENT_ATTR_RE =
  /^on(?:abort|afterprint|animation|auxclick|before|blur|cancel|canplay|change|click|close|contextmenu|copy|cuechange|cut|dblclick|drag|drop|durationchange|emptied|ended|error|focus|formdata|fullscreen|gotpointercapture|hashchange|input|invalid|key|languagechange|load|lostpointercapture|message|mouse|offline|online|page|paste|pause|play|pointer|popstate|progress|ratechange|rejectionhandled|reset|resize|scroll|search|securitypolicyviolation|seek|select|slotchange|stalled|storage|submit|suspend|timeupdate|toggle|touch|transition|unhandledrejection|unload|volumechange|waiting|webkit|wheel)/;

export function isSafeVNodePropKey(key: string): boolean {
  if (!isSafeRecordKey(key)) return false;
  const lower = key.toLowerCase();
  if (FORBIDDEN_VNODE_PROPS.has(lower)) return false;
  // Event handlers MUST travel via `events` (handler IDs), never inline props.
  if (CAMEL_EVENT_PROP_RE.test(key) || HTML_EVENT_ATTR_RE.test(lower)) return false;
  return true;
}

export interface VNodeLimits {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
}

/**
 * Validates a Tier 1 VNode tree (including recursive named `slots` and `children`)
 * against depth, node count, and forbidden tag/prop invariants.
 */
export function validateVNodeTree(
  root: unknown,
  limits: VNodeLimits = {},
): SchemaValidationResult {
  const maxDepth = limits.maxDepth ?? MAX_VNODE_DEPTH;
  const maxNodes = limits.maxNodes ?? MAX_VNODE_COUNT;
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

    if (typeof node.id !== "string" || node.id.length === 0) {
      diagnostics.push({
        path: `${path}.id`,
        code: "INVALID_VNODE_ID",
        message: "VElement requires a non-empty string `id`.",
      });
    }

    if (typeof node.tag !== "string" || node.tag.length === 0) {
      diagnostics.push({
        path: `${path}.tag`,
        code: "INVALID_VNODE_TAG",
        message: "VElement requires a non-empty string `tag`.",
      });
    } else if (FORBIDDEN_VNODE_TAGS.has(node.tag.toLowerCase())) {
      diagnostics.push({
        path: `${path}.tag`,
        code: "FORBIDDEN_VNODE_TAG",
        message: `Tag "${node.tag}" is forbidden in Tier 1 VNode trees.`,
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
        for (const key of Object.keys(node.props)) {
          if (!isSafeVNodePropKey(key)) {
            diagnostics.push({
              path: `${path}.props.${key}`,
              code: "FORBIDDEN_VNODE_PROP",
              message: `Prop "${key}" is forbidden on VElement.`,
            });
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
          if (!isSafeRecordKey(evKey) || typeof handlerId !== "string" || handlerId.length === 0) {
            diagnostics.push({
              path: `${path}.events.${evKey}`,
              code: "INVALID_VNODE_EVENTS",
              message: `Event "${evKey}" must map to a non-empty handlerId string.`,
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
          if (!isSafeRecordKey(slotName) || !Array.isArray(slotNodes)) {
            diagnostics.push({
              path: `${path}.slots.${slotName}`,
              code: "INVALID_VNODE_SLOTS",
              message: `Slot "${slotName}" must be an array of VNodes.`,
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
  return element.slots ? Object.keys(element.slots).sort() : [];
}

export function collectVNodeIds(root: VNode): string[] {
  const ids: string[] = [];
  function walk(node: VNode): void {
    if (typeof node === "string") return;
    ids.push(node.id);
    if (node.slots) {
      for (const slotNodes of Object.values(node.slots)) {
        for (const child of slotNodes) walk(child);
      }
    }
    if (node.children) {
      for (const child of node.children) walk(child);
    }
  }
  walk(root);
  return ids;
}
