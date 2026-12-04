import { compileStrict, isCompileBudgetError } from "./compile.js";

export const MAX_STREAM_SOURCE_BYTES = 512_000;

export interface StreamCompletion {
  readonly completedSource: string;
  readonly hasDefault: boolean;
}

export interface StreamCompileResult {
  readonly code: string;
  readonly hasDefault: boolean;
  readonly changed: boolean;
}

interface OpenJsxTag {
  readonly openPos: number;
  readonly stackDepth: number;
  braceDepth: number;
  /** Header parsing phase: 0 = before slash/name, 1 = reading tag name, 2 = attributes/trailing. */
  headerPhase: 0 | 1 | 2;
  isClosing: boolean;
  tagName: string;
  lastNonWsChar: string;
}

function isJsxNameChar(code: number): boolean {
  return isIdentCont(code) || code === 46 || code === 45; // `.` or `-`
}

function makeOpenJsxTag(openPos: number, stackDepth: number): OpenJsxTag {
  return {
    openPos,
    stackDepth,
    braceDepth: 0,
    headerPhase: 0,
    isClosing: false,
    tagName: "",
    lastNonWsChar: "",
  };
}

function isIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isIdentCont(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isUpperAscii(code: number): boolean {
  return code >= 65 && code <= 90;
}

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
    const beforeReturn = prevIdx >= 6 ? str.charCodeAt(prevIdx - 6) : 0;
    if (beforeReturn === 0 || !isIdentCont(beforeReturn)) return true;
  }
  return false;
}

function isJsxTagStartChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return ch === ">" || ch === "/" || (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

interface StackItemBrace {
  kind: "brace";
}

type StackItem =
  | StackItemBrace
  | { kind: "bracket" }
  | { kind: "paren"; expect?: "fn_brace" | "arrow" }
  | { kind: "jsx"; tag: string };

type DeclState =
  | "idle"
  | "after_export"
  | "after_export_default"
  | "after_export_default_async"
  | "after_export_default_fn"
  | "after_export_default_fn_name"
  | "after_export_default_ident_upper"
  | "after_export_default_ident_lower"
  | "after_async"
  | "after_function"
  | "after_upper_fn_name"
  | "after_var_kw"
  | "after_upper_var_name"
  | "after_upper_var_type"
  | "after_upper_var_eq"
  | "after_upper_var_async"
  | "after_upper_var_param"
  | "expect_fn_brace"
  | "expect_fn_return_type"
  | "expect_arrow"
  | "expect_arrow_return_type";

/**
 * Lightweight, strictly single-pass O(n) stateless streaming TSX completion (~240 LOC
 * replacing the 8,357-line vendored Sucrase fork).
 *
 * Explicitly separates three lexical contexts (including nested JSX inside attribute props):
 * 1. JSX opening/closing tag header (`<Tag attr="don't" trigger={<Btn>it's</Btn>}>`)
 * 2. JSX children text (`<p>don't stop "quoting" \`backticks\` // not a comment</p>`) —
 *    quotes, backticks, comments, and parens are ordinary text; only `{` and `<` change mode.
 * 3. JS/TS expression context (comments, quotes, nested template literals, braces/parens/brackets).
 *
 * Guarantees O(n) worst-case time even on adversarial inputs:
 * - Rejects inputs over `MAX_STREAM_SOURCE_BYTES` (512 KB, matching `compileStrict`).
 * - O(1)-amortized JSX tag-mismatch guard via open-tag frequency map (`openJsxCounts`).
 * - Single-pass non-backtracking finite state machine for `hasDefault` detection.
 */
export function completeStreamingSource(partial: string): StreamCompletion {
  if (typeof partial !== "string" || partial.length > MAX_STREAM_SOURCE_BYTES) {
    return { completedSource: "", hasDefault: false };
  }

  const len = partial.length;
  const stack: StackItem[] = [];
  const openJsxCounts = new Map<string, number>();
  const jsxTagStack: OpenJsxTag[] = [];
  const templateBraceDepths: number[] = [];

  const pushJsxTag = (tag: string): void => {
    stack.push({ kind: "jsx", tag });
    openJsxCounts.set(tag, (openJsxCounts.get(tag) ?? 0) + 1);
  };

  const popStackItem = (): StackItem | undefined => {
    const popped = stack.pop();
    if (popped && popped.kind === "jsx") {
      const nextCount = (openJsxCounts.get(popped.tag) ?? 0) - 1;
      if (nextCount <= 0) openJsxCounts.delete(popped.tag);
      else openJsxCounts.set(popped.tag, nextCount);
    }
    return popped;
  };

  let inLineComment = false;
  let inBlockComment = false;
  let quote: string | null = null;
  let attrQuote: string | null = null;

  let hasDefault = false;
  let declState: DeclState = "idle";
  let typeAngleDepth = 0;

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
      if (ch === "\n") {
        inLineComment = false;
        if (stack.length === 0 && declState === "after_export_default_ident_upper") {
          hasDefault = true;
          declState = "idle";
        }
      }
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
    //    Captures `isClosing`, `tagName`, and `lastNonWsChar` incrementally in O(1) per char
    //    so deeply nested `<a b={<a b={...}>}>` NEVER slices or rescans the tag header.
    if (activeTag !== undefined && activeTag.braceDepth === 0) {
      if (ch === '"' || ch === "'") {
        attrQuote = ch;
        activeTag.headerPhase = 2;
        activeTag.lastNonWsChar = ch;
        continue;
      }
      if (ch === "{") {
        activeTag.braceDepth = 1;
        activeTag.headerPhase = 2;
        activeTag.lastNonWsChar = "}";
        stack.push({ kind: "brace" });
        continue;
      }
      if (ch === ">") {
        jsxTagStack.pop();
        if (!activeTag.isClosing && activeTag.lastNonWsChar === "/") {
          // Self-closing tag: nothing pushed.
        } else if (activeTag.isClosing) {
          const closing = activeTag.tagName;
          // O(1) guard: unmatched closing tags never walk the stack.
          if ((openJsxCounts.get(closing) ?? 0) > 0) {
            while (stack.length > 0) {
              const top = popStackItem()!;
              if (top.kind === "jsx" && top.tag === closing) break;
            }
            while (
              templateBraceDepths.length > 0 &&
              templateBraceDepths[templateBraceDepths.length - 1]! >= stack.length
            ) {
              templateBraceDepths.pop();
            }
          }
        } else {
          pushJsxTag(activeTag.tagName);
        }
        continue;
      }

      const c = partial.charCodeAt(i);
      const isWs = c === 32 || c === 9 || c === 10 || c === 13;
      if (!isWs) {
        activeTag.lastNonWsChar = ch;
      }
      if (activeTag.headerPhase === 0) {
        if (!isWs) {
          if (ch === "/" && !activeTag.isClosing) {
            activeTag.isClosing = true;
          } else if (isIdentStart(c)) {
            activeTag.tagName = ch;
            activeTag.headerPhase = 1;
          } else {
            activeTag.headerPhase = 2;
          }
        }
      } else if (activeTag.headerPhase === 1) {
        if (isJsxNameChar(c)) {
          if (activeTag.tagName.length < 128) activeTag.tagName += ch;
        } else {
          activeTag.headerPhase = 2;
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
        jsxTagStack.push(makeOpenJsxTag(i, stack.length));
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
      if (stack.length === 0 && !hasDefault && declState !== "after_upper_var_type" && declState !== "expect_fn_return_type" && declState !== "expect_arrow_return_type") {
        declState = "idle";
      }
      continue;
    }

    if (ch === "<" && isJsxTagStartChar(next) && (next === "/" || canStartJsxAt(partial, i))) {
      jsxTagStack.push(makeOpenJsxTag(i, stack.length));
      continue;
    }

    // Single-pass top-level `hasDefault` FSM (only active while `!hasDefault && stack.length === 0`).
    if (!hasDefault && stack.length === 0 && activeTag === undefined) {
      const code = partial.charCodeAt(i);
      if (code === 32 || code === 9 || code === 13 || code === 0xfeff) {
        continue;
      }
      if (code === 10 || code === 0x2028 || code === 0x2029) {
        if (declState === "after_export_default_ident_upper") {
          hasDefault = true;
          declState = "idle";
        } else if (
          (declState === "expect_fn_return_type" || declState === "expect_arrow_return_type") &&
          typeAngleDepth === 0
        ) {
          declState = "idle";
        }
        continue;
      }

      if (
        declState === "after_upper_var_type" ||
        declState === "expect_fn_return_type" ||
        declState === "expect_arrow_return_type"
      ) {
        if (ch === "=" && next === ">") {
          if (declState === "expect_arrow_return_type" && typeAngleDepth === 0) {
            hasDefault = true;
            declState = "idle";
          }
          i++;
          continue;
        }
        if (typeAngleDepth === 0) {
          if (declState === "after_upper_var_type" && ch === "=") {
            declState = "after_upper_var_eq";
            continue;
          }
          if (declState === "expect_fn_return_type" && ch === "{") {
            hasDefault = true;
            declState = "idle";
            stack.push({ kind: "brace" });
            continue;
          }
          if (ch === ";") {
            declState = "idle";
            continue;
          }
        }
        if (ch === "<") {
          typeAngleDepth++;
          continue;
        }
        if (ch === ">" && typeAngleDepth > 0) {
          typeAngleDepth--;
          continue;
        }
      }

      if (isIdentStart(code)) {
        const start = i;
        while (i + 1 < len && isIdentCont(partial.charCodeAt(i + 1))) i++;
        const word = partial.slice(start, i + 1);

        if (
          declState === "after_upper_var_type" ||
          declState === "expect_fn_return_type" ||
          declState === "expect_arrow_return_type"
        ) {
          continue;
        }

        switch (declState) {
          case "after_export":
            declState = word === "default" ? "after_export_default" : "idle";
            break;
          case "after_export_default":
            if (word === "async") declState = "after_export_default_async";
            else if (word === "function") declState = "after_export_default_fn";
            else declState = isUpperAscii(code) ? "after_export_default_ident_upper" : "after_export_default_ident_lower";
            break;
          case "after_export_default_async":
            if (word === "function") declState = "after_export_default_fn";
            else declState = "after_export_default_ident_lower";
            break;
          case "after_export_default_fn":
            declState = "after_export_default_fn_name";
            break;
          case "after_async":
            declState = word === "function" ? "after_function" : "idle";
            break;
          case "after_function":
            declState = isUpperAscii(code) ? "after_upper_fn_name" : "idle";
            break;
          case "after_var_kw":
            declState = isUpperAscii(code) ? "after_upper_var_name" : "idle";
            break;
          case "after_upper_var_eq":
            declState = word === "async" ? "after_upper_var_async" : "after_upper_var_param";
            break;
          case "after_upper_var_async":
            declState = "after_upper_var_param";
            break;
          default:
            if (word === "export") declState = "after_export";
            else if (word === "async") declState = "after_async";
            else if (word === "function") declState = "after_function";
            else if (word === "const" || word === "let" || word === "var") declState = "after_var_kw";
            else declState = "idle";
            break;
        }
        continue;
      }

      // Punctuation transitions at top-level
      if (ch === "=" && next === ">") {
        if (
          declState === "after_export_default_ident_upper" ||
          declState === "after_export_default_ident_lower" ||
          declState === "after_upper_var_param" ||
          declState === "expect_arrow"
        ) {
          hasDefault = true;
        }
        declState = "idle";
        i++;
        continue;
      }

      if (ch === "(") {
        let expect: "fn_brace" | "arrow" | undefined;
        if (
          declState === "after_export_default_fn" ||
          declState === "after_export_default_fn_name" ||
          declState === "after_upper_fn_name"
        ) {
          expect = "fn_brace";
        } else if (
          declState === "after_export_default" ||
          declState === "after_export_default_async" ||
          declState === "after_upper_var_eq" ||
          declState === "after_upper_var_async"
        ) {
          expect = "arrow";
        }
        declState = "idle";
        stack.push(expect ? { kind: "paren", expect } : { kind: "paren" });
        continue;
      }

      if (ch === "{") {
        if (declState === "expect_fn_brace") hasDefault = true;
        if (declState !== "after_upper_var_type" && declState !== "expect_arrow_return_type") {
          declState = "idle";
        }
        stack.push({ kind: "brace" });
        continue;
      }

      if (ch === ":") {
        if (declState === "after_upper_var_name") {
          declState = "after_upper_var_type";
          typeAngleDepth = 0;
          continue;
        }
        if (declState === "expect_fn_brace") {
          declState = "expect_fn_return_type";
          typeAngleDepth = 0;
          continue;
        }
        if (declState === "expect_arrow") {
          declState = "expect_arrow_return_type";
          typeAngleDepth = 0;
          continue;
        }
      }

      if (ch === "=" && next !== "=") {
        if (declState === "after_upper_var_name") {
          declState = "after_upper_var_eq";
          continue;
        }
      }

      if (ch === ";") {
        if (declState === "after_export_default_ident_upper") {
          hasDefault = true;
        }
        declState = "idle";
        continue;
      }

      if (ch === "[") {
        declState = "idle";
        stack.push({ kind: "bracket" });
        continue;
      }

      if (
        declState !== "after_upper_var_type" &&
        declState !== "expect_fn_return_type" &&
        declState !== "expect_arrow_return_type"
      ) {
        declState = "idle";
      }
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
      popStackItem();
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
      const popped = popStackItem();
      if (!hasDefault && stack.length === 0 && popped?.kind === "paren" && popped.expect) {
        declState = popped.expect === "fn_brace" ? "expect_fn_brace" : "expect_arrow";
      }
    } else if (ch === "]" && stack[stack.length - 1]?.kind === "bracket") {
      popStackItem();
    }
  }

  if (!hasDefault && stack.length === 0 && declState === "after_export_default_ident_upper") {
    hasDefault = true;
  }

  // Trim any incomplete half-typed JSX opening/closing tag at EOF cleanly and discard
  // any braces/tags opened inside that trimmed tag so no stray `}` is emitted.
  let out: string;
  if (jsxTagStack.length > 0) {
    const outermost = jsxTagStack[0]!;
    out = partial.slice(0, outermost.openPos);
    while (stack.length > outermost.stackDepth) popStackItem();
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
    hasDefault,
  };
}

const STREAM_COMPILE_TOTAL_BUDGET_MS = 60;

/**
 * Best-effort tolerant compilation for streaming previews.
 * Tries strict compile first, then lightweight completion, then trims trailing incomplete lines,
 * bounded by a single total wall-clock budget and failing fast on budget / stack overflow errors.
 */
export function compileTolerant(partial: string): string {
  if (typeof partial !== "string" || partial.length > MAX_STREAM_SOURCE_BYTES) return "";
  const deadline = Date.now() + STREAM_COMPILE_TOTAL_BUDGET_MS;
  const remainingBudget = (): number => Math.max(1, deadline - Date.now());

  try {
    return compileStrict(partial, { budgetMs: remainingBudget() });
  } catch (err) {
    if (isCompileBudgetError(err) || err instanceof RangeError) return "";
    // Fall through to completion.
  }

  if (Date.now() >= deadline) return "";
  const completed = completeStreamingSource(partial);
  try {
    return compileStrict(completed.completedSource, { budgetMs: remainingBudget() });
  } catch (err) {
    if (isCompileBudgetError(err) || err instanceof RangeError) return "";
    // Trim line-by-line up to 6 lines back to recover the last cleanly completable boundary.
    const lines = partial.split("\n");
    for (let drop = 1; drop <= Math.min(6, lines.length - 1); drop++) {
      if (Date.now() >= deadline) return "";
      const candidate = completeStreamingSource(lines.slice(0, lines.length - drop).join("\n"));
      try {
        return compileStrict(candidate.completedSource, { budgetMs: remainingBudget() });
      } catch (innerErr) {
        if (isCompileBudgetError(innerErr) || innerErr instanceof RangeError) return "";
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
    if (typeof source !== "string" || source.length > MAX_STREAM_SOURCE_BYTES) {
      return { code: this.lastCode, hasDefault: false, changed: false };
    }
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
