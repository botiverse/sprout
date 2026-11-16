/**
 * Scopes the text of a <style> element an agent wrote to its own block (open mode).
 *  - every selector is prefixed with the block's scope class (`.scope sel`); `:root`,
 *    `html` and `body` become the scope itself;
 *  - `@keyframes name` becomes `@keyframes <prefix>name`, and the names are rewritten in
 *    `animation` / `animation-name` declarations (and, by the caller, in inline styles);
 *  - `@media`, `@supports`, `@container` and `@layer` blocks are kept and scoped inside;
 *  - `@import`, `@font-face`, `@namespace`, `@charset`, `@page` and any other at-rule
 *    are dropped; a declaration with a `url(` that is not a `data:image/` URL or with
 *    `expression(` is dropped.
 * It is a brace matcher, not a CSS parser: text it cannot follow is dropped, not kept.
 */
import { inlineImage } from "./resources";

export interface ScopedCss {
  css: string;
  /** Keyframes names as the agent wrote them (they are prefixed in `css`). */
  keyframes: string[];
}

export const MAX_STYLE_TEXT = 20000;
const NESTING_AT_RULES = /^@(media|supports|container|layer)\b/i;
const KEYFRAMES = /^@(?:-webkit-)?keyframes\s+([A-Za-z_][\w-]*)\s*$/i;

/** `url(...)` is only ever an inline image; nothing is fetched for an agent's style. */
export function hasUnsafeCssValue(value: string): boolean {
  const flat = value.replace(/\\[0-9a-f]{1,6}\s?|\\./gi, "x").toLowerCase();
  if (flat.includes("expression(") || flat.includes("javascript:") || flat.includes("@import")) return true;
  for (const match of flat.matchAll(/url\(\s*(['"]?)([^)]*)/g)) {
    if (!match[2]!.trimStart().startsWith("data:image/")) return true;
  }
  // An inline image is a bounded static PNG / JPEG / WebP, not anything behind the
  // prefix (resources.ts). Read from the text as written: base64 has upper and lower case.
  for (const match of value.matchAll(/url\(\s*['"]?\s*([^)'"]*)/gi)) {
    if (/^data:/i.test(match[1]!.trim()) && inlineImage(match[1]!.trim()) === undefined) return true;
  }
  return false;
}

/** Rewrites keyframes names inside an `animation` / `animation-name` value. */
export function renameAnimations(value: string, names: readonly string[], prefix: string): string {
  if (names.length === 0) return value;
  return value.replace(/[A-Za-z_][\w-]*/g, (word) => (names.includes(word) ? prefix + word : word));
}

interface Rule {
  prelude: string;
  body: string;
}

/** Splits `text` into top-level `prelude { body }` rules; statements ending in `;` are dropped. */
function topLevelRules(text: string): Rule[] {
  const rules: Rule[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open < 0) break;
    const semicolon = text.indexOf(";", i);
    if (semicolon >= 0 && semicolon < open) {
      i = semicolon + 1; // `@import "x";` and the like
      continue;
    }
    let depth = 1;
    let j = open + 1;
    for (; j < text.length && depth > 0; j++) {
      if (text[j] === "{") depth++;
      else if (text[j] === "}") depth--;
    }
    if (depth !== 0) break; // unbalanced: the rest is dropped
    rules.push({ prelude: text.slice(i, open).trim(), body: text.slice(open + 1, j - 1) });
    i = j;
  }
  return rules;
}

/** Splits at `separator` outside parentheses, brackets and quotes. */
function splitOutside(text: string, separator: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === separator && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out.map((part) => part.trim()).filter(Boolean);
}

const splitSelectors = (prelude: string) => splitOutside(prelude, ",");

/**
 * The guest's class names in a selector become the names its elements were given
 * (`classOf`: the surface's namespace, or the host's published class): `.card.big` ->
 * `.gu-c-card.gu-c-big`. Not inside `[...]` or a string: an attribute selector on
 * `class` is left as written and so matches nothing of the guest's.
 */
function renameClasses(selector: string, classOf: (name: string) => string): string {
  let out = "";
  let quote = "";
  let brackets = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]!;
    if (quote) {
      if (ch === "\\") out += ch + (selector[++i] ?? "");
      else {
        if (ch === quote) quote = "";
        out += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[") brackets++;
    else if (ch === "]") brackets = Math.max(0, brackets - 1);
    else if (ch === "." && brackets === 0) {
      const name = /^-?[A-Za-z_][\w-]*/.exec(selector.slice(i + 1));
      if (name) {
        out += `.${classOf(name[0]).split(/\s+/).filter(Boolean).join(".")}`;
        i += name[0].length;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function scopeSelector(selector: string, scope: string, classOf?: (name: string) => string): string {
  if (classOf) selector = renameClasses(selector, classOf);
  const rooted = selector.replace(/^(?::root|html|body)\b/i, "").trim();
  if (rooted !== selector.trim()) return rooted ? `.${scope} ${rooted}` : `.${scope}`;
  return `.${scope} ${selector}`;
}

function declarations(body: string, names: readonly string[], prefix: string): string {
  return splitOutside(body, ";")
    .filter((d) => d.includes(":") && !d.includes("{") && !hasUnsafeCssValue(d))
    .map((d) => {
      const colon = d.indexOf(":");
      const property = d.slice(0, colon).trim();
      const value = d.slice(colon + 1).trim();
      return /^(?:-webkit-)?animation(?:-name)?$/i.test(property) ? `${property}: ${renameAnimations(value, names, prefix)}` : `${property}: ${value}`;
    })
    .join("; ");
}

function keyframeNames(rules: Rule[], into: string[]): void {
  for (const rule of rules) {
    const keyframes = KEYFRAMES.exec(rule.prelude);
    if (keyframes) into.push(keyframes[1]!);
    else if (NESTING_AT_RULES.test(rule.prelude)) keyframeNames(topLevelRules(rule.body), into);
  }
}

function scopeRules(rules: Rule[], scope: string, names: readonly string[], prefix: string, classOf?: (name: string) => string): string {
  const out: string[] = [];
  for (const rule of rules) {
    const keyframes = KEYFRAMES.exec(rule.prelude);
    if (keyframes) {
      const steps = topLevelRules(rule.body)
        .filter((step) => /^[\d.%\s,a-z]+$/i.test(step.prelude))
        .map((step) => `${step.prelude} { ${declarations(step.body, names, prefix)} }`);
      out.push(`@keyframes ${prefix}${keyframes[1]} { ${steps.join(" ")} }`);
    } else if (rule.prelude.startsWith("@")) {
      if (NESTING_AT_RULES.test(rule.prelude) && !hasUnsafeCssValue(rule.prelude)) {
        out.push(`${rule.prelude} { ${scopeRules(topLevelRules(rule.body), scope, names, prefix, classOf)} }`);
      }
      // any other at-rule (@import, @font-face, @namespace, @page ...) is dropped
    } else if (rule.prelude && !/[{};@]/.test(rule.prelude)) {
      const selectors = splitSelectors(rule.prelude).map((s) => scopeSelector(s, scope, classOf));
      if (selectors.length) out.push(`${selectors.join(", ")} { ${declarations(rule.body, names, prefix)} }`);
    }
  }
  return out.join("\n");
}

/** `classOf`: what a guest class name is on the guest's elements (openMode.ts,
 *  scopedClass). Absent: class selectors are left as written. */
export function scopeCss(text: string, scope: string, prefix: string, classOf?: (name: string) => string): ScopedCss {
  const source = text.slice(0, MAX_STYLE_TEXT).replace(/\/\*[\s\S]*?\*\//g, "").replace(/<\/?style/gi, "");
  const rules = topLevelRules(source);
  const keyframes: string[] = [];
  keyframeNames(rules, keyframes);
  return { css: scopeRules(rules, scope, keyframes, prefix, classOf), keyframes };
}
