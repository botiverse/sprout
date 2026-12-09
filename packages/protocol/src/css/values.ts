import {
  CSS_SHAPE_FUNCTIONS,
  CSS_SUBSTITUTION_FUNCTIONS,
  FORBIDDEN_AT_RULES,
  FORBIDDEN_CSS_IDENT_VALUES,
  MAX_CSS_SHAPE_CHARS,
  MAX_PAREN_DEPTH,
  MAX_STYLE_VALUE_CHARS,
  SAFE_ATTR_TYPES,
  SAFE_LOCAL_HASH_RE,
  hasUnsafeIdentChar,
  isValidElementId,
  stripVendorPrefix,
} from "./constants.js";
import { hasSubstitutionFunction, inlineImage, isForbiddenCssFunction } from "./properties.js";
import { serializeTokens } from "./serialize.js";
import { tokenizeCss } from './tokenizer.js';
import type { CssToken } from './tokenizer.js';

export interface CssResources {
  readonly urls: readonly string[];
  readonly resourceFunction: boolean;
  readonly atRule: boolean;
  readonly script: boolean;
  readonly forbiddenValue: boolean;
}

export function findMatchingParen(tokens: readonly CssToken[], openIdx: number): number {
  const stack: Array<"(" | "[" | "{"> = ["("];
  for (let i = openIdx + 1; i < tokens.length; i++) {
    const t = tokens[i]!.t;
    if (t === "(" || t === "function") {
      if (stack.length >= MAX_PAREN_DEPTH) return -1;
      stack.push("(");
    } else if (t === "[" || t === "{") {
      if (stack.length >= MAX_PAREN_DEPTH) return -1;
      stack.push(t);
    } else if (t === ")" || t === "]" || t === "}") {
      const expected = t === ")" ? "(" : t === "]" ? "[" : "{";
      if (stack.pop() !== expected) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

interface RewriteValueOptions {
  readonly allowLocalHash: boolean;
  readonly allowImportant: boolean;
  readonly idScope?: (rawId: string) => string | null;
  readonly urlIdFilter?: (rawId: string) => boolean;
  readonly animationKeyframes?: ReadonlySet<string>;
  readonly keyframePrefix?: string;
  readonly shapeBudget?: { used: number; readonly limit: number };
  readonly disallowSubstitution?: boolean;
}

interface RewriteValueResult {
  readonly ok: boolean;
  readonly tokens: CssToken[];
  readonly localIds: string[];
}

/** Validates `attr(...)` tokens strictly: only classic string `attr(name)` or safe scalar `type(<...>)` allowlist. */
export function isValidAttrArgs(innerTokens: readonly CssToken[]): boolean {
  // Split at top-level comma (fallback value validated separately by caller's normal token loop)
  const commaIdx = innerTokens.findIndex((t) => t.t === "comma");
  const head = (commaIdx === -1 ? innerTokens : innerTokens.slice(0, commaIdx)).filter(
    (t) => t.t !== "ws",
  );
  if (head.length === 0 || head[0]!.t !== "ident" || hasUnsafeIdentChar(head[0]!.v)) return false;
  if (head.length === 1) return true; // classic CSS2 `attr(name)` (always <string>)
  // Optional bare type keyword: `attr(name string)` / `attr(name raw-string)` / `attr(name number)` etc.
  if (head.length === 2 && head[1]!.t === "ident") {
    return SAFE_ATTR_TYPES.has(head[1]!.v.toLowerCase());
  }
  // CSS Values 5 `attr(name type(<scalar>))` — strict scalar type allowlist only (no <custom-ident>, <url>, <image>, *, unions)
  if (
    head.length === 6 &&
    head[1]!.t === "function" &&
    head[1]!.v.toLowerCase() === "type" &&
    head[2]!.t === "delim" &&
    head[2]!.v === "<" &&
    head[3]!.t === "ident" &&
    SAFE_ATTR_TYPES.has(head[3]!.v.toLowerCase()) &&
    head[4]!.t === "delim" &&
    head[4]!.v === ">" &&
    head[5]!.t === ")"
  ) {
    return true;
  }
  return false;
}

export function validateAndRewriteValueTokens(
  tokens: readonly CssToken[],
  opts: RewriteValueOptions,
): RewriteValueResult {
  const out: CssToken[] = [];
  const localIds: string[] = [];
  const stack: Array<"(" | "[" | "attr"> = [];
  let attrDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (
      tok.t === "bad-string" ||
      tok.t === "bad-url" ||
      tok.t === "{" ||
      tok.t === "}" ||
      tok.t === "semicolon" ||
      tok.t === "at-keyword"
    ) {
      return { ok: false, tokens: [], localIds: [] };
    }
    if (tok.t === "delim") {
      if (tok.v === "\\") return { ok: false, tokens: [], localIds: [] };
      if (attrDepth > 0 && tok.v === "*") return { ok: false, tokens: [], localIds: [] };
      if (tok.v === "!") {
        if (!opts.allowImportant || stack.length > 0) return { ok: false, tokens: [], localIds: [] };
        // Only trailing `!important` is permitted in `<style>` declarations
        let j = i + 1;
        while (j < tokens.length && tokens[j]!.t === "ws") j++;
        const next = tokens[j];
        if (!next || next.t !== "ident" || next.v.toLowerCase() !== "important") {
          return { ok: false, tokens: [], localIds: [] };
        }
        let k = j + 1;
        while (k < tokens.length && tokens[k]!.t === "ws") k++;
        if (k !== tokens.length) return { ok: false, tokens: [], localIds: [] };
        out.push(tok, { t: "ident", v: "important" });
        return { ok: stack.length === 0, tokens: out, localIds };
      }
      if (tok.v === "<") {
        // Reject `</` or `<!` anywhere in CSS values
        let j = i + 1;
        while (j < tokens.length && tokens[j]!.t === "ws") j++;
        const next = tokens[j];
        if (next && next.t === "delim" && (next.v === "/" || next.v === "!")) {
          return { ok: false, tokens: [], localIds: [] };
        }
      }
      out.push(tok);
      continue;
    }

    // Track balanced () and []
    if (tok.t === "(") {
      if (stack.length >= MAX_PAREN_DEPTH) return { ok: false, tokens: [], localIds: [] };
      stack.push("(");
      out.push(tok);
      continue;
    }
    if (tok.t === ")") {
      const top = stack.pop();
      if (top !== "(" && top !== "attr") return { ok: false, tokens: [], localIds: [] };
      if (top === "attr") attrDepth--;
      out.push(tok);
      continue;
    }
    if (tok.t === "[") {
      if (stack.length >= MAX_PAREN_DEPTH) return { ok: false, tokens: [], localIds: [] };
      stack.push("[");
      out.push(tok);
      continue;
    }
    if (tok.t === "]") {
      if (stack.pop() !== "[") return { ok: false, tokens: [], localIds: [] };
      out.push(tok);
      continue;
    }

    // Unquoted `url(...)` token (CSS Syntax L3 §4.3.6)
    if (tok.t === "url") {
      const rawUrl = tok.v;
      const localMatch = SAFE_LOCAL_HASH_RE.exec(rawUrl);
      if (localMatch && isValidElementId(localMatch[1]!)) {
        if (!opts.allowLocalHash) return { ok: false, tokens: [], localIds: [] };
        const rawId = localMatch[1]!;
        if (opts.urlIdFilter && !opts.urlIdFilter(rawId)) return { ok: false, tokens: [], localIds: [] };
        localIds.push(rawId);
        const scoped = opts.idScope ? opts.idScope(rawId) : rawId;
        if (!scoped) return { ok: false, tokens: [], localIds: [] };
        out.push({ t: "url", v: `#${scoped}` });
        continue;
      }
      const img = inlineImage(rawUrl);
      if (img) {
        out.push({ t: "url", v: img });
        continue;
      }
      return { ok: false, tokens: [], localIds: [] };
    }

    // Function token `<name>(`
    if (tok.t === "function") {
      if (hasUnsafeIdentChar(tok.v)) return { ok: false, tokens: [], localIds: [] };
      const fnLower = tok.v.toLowerCase();
      if (isForbiddenCssFunction(fnLower) || (fnLower !== "url" && stripVendorPrefix(fnLower) === "url")) {
        return { ok: false, tokens: [], localIds: [] };
      }
      // Quoted `url("...")` function: MUST contain ONLY a single string token + optional whitespace
      if (fnLower === "url") {
        const closeIdx = findMatchingParen(tokens, i);
        if (closeIdx === -1) return { ok: false, tokens: [], localIds: [] };
        let strTok: { readonly t: "string"; readonly v: string } | null = null;
        for (let k = i + 1; k < closeIdx; k++) {
          const arg = tokens[k]!;
          if (arg.t === "ws") continue;
          if (arg.t === "string" && strTok === null) {
            strTok = arg;
          } else {
            return { ok: false, tokens: [], localIds: [] };
          }
        }
        if (!strTok) return { ok: false, tokens: [], localIds: [] };
        const rawUrl = strTok.v.trim();
        const localMatch = SAFE_LOCAL_HASH_RE.exec(rawUrl);
        if (localMatch && isValidElementId(localMatch[1]!)) {
          if (!opts.allowLocalHash) return { ok: false, tokens: [], localIds: [] };
          const rawId = localMatch[1]!;
          if (opts.urlIdFilter && !opts.urlIdFilter(rawId)) return { ok: false, tokens: [], localIds: [] };
          localIds.push(rawId);
          const scoped = opts.idScope ? opts.idScope(rawId) : rawId;
          if (!scoped) return { ok: false, tokens: [], localIds: [] };
          out.push({ t: "url", v: `#${scoped}` });
          i = closeIdx;
          continue;
        }
        const img = inlineImage(rawUrl);
        if (img) {
          out.push({ t: "url", v: img });
          i = closeIdx;
          continue;
        }
        return { ok: false, tokens: [], localIds: [] };
      }
      // `attr(...)`: strict scalar type allowlist (blocks `type(<custom-ident>)`, `type(<url>)`, `type(*)`, keyword unions)
      if (stack.length >= MAX_PAREN_DEPTH) return { ok: false, tokens: [], localIds: [] };
      const baseFn = stripVendorPrefix(fnLower);
      if (
        opts.disallowSubstitution &&
        (CSS_SUBSTITUTION_FUNCTIONS.has(fnLower) || CSS_SUBSTITUTION_FUNCTIONS.has(baseFn))
      ) {
        return { ok: false, tokens: [], localIds: [] };
      }
      if (fnLower === "attr" || baseFn === "attr") {
        const closeIdx = findMatchingParen(tokens, i);
        if (closeIdx === -1 || !isValidAttrArgs(tokens.slice(i + 1, closeIdx))) {
          return { ok: false, tokens: [], localIds: [] };
        }
        stack.push("attr");
        attrDepth++;
      } else if (CSS_SHAPE_FUNCTIONS.has(baseFn)) {
        // Cap CSS geometry functions (`path()`, `polygon()`, `shape()`) per-call and per-sheet/style budget,
        // and block `var()` / `attr()` / `env()` / `if()` inside them to prevent custom-property expansion bombs.
        const closeIdx = findMatchingParen(tokens, i);
        if (closeIdx === -1) return { ok: false, tokens: [], localIds: [] };
        const inner = tokens.slice(i + 1, closeIdx);
        if (hasSubstitutionFunction(inner)) return { ok: false, tokens: [], localIds: [] };
        const innerLen = serializeTokens(inner).length;
        if (innerLen > MAX_CSS_SHAPE_CHARS) return { ok: false, tokens: [], localIds: [] };
        if (opts.shapeBudget) {
          opts.shapeBudget.used += innerLen;
          if (opts.shapeBudget.used > opts.shapeBudget.limit) {
            return { ok: false, tokens: [], localIds: [] };
          }
        }
        stack.push("(");
      } else {
        stack.push("(");
      }
      out.push(tok);
      continue;
    }

    // Ident token checks
    if (tok.t === "ident") {
      if (hasUnsafeIdentChar(tok.v)) return { ok: false, tokens: [], localIds: [] };
      const lower = tok.v.toLowerCase();
      if (attrDepth > 0 && (lower === "url" || lower === "image")) {
        return { ok: false, tokens: [], localIds: [] };
      }
      if (FORBIDDEN_CSS_IDENT_VALUES.has(lower)) {
        return { ok: false, tokens: [], localIds: [] };
      }
      // Reject bare `javascript:` / `vbscript:` / `data:` scheme tokens outside strings
      if (lower === "javascript" || lower === "vbscript" || lower === "data") {
        let j = i + 1;
        while (j < tokens.length && tokens[j]!.t === "ws") j++;
        if (j < tokens.length && tokens[j]!.t === "colon") {
          return { ok: false, tokens: [], localIds: [] };
        }
      }
      // Rename `@keyframes` references in `animation` / `animation-name`
      if (opts.animationKeyframes && opts.keyframePrefix && opts.animationKeyframes.has(tok.v)) {
        out.push({ t: "ident", v: `${opts.keyframePrefix}${tok.v}` });
        continue;
      }
      out.push(tok);
      continue;
    }

    if (tok.t === "dimension" && hasUnsafeIdentChar(tok.unit)) {
      return { ok: false, tokens: [], localIds: [] };
    }
    if (tok.t === "hash" && hasUnsafeIdentChar(tok.v)) {
      return { ok: false, tokens: [], localIds: [] };
    }

    out.push(tok);
  }

  return { ok: stack.length === 0, tokens: out, localIds };
}

/**
 * Inspects a CSS value or stylesheet via the CSS Syntax Level 3 tokenizer and reports any
 * `url(...)` arguments, blocked resource functions, disallowed at-rules, script schemes,
 * or forbidden values (`base-select`).
 */
export function cssResources(text: string): CssResources {
  const tokRes = tokenizeCss(text);
  const urls: string[] = [];
  let resourceFunction = !tokRes.ok;
  let atRule = false;
  let script = false;
  let forbiddenValue = false;

  const toks = tokRes.tokens;
  const pStack: Array<"(" | "attr"> = [];
  let attrDepth = 0;
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i]!;
    if (tok.t === "bad-url" || tok.t === "bad-string") {
      resourceFunction = true;
      continue;
    }
    if (tok.t === "(") {
      if (pStack.length >= MAX_PAREN_DEPTH) resourceFunction = true;
      else pStack.push("(");
      continue;
    }
    if (tok.t === ")") {
      const top = pStack.pop();
      if (top === "attr") attrDepth--;
      continue;
    }
    if (tok.t === "url") {
      urls.push(tok.v);
      continue;
    }
    if (tok.t === "at-keyword") {
      const lower = tok.v.toLowerCase();
      if (FORBIDDEN_AT_RULES.has(lower) || FORBIDDEN_AT_RULES.has(stripVendorPrefix(lower))) {
        atRule = true;
      }
      continue;
    }
    if (tok.t === "function") {
      if (hasUnsafeIdentChar(tok.v)) {
        resourceFunction = true;
        if (pStack.length < MAX_PAREN_DEPTH) pStack.push("(");
        continue;
      }
      const lower = tok.v.toLowerCase();
      if (isForbiddenCssFunction(lower) || (lower !== "url" && stripVendorPrefix(lower) === "url")) {
        resourceFunction = true;
        if (pStack.length < MAX_PAREN_DEPTH) pStack.push("(");
        continue;
      }
      if (lower === "url") {
        const closeIdx = findMatchingParen(toks, i);
        if (closeIdx === -1) {
          resourceFunction = true;
          continue;
        }
        let strVal: string | null = null;
        let extra = false;
        for (let k = i + 1; k < closeIdx; k++) {
          const arg = toks[k]!;
          if (arg.t === "ws") continue;
          if (arg.t === "string" && strVal === null) strVal = arg.v;
          else extra = true;
        }
        if (strVal !== null && !extra) urls.push(strVal);
        else resourceFunction = true;
        i = closeIdx;
        continue;
      }
      if (pStack.length >= MAX_PAREN_DEPTH) {
        resourceFunction = true;
        continue;
      }
      const baseFn = stripVendorPrefix(lower);
      if (lower === "attr" || baseFn === "attr") {
        const closeIdx = findMatchingParen(toks, i);
        if (closeIdx === -1 || !isValidAttrArgs(toks.slice(i + 1, closeIdx))) {
          resourceFunction = true;
        }
        pStack.push("attr");
        attrDepth++;
      } else if (CSS_SHAPE_FUNCTIONS.has(baseFn)) {
        const closeIdx = findMatchingParen(toks, i);
        const inner = closeIdx === -1 ? null : toks.slice(i + 1, closeIdx);
        if (!inner || hasSubstitutionFunction(inner) || serializeTokens(inner).length > MAX_CSS_SHAPE_CHARS) {
          forbiddenValue = true;
        }
        pStack.push("(");
      } else {
        pStack.push("(");
      }
      continue;
    }
    if (tok.t === "delim" && tok.v === "*" && attrDepth > 0) {
      resourceFunction = true;
      continue;
    }
    if (tok.t === "ident") {
      if (hasUnsafeIdentChar(tok.v)) forbiddenValue = true;
      const lower = tok.v.toLowerCase();
      if (attrDepth > 0 && (lower === "url" || lower === "image")) resourceFunction = true;
      if (FORBIDDEN_CSS_IDENT_VALUES.has(lower)) forbiddenValue = true;
      if (lower === "javascript" || lower === "vbscript" || lower === "data") {
        let j = i + 1;
        while (j < toks.length && toks[j]!.t === "ws") j++;
        if (j < toks.length && toks[j]!.t === "colon") script = true;
      }
    }
  }

  return { urls, resourceFunction, atRule, script, forbiddenValue };
}

/**
 * Extracts all validated local SVG fragment IDs referenced via `url(#id)` inside a CSS
 * value or stylesheet (tokenized per CSS Syntax Level 3). Used by the unified SVG reference graph.
 */
export function extractLocalCssUrlIds(text: string): string[] {
  const tokRes = tokenizeCss(text);
  const ids: string[] = [];
  const seen = new Set<string>();
  const record = (rawUrl: string) => {
    const m = SAFE_LOCAL_HASH_RE.exec(rawUrl.trim());
    if (m && isValidElementId(m[1]!) && !seen.has(m[1]!)) {
      seen.add(m[1]!);
      ids.push(m[1]!);
    }
  };
  const toks = tokRes.tokens;
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i]!;
    if (tok.t === "url") {
      record(tok.v);
    } else if (tok.t === "function" && tok.v.toLowerCase() === "url") {
      const closeIdx = findMatchingParen(toks, i);
      if (closeIdx === -1) continue;
      let strVal: string | null = null;
      let extra = false;
      for (let k = i + 1; k < closeIdx; k++) {
        const arg = toks[k]!;
        if (arg.t === "ws") continue;
        if (arg.t === "string" && strVal === null) strVal = arg.v;
        else extra = true;
      }
      if (strVal !== null && !extra) record(strVal);
      i = closeIdx;
    }
  }
  return ids;
}

export function hasUnsafeCssValue(value: string, allowLocalHash = true): boolean {
  if (value.length > MAX_STYLE_VALUE_CHARS) return true;
  const tokRes = tokenizeCss(value);
  if (!tokRes.ok) return true;
  const res = validateAndRewriteValueTokens(tokRes.tokens, {
    allowLocalHash,
    allowImportant: false,
  });
  return !res.ok;
}

export function renameAnimations(
  value: string,
  names: ReadonlySet<string>,
  prefix: string,
): string {
  if (!prefix || names.size === 0) return value;
  const tokRes = tokenizeCss(value);
  if (!tokRes.ok) return value;
  const out = tokRes.tokens.map((tok) =>
    tok.t === "ident" && names.has(tok.v) ? { t: "ident" as const, v: `${prefix}${tok.v}` } : tok,
  );
  return serializeTokens(out);
}

/* -------------------------------------------------------------------------- */
/* Inline `style={{ ... }}` Sanitizer (Token-Validated + Re-Serialized)       */
