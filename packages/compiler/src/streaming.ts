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
  if (prevIdx >= 5 && str.startsWith("return", prevIdx - 5)) {
    const beforeReturn = prevIdx >= 6 ? str[prevIdx - 6]! : "";
    if (!beforeReturn || !/[A-Za-z0-9_$]/.test(beforeReturn)) return true;
  }
  return false;
}

function isJsxTagStartChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return ch === ">" || ch === "/" || (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

interface OpenJsxTag {
  readonly openPos: number;
  readonly stackDepth: number;
  braceDepth: number;
}

/**
 * Lightweight, strictly O(n) stateless streaming TSX completion (~180 LOC replacing the
 * 8,357-line vendored Sucrase fork).
 *
 * Explicitly separates three lexical contexts (including nested JSX inside attribute props):
 * 1. JSX opening/closing tag header (`<Tag attr="don't" trigger={<Btn>it's</Btn>}>`)
 * 2. JSX children text (`<p>don't stop "quoting" \`backticks\` // not a comment</p>`) —
 *    quotes, backticks, comments, and parens are ordinary text; only `{` and `<` change mode.
 * 3. JS/TS expression context (comments, quotes, nested template literals, braces/parens/brackets).
 */
export function completeStreamingSource(partial: string): StreamCompletion {
  if (typeof partial !== "string") {
    return { completedSource: "", hasDefault: false };
  }

  const len = partial.length;
  const stack: Array<{ kind: "brace" | "paren" | "bracket" | "jsx"; tag?: string }> = [];
  const jsxTagStack: OpenJsxTag[] = [];
  const templateBraceDepths: number[] = [];

  let inLineComment = false;
  let inBlockComment = false;
  let quote: string | null = null;
  let attrQuote: string | null = null;

  for (let i = 0; i < len; i++) {
    const ch = partial[i]!;
    const next = partial[i + 1];

    // 1. Inside JSX tag attribute string (e.g. `<Button label="don't" />`):
    if (attrQuote !== null) {
      if (ch === attrQuote) attrQuote = null;
      continue;
    }

    // 2. Inside JS comments or JS string/template literals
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
      if (quote === "`" && ch === "$" && next === "{") {
        templateBraceDepths.push(stack.length);
        stack.push({ kind: "brace" });
        quote = null;
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    const activeTag = jsxTagStack[jsxTagStack.length - 1];

    // 3. Inside JSX opening/closing tag header (`activeTag.braceDepth === 0`)
    if (activeTag !== undefined && activeTag.braceDepth === 0) {
      if (ch === '"' || ch === "'") {
        attrQuote = ch;
        continue;
      }
      if (ch === "{") {
        activeTag.braceDepth = 1;
        stack.push({ kind: "brace" });
        continue;
      }
      if (ch === ">") {
        const tagSlice = partial.slice(activeTag.openPos + 1, i).trim();
        jsxTagStack.pop();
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

    // 4. Inside JSX children text (top of `stack` is `"jsx"`):
    //    Apostrophes (`don't`), quotes, backticks, `//`, `/*`, `(` are plain text!
    if (stack[stack.length - 1]?.kind === "jsx") {
      if (ch === "{") {
        stack.push({ kind: "brace" });
      } else if (ch === "<" && (i === len - 1 || isJsxTagStartChar(next))) {
        jsxTagStack.push({ openPos: i, stackDepth: stack.length, braceDepth: 0 });
      }
      continue;
    }

    // 5. JS/TS expression mode (including `{ ... }` inside a JSX tag attribute or JSX child expr)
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

    if (ch === "<" && isJsxTagStartChar(next) && (next === "/" || canStartJsxAt(partial, i))) {
      jsxTagStack.push({ openPos: i, stackDepth: stack.length, braceDepth: 0 });
      continue;
    }

    if (ch === "{") {
      if (activeTag !== undefined) activeTag.braceDepth++;
      stack.push({ kind: "brace" });
    } else if (ch === "(") {
      stack.push({ kind: "paren" });
    } else if (ch === "[") {
      stack.push({ kind: "bracket" });
    } else if (ch === "}" && stack[stack.length - 1]?.kind === "brace") {
      stack.pop();
      if (activeTag !== undefined && activeTag.braceDepth > 0) {
        activeTag.braceDepth--;
      } else if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === stack.length
      ) {
        templateBraceDepths.pop();
        quote = "`";
      }
    } else if (ch === ")" && stack[stack.length - 1]?.kind === "paren") {
      stack.pop();
    } else if (ch === "]" && stack[stack.length - 1]?.kind === "bracket") {
      stack.pop();
    }
  }

  // Trim any incomplete half-typed JSX opening/closing tag at EOF cleanly and discard
  // any braces/tags opened inside that trimmed tag so no stray `}` is emitted.
  let out: string;
  if (jsxTagStack.length > 0) {
    const outermost = jsxTagStack[0]!;
    out = partial.slice(0, outermost.openPos);
    stack.length = outermost.stackDepth;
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
