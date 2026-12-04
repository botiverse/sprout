/**
 * Linear-time O(n) pre-Sucrase structural complexity guard.
 *
 * Upstream `sucrase@3.35.1` uses speculative `state.snapshot()` / `restoreFromSnapshot()`
 * backtracking without memoization in 6 recursive sites (`expression.js:354,628`,
 * `plugins/typescript.js:561,1121,1242,1558,1606`) plus one O(n^2) lookahead
 * (`tsSkipParameterStart`, `plugins/typescript.js:642`). On adversarial inputs as small as
 * ~150-350 bytes (e.g. chained `a ? (b) : c =>`, nested `f<T>(f<T>(...))`, nested
 * `f<T>\`${...}\``, nested `async (a = ...) =>`, nested `<T>(a = ...) =>`, nested
 * `((a = ...) =>)`, or deeply nested `({a: ...})` types), Sucrase exhibits exponential
 * O(2^N) or quadratic O(N^2) runtime or stack overflow on the host thread.
 *
 * This guard scans the source once in strictly O(n) time before calling `sucrase.transform`
 * and bounds:
 * 1. Total delimiter (`(`, `[`, `{`, `${`) and JSX nesting depth (prevents stack overflow).
 * 2. Nested `({` / `([` depth (prevents `tsSkipParameterStart` O(N^2) lookahead).
 * 3. Combined active speculative depth across ALL recursive Sucrase `snapshot()` sites
 *    (speculative `(`, generic tagged templates `f<T>\`...\``, ternary `): ... =>` chains,
 *    and `infer X extends` chains), plus a file-wide exponential work-unit budget (`sum 2^d`)
 *    that also blocks repeated medium-depth backtracking blocks within 512 KB.
 */

export class SproutComplexityError extends RangeError {
  readonly code = "COMPLEXITY_LIMIT" as const;

  constructor(message: string) {
    super(message);
    this.name = "SproutComplexityError";
  }
}

const MAX_DELIMITER_DEPTH = 64;
const MAX_JSX_DEPTH = 64;
const MAX_PAREN_OBJ_DEPTH = 12;
const MAX_SPECULATIVE_DEPTH = 10;
const MAX_SPECULATIVE_WORK = 4_096;

const EXPR_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  "async",
  "await",
  "case",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

const STATEMENT_START_KEYWORDS: ReadonlySet<string> = new Set([
  "class",
  "const",
  "export",
  "function",
  "import",
  "interface",
  "let",
  "type",
  "var",
]);

type PrevTokenKind =
  | "start"
  | "expr_prefix" // operators, punctuation, or expr-prefix keywords where `(`, `/`, `<` start an expression
  | "ident" // normal identifier (or non-expr-prefix keyword like `if`, `while`, `function`)
  | "async" // contextual `async` identifier
  | "gt" // `>` token (triggers generic call `f<T>(` and generic tagged template `f<T>\`...\``)
  | "rparen" // `)` token (triggers `):` check)
  | "rbracket" // `]` token
  | "literal"; // number, string, regex, template tail

interface DelimFrame {
  readonly kind: "(" | "[" | "{" | "${";
  readonly isSpeculativeParen: boolean;
  readonly inJsxText: boolean;
  isParenObj: boolean;
  readonly prevTernaryBase: number;
  readonly prevHasPendingTernary: boolean;
  readonly jsxDepthAtOpen: number;
}

interface TemplateFrame {
  readonly isGeneric: boolean;
  readonly savedDelimDepth: number;
}

interface JsxTagHeader {
  braceDepth: number;
  isClosing: boolean;
  lastNonWsChar: string;
  sawFirstChar: boolean;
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

function isLineBreak(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

function isJsxTagStartChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return ch === ">" || ch === "/" || (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

function failComplexity(reason: string): never {
  throw new SproutComplexityError(`Sprout source exceeds parser complexity limit: ${reason}`);
}

/**
 * Validates that `source` cannot trigger exponential or quadratic backtracking
 * or call-stack overflow in `sucrase@3.35.1`. Runs in strictly O(n) time.
 */
export function assertSucraseSafeComplexity(source: string): void {
  const len = source.length;
  const delimStack: DelimFrame[] = [];
  const templateStack: TemplateFrame[] = [];
  const jsxTagHeaderStack: JsxTagHeader[] = [];
  /**
   * Stack of open JSX element scopes. Each entry records `delimStack.length` when the
   * opening `<Tag>` closed so unmatched `(` in prose JSX text (e.g. `<p>:-(`</p>`) is
   * reclaimed on `</Tag>`, while unclosed generic-arrow lookalikes (`<T>(a = <T>(...) => 1)`)
   * still accumulate speculative depth without escape.
   */
  const jsxElementDelimDepths: number[] = [];

  let speculativeParenDepth = 0;
  let genericTemplateDepth = 0;
  let ternaryArrowChainDepth = 0;
  let currentTernaryBase = 0;
  let inferExtendsCount = 0;
  let parenObjDepth = 0;
  let speculativeWorkUnits = 0;

  let prevToken: PrevTokenKind = "start";
  let sawNewlineSinceToken = false;
  let hasPendingTernary = false;
  /** When `)` is followed by `:` under a ternary, tracks the delim depth at which `=>` triggers backtracking. */
  let watchingTernaryArrowDepth: number | null = null;
  /** Tracks `infer <ident> extends` sequence. */
  let inferPhase: 0 | 1 | 2 = 0;
  /** True immediately after `(` so we can detect `({` and `([` (`tsSkipParameterStart` O(n^2)). */
  let justOpenedParen = false;

  const totalSpeculativeDepth = (): number =>
    speculativeParenDepth + genericTemplateDepth + ternaryArrowChainDepth + inferExtendsCount;

  const chargeSpeculative = (reason: string): void => {
    const depth = totalSpeculativeDepth();
    if (depth > MAX_SPECULATIVE_DEPTH) {
      failComplexity(`${reason} (speculative depth ${depth} > ${MAX_SPECULATIVE_DEPTH}).`);
    }
    if (depth >= 3) {
      speculativeWorkUnits += 1 << depth;
      if (speculativeWorkUnits > MAX_SPECULATIVE_WORK) {
        failComplexity(`${reason} (speculative work budget exceeded).`);
      }
    }
  };

  const popDelimFrame = (): DelimFrame | undefined => {
    const frame = delimStack.pop();
    if (!frame) return undefined;
    if (frame.isSpeculativeParen) speculativeParenDepth--;
    if (frame.isParenObj) parenObjDepth--;
    if (frame.kind === "{") {
      currentTernaryBase = frame.prevTernaryBase;
    }
    hasPendingTernary = frame.prevHasPendingTernary;
    if (watchingTernaryArrowDepth !== null && delimStack.length < watchingTernaryArrowDepth) {
      watchingTernaryArrowDepth = null;
    }
    return frame;
  };

  const isInJsxText = (): boolean => {
    if (jsxElementDelimDepths.length === 0) return false;
    if (jsxTagHeaderStack.length > 0) return false;
    const activeJsxDelimDepth = jsxElementDelimDepths[jsxElementDelimDepths.length - 1]!;
    if (delimStack.length === activeJsxDelimDepth) return true;
    if (delimStack.length > activeJsxDelimDepth) {
      return delimStack[delimStack.length - 1]!.inJsxText;
    }
    return false;
  };

  const isInJsxHeader = (): boolean => {
    if (jsxTagHeaderStack.length === 0) return false;
    return jsxTagHeaderStack[jsxTagHeaderStack.length - 1]!.braceDepth === 0;
  };

  const inTemplateQuasi = (): boolean => {
    if (templateStack.length === 0) return false;
    const top = templateStack[templateStack.length - 1]!;
    return delimStack.length === top.savedDelimDepth;
  };

  let i = 0;
  while (i < len) {
    const code = source.charCodeAt(i);
    const ch = source[i]!;

    // 1. Inside a JS template literal quasi (`...${ or `...`)
    if (inTemplateQuasi()) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        const frame = templateStack.pop()!;
        if (frame.isGeneric) genericTemplateDepth--;
        prevToken = "literal";
        justOpenedParen = false;
        i++;
        continue;
      }
      if (ch === "$" && source[i + 1] === "{") {
        if (delimStack.length >= MAX_DELIMITER_DEPTH) {
          failComplexity(`nesting depth exceeds ${MAX_DELIMITER_DEPTH}.`);
        }
        delimStack.push({
          kind: "${",
          isSpeculativeParen: false,
          inJsxText: false,
          isParenObj: false,
          prevTernaryBase: currentTernaryBase,
          prevHasPendingTernary: hasPendingTernary,
          jsxDepthAtOpen: jsxElementDelimDepths.length,
        });
        hasPendingTernary = false;
        prevToken = "expr_prefix";
        justOpenedParen = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    // 2. Whitespace
    if (code === 32 || code === 9 || code === 0xfeff) {
      i++;
      continue;
    }
    if (isLineBreak(code)) {
      sawNewlineSinceToken = true;
      i++;
      continue;
    }

    const inJsxTextMode = isInJsxText();
    const inJsxHeaderMode = isInJsxHeader();

    // 3. Comments (JS mode and JSX tag headers, NOT JSX text)
    if (!inJsxTextMode && ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && !isLineBreak(source.charCodeAt(i))) i++;
      continue;
    }
    if (!inJsxTextMode && ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (isLineBreak(source.charCodeAt(i))) sawNewlineSinceToken = true;
        i++;
      }
      i = Math.min(len, i + 2);
      continue;
    }

    // 4. Quoted strings (JS mode and JSX attribute values, NOT JSX text so apostrophes like `don't` never swallow code)
    if (!inJsxTextMode && (ch === '"' || ch === "'")) {
      const q = ch;
      if (inJsxHeaderMode) {
        const hdr = jsxTagHeaderStack[jsxTagHeaderStack.length - 1]!;
        hdr.lastNonWsChar = q;
        hdr.sawFirstChar = true;
      }
      i++;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === q) {
          i++;
          break;
        }
        // JS single/double quoted strings cannot span unescaped line breaks (JSX attr strings can, though).
        if (!inJsxHeaderMode && isLineBreak(source.charCodeAt(i))) {
          break;
        }
        i++;
      }
      prevToken = "literal";
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      continue;
    }

    // 5. Template literal start (JS mode only, NOT JSX text)
    if (!inJsxTextMode && !inJsxHeaderMode && ch === "`") {
      const isGeneric = prevToken === "gt";
      if (isGeneric) {
        genericTemplateDepth++;
        chargeSpeculative("nested generic tagged template");
      }
      templateStack.push({ isGeneric, savedDelimDepth: delimStack.length });
      prevToken = "expr_prefix";
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      i++;
      continue;
    }

    // 6. Regex literal (JS mode only, NOT JSX text or JSX header)
    if (
      !inJsxTextMode &&
      !inJsxHeaderMode &&
      ch === "/" &&
      (prevToken === "start" || prevToken === "expr_prefix" || prevToken === "async")
    ) {
      i++;
      let inClass = false;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (isLineBreak(source.charCodeAt(i))) break;
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          i++;
          while (i < len && isIdentCont(source.charCodeAt(i))) i++;
          break;
        }
        i++;
      }
      prevToken = "literal";
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      continue;
    }

    // 7. Inside JSX tag header (`<Tag ... >`)
    if (inJsxHeaderMode) {
      const hdr = jsxTagHeaderStack[jsxTagHeaderStack.length - 1]!;
      if (ch === "{") {
        if (delimStack.length >= MAX_DELIMITER_DEPTH) {
          failComplexity(`nesting depth exceeds ${MAX_DELIMITER_DEPTH}.`);
        }
        hdr.braceDepth++;
        hdr.lastNonWsChar = "{";
        hdr.sawFirstChar = true;
        delimStack.push({
          kind: "{",
          isSpeculativeParen: false,
          inJsxText: false,
          isParenObj: false,
          prevTernaryBase: currentTernaryBase,
          prevHasPendingTernary: hasPendingTernary,
          jsxDepthAtOpen: jsxElementDelimDepths.length,
        });
        currentTernaryBase = ternaryArrowChainDepth;
        hasPendingTernary = false;
        prevToken = "expr_prefix";
        sawNewlineSinceToken = false;
        justOpenedParen = false;
        inferPhase = 0;
        i++;
        continue;
      }
      if (ch === ">") {
        const closed = jsxTagHeaderStack.pop()!;
        const isSelfClosing = closed.lastNonWsChar === "/";
        if (closed.isClosing) {
          if (jsxElementDelimDepths.length > 0) {
            const targetDepth = jsxElementDelimDepths.pop()!;
            // Reclaim any unmatched prose `(` opened inside JSX text.
            while (delimStack.length > targetDepth && delimStack[delimStack.length - 1]!.kind === "(") {
              popDelimFrame();
            }
          }
        } else if (!isSelfClosing) {
          if (jsxElementDelimDepths.length >= MAX_JSX_DEPTH) {
            failComplexity(`JSX nesting depth exceeds ${MAX_JSX_DEPTH}.`);
          }
          jsxElementDelimDepths.push(delimStack.length);
        }
        prevToken = "gt";
        sawNewlineSinceToken = false;
        justOpenedParen = false;
        inferPhase = 0;
        i++;
        continue;
      }
      if (!hdr.sawFirstChar) {
        if (ch === "/") hdr.isClosing = true;
        hdr.sawFirstChar = true;
      }
      hdr.lastNonWsChar = ch;
      i++;
      continue;
    }

    // 8. JSX tag start `<` (either inside JSX text or in JS expression-start position)
    if (ch === "<") {
      const nextCh = source[i + 1];
      const canStartJsx =
        inJsxTextMode ||
        prevToken === "start" ||
        prevToken === "expr_prefix" ||
        prevToken === "async";
      if (canStartJsx && isJsxTagStartChar(nextCh)) {
        jsxTagHeaderStack.push({
          braceDepth: 0,
          isClosing: false,
          lastNonWsChar: "",
          sawFirstChar: false,
        });
        prevToken = "expr_prefix";
        sawNewlineSinceToken = false;
        justOpenedParen = false;
        inferPhase = 0;
        i++;
        continue;
      }
      prevToken = "expr_prefix";
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      i++;
      continue;
    }

    // 9. Delimiters — scanned in BOTH JS mode AND JSX text mode (so `<T>(a = <T>(...) => 1)`
    //    cannot hide nested speculative parens or ternary-arrow chains behind JSX text!)
    if (ch === "(") {
      if (delimStack.length >= MAX_DELIMITER_DEPTH) {
        failComplexity(`nesting depth exceeds ${MAX_DELIMITER_DEPTH}.`);
      }
      const isSpeculative =
        prevToken === "start" ||
        prevToken === "expr_prefix" ||
        prevToken === "async" ||
        prevToken === "gt";
      if (isSpeculative) {
        speculativeParenDepth++;
        chargeSpeculative("nested speculative parenthesized/generic expression");
      }
      delimStack.push({
        kind: "(",
        isSpeculativeParen: isSpeculative,
        inJsxText: inJsxTextMode,
        isParenObj: false,
        prevTernaryBase: currentTernaryBase,
        prevHasPendingTernary: hasPendingTernary,
        jsxDepthAtOpen: jsxElementDelimDepths.length,
      });
      hasPendingTernary = false;
      prevToken = "expr_prefix";
      sawNewlineSinceToken = false;
      justOpenedParen = true;
      inferPhase = 0;
      i++;
      continue;
    }

    if (ch === ")") {
      if (delimStack.length > 0 && delimStack[delimStack.length - 1]!.kind === "(") {
        popDelimFrame();
      }
      prevToken = "rparen";
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      i++;
      continue;
    }

    if (ch === "{" || ch === "[") {
      if (delimStack.length >= MAX_DELIMITER_DEPTH) {
        failComplexity(`nesting depth exceeds ${MAX_DELIMITER_DEPTH}.`);
      }
      let isParenObj = false;
      if (justOpenedParen && delimStack.length > 0 && delimStack[delimStack.length - 1]!.kind === "(") {
        isParenObj = true;
        parenObjDepth++;
        if (parenObjDepth > MAX_PAREN_OBJ_DEPTH) {
          failComplexity(`nested \`({\` / \`([\` depth exceeds ${MAX_PAREN_OBJ_DEPTH}.`);
        }
        if (parenObjDepth >= 3) {
          speculativeWorkUnits += parenObjDepth * parenObjDepth;
          if (speculativeWorkUnits > MAX_SPECULATIVE_WORK) {
            failComplexity("nested `({` / `([` work budget exceeded.");
          }
        }
      }
      if (ch === "{" && jsxTagHeaderStack.length > 0) {
        jsxTagHeaderStack[jsxTagHeaderStack.length - 1]!.braceDepth++;
      }
      delimStack.push({
        kind: ch,
        isSpeculativeParen: false,
        inJsxText: false,
        isParenObj,
        prevTernaryBase: currentTernaryBase,
        prevHasPendingTernary: hasPendingTernary,
        jsxDepthAtOpen: jsxElementDelimDepths.length,
      });
      if (ch === "{") {
        currentTernaryBase = ternaryArrowChainDepth;
      }
      hasPendingTernary = false;
      prevToken = "expr_prefix";
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      i++;
      continue;
    }

    if (ch === "}" || ch === "]") {
      if (ch === "}") {
        if (
          delimStack.length > 0 &&
          (delimStack[delimStack.length - 1]!.kind === "{" ||
            delimStack[delimStack.length - 1]!.kind === "${")
        ) {
          const popped = popDelimFrame()!;
          if (popped.kind === "{" && jsxTagHeaderStack.length > 0) {
            const hdr = jsxTagHeaderStack[jsxTagHeaderStack.length - 1]!;
            if (hdr.braceDepth > 0) hdr.braceDepth--;
          }
          // Returning from `${...}` back into template quasi
          if (popped.kind === "${") {
            prevToken = "expr_prefix";
            sawNewlineSinceToken = false;
            justOpenedParen = false;
            inferPhase = 0;
            i++;
            continue;
          }
        }
        prevToken = "expr_prefix";
      } else {
        if (delimStack.length > 0 && delimStack[delimStack.length - 1]!.kind === "[") {
          popDelimFrame();
        }
        prevToken = "rbracket";
      }
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      i++;
      continue;
    }

    // 10. Arrow `=>`
    if (ch === "=" && source[i + 1] === ">") {
      if (watchingTernaryArrowDepth !== null && delimStack.length === watchingTernaryArrowDepth) {
        watchingTernaryArrowDepth = null;
        ternaryArrowChainDepth++;
        chargeSpeculative("chained ternary-arrow backtracking pattern");
      }
      prevToken = "expr_prefix";
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      i += 2;
      continue;
    }

    // 11. Ternary `?` (excluding `?.`, `??`, and TS optional `?:`)
    if (ch === "?") {
      const next = source[i + 1];
      if (next === "?" || next === ".") {
        prevToken = "expr_prefix";
        sawNewlineSinceToken = false;
        justOpenedParen = false;
        inferPhase = 0;
        i += 2;
        continue;
      }
      if (next !== ":") {
        hasPendingTernary = true;
      }
      if (watchingTernaryArrowDepth !== null && delimStack.length === watchingTernaryArrowDepth) {
        watchingTernaryArrowDepth = null;
      }
      prevToken = "expr_prefix";
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      i++;
      continue;
    }

    // 12. Colon `:` immediately after `)` -> potential `parseParenAndDistinguishExpression` + `tsParseArrow`
    if (ch === ":") {
      if (prevToken === "rparen" && (hasPendingTernary || ternaryArrowChainDepth > currentTernaryBase)) {
        watchingTernaryArrowDepth = delimStack.length;
      }
      prevToken = "expr_prefix";
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      i++;
      continue;
    }

    // 13. Semicolon `;` (statement boundary)
    if (ch === ";") {
      ternaryArrowChainDepth = currentTernaryBase;
      hasPendingTernary = false;
      watchingTernaryArrowDepth = null;
      inferExtendsCount = 0;
      prevToken = "expr_prefix";
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      i++;
      continue;
    }

    // 14. Comma `,`
    if (ch === ",") {
      if (watchingTernaryArrowDepth !== null && delimStack.length === watchingTernaryArrowDepth) {
        watchingTernaryArrowDepth = null;
      }
      prevToken = "expr_prefix";
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      i++;
      continue;
    }

    // 15. `>` (needed to detect `f<T>(` and `f<T>\`...\``)
    if (ch === ">") {
      prevToken = "gt";
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      i++;
      continue;
    }

    // 16. Identifiers & keywords
    if (isIdentStart(code)) {
      const start = i;
      i++;
      while (i < len && isIdentCont(source.charCodeAt(i))) i++;
      const word = source.slice(start, i);

      if (sawNewlineSinceToken && STATEMENT_START_KEYWORDS.has(word)) {
        ternaryArrowChainDepth = currentTernaryBase;
        hasPendingTernary = false;
        watchingTernaryArrowDepth = null;
        inferExtendsCount = 0;
      }

      // Track `infer <ident> extends` (`tsParseInferType` snapshot)
      if (word === "infer") {
        inferPhase = 1;
      } else if (inferPhase === 1) {
        inferPhase = 2;
      } else if (inferPhase === 2 && word === "extends") {
        inferPhase = 0;
        inferExtendsCount++;
        chargeSpeculative("chained `infer ... extends` type constraint");
      } else {
        inferPhase = 0;
      }

      if (word === "async") {
        prevToken = "async";
      } else if (EXPR_PREFIX_KEYWORDS.has(word)) {
        prevToken = "expr_prefix";
      } else {
        prevToken = "ident";
      }
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      continue;
    }

    // 17. Numbers
    if (code >= 48 && code <= 57) {
      i++;
      while (i < len && (isIdentCont(source.charCodeAt(i)) || source[i] === ".")) i++;
      prevToken = "literal";
      sawNewlineSinceToken = false;
      justOpenedParen = false;
      inferPhase = 0;
      continue;
    }

    // 18. Other operators / punctuation (`+`, `-`, `*`, `=`, `!`, `&`, `|`, `^`, `~`, `.`, etc.)
    prevToken = "expr_prefix";
    sawNewlineSinceToken = false;
    justOpenedParen = false;
    inferPhase = 0;
    i++;
  }
}
