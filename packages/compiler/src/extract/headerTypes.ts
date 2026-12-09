import {
  IDENT_START_RE,
  MAX_HEADER_TYPE_DEPTH,
  TYPE_PREFIX_KEYWORDS,
  readIdentAt,
  scanQuotedStringEnd,
  skipTriviaAt,
} from "./lexer.js";

export interface HeaderConsumeResult {
  readonly pos: number;
  readonly error?: string;
  readonly errorPos?: number;
}

/**
 * Scans a TypeScript template literal type (`` `...${Type}...` ``) inside a header
 * `type` or `interface` declaration in strictly O(n) time, supporting escaped characters
 * and nested `${...}` type expressions (up to `MAX_HEADER_TYPE_DEPTH`).
 */
export function scanTemplateLiteralTypeEnd(src: string, openPos: number, depth: number): number {
  if (depth > MAX_HEADER_TYPE_DEPTH) return -1;
  let i = openPos + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i + 1;
    if (ch === "$" && src[i + 1] === "{") {
      const closePos = consumeBalanced(src, i + 1, "{", "}", depth + 1, true);
      if (closePos < 0) return -1;
      i = closePos;
      continue;
    }
    i++;
  }
  return -1;
}

export function consumeBalanced(
  src: string,
  openPos: number,
  openCh: string,
  closeCh: string,
  depth = 0,
  allowTemplateTypes = false,
): number {
  if (depth > MAX_HEADER_TYPE_DEPTH) return -1;
  let nest = 1;
  let i = openPos + 1;
  while (i < src.length && nest > 0) {
    i = skipTriviaAt(src, i).pos;
    if (i >= src.length) return -1;
    const c = src[i]!;
    if (c === '"' || c === "'") {
      const end = scanQuotedStringEnd(src, i);
      if (end === -1) return -1;
      i = end;
      continue;
    }
    if (c === "`") {
      if (!allowTemplateTypes) return -1;
      const end = scanTemplateLiteralTypeEnd(src, i, depth + 1);
      if (end === -1) return -2;
      i = end;
      continue;
    }
    // P1-8: `=>` inside `<T extends () => void>` must NOT decrement `< ... >` nesting!
    if (openCh === "<" && closeCh === ">" && c === "=" && src[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (c === openCh) nest++;
    else if (c === closeCh) nest--;
    i++;
  }
  return nest === 0 ? i : -1;
}

/**
 * Consumes a static header `import ...` statement (never contains JSX, regexes, or expressions).
 * Returns next cursor position, or -1 if this is not a static import statement (e.g. `import(...)`).
 */
export function consumeHeaderImport(src: string, afterImportPos: number): number {
  let i = skipTriviaAt(src, afterImportPos).pos;
  if (i >= src.length) return -1;
  // `import(...)` or `import.meta` is a runtime expression, not a header import.
  if (src[i] === "(" || src[i] === ".") return -1;

  // Side-effect import: `import "mod";`
  if (src[i] === '"' || src[i] === "'") {
    const end = scanQuotedStringEnd(src, i);
    if (end === -1) return -1;
    i = skipTriviaAt(src, end).pos;
    if (src[i] === ";") i++;
    return i;
  }

  // Optional `import type ...`
  const maybeType = readIdentAt(src, i);
  if (maybeType?.name === "type") {
    const nextP = skipTriviaAt(src, maybeType.end).pos;
    const nc = src[nextP];
    if (nc && (nc === "{" || nc === "*" || IDENT_START_RE.test(nc))) {
      // Make sure it's not `import type from "x"`
      const afterWord = readIdentAt(src, nextP);
      if (afterWord?.name !== "from") {
        i = nextP;
      }
    }
  }

  // Consume import clause (default, `* as ns`, `{ ... }`) until `from`
  let seenFrom = false;
  while (i < src.length) {
    i = skipTriviaAt(src, i).pos;
    if (i >= src.length) return -1;
    const ch = src[i]!;
    if (ch === "{") {
      const end = consumeBalanced(src, i, "{", "}");
      if (end === -1) return -1;
      i = end;
      continue;
    }
    if (ch === "*" || ch === ",") {
      i++;
      continue;
    }
    const id = readIdentAt(src, i);
    if (!id) return -1;
    i = id.end;
    if (id.name === "from") {
      const afterFrom = skipTriviaAt(src, i).pos;
      if (src[afterFrom] === '"' || src[afterFrom] === "'") {
        seenFrom = true;
        break;
      }
    }
  }
  if (!seenFrom) return -1;

  i = skipTriviaAt(src, i).pos;
  if (src[i] !== '"' && src[i] !== "'") return -1;
  const specEnd = scanQuotedStringEnd(src, i);
  if (specEnd === -1) return -1;
  i = skipTriviaAt(src, specEnd).pos;

  // Optional `with { ... }` / `assert { ... }` import attributes
  const attrKw = readIdentAt(src, i);
  if (attrKw && (attrKw.name === "with" || attrKw.name === "assert")) {
    const bracePos = skipTriviaAt(src, attrKw.end).pos;
    if (src[bracePos] === "{") {
      const end = consumeBalanced(src, bracePos, "{", "}");
      if (end === -1) return -1;
      i = skipTriviaAt(src, end).pos;
    }
  }

  if (src[i] === ";") i++;
  return i;
}

/** Consumes a header `interface Name ... { ... }` declaration. */
export function consumeHeaderInterface(src: string, afterKeywordPos: number): HeaderConsumeResult {
  let i = skipTriviaAt(src, afterKeywordPos).pos;
  const name = readIdentAt(src, i);
  if (!name) return { pos: -1 };
  i = name.end;
  while (i < src.length) {
    i = skipTriviaAt(src, i).pos;
    if (i >= src.length) return { pos: -1 };
    const ch = src[i]!;
    if (ch === "<") {
      const end = consumeBalanced(src, i, "<", ">", 0, true);
      if (end === -2) {
        return {
          pos: -1,
          error: "Unterminated or overly nested template literal type in header interface.",
          errorPos: i,
        };
      }
      if (end === -1) return { pos: -1 };
      i = end;
      continue;
    }
    if (ch === "{") {
      const end = consumeBalanced(src, i, "{", "}", 0, true);
      if (end === -2) {
        return {
          pos: -1,
          error: "Unterminated or overly nested template literal type in header interface.",
          errorPos: i,
        };
      }
      if (end === -1) return { pos: -1 };
      i = skipTriviaAt(src, end).pos;
      if (src[i] === ";") i++;
      return { pos: i };
    }
    if (ch === ";") return { pos: -1 };
    i++;
  }
  return { pos: -1 };
}

/** Consumes a header `type Name [<...>] = <Type>;` alias declaration. */
export function consumeHeaderTypeAlias(src: string, afterKeywordPos: number): HeaderConsumeResult {
  let i = skipTriviaAt(src, afterKeywordPos).pos;
  // Support `export type { ... } [from "..."]`
  if (src[i] === "{") {
    const end = consumeBalanced(src, i, "{", "}");
    if (end < 0) return { pos: -1 };
    i = skipTriviaAt(src, end).pos;
    const maybeFrom = readIdentAt(src, i);
    if (maybeFrom?.name === "from") {
      i = skipTriviaAt(src, maybeFrom.end).pos;
      if (src[i] !== '"' && src[i] !== "'") return { pos: -1 };
      const specEnd = scanQuotedStringEnd(src, i);
      if (specEnd === -1) return { pos: -1 };
      i = skipTriviaAt(src, specEnd).pos;
    }
    if (src[i] === ";") i++;
    return { pos: i };
  }

  const name = readIdentAt(src, i);
  if (!name) return { pos: -1 };
  i = skipTriviaAt(src, name.end).pos;
  if (src[i] === "<") {
    const end = consumeBalanced(src, i, "<", ">", 0, true);
    if (end === -2) {
      return {
        pos: -1,
        error: "Unterminated or overly nested template literal type in header type alias.",
        errorPos: i,
      };
    }
    if (end === -1) return { pos: -1 };
    i = skipTriviaAt(src, end).pos;
  }
  if (src[i] !== "=") return { pos: -1 };
  i++;

  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let seenAtom = false;
  while (i < src.length) {
    const triv = skipTriviaAt(src, i);
    if (triv.unterminatedComment) return { pos: -1 };
    i = triv.pos;
    if (i >= src.length) return { pos: i };
    const ch = src[i]!;
    if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      if (ch === ";") return { pos: i + 1 };
      // P0-8: TypeScript types NEVER contain a bare `/` (RegExp/division). Stopping before `/`
      // and before any non-continuation token after a newline closes RegExp/runtime smuggling.
      if (ch === "/") return { pos: i };
      if (triv.sawNewline && seenAtom) {
        const nextWord = readIdentAt(src, i);
        const isExtends = nextWord?.name === "extends";
        if (!("|&?:.[".includes(ch) || src.startsWith("=>", i) || isExtends)) {
          return { pos: i };
        }
      }
    }
    if (ch === '"' || ch === "'") {
      const end = scanQuotedStringEnd(src, i);
      if (end === -1) return { pos: -1 };
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = true;
      i = end;
      continue;
    }
    if (ch === "`") {
      const end = scanTemplateLiteralTypeEnd(src, i, 0);
      if (end === -1) {
        return {
          pos: -1,
          error: "Unterminated or overly nested template literal type in header type alias.",
          errorPos: i,
        };
      }
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = true;
      i = end;
      continue;
    }
    if (ch === "=" && src[i + 1] === ">") {
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = false;
      i += 2;
      continue;
    }
    if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      if ("|&?:".includes(ch)) {
        seenAtom = false;
        i++;
        continue;
      }
      const word = readIdentAt(src, i);
      if (word) {
        seenAtom = !TYPE_PREFIX_KEYWORDS.has(word.name);
        i = word.end;
        continue;
      }
    }
    if (ch === "<") angle++;
    else if (ch === ">" && angle > 0) {
      angle--;
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = true;
    } else if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) {
      paren--;
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = true;
    } else if (ch === "{") brace++;
    else if (ch === "}" && brace > 0) {
      brace--;
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = true;
    } else if (ch === "[") bracket++;
    else if (ch === "]" && bracket > 0) {
      bracket--;
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = true;
    } else if (angle === 0 && paren === 0 && brace === 0 && bracket === 0 && ch >= "0" && ch <= "9") {
      seenAtom = true;
    }
    i++;
  }
  return { pos: i };
}

export function scanTypeAnnotationUntilEquals(
  src: string,
  pos: number,
): { pos: number; error?: string } {
  let i = pos;
  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  while (i < src.length) {
    i = skipTriviaAt(src, i).pos;
    if (i >= src.length) return { pos: -1 };
    const ch = src[i]!;
    if (ch === '"' || ch === "'") {
      const end = scanQuotedStringEnd(src, i);
      if (end === -1) return { pos: -1 };
      i = end;
      continue;
    }
    if (ch === "`") {
      return {
        pos: -1,
        error: "Template literal types (`...`) are not allowed in header declaration type annotations.",
      };
    }
    if (ch === "=" && src[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      if (ch === "=") return { pos: i };
      if (ch === ";") return { pos: -1 };
    }
    if (ch === "<") angle++;
    else if (ch === ">" && angle > 0) angle--;
    else if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) paren--;
    else if (ch === "{") brace++;
    else if (ch === "}" && brace > 0) brace--;
    else if (ch === "[") bracket++;
    else if (ch === "]" && bracket > 0) bracket--;
    i++;
  }
  return { pos: -1 };
}

/**
 * Pure zero-execution static extractor for Sprout V2 header declarations
 * (`shared`, `wake`, `fallbackTemplate`, `catalogVersion`).
 *
 * **SINGLE SOURCE OF TRUTH CONTRACT**:
 * - The returned `declaration` is the **sole authoritative source** of `shared`, `wake`,
 *   `fallbackTemplate`, and `catalogVersion` for both the Raft server and host runtime.
 * - Server and host runtime MUST NEVER read these four fields from executed QuickJS/JS
 *   module `exports` (so post-header mutations like `(shared as any).x = ...` or direct
 *   CommonJS assignments like `exports.shared = ...` have zero effect).
 * - Declarations MUST appear in the **file header prologue**: only comments, `import`
 *   statements, `type` / `interface` declarations, and standalone
 *   `export const <name> = <literal>` statements are parsed. Parsing stops immediately at
 *   the first non-prologue statement (eliminating JSX/regex/expression scanner ambiguity).
 * - Depends ONLY on `@sprout/protocol` (zero `sucrase`, QuickJS, or DOM dependencies).
 */
