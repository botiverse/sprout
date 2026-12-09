import { inlineImage, sanitizeStyleObject } from "../css.js";
import type { CssShapeBudget } from "../css.js";
import type { HostComponentRules, SchemaDiagnostic } from "../types.js";
import { hasLoneSurrogate, isPlainObject } from "../value.js";
import {
  ALLOWED_SVG_PROPS,
  ID_LIST_HTML_ATTRS,
  MAX_FRAME_PROP_CHARS,
  MAX_VNODE_KEYS_PER_MAP,
  PASSTHROUGH_IMAGE_PROPS,
  PASSTHROUGH_URL_PROPS,
  VNODE_DIAGNOSTIC_CODE,
} from "./allowlists.js";
import type { VNodeLimits } from "./allowlists.js";
import {
  hasOwnAccessor,
  isSafeElementId,
  isSafeHtmlAttrKey,
  isSafeHtmlPropValue,
  isSafeHttpUrl,
  isSafeSvgPropValue,
  isSafeVNodePropKey,
  isValidBoundedJsonProp,
  measureVNodePropChars,
} from "./helpers.js";

export interface ElementPropValidationContext {
  readonly node: Record<string, unknown>;
  readonly path: string;
  readonly isSvgTag: boolean;
  readonly isHtmlTag: boolean;
  readonly componentRules: HostComponentRules | null;
  readonly limits: VNodeLimits;
  readonly shapeBudget: CssShapeBudget;
  readonly diagnostics: SchemaDiagnostic[];
  framePropChars: number;
}

export function validateElementProps(ctx: ElementPropValidationContext): void {
  const { node, path, isSvgTag, isHtmlTag, componentRules, limits, shapeBudget, diagnostics } = ctx;
  let framePropChars = ctx.framePropChars;
    if (node.props !== undefined) {
      if (!isPlainObject(node.props)) {
        diagnostics.push({
          path: `${path}.props`,
          code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROPS,
          message: "`props` must be a plain object.",
        });
      } else {
        const propKeys = Object.getOwnPropertyNames(node.props);
        if (propKeys.length > MAX_VNODE_KEYS_PER_MAP) {
          diagnostics.push({
            path: `${path}.props`,
            code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROPS,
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
              code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROPS,
              message: `Prop "${key}" must be a plain data property.`,
            });
            continue;
          }
          const val = node.props[key];
          framePropChars += measureVNodePropChars(val);
          if (framePropChars > MAX_FRAME_PROP_CHARS) {
            diagnostics.push({
              path: `${path}.props.${key}`,
              code: VNODE_DIAGNOSTIC_CODE.VNODE_MAX_PROPS,
              message: `Card exceeds max total prop char budget (${MAX_FRAME_PROP_CHARS} chars).`,
            });
            break;
          }
          if (isSvgTag) {
            if (!ALLOWED_SVG_PROPS.has(key) || (node.tag === "svg" && key === "transform")) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_PROP,
                message: `SVG prop "${key}" is not allowed on <${String(node.tag)}>.`,
              });
              continue;
            }
            if (!isSafeSvgPropValue(key, val, String(node.tag), shapeBudget)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
                message: `SVG prop "${key}" has an unsafe or unsupported value.`,
              });
            }
          } else if (isHtmlTag) {
            if (node.tag === "style") {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_PROP,
                message: `Props are not allowed on <style>.`,
              });
              continue;
            }
            if (!isSafeHtmlAttrKey(key)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_PROP,
                message: `HTML attribute "${key}" is not allowed on <${String(node.tag)}>.`,
              });
              continue;
            }
            if (
              !isSafeHtmlPropValue(String(node.tag), key, val, {
                allowExternalImageUrls: limits.allowExternalImageUrls,
                shapeBudget,
              })
            ) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: key === "href" || key === "src" || key === "cite" ? "UNSAFE_VNODE_URL" : "INVALID_VNODE_PROP_VALUE",
                message: `HTML attribute "${key}" on <${String(node.tag)}> has an unsafe or unsupported value.`,
              });
            }
          } else {
            if (!isSafeVNodePropKey(key)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_PROP,
                message: `Prop "${key}" is forbidden on VElement.`,
              });
              continue;
            }
            if (!componentRules) {
              continue;
            }
            // Registered host components accept optional sanitized `style` and `className`
            // unless `$forbidAuthorStyle: true` (e.g. `<HostSecretInput>`).
            if (key === "style") {
              if (componentRules.$forbidAuthorStyle) {
                diagnostics.push({
                  path: `${path}.props.style`,
                  code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_PROP,
                  message: `Author "style" is forbidden on <${String(node.tag)}>.`,
                });
                continue;
              }
              const res = sanitizeStyleObject(val, { shapeBudget });
              if (!res || res.truncated || res.dropped.length > 0) {
                diagnostics.push({
                  path: `${path}.props.style`,
                  code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
                  message: `Prop "style" on <${String(node.tag)}> must be a safe CSS style object.`,
                });
              }
              continue;
            }
            if (key === "className") {
              if (componentRules.$forbidAuthorStyle) {
                diagnostics.push({
                  path: `${path}.props.className`,
                  code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_PROP,
                  message: `Author "className" is forbidden on <${String(node.tag)}>.`,
                });
                continue;
              }
              if (typeof val !== "string" || val.length > 2_048 || hasLoneSurrogate(val)) {
                diagnostics.push({
                  path: `${path}.props.className`,
                  code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
                  message: `Prop "className" on <${String(node.tag)}> must be a valid string.`,
                });
              }
              continue;
            }
            if (key === "type" && typeof val === "string" && val.toLowerCase() === "password") {
              diagnostics.push({
                path: `${path}.props.type`,
                code: VNODE_DIAGNOSTIC_CODE.FORBIDDEN_VNODE_PROP,
                message: `type="password" is forbidden on <${String(node.tag)}>; use host-trusted <HostSecretInput>.`,
              });
              continue;
            }
            if (PASSTHROUGH_URL_PROPS.has(key)) {
              if (typeof val !== "string" || !isSafeHttpUrl(val)) {
                diagnostics.push({
                  path: `${path}.props.${key}`,
                  code: VNODE_DIAGNOSTIC_CODE.UNSAFE_VNODE_URL,
                  message: `Prop "${key}" on <${String(node.tag)}> requires a safe http(s) URL.`,
                });
              }
            } else if (PASSTHROUGH_IMAGE_PROPS.has(key)) {
              const okImg =
                typeof val === "string" &&
                (inlineImage(val) !== undefined ||
                  (limits.allowExternalImageUrls === true && isSafeHttpUrl(val)));
              if (!okImg) {
                diagnostics.push({
                  path: `${path}.props.${key}`,
                  code: VNODE_DIAGNOSTIC_CODE.UNSAFE_VNODE_URL,
                  message: `Image prop "${key}" on <${String(node.tag)}> requires an inline or allowlisted image.`,
                });
              }
            } else if (key === "id" || key === "name") {
              if (typeof val !== "string" || !isSafeElementId(val)) {
                diagnostics.push({
                  path: `${path}.props.${key}`,
                  code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
                  message: `Prop "${key}" on <${String(node.tag)}> must be a safe element ID.`,
                });
              }
            } else if (ID_LIST_HTML_ATTRS.has(key)) {
              if (
                typeof val !== "string" ||
                val.length > 1_024 ||
                !val.split(/\s+/).filter(Boolean).every((id) => isSafeElementId(id))
              ) {
                diagnostics.push({
                  path: `${path}.props.${key}`,
                  code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
                  message: `Prop "${key}" on <${String(node.tag)}> must list safe element IDs.`,
                });
              }
            } else if (!isValidBoundedJsonProp(val)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
                message: `Prop "${key}" on <${String(node.tag)}> must be a bounded JSON-safe value.`,
              });
            }
          }
        }
      }
    }

  ctx.framePropChars = framePropChars;
}
