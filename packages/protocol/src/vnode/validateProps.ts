import {
  MAX_JSON_PROP_DEPTH,
  MAX_JSON_PROP_NODES,
} from "../constants.js";
import { inlineImage, sanitizeStyleObject } from "../css.js";
import type { CssShapeBudget } from "../css.js";
import type {
  SchemaDiagnostic,
  VNodeComponentPolicy,
  VNodePropSchema,
} from "../types.js";
import { hasLoneSurrogate, isPlainObject } from "../value.js";
import { ALLOWED_SVG_PROPS, ID_LIST_HTML_ATTRS, MAX_FRAME_PROP_CHARS, MAX_VNODE_ARRAY_PROP_LENGTH, MAX_VNODE_KEYS_PER_MAP, MAX_VNODE_STRING_PROP_LENGTH, PASSTHROUGH_IMAGE_PROPS, PASSTHROUGH_URL_PROPS, VNODE_DIAGNOSTIC_CODE } from './allowlists.js';
import type { VNodeLimits } from './allowlists.js';
import {
  hasArrayIndexAccessor,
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

export function validateCatalogPropValue(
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
        code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
        message: `Prop "${key}" must be a valid Unicode string (<= ${MAX_VNODE_STRING_PROP_LENGTH} chars).`,
      });
    }
    return;
  }

  if (propSchema === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      diagnostics.push({
        path,
        code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
        message: `Prop "${key}" must be a finite number.`,
      });
    }
    return;
  }

  if (propSchema === "boolean") {
    if (typeof value !== "boolean") {
      diagnostics.push({
        path,
        code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
        message: `Prop "${key}" must be a boolean.`,
      });
    }
    return;
  }

  if (propSchema === "url") {
    if (typeof value !== "string" || !isSafeHttpUrl(value)) {
      diagnostics.push({
        path,
        code: VNODE_DIAGNOSTIC_CODE.UNSAFE_VNODE_URL,
        message: `Prop "${key}" requires a safe http(s) URL string.`,
      });
    }
    return;
  }

  if (isPlainObject(propSchema) && "enum" in propSchema && Array.isArray(propSchema.enum)) {
    if (typeof value !== "string" || !propSchema.enum.includes(value)) {
      diagnostics.push({
        path,
        code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
        message: `Prop "${key}" must be one of the declared enum values.`,
      });
    }
    return;
  }

  if (propSchema === "json") {
    if (!isValidBoundedJsonProp(value)) {
      diagnostics.push({
        path,
        code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
        message: `Prop "${key}" must be a bounded JSON-safe value (depth <= ${MAX_JSON_PROP_DEPTH}, nodes <= ${MAX_JSON_PROP_NODES}).`,
      });
    }
    return;
  }

  if (isPlainObject(propSchema) && "arrayOf" in propSchema && typeof propSchema.arrayOf === "string") {
    const elemType = propSchema.arrayOf;
    if (
      !Array.isArray(value) ||
      value.length > MAX_VNODE_ARRAY_PROP_LENGTH ||
      (elemType !== "string" && elemType !== "number" && elemType !== "boolean" && elemType !== "json")
    ) {
      diagnostics.push({
        path,
        code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
        message: `Prop "${key}" must be an array of ${elemType} values.`,
      });
      return;
    }
    for (let i = 0; i < value.length; i++) {
      if (hasArrayIndexAccessor(value, i)) {
        diagnostics.push({
          path: `${path}[${i}]`,
          code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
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
            : elemType === "boolean"
              ? typeof item === "boolean"
              : isValidBoundedJsonProp(item);
      if (!valid) {
        diagnostics.push({
          path: `${path}[${i}]`,
          code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_PROP_VALUE,
          message: `Prop "${key}[${i}]" must be a valid ${elemType}.`,
        });
        if (diagnostics.length >= 20) return;
      }
    }
    return;
  }

  diagnostics.push({
    path,
    code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_CATALOG,
    message: `Catalog prop schema for "${key}" is invalid.`,
  });
}

export interface ElementPropValidationContext {
  readonly node: Record<string, unknown>;
  readonly path: string;
  readonly isSvgTag: boolean;
  readonly isHtmlTag: boolean;
  readonly componentPolicy: VNodeComponentPolicy | null;
  readonly limits: VNodeLimits;
  readonly shapeBudget: CssShapeBudget;
  readonly diagnostics: SchemaDiagnostic[];
  framePropChars: number;
}

export function validateElementProps(ctx: ElementPropValidationContext): void {
  const { node, path, isSvgTag, isHtmlTag, componentPolicy, limits, shapeBudget, diagnostics } = ctx;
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
            if (!componentPolicy) {
              continue;
            }
            // Registered catalog components may accept optional sanitized `style` and `className`
            // unless `$forbidAuthorStyle: true` (e.g. `<HostSecretInput>`).
            if (key === "style" && !Object.hasOwn(componentPolicy, "style")) {
              if (componentPolicy.$forbidAuthorStyle) {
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
            if (key === "className" && !Object.hasOwn(componentPolicy, "className")) {
              if (componentPolicy.$forbidAuthorStyle) {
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
            if (componentPolicy.$passthrough === true && !Object.hasOwn(componentPolicy, key)) {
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
              continue;
            }
            if (!Object.hasOwn(componentPolicy, key)) {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: VNODE_DIAGNOSTIC_CODE.UNDECLARED_VNODE_PROP,
                message: `Prop "${key}" is not declared in catalog schema for "${String(node.tag)}".`,
              });
              continue;
            }
            const propSchema = componentPolicy[key];
            if (!propSchema || Array.isArray(propSchema) || typeof propSchema === "boolean") {
              diagnostics.push({
                path: `${path}.props.${key}`,
                code: VNODE_DIAGNOSTIC_CODE.INVALID_VNODE_CATALOG,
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

  ctx.framePropChars = framePropChars;
}
