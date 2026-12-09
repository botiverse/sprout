import {
  CSS_SHAPE_PROPERTIES,
  MAX_CSS_SHAPE_TOTAL_CHARS,
  MAX_STYLE_PROPS,
  MAX_STYLE_VALUE_CHARS,
  defaultScopeId,
  stripVendorPrefix,
} from "./constants.js";
import { canonicalizeInlineStyleKey } from "./properties.js";
import { serializeTokens } from "./serialize.js";
import { tokenizeCss } from "./tokenizer.js";
import { validateAndRewriteValueTokens } from "./values.js";

export interface CssShapeBudget {
  used: number;
  readonly limit: number;
}

export interface SanitizeStyleOptions {
  readonly scopePrefix?: string;
  readonly idScope?: (rawId: string) => string | null;
  readonly urlIdFilter?: (rawId: string) => boolean;
  readonly keyframes?: readonly string[];
  readonly maxProps?: number;
  readonly allowLocalHash?: boolean;
  /** Optional shared card-wide budget for CSS `path()` / `polygon()` / `shape()` geometry chars. */
  readonly shapeBudget?: CssShapeBudget;
}

export interface SanitizeStyleResult {
  readonly style: Record<string, string | number>;
  readonly dropped: string[];
  readonly truncated: boolean;
}

export function sanitizeStyleObject(
  rawStyle: unknown,
  options: SanitizeStyleOptions = {},
): SanitizeStyleResult | null {
  if (typeof rawStyle !== "object" || rawStyle === null || Array.isArray(rawStyle)) return null;
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(rawStyle);
  } catch {
    return null;
  }
  if (proto !== Object.prototype && proto !== null) return null;

  const maxProps = options.maxProps ?? MAX_STYLE_PROPS;
  const scopePrefix = options.scopePrefix ?? "";
  const idScope = options.idScope ?? ((id: string) => defaultScopeId(scopePrefix, id));
  const kfSet =
    options.keyframes && options.keyframes.length > 0 ? new Set(options.keyframes) : undefined;
  const allowLocalHash = options.allowLocalHash !== false;

  const out: Record<string, string | number> = {};
  const dropped: string[] = [];
  let truncated = false;
  let kept = 0;
  const shapeBudget = options.shapeBudget ?? { used: 0, limit: MAX_CSS_SHAPE_TOTAL_CHARS };

  let keys: string[];
  try {
    keys = Object.keys(rawStyle);
  } catch {
    return null;
  }

  for (const key of keys) {
    if (kept >= maxProps) {
      truncated = true;
      break;
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(rawStyle, key);
    } catch {
      dropped.push(key);
      continue;
    }
    if (!desc || !("value" in desc)) {
      dropped.push(key);
      continue;
    }
    const rawVal = desc.value;
    if (rawVal === undefined || rawVal === null) continue;
    const canon = canonicalizeInlineStyleKey(key);
    if (!canon) {
      dropped.push(key);
      continue;
    }
    const { kebab: normProp, outKey } = canon;
    const baseProp = stripVendorPrefix(normProp);

    if (typeof rawVal === "number") {
      if (Number.isFinite(rawVal)) {
        out[outKey] = rawVal;
        kept++;
      } else {
        dropped.push(key);
      }
      continue;
    }
    if (typeof rawVal !== "string") {
      dropped.push(key);
      continue;
    }
    if (rawVal.length > MAX_STYLE_VALUE_CHARS) {
      dropped.push(key);
      continue;
    }

    const tokRes = tokenizeCss(rawVal);
    if (!tokRes.ok) {
      dropped.push(key);
      continue;
    }
    const isAnim = baseProp === "animation" || baseProp === "animation-name";
    const rewritten = validateAndRewriteValueTokens(tokRes.tokens, {
      allowLocalHash,
      allowImportant: false,
      idScope,
      urlIdFilter: options.urlIdFilter,
      animationKeyframes: isAnim ? kfSet : undefined,
      keyframePrefix: scopePrefix,
      shapeBudget,
      disallowSubstitution: CSS_SHAPE_PROPERTIES.has(baseProp),
    });
    if (!rewritten.ok) {
      dropped.push(key);
      continue;
    }
    // Always emit canonically re-serialized token output under canonical `outKey` — never raw author input.
    // Assert `valStr === valStr.trim()` so React's inline `.trim()` is strictly a no-op.
    const valStr = serializeTokens(rewritten.tokens);
    if (outKey.startsWith("--")) {
      if (valStr === "") {
        out[outKey] = " ";
        kept++;
        continue;
      }
      if (valStr !== valStr.trim()) {
        dropped.push(key);
        continue;
      }
      out[outKey] = valStr;
      kept++;
      continue;
    }
    if (!valStr || valStr !== valStr.trim()) {
      dropped.push(key);
      continue;
    }
    out[outKey] = valStr;
    kept++;
  }

  return { style: out, dropped, truncated };
}

/* -------------------------------------------------------------------------- */
/* `<style>` Token-Only Parser, Selector Scoper & Canonical Emitter           */
