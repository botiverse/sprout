import { compileStrict } from "./compile.js";

export interface StreamCompletion {
  readonly completedSource: string;
  readonly hasDefault: boolean;
}

export interface StreamCompileResult {
  readonly code: string;
  readonly hasDefault: boolean;
  readonly changed: boolean;
}

const DEFAULT_EXPORT_RE =
  /\bexport\s+default\s+(?:(?:async\s+)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\([^)]*\)\s*\{|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|[A-Z][A-Za-z0-9_$]*\s*(?:;|$))|^[ \t]*(?:async[ \t]+)?(?:function[ \t]+[A-Z][A-Za-z0-9_$]*\s*\([^)]*\)\s*\{|(?:const|let|var)[ \t]+[A-Z][A-Za-z0-9_$]*\s*=\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/m;

const JSX_TAG_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$.-]*/;

function prevNonWsIndex(str: string, beforeIndex: number): number {
  let k = beforeIndex - 1;
  while (k >= 0) {
    const c = str.charCodeAt(k);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) return k;
    k--;
  }
  return -1;
}

function canStartJsxAt(str: string, ltIndex: number): boolean {
  const prevIdx = prevNonWsIndex(str, ltIndex);
  if (prevIdx === -1) return true;
  const prevChar = str[prevIdx]!;
  if ("({[,:?=>;".includes(prevChar)) return true;
  // Check trailing `return` keyword without allocating full prefix slices.
  if (prevIdx >= 5 && str.startsWith("return", prevIdx - 5)) {
    const beforeReturn = prevIdx >= 6 ? str[prevIdx - 6]! : "";
    if (!beforeReturn || !/[A-Za-z0-9_$]/.test(beforeReturn)) return true;
  }
  return false;
}

/**
 * Lightweight, strictly O(n) stateless streaming TSX completion (~140 LOC replacing the
 * 8,357-line vendored Sucrase fork). Closes unclosed comments, quotes, JSX tags, and
 * braces/parens so an arriving LLM token stream compiles cleanly during preview.
 */
export function completeStreamingSource(partial: string): StreamCompletion {
  if (typeof partial !== "string") {
    return { completedSource: "", hasDefault: false };
  }

  const len = partial.length;
  const stack: Array<{ kind: "brace" | "paren" | "bracket" | "jsx"; tag?: string }> = [];
  let inLineComment = false;
  let inBlockComment = false;
  let quote: string | null = null;
  let jsxTagOpenPos = -1;
  let jsxTagStackDepth = 0;
  let jsxTagBraceDepth = 0;

  for (let i = 0; i < len; i++) {
    const ch = partial[i]!;
    const next = partial[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (quote !== null) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }

    if (jsxTagOpenPos !== -1) {
      if (ch === "{") {
        jsxTagBraceDepth++;
        stack.push({ kind: "brace" });
      } else if (ch === "}") {
        if (jsxTagBraceDepth > 0) jsxTagBraceDepth--;
        if (stack[stack.length - 1]?.kind === "brace") stack.pop();
      } else if (jsxTagBraceDepth === 0 && ch === ">" && partial[i - 1] !== "=") {
        const tagSlice = partial.slice(jsxTagOpenPos + 1, i).trim();
        jsxTagOpenPos = -1;
        if (tagSlice.endsWith("/")) {
          // Self-closing tag: nothing pushed.
        } else if (tagSlice.startsWith("/")) {
          const closing = tagSlice.slice(1).trim();
          for (let k = stack.length - 1; k >= 0; k--) {
            if (stack[k]!.kind === "jsx" && stack[k]!.tag === closing) {
              stack.splice(k);
              break;
            }
          }
        } else {
          const name = tagSlice === "" ? "" : (JSX_TAG_NAME_RE.exec(tagSlice)?.[0] ?? "");
          stack.push({ kind: "jsx", tag: name });
        }
      }
      continue;
    }

    if (ch === "<") {
      const nextCh = next ?? "";
      const isCloseOrFrag = nextCh === ">" || nextCh === "/";
      const isAlpha =
        nextCh.length === 1 &&
        ((nextCh >= "A" && nextCh <= "Z") || (nextCh >= "a" && nextCh <= "z"));
      if ((isCloseOrFrag || isAlpha) && (nextCh === "/" || canStartJsxAt(partial, i))) {
        jsxTagOpenPos = i;
        jsxTagStackDepth = stack.length;
        jsxTagBraceDepth = 0;
        continue;
      }
    }

    if (ch === "{") stack.push({ kind: "brace" });
    else if (ch === "(") stack.push({ kind: "paren" });
    else if (ch === "[") stack.push({ kind: "bracket" });
    else if (ch === "}" && stack[stack.length - 1]?.kind === "brace") stack.pop();
    else if (ch === ")" && stack[stack.length - 1]?.kind === "paren") stack.pop();
    else if (ch === "]" && stack[stack.length - 1]?.kind === "bracket") stack.pop();
  }

  // Trim an incomplete half-typed JSX opening/closing tag at EOF cleanly and discard
  // any braces opened inside that trimmed tag so no stray `}` is emitted.
  let out: string;
  if (jsxTagOpenPos !== -1) {
    out = partial.slice(0, jsxTagOpenPos);
    stack.length = jsxTagStackDepth;
  } else {
    out = partial;
    if (inBlockComment) out += "*/";
    if (quote !== null) out += quote;
  }

  // Close open constructs in reverse nesting order.
  for (let i = stack.length - 1; i >= 0; i--) {
    const top = stack[i]!;
    if (top.kind === "jsx") out += top.tag ? `</${top.tag}>` : "</>";
    else if (top.kind === "brace") out += "}";
    else if (top.kind === "paren") out += ")";
    else if (top.kind === "bracket") out += "]";
  }

  return {
    completedSource: out,
    hasDefault: DEFAULT_EXPORT_RE.test(out),
  };
}

/**
 * Best-effort tolerant compilation for streaming previews.
 * Tries strict compile first, then lightweight completion, then trims trailing incomplete lines.
 */
export function compileTolerant(partial: string): string {
  if (typeof partial !== "string") return "";
  try {
    return compileStrict(partial);
  } catch {
    // Fall through to completion.
  }

  const completed = completeStreamingSource(partial);
  try {
    return compileStrict(completed.completedSource);
  } catch {
    // Trim line-by-line up to 6 lines back to recover the last cleanly completable boundary.
    const lines = partial.split("\n");
    for (let drop = 1; drop <= Math.min(6, lines.length - 1); drop++) {
      const candidate = completeStreamingSource(lines.slice(0, lines.length - drop).join("\n"));
      try {
        return compileStrict(candidate.completedSource);
      } catch {
        // Keep backing up.
      }
    }
    return "";
  }
}

/**
 * Thin stateful cache for streaming updates.
 * Replaces the old 262-line Cell-hoisting StreamCompiler with pure stateless compilation.
 */
export class StreamCompiler {
  private lastSource = "";
  private lastCode = "";
  private lastHasDefault = false;

  update(source: string): StreamCompileResult {
    if (source === this.lastSource) {
      return { code: this.lastCode, hasDefault: this.lastHasDefault, changed: false };
    }
    const { hasDefault } = completeStreamingSource(source);
    const code = hasDefault ? compileTolerant(source) : "";
    const changed = code !== this.lastCode && code.length > 0;
    this.lastSource = source;
    if (code.length > 0) {
      this.lastCode = code;
      this.lastHasDefault = hasDefault;
    }
    return {
      code: this.lastCode,
      hasDefault: this.lastHasDefault && this.lastCode.length > 0,
      changed,
    };
  }

  reset(): void {
    this.lastSource = "";
    this.lastCode = "";
    this.lastHasDefault = false;
  }
}
