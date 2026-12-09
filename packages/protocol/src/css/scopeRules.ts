import {
  ALLOWED_AT_RULES,
  CSS_SHAPE_PROPERTIES,
  KEYFRAME_KEYWORDS,
  MAX_AT_RULE_DEPTH,
  MAX_CSS_SHAPE_TOTAL_CHARS,
  MAX_STYLE_TEXT,
  ROOT_FORBIDDEN_CSS_PROPERTIES,
  STYLE_PROP_NAME_RE,
  defaultScopeId,
  stripVendorPrefix,
} from "./constants.js";
import {
  countVarFunctions,
  isForbiddenCssProperty,
  isSafeShadowOrFilterValue,
} from "./properties.js";
import type { CssShapeBudget } from "./sanitizeStyle.js";
import { scopeSingleSelector } from "./scopeSelector.js";
import { serializeIdent, serializeTokens } from "./serialize.js";
import { findMatchingClose, splitTopLevelTokens, tokenizeCss } from './tokenizer.js';
import type { CssToken } from './tokenizer.js';
import { validateAndRewriteValueTokens } from "./values.js";

export interface ScopedCss {
  readonly css: string;
  readonly keyframes: readonly string[];
  readonly droppedCount: number;
}

function parseAndEmitDeclarations(
  blockTokens: readonly CssToken[],
  idScope: (rawId: string) => string | null,
  urlIdFilter: ((rawId: string) => boolean) | undefined,
  kfSet: ReadonlySet<string>,
  idPrefix: string,
  counters: { dropped: number; shapeBudget: { used: number; readonly limit: number } },
  targetsRootDirectly = false,
): string {
  const decls = splitTopLevelTokens(blockTokens, "semicolon");
  const emitted: string[] = [];

  for (const decl of decls) {
    let s = 0;
    let e = decl.length;
    while (s < e && decl[s]!.t === "ws") s++;
    while (e > s && decl[e - 1]!.t === "ws") e--;
    if (s >= e) continue;

    // Reject nested blocks (`{` / `}`) anywhere inside a declaration list
    let hasBrace = false;
    for (let k = s; k < e; k++) {
      if (decl[k]!.t === "{" || decl[k]!.t === "}") {
        hasBrace = true;
        break;
      }
    }
    if (hasBrace) {
      counters.dropped++;
      continue;
    }

    const nameTok = decl[s]!;
    if (nameTok.t !== "ident") {
      counters.dropped++;
      continue;
    }
    const rawProp = nameTok.v;
    const normProp = rawProp.startsWith("--") ? rawProp : rawProp.toLowerCase();
    if (!STYLE_PROP_NAME_RE.test(normProp) || isForbiddenCssProperty(normProp, false)) {
      counters.dropped++;
      continue;
    }

    const isCustom = normProp.startsWith("--");
    const baseProp = stripVendorPrefix(normProp);
    // P0-2: Block containment/layout breakout properties on direct `:root`/`html`/`body` rules.
    if (targetsRootDirectly && !isCustom && ROOT_FORBIDDEN_CSS_PROPERTIES.has(baseProp)) {
      counters.dropped++;
      continue;
    }

    let cIdx = s + 1;
    while (cIdx < e && decl[cIdx]!.t === "ws") cIdx++;
    if (cIdx >= e || decl[cIdx]!.t !== "colon") {
      counters.dropped++;
      continue;
    }

    const valTokens = decl.slice(cIdx + 1, e);
    // P1-6: Prevent exponential CSS `var()` doubling bombs and off-main-thread raster stalls.
    if (isCustom && countVarFunctions(valTokens) > 1) {
      counters.dropped++;
      continue;
    }
    if (!isCustom && !isSafeShadowOrFilterValue(baseProp, valTokens)) {
      counters.dropped++;
      continue;
    }
    const isAnim = baseProp === "animation" || baseProp === "animation-name";
    const rewritten = validateAndRewriteValueTokens(valTokens, {
      allowLocalHash: true,
      allowImportant: true,
      idScope,
      urlIdFilter,
      animationKeyframes: isAnim ? kfSet : undefined,
      keyframePrefix: idPrefix,
      shapeBudget: counters.shapeBudget,
      disallowSubstitution: CSS_SHAPE_PROPERTIES.has(baseProp),
    });
    if (!rewritten.ok || (!isCustom && rewritten.tokens.length === 0)) {
      counters.dropped++;
      continue;
    }

    const valStr = serializeTokens(rewritten.tokens);
    if (!valStr) {
      if (isCustom) {
        emitted.push(`${serializeIdent(normProp)}: `);
        continue;
      }
      counters.dropped++;
      continue;
    }
    emitted.push(`${serializeIdent(normProp)}:${valStr}`);
  }

  return emitted.join(";");
}

function collectKeyframesFromTokens(tokens: readonly CssToken[], depth = 0): string[] {
  if (depth > MAX_AT_RULE_DEPTH) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.t === "ws" || tok.t === "semicolon") {
      i++;
      continue;
    }
    if (tok.t === "at-keyword") {
      const atName = tok.v.toLowerCase();
      let j = i + 1;
      let pDepth = 0;
      let bDepth = 0;
      while (j < tokens.length) {
        const tk = tokens[j]!;
        if (tk.t === "(" || tk.t === "function") pDepth++;
        else if (tk.t === ")") pDepth = Math.max(0, pDepth - 1);
        else if (tk.t === "[") bDepth++;
        else if (tk.t === "]") bDepth = Math.max(0, bDepth - 1);
        else if (pDepth === 0 && bDepth === 0 && (tk.t === "{" || tk.t === "semicolon")) break;
        j++;
      }
      if (j >= tokens.length) break;
      if (tokens[j]!.t === "semicolon") {
        i = j + 1;
        continue;
      }
      const closeIdx = findMatchingClose(tokens, j, "{");
      if (closeIdx === -1) break;
      if (atName === "keyframes") {
        const prelude = tokens.slice(i + 1, j).filter((t) => t.t !== "ws");
        if (
          prelude.length === 1 &&
          prelude[0]!.t === "ident" &&
          !KEYFRAME_KEYWORDS.has(prelude[0]!.v.toLowerCase()) &&
          !seen.has(prelude[0]!.v)
        ) {
          seen.add(prelude[0]!.v);
          names.push(prelude[0]!.v);
        }
      } else if (ALLOWED_AT_RULES.has(atName)) {
        for (const n of collectKeyframesFromTokens(tokens.slice(j + 1, closeIdx), depth + 1)) {
          if (!seen.has(n)) {
            seen.add(n);
            names.push(n);
          }
        }
      }
      i = closeIdx + 1;
      continue;
    }
    // Skip qualified rule block
    let j = i;
    while (j < tokens.length && tokens[j]!.t !== "{" && tokens[j]!.t !== "semicolon") j++;
    if (j >= tokens.length) break;
    if (tokens[j]!.t === "semicolon") {
      i = j + 1;
    } else {
      const closeIdx = findMatchingClose(tokens, j, "{");
      if (closeIdx === -1) break;
      i = closeIdx + 1;
    }
  }
  return names;
}

function isValidKeyframeSelector(tokens: readonly CssToken[]): string | null {
  const branches = splitTopLevelTokens(tokens, "comma");
  const out: string[] = [];
  for (const b of branches) {
    const nonWs = b.filter((t) => t.t !== "ws");
    if (nonWs.length !== 1) return null;
    const tk = nonWs[0]!;
    if (tk.t === "percentage") {
      out.push(`${tk.v}%`);
    } else if (tk.t === "ident" && (tk.v.toLowerCase() === "from" || tk.v.toLowerCase() === "to")) {
      out.push(tk.v.toLowerCase());
    } else {
      return null;
    }
  }
  return out.length > 0 ? out.join(",") : null;
}

function scopeRuleListTokens(
  tokens: readonly CssToken[],
  scopeClass: string,
  idPrefix: string,
  rewriteIds: boolean,
  idScope: (rawId: string) => string | null,
  urlIdFilter: ((rawId: string) => boolean) | undefined,
  classMapper: (rawClass: string) => string,
  kfSet: ReadonlySet<string>,
  depth: number,
  counters: { dropped: number; shapeBudget: { used: number; readonly limit: number } },
): string[] {
  if (depth > MAX_AT_RULE_DEPTH) {
    counters.dropped++;
    return [];
  }
  const out: string[] = [];
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.t === "ws" || tok.t === "semicolon") {
      i++;
      continue;
    }
    if (tok.t === "{" || tok.t === "}") {
      counters.dropped++;
      i++;
      continue;
    }

    // At-rule
    if (tok.t === "at-keyword") {
      const atName = tok.v.toLowerCase();
      let j = i + 1;
      let pDepth = 0;
      let bDepth = 0;
      while (j < tokens.length) {
        const tk = tokens[j]!;
        if (tk.t === "(" || tk.t === "function") pDepth++;
        else if (tk.t === ")") pDepth = Math.max(0, pDepth - 1);
        else if (tk.t === "[") bDepth++;
        else if (tk.t === "]") bDepth = Math.max(0, bDepth - 1);
        else if (pDepth === 0 && bDepth === 0 && (tk.t === "{" || tk.t === "semicolon")) break;
        j++;
      }
      if (j >= tokens.length) {
        counters.dropped++;
        break;
      }
      if (tokens[j]!.t === "semicolon") {
        counters.dropped++;
        i = j + 1;
        continue;
      }
      const closeIdx = findMatchingClose(tokens, j, "{");
      if (closeIdx === -1) {
        counters.dropped++;
        break;
      }

      const preludeTokens = tokens.slice(i + 1, j);
      const bodyTokens = tokens.slice(j + 1, closeIdx);
      i = closeIdx + 1;

      if (!ALLOWED_AT_RULES.has(atName)) {
        counters.dropped++;
        continue;
      }

      if (atName === "keyframes") {
        const nonWs = preludeTokens.filter((t) => t.t !== "ws");
        if (
          nonWs.length !== 1 ||
          nonWs[0]!.t !== "ident" ||
          KEYFRAME_KEYWORDS.has(nonWs[0]!.v.toLowerCase())
        ) {
          counters.dropped++;
          continue;
        }
        const kfName = nonWs[0]!.v;
        const stops: string[] = [];
        let k = 0;
        while (k < bodyTokens.length) {
          if (bodyTokens[k]!.t === "ws" || bodyTokens[k]!.t === "semicolon") {
            k++;
            continue;
          }
          let open = k;
          while (open < bodyTokens.length && bodyTokens[open]!.t !== "{") open++;
          if (open >= bodyTokens.length) {
            counters.dropped++;
            break;
          }
          const stopClose = findMatchingClose(bodyTokens, open, "{");
          if (stopClose === -1) {
            counters.dropped++;
            break;
          }
          const stopSel = isValidKeyframeSelector(bodyTokens.slice(k, open));
          const stopBody = parseAndEmitDeclarations(
            bodyTokens.slice(open + 1, stopClose),
            idScope,
            urlIdFilter,
            kfSet,
            idPrefix,
            counters,
          );
          if (stopSel && stopBody) stops.push(`${stopSel}{${stopBody}}`);
          else counters.dropped++;
          k = stopClose + 1;
        }
        if (stops.length > 0) {
          out.push(`@keyframes ${serializeIdent(`${idPrefix}${kfName}`)}{${stops.join("")}}`);
        }
        continue;
      }

      // `@media`, `@supports`, `@container` — validate prelude on tokens & recurse
      const preludeCheck = validateAndRewriteValueTokens(preludeTokens, {
        allowLocalHash: false,
        allowImportant: false,
      });
      if (!preludeCheck.ok || preludeCheck.tokens.length === 0) {
        counters.dropped++;
        continue;
      }
      const preludeStr = serializeTokens(preludeCheck.tokens, { keepSpaceAfterColon: true });
      if (!preludeStr) {
        counters.dropped++;
        continue;
      }
      const innerRules = scopeRuleListTokens(
        bodyTokens,
        scopeClass,
        idPrefix,
        rewriteIds,
        idScope,
        urlIdFilter,
        classMapper,
        kfSet,
        depth + 1,
        counters,
      );
      if (innerRules.length > 0) {
        out.push(`@${atName} ${preludeStr}{${innerRules.join("")}}`);
      }
      continue;
    }

    // Qualified rule: `<selectors> { <declarations> }`
    let open = i;
    let pDepth = 0;
    let bDepth = 0;
    while (open < tokens.length) {
      const tk = tokens[open]!;
      if (tk.t === "(" || tk.t === "function") pDepth++;
      else if (tk.t === ")") pDepth = Math.max(0, pDepth - 1);
      else if (tk.t === "[") bDepth++;
      else if (tk.t === "]") bDepth = Math.max(0, bDepth - 1);
      else if (pDepth === 0 && bDepth === 0 && (tk.t === "{" || tk.t === "semicolon" || tk.t === "}")) {
        break;
      }
      open++;
    }
    if (open >= tokens.length || tokens[open]!.t !== "{") {
      counters.dropped++;
      i = open + 1;
      continue;
    }
    const closeIdx = findMatchingClose(tokens, open, "{");
    if (closeIdx === -1) {
      counters.dropped++;
      break;
    }

    const selListTokens = tokens.slice(i, open);
    const declTokens = tokens.slice(open + 1, closeIdx);
    i = closeIdx + 1;

    const rawSelectors = splitTopLevelTokens(selListTokens, "comma");
    const scopedSelectors: string[] = [];
    let targetsRootDirectly = false;
    for (const selToks of rawSelectors) {
      const scoped = scopeSingleSelector(selToks, scopeClass, idPrefix, rewriteIds, idScope, classMapper);
      if (scoped) {
        scopedSelectors.push(scoped.selector);
        if (scoped.targetsRootDirectly) targetsRootDirectly = true;
      } else {
        counters.dropped++;
      }
    }
    if (scopedSelectors.length === 0) continue;

    const declStr = parseAndEmitDeclarations(
      declTokens,
      idScope,
      urlIdFilter,
      kfSet,
      idPrefix,
      counters,
      targetsRootDirectly,
    );
    if (!declStr) continue;

    out.push(`${scopedSelectors.join(",")}{${declStr}}`);
  }

  return out;
}

/** Extracts `@keyframes` names declared in a stylesheet without executing any regex over strings. */
export function extractStyleKeyframes(text: string): string[] {
  if (typeof text !== "string" || text.length === 0 || text.length > MAX_STYLE_TEXT) return [];
  const input = text.replace(/^\uFEFF+/, "");
  const tokRes = tokenizeCss(input);
  if (!tokRes.ok) return [];
  return collectKeyframesFromTokens(tokRes.tokens);
}

/**
 * Tokenizes, validates, scopes, and canonically re-serializes a `<style>` stylesheet strictly
 * from CSS Syntax Level 3 tokens (never forwarding raw author input).
 *
 * - Strips comments once in the tokenizer (unterminated comments/strings/urls rejected).
 * - Scopes all selectors under `.${scopeClass}`, rewrites `:root`/`html`/`body` to `.${scopeClass}`,
 *   rejects root sibling combinators (`:root ~ *`, `html + *`) and leading combinators (`~ *`, `+ *`).
 * - Rewrites `.class`, `#id`, and `[name=]`/`[id=]`/`[for=]`/`[href="#..."]` attribute selectors.
 * - Enforces `ALLOWED_PSEUDO_ELEMENTS` allowlist, vendor-prefix-stripped forbidden properties & functions,
 *   and strict local `#id` / bounded inline raster `url(...)` rules.
 * - Joins rules compactly without extraneous newlines so canonical output of valid <=20 KB CSS stays <=20 KB.
 */
export function scopeCss(
  text: string,
  scopeClass: string,
  idPrefix: string,
  classMapper: (rawClass: string) => string = (c) => (idPrefix ? `${idPrefix}c-${c}` : c),
  idScope?: (rawId: string) => string | null,
  urlIdFilter?: (rawId: string) => boolean,
  shapeBudget?: CssShapeBudget,
  extraKeyframes?: readonly string[],
): ScopedCss {
  if (typeof text !== "string" || text.length === 0) {
    return { css: "", keyframes: [], droppedCount: 0 };
  }
  if (text.length > MAX_STYLE_TEXT) {
    return { css: "", keyframes: [], droppedCount: 1 };
  }

  // Strip leading UTF-8 BOMs (U+FEFF) per CSS Syntax L3 §3.3 (stylesheets only; never inline values).
  const input = text.replace(/^\uFEFF+/, "");
  const tokRes = tokenizeCss(input);
  if (!tokRes.ok) {
    return { css: "", keyframes: [], droppedCount: 1 };
  }

  const rewriteIds = Boolean(idPrefix || idScope);
  const effectiveIdScope = idScope ?? ((rawId: string) => defaultScopeId(idPrefix, rawId));
  const keyframes = collectKeyframesFromTokens(tokRes.tokens);
  const kfSet = new Set(keyframes);
  if (extraKeyframes) {
    for (const kf of extraKeyframes) kfSet.add(kf);
  }
  const counters = { dropped: 0, shapeBudget: shapeBudget ?? { used: 0, limit: MAX_CSS_SHAPE_TOTAL_CHARS } };

  const rules = scopeRuleListTokens(
    tokRes.tokens,
    scopeClass,
    idPrefix,
    rewriteIds,
    effectiveIdScope,
    urlIdFilter,
    classMapper,
    kfSet,
    0,
    counters,
  );

  // Enforce MAX_STYLE_TEXT on canonical unprefixed output (when `scopeClass === ""` and `idPrefix === ""`)
  // and generous bounded cap on scoped output so canonical sanitization always passes `validateVNodeTree`.
  const maxOut = scopeClass || idPrefix ? MAX_STYLE_TEXT * 3 : MAX_STYLE_TEXT;
  let css = "";
  for (const rule of rules) {
    if (css.length + rule.length > maxOut) {
      counters.dropped++;
      continue;
    }
    css += rule;
  }

  return { css, keyframes, droppedCount: counters.dropped };
}

