/**
 * Strict-mode lexical scanner for guest `__load` (no `with (__scope)`):
 * identifies unbound PascalCase JSX tag references and top-level component candidates.
 */

import type { GuestGlobal, GuestPrimordials } from "./types.js";

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPart(c: number): boolean {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}

function isUpper(c: number): boolean {
  return c >= 65 && c <= 90;
}

export function scanModuleIdentifiers(
  code: string,
  G: GuestGlobal,
  p: GuestPrimordials,
  reservedGlobals: Record<string, true>,
): {
  unboundTags: string[];
  topLevelCands: string[];
} {
  const jsxTags: Record<string, true> = p.createNullObj();
  const declared: Record<string, true> = p.createNullObj();
  const topCands: string[] = [];
  const topCandsSeen: Record<string, true> = p.createNullObj();

  const len = code.length;
  let i = 0;
  let braceDepth = 0;
  let prevToken = "";
  let expectDeclName = false;
  let expectDeclIsTop = false;
  let parenAfterH = false;

  while (i < len) {
    const c = p.strCode(code, i);
    // Whitespace
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
      i++;
      continue;
    }
    // Line comment
    if (c === 47 && i + 1 < len && p.strCode(code, i + 1) === 47) {
      i += 2;
      while (i < len && p.strCode(code, i) !== 10 && p.strCode(code, i) !== 13) i++;
      continue;
    }
    // Block comment
    if (c === 47 && i + 1 < len && p.strCode(code, i + 1) === 42) {
      i += 2;
      while (i + 1 < len && !(p.strCode(code, i) === 42 && p.strCode(code, i + 1) === 47)) i++;
      i += 2;
      continue;
    }
    // String / template literals
    if (c === 34 || c === 39 || c === 96) {
      const quote = c;
      i++;
      while (i < len) {
        const sc = p.strCode(code, i);
        if (sc === 92) {
          i += 2;
          continue;
        }
        if (sc === quote) {
          i++;
          break;
        }
        i++;
      }
      prevToken = "";
      expectDeclName = false;
      parenAfterH = false;
      continue;
    }
    if (c === 123) {
      braceDepth++;
      if (expectDeclName) {
        i++;
        let dDepth = 1;
        while (i < len && dDepth > 0) {
          const dc = p.strCode(code, i);
          if (dc === 123) dDepth++;
          else if (dc === 125) {
            dDepth--;
            if (dDepth === 0) {
              i++;
              break;
            }
          } else if (isIdentStart(dc)) {
            const ds = i;
            i++;
            while (i < len && isIdentPart(p.strCode(code, i))) i++;
            const dName = p.strSlice(code, ds, i);
            let peek = i;
            while (peek < len && (p.strCode(code, peek) === 32 || p.strCode(code, peek) === 9)) peek++;
            if (peek >= len || p.strCode(code, peek) !== 58) {
              declared[dName] = true;
            }
            continue;
          }
          i++;
        }
        braceDepth--;
        expectDeclName = false;
        prevToken = "}";
        continue;
      }
      prevToken = "{";
      parenAfterH = false;
      i++;
      continue;
    }
    if (c === 125) {
      if (braceDepth > 0) braceDepth--;
      prevToken = "}";
      expectDeclName = false;
      parenAfterH = false;
      i++;
      continue;
    }
    if (c === 40) {
      parenAfterH = prevToken === "__h" || prevToken === "h";
      prevToken = "(";
      expectDeclName = false;
      i++;
      continue;
    }
    if (isIdentStart(c)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(p.strCode(code, i))) i++;
      const word = p.strSlice(code, start, i);

      if (parenAfterH && isUpper(p.strCode(word, 0))) {
        let peek = i;
        while (
          peek < len &&
          (p.strCode(code, peek) === 32 ||
            p.strCode(code, peek) === 9 ||
            p.strCode(code, peek) === 10 ||
            p.strCode(code, peek) === 13)
        ) {
          peek++;
        }
        if (peek < len && (p.strCode(code, peek) === 44 || p.strCode(code, peek) === 41)) {
          jsxTags[word] = true;
        }
      }
      parenAfterH = false;

      if (expectDeclName) {
        declared[word] = true;
        if (expectDeclIsTop && isUpper(p.strCode(word, 0)) && !p.hasOwn(topCandsSeen, word)) {
          topCandsSeen[word] = true;
          p.arrPush(topCands, word);
        }
        expectDeclName = false;
        prevToken = word;
        continue;
      }

      if (
        (word === "function" || word === "class" || word === "const" || word === "let" || word === "var") &&
        prevToken !== "."
      ) {
        expectDeclName = true;
        expectDeclIsTop = braceDepth === 0;
      }
      prevToken = word;
      continue;
    }
    if (c === 46) {
      prevToken = ".";
      parenAfterH = false;
      i++;
      continue;
    }
    if (c === 42 && expectDeclName) {
      i++;
      continue;
    }
    prevToken = "";
    expectDeclName = false;
    parenAfterH = false;
    i++;
  }

  const unboundTags: string[] = [];
  const tagKeys = p.ownKeys(jsxTags);
  for (let ti = 0; ti < tagKeys.length; ti++) {
    const tk = tagKeys[ti]!;
    if (
      tk === "exports" ||
      tk === "module" ||
      tk === "require" ||
      p.hasOwn(declared, tk) ||
      p.hasOwn(G, tk) ||
      p.hasOwn(reservedGlobals, tk)
    ) {
      continue;
    }
    p.arrPush(unboundTags, tk);
  }
  return { unboundTags, topLevelCands: topCands };
}
