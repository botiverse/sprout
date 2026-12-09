import {
  FORBIDDEN_IDENTIFIER_NAMES,
  MAX_FRAME_TEXT_CHARS,
  MAX_TEXT_NODE_CHARS,
  MAX_VNODE_COUNT,
  MAX_VNODE_DEPTH,
} from "../constants.js";
import {
  MAX_CSS_SHAPE_TOTAL_CHARS,
  MAX_STYLE_TEXT,
  scopeCss,
} from "../css.js";
import type { CssShapeBudget } from "../css.js";
import type {
  ComponentRegistryPolicy,
  HostComponentRules,
  SchemaDiagnostic,
  SchemaValidationResult,
} from "../types.js";
import { hasLoneSurrogate, isPlainObject } from "../value.js";
import { ALLOWED_HTML_TAGS, ALLOWED_VNODE_ELEMENT_KEYS, CONTROLLED_SVG_TAGS, MAX_SVG_USE_EXPANDED, MAX_VNODE_KEYS_PER_MAP, PASCAL_TAG_RE, SAFE_ID_RE, SAFE_SLOT_KEY_RE, TEXT_ONLY_HTML_TAGS, VNODE_DIAGNOSTIC_CODE, VOID_HTML_TAGS, isAllowedVNodeEvent } from './allowlists.js';
import type { VNodeLimits } from './allowlists.js';
import {
  hasAnyOwnAccessor,
  hasArrayIndexAccessor,
  hasOwnAccessor,
} from "./helpers.js";
import { analyzeSvgRefGraph } from "./svgRefs.js";
import { validateElementProps } from "./validateProps.js";

export function validateVNodeTree(
  root: unknown,
  components: ComponentRegistryPolicy = {},
  limits: VNodeLimits = {},
): SchemaValidationResult {
  if (!isPlainObject(components)) {
    return {
      ok: false,
      diagnostics: [
        {
          path: "$",
          code: VNODE_DIAGNOSTIC_CODE.INVALID_COMPONENT_REGISTRY,
          message: "Component registry must be a plain map of ComponentName -> HostComponentRules.",
        },
      ],
    };
  }

  const maxDepth = limits.maxDepth ?? MAX_VNODE_DEPTH;
  const maxNodes = limits.maxNodes ?? MAX_VNODE_COUNT;
  const shapeBudget: CssShapeBudget = limits.shapeBudget ?? { used: 0, limit: MAX_CSS_SHAPE_TOTAL_CHARS };
  const diagnostics: SchemaDiagnostic[] = [];
  let nodeCount = 0;
  let frameTextChars = 0;
  let frameStyleChars = 0;
  let framePropChars = 0;

  function visit(
    node: unknown,
    path: string,
    depth: number,
    inSvg: boolean,
    inForm: boolean,
    parentTag: string | null,
    ancestors: readonly string[],
  ): void {
    if (diagnostics.length >= 20) return;
    if (depth > maxDepth) {
      diagnostics.push({
        path,
        code: VNODE_DIAGNOSTIC_CODE.VNODE_MAX_DEPTH,
        message: `VNode tree exceeds max depth ${maxDepth}.`,
      });
      return;
    }

    nodeCount++;
    if (nodeCount > maxNodes) {
      diagnostics.push({
        path,
        code: VNODE_DIAGNOSTIC_CODE.VNODE_MAX_NODES,
        message: `VNode tree exceeds max node count ${maxNodes}.`,
      });
      return;
    }

    if (typeof node === "string") {
      if (hasLoneSurrogate(node)) {
        diagnostics.push({
          path,
          code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE,
          message: "Text VNode contains an unpaired UTF-16 surrogate.",
        });
      } else if (node.length > MAX_TEXT_NODE_CHARS) {
        diagnostics.push({
          path,
          code: VNODE_DIAGNOSTIC_CODE.VNODE_MAX_TEXT,
          message: `Text VNode exceeds max length (${MAX_TEXT_NODE_CHARS} chars).`,
        });
      } else if (frameTextChars + node.length > MAX_FRAME_TEXT_CHARS) {
        diagnostics.push({
          path,
          code: VNODE_DIAGNOSTIC_CODE.VNODE_MAX_TEXT,
          message: `Card exceeds max total text budget (${MAX_FRAME_TEXT_CHARS} chars).`,
        });
      } else {
        frameTextChars += node.length;
      }
      return;
    }

    if (!isPlainObject(node)) {
      diagnostics.push({
        path,
        code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE,
        message: "VNode must be a string or VElement object.",
      });
      return;
    }

    for (const k of Object.getOwnPropertyNames(node)) {
      if (hasOwnAccessor(node, k)) {
        diagnostics.push({
          path: `${path}.${k}`,
          code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE,
          message: `VElement property "${k}" must be a plain data property.`,
        });
        return;
      }
      if (!ALLOWED_VNODE_ELEMENT_KEYS.has(k)) {
        diagnostics.push({
          path: `${path}.${k}`,
          code: VNODE_DIAGNOSTIC_CODE.UNKNOWN_VNODE_KEY,
          message: `Unknown VElement property "${k}".`,
        });
      }
    }

    if (typeof node.id !== "string" || !SAFE_ID_RE.test(node.id)) {
      diagnostics.push({
        path: `${path}.id`,
        code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_ID,
        message: "VElement requires a valid identifier `id`.",
      });
    }

    let isSvgTag = false;
    let isHtmlTag = false;
    let componentRules: HostComponentRules | null = null;
    let validTagForAncestry: string | null = null;

    if (typeof node.tag !== "string" || node.tag.length === 0) {
      diagnostics.push({
        path: `${path}.tag`,
        code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_TAG,
        message: "VElement requires a non-empty string `tag`.",
      });
    } else if (CONTROLLED_SVG_TAGS.has(node.tag)) {
      if (node.tag !== "svg" && !inSvg) {
        diagnostics.push({
          path: `${path}.tag`,
          code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_TAG,
          message: `SVG child tag "${node.tag}" is only allowed inside <svg>.`,
        });
      } else {
        isSvgTag = true;
      }
    } else if (ALLOWED_HTML_TAGS.has(node.tag)) {
      if (inSvg) {
        diagnostics.push({
          path: `${path}.tag`,
          code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_TAG,
          message: `HTML tag "${node.tag}" is not allowed inside <svg>.`,
        });
      } else if (node.tag === "form" && inForm) {
        diagnostics.push({
          path: `${path}.tag`,
          code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_TAG,
          message: "Nested <form> inside <form> is not allowed.",
        });
      } else {
        isHtmlTag = true;
      }
    } else if (PASCAL_TAG_RE.test(node.tag) && !FORBIDDEN_IDENTIFIER_NAMES.has(node.tag)) {
      if (inSvg) {
        diagnostics.push({
          path: `${path}.tag`,
          code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_TAG,
          message: `Component "${node.tag}" is not allowed inside <svg>.`,
        });
      } else if (!Object.hasOwn(components, node.tag) || !isPlainObject(components[node.tag])) {
        diagnostics.push({
          path: `${path}.tag`,
          code: VNODE_DIAGNOSTIC_CODE.UNREGISTERED_VNODE_TAG,
          message: `Component "${node.tag}" is not registered by the host.`,
        });
      } else {
        const rules = components[node.tag]!;
        componentRules = rules;
        let parentOk = true;
        if (Array.isArray(rules.$parent)) {
          if (!parentTag || !rules.$parent.includes(parentTag)) {
            parentOk = false;
            diagnostics.push({
              path: `${path}.tag`,
              code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PARENT,
              message: `Component "${node.tag}" requires a direct parent of: ${rules.$parent.join(", ")}.`,
            });
          }
        }
        if (Array.isArray(rules.$ancestor)) {
          if (!rules.$ancestor.some((req) => ancestors.includes(req))) {
            parentOk = false;
            diagnostics.push({
              path: `${path}.tag`,
              code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PARENT,
              message: `Component "${node.tag}" requires an ancestor of: ${rules.$ancestor.join(", ")}.`,
            });
          }
        }
        if (rules.$forbidFormAncestor && inForm) {
          parentOk = false;
          diagnostics.push({
            path: `${path}.tag`,
            code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PARENT,
            message: `Component "${node.tag}" is not allowed inside an author <form>.`,
          });
        }
        if (parentOk) {
          validTagForAncestry = node.tag;
        }
      }
    } else {
      diagnostics.push({
        path: `${path}.tag`,
        code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_TAG,
        message: `Tag "${node.tag}" is not allowed in Sprout V2 VNode trees.`,
      });
    }

    if (node.props !== undefined) {
      const propCtx = {
        node,
        path,
        isSvgTag,
        isHtmlTag,
        componentRules,
        limits,
        shapeBudget,
        diagnostics,
        framePropChars,
      };
      validateElementProps(propCtx);
      framePropChars = propCtx.framePropChars;
    }

    if (node.events !== undefined) {
      if (isSvgTag || node.tag === "style" || componentRules?.$forbidEvents) {
        diagnostics.push({
          path: `${path}.events`,
          code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_EVENTS,
          message: `Events are not allowed on <${String(node.tag)}>.`,
        });
      } else if (!isPlainObject(node.events)) {
        diagnostics.push({
          path: `${path}.events`,
          code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_EVENTS,
          message: "`events` must be a plain map of eventName -> handlerId.",
        });
      } else {
        const evKeys = Object.getOwnPropertyNames(node.events);
        if (evKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          diagnostics.push({
            path: `${path}.events`,
            code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_EVENTS,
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
              code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_EVENTS,
              message: `Event "${evKey}" must be a plain data property.`,
            });
            continue;
          }
          const handlerId = node.events[evKey];
          if (
            !isAllowedVNodeEvent(evKey) ||
            FORBIDDEN_IDENTIFIER_NAMES.has(evKey) ||
            typeof handlerId !== "string" ||
            !SAFE_ID_RE.test(handlerId)
          ) {
            diagnostics.push({
              path: `${path}.events.${evKey}`,
              code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_EVENTS,
              message: `Event "${evKey}" is not an allowed interaction event or maps to an invalid handlerId.`,
            });
          }
        }
      }
    }

    const nextInSvg = inSvg || isSvgTag;
    const nextInForm = inForm || (isHtmlTag && node.tag === "form");
    const nextParentTag = validTagForAncestry;
    const nextAncestors = validTagForAncestry ? [...ancestors, validTagForAncestry] : ancestors;

    if (node.slots !== undefined) {
      if (isSvgTag || isHtmlTag || !isPlainObject(node.slots)) {
        diagnostics.push({
          path: `${path}.slots`,
          code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_SLOTS,
          message: "`slots` must be a map of slotName -> VNode[] on registered host components.",
        });
      } else {
        const allowedSlots = Array.isArray(componentRules?.$slots) ? componentRules.$slots : null;
        const slotKeys = Object.getOwnPropertyNames(node.slots);
        if (slotKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          diagnostics.push({
            path: `${path}.slots`,
            code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_SLOTS,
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
              code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_SLOTS,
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
              code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_SLOTS,
              message: `Slot "${slotName}" is not permitted or must map to VNode[].`,
            });
            continue;
          }
          for (let i = 0; i < slotNodes.length; i++) {
            if (diagnostics.length >= 20 || nodeCount > maxNodes) break;
            if (hasArrayIndexAccessor(slotNodes, i)) {
              diagnostics.push({
                path: `${path}.slots.${slotName}[${i}]`,
                code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE,
                message: `Slot "${slotName}[${i}]" must be a plain data element.`,
              });
              continue;
            }
            visit(
              slotNodes[i],
              `${path}.slots.${slotName}[${i}]`,
              depth + 1,
              false,
              nextInForm,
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
          code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_CHILDREN,
          message: "`children` must be an array of VNodes.",
        });
      } else if (isHtmlTag && VOID_HTML_TAGS.has(String(node.tag)) && node.children.length > 0) {
        diagnostics.push({
          path: `${path}.children`,
          code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_CHILD,
          message: `Void HTML element <${String(node.tag)}> cannot have children.`,
        });
      } else if (isHtmlTag && TEXT_ONLY_HTML_TAGS.has(String(node.tag))) {
        let cssCombined = "";
        for (let i = 0; i < node.children.length; i++) {
          if (diagnostics.length >= 20) break;
          // P0-1: Always charge TEXT_ONLY_HTML_TAGS children against `nodeCount` and text budgets!
          nodeCount++;
          if (nodeCount > maxNodes) {
            diagnostics.push({
              path: `${path}.children[${i}]`,
              code: VNODE_DIAGNOSTIC_CODE.VNODE_MAX_NODES,
              message: `VNode tree exceeds max node count ${maxNodes}.`,
            });
            break;
          }
          if (hasArrayIndexAccessor(node.children, i)) {
            diagnostics.push({
              path: `${path}.children[${i}]`,
              code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE,
              message: `Child at index ${i} must be a plain data element.`,
            });
            continue;
          }
          const child = node.children[i];
          if (typeof child !== "string" || hasLoneSurrogate(child)) {
            diagnostics.push({
              path: `${path}.children[${i}]`,
              code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_CHILD,
              message: `<${String(node.tag)}> permits plain string children only.`,
            });
            continue;
          }
          if (node.tag === "style") {
            cssCombined += child;
            frameStyleChars += child.length;
            if (cssCombined.length > MAX_STYLE_TEXT || frameStyleChars > MAX_STYLE_TEXT * 2) {
              diagnostics.push({
                path: `${path}.children`,
                code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_STYLE,
                message: "<style> exceeds stylesheet size budget.",
              });
              break;
            }
          } else {
            if (child.length > MAX_TEXT_NODE_CHARS || frameTextChars + child.length > MAX_FRAME_TEXT_CHARS) {
              diagnostics.push({
                path: `${path}.children[${i}]`,
                code: VNODE_DIAGNOSTIC_CODE.VNODE_MAX_TEXT,
                message: `Text inside <${String(node.tag)}> exceeds text budget.`,
              });
              break;
            }
            frameTextChars += child.length;
          }
        }
        if (node.tag === "style" && cssCombined.length > 0 && cssCombined.length <= MAX_STYLE_TEXT) {
          if (
            scopeCss(cssCombined, "", "", undefined, undefined, undefined, shapeBudget).droppedCount > 0
          ) {
            diagnostics.push({
              path: `${path}.children`,
              code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_STYLE,
              message: "<style> contains unsafe, forbidden, or oversized CSS.",
            });
          }
        }
      } else {
        const allowedChildren = Array.isArray(componentRules?.$children)
          ? componentRules.$children
          : null;
        for (let i = 0; i < node.children.length; i++) {
          if (diagnostics.length >= 20 || nodeCount > maxNodes) break;
          if (hasArrayIndexAccessor(node.children, i)) {
            diagnostics.push({
              path: `${path}.children[${i}]`,
              code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE,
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
                  code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_CHILD,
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
                code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_CHILD,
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
            nextInForm,
            nextParentTag,
            nextAncestors,
          );
        }
      }
    }
  }

  try {
    visit(root, "$", 0, false, false, null, []);
    if (diagnostics.length < 20 && !limits.skipSvgRefGraph) {
      const svgGraph = analyzeSvgRefGraph(root, limits.scopePrefix ?? "");
      if (svgGraph.hasDuplicateId) {
        diagnostics.push({
          path: "$",
          code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
          message: "Duplicate element `id` attributes are not allowed within a Sprout card.",
        });
      }
      if (svgGraph.hasUnsafeSvgRef) {
        diagnostics.push({
          path: "$",
          code: VNODE_DIAGNOSTIC_CODE.VNODE_MAX_NODES,
          message: `SVG tree contains unresolved, cyclic, or oversized SVG <use>/clipPath references (max ${MAX_SVG_USE_EXPANDED} expanded cost).`,
        });
      }
    }
  } catch {
    diagnostics.push({
      path: "$",
      code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE,
      message: "VNode threw during validation.",
    });
  }

  return diagnostics.length === 0
    ? { ok: true, diagnostics: [] }
    : { ok: false, diagnostics };
}

