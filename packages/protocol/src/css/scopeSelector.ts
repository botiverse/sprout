import {
  ALLOWED_PSEUDO_ELEMENTS,
  CLASS_TOKEN_RE,
  COMBINATORS,
  FORBIDDEN_PSEUDO_CLASSES,
  MAX_PAREN_DEPTH,
  SAFE_LOCAL_HASH_RE,
  hasUnsafeIdentChar,
  isValidElementId,
} from "./constants.js";
import { isForbiddenCssFunction } from "./properties.js";
import { serializeTokens } from "./serialize.js";
import { findMatchingClose, splitTopLevelTokens } from './tokenizer.js';
import type { CssToken } from './tokenizer.js';

function rewriteSelectorFragment(
  tokens: readonly CssToken[],
  idPrefix: string,
  rewriteIds: boolean,
  idScope: (rawId: string) => string | null,
  classMapper: (rawClass: string) => string,
  allowNestedPseudo: boolean,
  depth = 0,
): CssToken[] | null {
  if (depth > MAX_PAREN_DEPTH) return null;
  const out: CssToken[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (
      tok.t === "bad-string" ||
      tok.t === "bad-url" ||
      tok.t === "{" ||
      tok.t === "}" ||
      tok.t === "semicolon" ||
      tok.t === "at-keyword" ||
      tok.t === "url"
    ) {
      return null;
    }
    if (tok.t === "delim" && (tok.v === "&" || tok.v === "\\")) return null;
    if (tok.t === "delim" && tok.v === "<") return null;
    if (
      (tok.t === "ident" && hasUnsafeIdentChar(tok.v)) ||
      (tok.t === "hash" && hasUnsafeIdentChar(tok.v)) ||
      (tok.t === "dimension" && hasUnsafeIdentChar(tok.unit))
    ) {
      return null;
    }

    // Attribute selector `[...]` — rewrite exact `=` matches on `name`, `id`, `for`, `href="#..."`
    if (tok.t === "[") {
      const closeIdx = findMatchingClose(tokens, i, "[");
      if (closeIdx === -1) return null;
      const inner = tokens.slice(i + 1, closeIdx);
      const rewrittenAttr = rewriteAttrSelectorTokens(inner, rewriteIds, idScope);
      if (!rewrittenAttr) return null;
      out.push({ t: "[" }, ...rewrittenAttr, { t: "]" });
      i = closeIdx;
      continue;
    }
    if (tok.t === "]" || tok.t === ")") return null;

    // Pseudo-element `::name` (strict allowlist!) or pseudo-class `:name` / `:fn(...)`
    if (tok.t === "colon") {
      const next = tokens[i + 1];
      if (!next) return null;
      if (next.t === "colon") {
        // Pseudo-element `::...` — MUST be a bare ident in `ALLOWED_PSEUDO_ELEMENTS` (no functional `::picker(...)`)
        const pe = tokens[i + 2];
        if (!pe || pe.t !== "ident" || !ALLOWED_PSEUDO_ELEMENTS.has(pe.v.toLowerCase())) {
          return null;
        }
        out.push({ t: "colon" }, { t: "colon" }, { t: "ident", v: pe.v.toLowerCase() });
        i += 2;
        continue;
      }
      if (next.t === "ident") {
        if (hasUnsafeIdentChar(next.v)) return null;
        const lower = next.v.toLowerCase();
        if (FORBIDDEN_PSEUDO_CLASSES.has(lower) || lower.startsWith("view-transition")) {
          return null;
        }
        out.push({ t: "colon" }, next);
        i++;
        continue;
      }
      if (next.t === "function") {
        if (hasUnsafeIdentChar(next.v)) return null;
        const fnLower = next.v.toLowerCase();
        if (FORBIDDEN_PSEUDO_CLASSES.has(fnLower) || isForbiddenCssFunction(fnLower)) return null;
        const closeIdx = findMatchingClose(tokens, i + 1, "(");
        if (closeIdx === -1) return null;
        const inner = tokens.slice(i + 2, closeIdx);
        if (
          allowNestedPseudo &&
          (fnLower === "not" || fnLower === "is" || fnLower === "where" || fnLower === "has")
        ) {
          const branches = splitTopLevelTokens(inner, "comma");
          const outInner: CssToken[] = [];
          for (let b = 0; b < branches.length; b++) {
            const rawBranch = branches[b]!;
            // P1-4: Reject leading sibling combinators (`+` / `~`) inside `:has(...)` so `:root:has(~ ...)` cannot probe sibling host chrome.
            if (fnLower === "has") {
              let k = 0;
              while (k < rawBranch.length && rawBranch[k]!.t === "ws") k++;
              const firstTok = rawBranch[k];
              if (firstTok && firstTok.t === "delim" && (firstTok.v === "+" || firstTok.v === "~")) {
                return null;
              }
            }
            const sub = rewriteSelectorFragment(
              rawBranch,
              idPrefix,
              rewriteIds,
              idScope,
              classMapper,
              true,
              depth + 1,
            );
            if (!sub || sub.length === 0) return null;
            if (b > 0) outInner.push({ t: "comma" });
            outInner.push(...sub);
          }
          out.push({ t: "colon" }, { t: "function", v: fnLower }, ...outInner, { t: ")" });
        } else if (fnLower === "nth-child" || fnLower === "nth-last-child") {
          // P1-1: Validate `An+B` prefix and recursively scope any `of <selector-list>` tail.
          let ofIdx = -1;
          let pD = 0;
          let bD = 0;
          for (let k = 0; k < inner.length; k++) {
            const it = inner[k]!;
            if (it.t === "(" || it.t === "function") pD++;
            else if (it.t === ")") pD = Math.max(0, pD - 1);
            else if (it.t === "[") bD++;
            else if (it.t === "]") bD = Math.max(0, bD - 1);
            else if (pD === 0 && bD === 0 && it.t === "ident" && it.v.toLowerCase() === "of") {
              ofIdx = k;
              break;
            }
          }
          const anbTokens = ofIdx === -1 ? inner : inner.slice(0, ofIdx);
          for (const it of anbTokens) {
            const okAnb =
              it.t === "ws" ||
              it.t === "number" ||
              it.t === "dimension" ||
              (it.t === "delim" && (it.v === "+" || it.v === "-")) ||
              (it.t === "ident" && /^(?:odd|even|[+-]?n(?:[+-]\d+)?)$/i.test(it.v));
            if (!okAnb) return null;
          }
          const outInner: CssToken[] = [...anbTokens];
          if (ofIdx !== -1) {
            if (!allowNestedPseudo) return null;
            const ofTail = inner.slice(ofIdx + 1);
            const branches = splitTopLevelTokens(ofTail, "comma");
            if (branches.length === 0) return null;
            outInner.push({ t: "ident", v: "of" }, { t: "ws" });
            for (let b = 0; b < branches.length; b++) {
              const sub = rewriteSelectorFragment(
                branches[b]!,
                idPrefix,
                rewriteIds,
                idScope,
                classMapper,
                true,
                depth + 1,
              );
              if (!sub || sub.length === 0) return null;
              if (b > 0) outInner.push({ t: "comma" });
              outInner.push(...sub);
            }
          }
          out.push({ t: "colon" }, { t: "function", v: fnLower }, ...outInner, { t: ")" });
        } else if (fnLower === "nth-of-type" || fnLower === "nth-last-of-type") {
          for (const it of inner) {
            const okAnb =
              it.t === "ws" ||
              it.t === "number" ||
              it.t === "dimension" ||
              (it.t === "delim" && (it.v === "+" || it.v === "-")) ||
              (it.t === "ident" && /^(?:odd|even|[+-]?n(?:[+-]\d+)?)$/i.test(it.v));
            if (!okAnb) return null;
          }
          out.push({ t: "colon" }, { t: "function", v: fnLower }, ...inner, { t: ")" });
        } else if (fnLower === "lang" || fnLower === "dir") {
          for (const it of inner) {
            const okArg =
              it.t === "ws" ||
              it.t === "comma" ||
              (it.t === "ident" && /^[A-Za-z0-9-]{1,32}$/.test(it.v)) ||
              (it.t === "string" && /^[A-Za-z0-9*-]{1,32}$/.test(it.v));
            if (!okArg) return null;
          }
          out.push({ t: "colon" }, { t: "function", v: fnLower }, ...inner, { t: ")" });
        } else {
          // Fail closed on unknown functional pseudo-classes (`:-webkit-any`, `:-moz-any`, `:matches`, etc.).
          return null;
        }
        i = closeIdx;
        continue;
      }
      return null;
    }

    // Class selector `.foo`
    if (tok.t === "delim" && tok.v === ".") {
      const next = tokens[i + 1];
      if (!next || next.t !== "ident") return null;
      if (idPrefix && !CLASS_TOKEN_RE.test(next.v)) return null;
      const mapped = idPrefix ? classMapper(next.v) : next.v;
      out.push({ t: "delim", v: "." }, { t: "ident", v: mapped });
      i++;
      continue;
    }

    // ID selector `#foo`
    if (tok.t === "hash") {
      if (!tok.id) return null;
      if (rewriteIds) {
        const scoped = idScope(tok.v);
        if (!scoped) return null;
        out.push({ t: "hash", v: scoped, id: true });
      } else {
        if (!isValidElementId(tok.v)) return null;
        out.push(tok);
      }
      continue;
    }

    // Standalone `(` or `function` is invalid in selector outside `:fn(...)`
    if (tok.t === "(" || tok.t === "function") return null;

    out.push(tok);
  }

  return out;
}

function rewriteAttrSelectorTokens(
  inner: readonly CssToken[],
  rewriteIds: boolean,
  idScope: (rawId: string) => string | null,
): CssToken[] | null {
  // Reject dangerous tokens inside `[...]`
  for (const tok of inner) {
    if (
      tok.t === "bad-string" ||
      tok.t === "bad-url" ||
      tok.t === "url" ||
      tok.t === "{" ||
      tok.t === "}" ||
      tok.t === "semicolon" ||
      tok.t === "at-keyword" ||
      (tok.t === "delim" && (tok.v === "<" || tok.v === "\\")) ||
      (tok.t === "ident" && hasUnsafeIdentChar(tok.v)) ||
      (tok.t === "function" && hasUnsafeIdentChar(tok.v)) ||
      (tok.t === "hash" && hasUnsafeIdentChar(tok.v)) ||
      (tok.t === "dimension" && hasUnsafeIdentChar(tok.unit))
    ) {
      return null;
    }
  }
  const nonWs: CssToken[] = inner.filter((t) => t.t !== "ws");
  if (nonWs.length === 0 || nonWs[0]!.t !== "ident") return null;
  const attrLower = nonWs[0]!.v.toLowerCase();

  // P1-3: Block attribute selectors probing host markers (`[data-sprout-*]`) or raw `[class*=/~=/...]`.
  if (attrLower.startsWith("data-sprout") || attrLower.startsWith("data-raft")) return null;
  const isScopedAttr = attrLower === "name" || attrLower === "id" || attrLower === "for";
  if (attrLower === "class") return null;
  if (isScopedAttr && nonWs.length > 1) {
    // Only exact `=` matching on valid scoped element IDs is allowed (blocks `[id="ctl_0"]` & `[id^="sp_"]`).
    if (
      nonWs.length < 3 ||
      nonWs[1]!.t !== "delim" ||
      nonWs[1]!.v !== "=" ||
      (nonWs[2]!.t !== "string" && nonWs[2]!.t !== "ident")
    ) {
      return null;
    }
    const valTok = nonWs[2]!;
    if (!isValidElementId(valTok.v)) return null;
    const scoped = rewriteIds ? idScope(valTok.v) : valTok.v;
    if (!scoped) return null;
    const rebuilt: CssToken[] = [nonWs[0]!, nonWs[1]!, { t: valTok.t, v: scoped }];
    if (nonWs.length > 3) {
      if (
        nonWs.length === 4 &&
        nonWs[3]!.t === "ident" &&
        (nonWs[3]!.v === "i" || nonWs[3]!.v === "I" || nonWs[3]!.v === "s" || nonWs[3]!.v === "S")
      ) {
        rebuilt.push({ t: "ws" }, nonWs[3]!);
      } else {
        return null;
      }
    }
    return rebuilt;
  }

  // Rewrite exact `=` matches on `href="#..."`
  if (
    rewriteIds &&
    attrLower === "href" &&
    nonWs.length >= 3 &&
    nonWs[1]!.t === "delim" &&
    nonWs[1]!.v === "=" &&
    nonWs[2]!.t === "string"
  ) {
    const valTok = nonWs[2]!;
    let nextValTok: CssToken = valTok;
    const m = SAFE_LOCAL_HASH_RE.exec(valTok.v);
    if (m && isValidElementId(m[1]!)) {
      const scoped = idScope(m[1]!);
      if (scoped) nextValTok = { t: "string", v: `#${scoped}` };
    }
    const rebuilt: CssToken[] = [nonWs[0]!, nonWs[1]!, nextValTok];
    if (nonWs.length > 3) {
      if (
        nonWs.length === 4 &&
        nonWs[3]!.t === "ident" &&
        (nonWs[3]!.v === "i" || nonWs[3]!.v === "I" || nonWs[3]!.v === "s" || nonWs[3]!.v === "S")
      ) {
        rebuilt.push({ t: "ws" }, nonWs[3]!);
      } else {
        return null;
      }
    }
    return rebuilt;
  }

  return [...inner];
}

function isRootTargetAt(tokens: readonly CssToken[], idx: number): number {
  const t0 = tokens[idx];
  if (!t0) return 0;
  if (t0.t === "ident") {
    const lower = t0.v.toLowerCase();
    if (lower === "html" || lower === "body") return 1;
  }
  if (t0.t === "colon") {
    const t1 = tokens[idx + 1];
    if (t1 && t1.t === "ident" && t1.v.toLowerCase() === "root") return 2;
  }
  return 0;
}

export function scopeSingleSelector(
  rawTokens: readonly CssToken[],
  scopeClass: string,
  idPrefix: string,
  rewriteIds: boolean,
  idScope: (rawId: string) => string | null,
  classMapper: (rawClass: string) => string,
): { readonly selector: string; readonly targetsRootDirectly: boolean } | null {
  let start = 0;
  let end = rawTokens.length;
  while (start < end && rawTokens[start]!.t === "ws") start++;
  while (end > start && rawTokens[end - 1]!.t === "ws") end--;
  if (start >= end) return null;

  const trimmed = rawTokens.slice(start, end);

  // Reject leading combinators (`~ *`, `+ *`, `> div`) so they can never attach as siblings to `.scopeClass`
  const first = trimmed[0]!;
  if (first.t === "delim" && COMBINATORS.has(first.v)) return null;
  // Reject trailing combinators (`div >`)
  const last = trimmed[trimmed.length - 1]!;
  if (last.t === "delim" && COMBINATORS.has(last.v)) return null;

  // Validate & rewrite class / ID / attribute / pseudo tokens
  const rewritten = rewriteSelectorFragment(trimmed, idPrefix, rewriteIds, idScope, classMapper, true);
  if (!rewritten || rewritten.length === 0) return null;

  // Check top-level `:root`, `html`, `body` positions
  const rootLen = isRootTargetAt(rewritten, 0);
  if (rootLen > 0) {
    // Reject `:root ~ *`, `html + div`, `body ~ *` (any sibling combinator after leading root compound)
    let j = rootLen;
    let pDepth = 0;
    let bDepth = 0;
    let hasDescendantCombinator = false;
    while (j < rewritten.length) {
      const tk = rewritten[j]!;
      if (tk.t === "(" || tk.t === "function") pDepth++;
      else if (tk.t === ")") pDepth = Math.max(0, pDepth - 1);
      else if (tk.t === "[") bDepth++;
      else if (tk.t === "]") bDepth = Math.max(0, bDepth - 1);
      else if (pDepth === 0 && bDepth === 0) {
        if (tk.t === "ws") {
          let k = j + 1;
          while (k < rewritten.length && rewritten[k]!.t === "ws") k++;
          const next = rewritten[k];
          if (next && next.t === "delim" && (next.v === "+" || next.v === "~")) return null;
          hasDescendantCombinator = true;
          break; // reached descendant / child combinator safely inside root
        }
        if (tk.t === "delim" && (tk.v === "+" || tk.v === "~")) return null;
        if (tk.t === "delim" && tk.v === ">") {
          hasDescendantCombinator = true;
          break;
        }
      }
      j++;
    }

    // Reject nested `:root`/`html`/`body` after a combinator (e.g. `html body` or `:root > html`)
    if (hasDescendantCombinator) {
      let np = 0;
      let nb = 0;
      for (let i = j; i < rewritten.length; i++) {
        const tk = rewritten[i]!;
        if (tk.t === "(" || tk.t === "function") np++;
        else if (tk.t === ")") np = Math.max(0, np - 1);
        else if (tk.t === "[") nb++;
        else if (tk.t === "]") nb = Math.max(0, nb - 1);
        else if (np === 0 && nb === 0 && i > 0) {
          const prev = rewritten[i - 1]!;
          const afterSep = prev.t === "ws" || (prev.t === "delim" && COMBINATORS.has(prev.v));
          if (afterSep && isRootTargetAt(rewritten, i) > 0) return null;
        }
      }
    }

    const rest = rewritten.slice(rootLen);
    const selector = !scopeClass
      ? serializeTokens(rewritten)
      : serializeTokens([{ t: "delim", v: "." }, { t: "ident", v: scopeClass }, ...rest]);
    return { selector, targetsRootDirectly: !hasDescendantCombinator };
  }

  // Reject `:root`/`html`/`body` appearing after a combinator (e.g. `:not(.q) > html`)
  {
    let pDepth = 0;
    let bDepth = 0;
    for (let i = 0; i < rewritten.length; i++) {
      const tk = rewritten[i]!;
      if (tk.t === "(" || tk.t === "function") pDepth++;
      else if (tk.t === ")") pDepth = Math.max(0, pDepth - 1);
      else if (tk.t === "[") bDepth++;
      else if (tk.t === "]") bDepth = Math.max(0, bDepth - 1);
      else if (pDepth === 0 && bDepth === 0 && i > 0) {
        const prev = rewritten[i - 1]!;
        const afterSep = prev.t === "ws" || (prev.t === "delim" && COMBINATORS.has(prev.v));
        if (afterSep && isRootTargetAt(rewritten, i) > 0) return null;
      }
    }
  }

  if (!scopeClass) return { selector: serializeTokens(rewritten), targetsRootDirectly: false };
  const prefixed: CssToken[] = [
    { t: "delim", v: "." },
    { t: "ident", v: scopeClass },
    { t: "ws" },
    ...rewritten,
  ];
  return { selector: serializeTokens(prefixed), targetsRootDirectly: false };
}

