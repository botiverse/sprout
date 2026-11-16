import { EsmLoaderError } from "./types";

export interface ScannedSpecSpan {
  /** Quote-interior start offset in `source`. */
  readonly start: number;
  /** Quote-interior end offset in `source`. */
  readonly end: number;
  readonly rawSpecifier: string;
}

export interface ScannedModule {
  readonly specifiers: readonly ScannedSpecSpan[];
}

const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[A-Za-z0-9_$]/;
const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

interface Token {
  readonly kind: "word" | "string" | "punct";
  readonly value: string;
  readonly start: number;
  readonly end: number;
  readonly prevNonWsChar: string;
}

function tokenizeJs(source: string): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;
  let prevNonWsChar = "";

  const skipString = (quote: string, start: number): Token => {
    i += 1;
    let val = "";
    while (i < len) {
      const ch = source[i]!;
      if (ch === "\\") {
        val += source.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === quote) {
        const end = i;
        i += 1;
        prevNonWsChar = quote;
        return { kind: "string", value: val, start: start + 1, end, prevNonWsChar };
      }
      val += ch;
      i += 1;
    }
    return { kind: "string", value: val, start: start + 1, end: len, prevNonWsChar };
  };

  while (i < len) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    // String literal
    if (ch === "'" || ch === '"') {
      tokens.push(skipString(ch, i));
      continue;
    }
    // Template literal (scan `${ ... }` expressions as normal tokens!)
    if (ch === "`") {
      i += 1;
      while (i < len) {
        const tc = source[i]!;
        if (tc === "\\") {
          i += 2;
          continue;
        }
        if (tc === "`") {
          prevNonWsChar = "`";
          i += 1;
          break;
        }
        if (tc === "$" && source[i + 1] === "{") {
          tokens.push({ kind: "punct", value: "{", start: i, end: i + 2, prevNonWsChar });
          prevNonWsChar = "{";
          i += 2;
          // Stop template scan temporarily? Instead, track template brace depth inline:
          let depth = 1;
          const innerStart = i;
          while (i < len && depth > 0) {
            const ic = source[i]!;
            if (ic === "'" || ic === '"' || ic === "`") {
              const q = ic;
              i += 1;
              while (i < len && source[i] !== q) {
                if (source[i] === "\\") i += 2;
                else i += 1;
              }
              i += 1;
              continue;
            }
            if (ic === "{") depth += 1;
            else if (ic === "}") depth -= 1;
            i += 1;
          }
          const exprSrc = source.slice(innerStart, i - 1);
          for (const innerTok of tokenizeJs(exprSrc)) {
            tokens.push({
              ...innerTok,
              start: innerTok.start + innerStart,
              end: innerTok.end + innerStart,
            });
          }
          tokens.push({ kind: "punct", value: "}", start: i - 1, end: i, prevNonWsChar: "}" });
          continue;
        }
        i += 1;
      }
      continue;
    }
    // Regex literal (after operator/delimiter punctuation OR expression-prefix keywords like `return /await/`)
    const lastTok = tokens.length > 0 ? tokens[tokens.length - 1] : undefined;
    const prevPrevTok = tokens.length > 1 ? tokens[tokens.length - 2] : undefined;
    const afterRegexKeyword =
      lastTok?.kind === "word" &&
      REGEX_PRECEDING_KEYWORDS.has(lastTok.value) &&
      !(prevPrevTok?.kind === "punct" && prevPrevTok.value === ".");
    if (
      ch === "/" &&
      (prevNonWsChar === "" || "(=,[!&|?:;{}+-*%<>^~".includes(prevNonWsChar) || afterRegexKeyword)
    ) {
      i += 1;
      let inClass = false;
      while (i < len) {
        const rc = source[i]!;
        if (rc === "\\") {
          i += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          i += 1;
          while (i < len && /[a-z]/i.test(source[i]!)) i += 1;
          break;
        }
        i += 1;
      }
      prevNonWsChar = "/";
      continue;
    }
    // Identifier / keyword
    if (IDENT_START.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && IDENT_PART.test(source[i]!)) i += 1;
      const value = source.slice(start, i);
      tokens.push({ kind: "word", value, start, end: i, prevNonWsChar });
      prevNonWsChar = value[value.length - 1]!;
      continue;
    }
    // Two-char arrow `=>`
    if (ch === "=" && source[i + 1] === ">") {
      tokens.push({ kind: "punct", value: "=>", start: i, end: i + 2, prevNonWsChar });
      prevNonWsChar = ">";
      i += 2;
      continue;
    }
    tokens.push({ kind: "punct", value: ch, start: i, end: i + 1, prevNonWsChar });
    if (ch.trim() !== "") prevNonWsChar = ch;
    i += 1;
  }
  return tokens;
}

/**
 * Scans an ES module source to:
 * 1. Extract static `import ... from "x"`, `import "x"`, and `export ... from "x"` spans;
 * 2. Reject Top-Level `await` (`MODULE_ASYNC_INIT_UNSUPPORTED`, v4 §8) while permitting `await` inside `async` functions/arrows/methods;
 * 3. Reject dynamic `import(...)` (`DYNAMIC_IMPORT_DENIED`, v4 §8).
 */
export function scanEsmModule(source: string, moduleIdForError?: string): ScannedModule {
  const tokens = tokenizeJs(source);
  const specifiers: ScannedSpecSpan[] = [];

  // Track function scope depth: each entry records whether that function scope is `async` (`true`) or sync (`false`),
  // and the brace depth at which it ends (or `-1` for expression-bodied `async () => expr` until `,` / `;` / `)` at parenDepth).
  const braceScopes: Array<{ isFunction: boolean; isAsync: boolean }> = [];
  let pendingFunctionAsync: boolean | null = null;
  let exprArrowAsyncParenDepth: number[] = [];
  let parenDepth = 0;

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx]!;
    const prev = idx > 0 ? tokens[idx - 1] : undefined;
    const next = idx + 1 < tokens.length ? tokens[idx + 1] : undefined;
    const isProperty = prev?.kind === "punct" && prev.value === ".";

    if (tok.kind === "punct") {
      if (tok.value === "(") {
        parenDepth += 1;
      } else if (tok.value === ")") {
        exprArrowAsyncParenDepth = exprArrowAsyncParenDepth.filter((d) => d < parenDepth);
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (tok.value === "{") {
        if (pendingFunctionAsync !== null) {
          braceScopes.push({ isFunction: true, isAsync: pendingFunctionAsync });
          pendingFunctionAsync = null;
        } else {
          braceScopes.push({ isFunction: false, isAsync: false });
        }
      } else if (tok.value === "}") {
        braceScopes.pop();
      } else if (tok.value === ";" || (tok.value === "," && exprArrowAsyncParenDepth.includes(parenDepth))) {
        exprArrowAsyncParenDepth = exprArrowAsyncParenDepth.filter((d) => d !== parenDepth);
      } else if (tok.value === "=>") {
        // Check if preceded by `async` before params
        let scanBack = idx - 1;
        if (tokens[scanBack]?.value === ")") {
          let pd = 1;
          scanBack -= 1;
          while (scanBack >= 0 && pd > 0) {
            if (tokens[scanBack]!.value === ")") pd += 1;
            else if (tokens[scanBack]!.value === "(") pd -= 1;
            scanBack -= 1;
          }
        } else {
          scanBack -= 1;
        }
        const arrowIsAsync = scanBack >= 0 && tokens[scanBack]?.kind === "word" && tokens[scanBack]?.value === "async";
        if (next?.value === "{") {
          pendingFunctionAsync = arrowIsAsync;
        } else if (arrowIsAsync) {
          exprArrowAsyncParenDepth.push(parenDepth);
        }
      }
      continue;
    }

    if (tok.kind === "word" && !isProperty) {
      if (tok.value === "function") {
        const isAsync = prev?.kind === "word" && prev.value === "async";
        pendingFunctionAsync = isAsync;
        continue;
      }
      // Async class/object method: `async foo(...) {`
      if (tok.value === "async" && next?.kind === "word" && next.value !== "function" && tokens[idx + 2]?.value === "(") {
        pendingFunctionAsync = true;
        continue;
      }

      if (tok.value === "await") {
        const insideAsyncFn =
          exprArrowAsyncParenDepth.length > 0 ||
          [...braceScopes].reverse().find((s) => s.isFunction)?.isAsync === true;
        if (!insideAsyncFn) {
          throw new EsmLoaderError(
            "MODULE_ASYNC_INIT_UNSUPPORTED",
            `Top-level await is not supported in synchronous GenUI modules${moduleIdForError ? ` (${moduleIdForError})` : ""}`,
            moduleIdForError,
          );
        }
      }

      if (tok.value === "import") {
        // Reject dynamic `import(...)`, allow `import.meta`
        if (next?.kind === "punct" && next.value === "(") {
          throw new EsmLoaderError(
            "DYNAMIC_IMPORT_DENIED",
            `Dynamic import() is denied in v1 GenUI modules${moduleIdForError ? ` (${moduleIdForError})` : ""}`,
            moduleIdForError,
          );
        }
        if (next?.kind === "punct" && next.value === ".") {
          continue;
        }
        // Side-effect import: `import "spec"`
        if (next?.kind === "string") {
          specifiers.push({ start: next.start, end: next.end, rawSpecifier: next.value });
          continue;
        }
        // Scan forward to `from "spec"`
        for (let k = idx + 1; k < tokens.length; k += 1) {
          const tk = tokens[k]!;
          if (tk.kind === "punct" && tk.value === ";") break;
          if (tk.kind === "word" && tk.value === "from" && tokens[k + 1]?.kind === "string") {
            const strTok = tokens[k + 1]!;
            specifiers.push({ start: strTok.start, end: strTok.end, rawSpecifier: strTok.value });
            idx = k + 1;
            break;
          }
        }
        continue;
      }

      if (tok.value === "export") {
        // Scan forward on re-exports: `export { a } from "spec"` or `export * from "spec"` or `export * as ns from "spec"`
        for (let k = idx + 1; k < tokens.length; k += 1) {
          const tk = tokens[k]!;
          if (tk.kind === "punct" && tk.value === ";") break;
          // Stop if this is `export function`, `export const`, `export class`, `export default`
          if (
            k === idx + 1 &&
            tk.kind === "word" &&
            (tk.value === "const" || tk.value === "let" || tk.value === "var" || tk.value === "function" || tk.value === "class" || tk.value === "default" || tk.value === "async")
          ) {
            break;
          }
          if (tk.kind === "word" && tk.value === "from" && tokens[k + 1]?.kind === "string") {
            const strTok = tokens[k + 1]!;
            specifiers.push({ start: strTok.start, end: strTok.end, rawSpecifier: strTok.value });
            idx = k + 1;
            break;
          }
        }
      }
    }
  }

  return { specifiers };
}

export function rewriteModuleSpecifiers(
  source: string,
  spans: readonly ScannedSpecSpan[],
  mapSpec: (raw: string) => string,
): string {
  if (spans.length === 0) return source;
  const sorted = [...spans].sort((a, b) => b.start - a.start);
  let out = source;
  for (const span of sorted) {
    const mapped = mapSpec(span.rawSpecifier);
    out = out.slice(0, span.start) + mapped + out.slice(span.end);
  }
  return out;
}
