import { checkOutput, checkTransformStep } from "../budget.js";
import { EMIT_RUNTIME_SYMBOL } from "../constants.js";
import { formatJSXStringValueLiteral, formatJSXTextLiteral } from "../sucrase/jsxText.js";
import type { Token } from "../sucrase/parser/tokenizer/index.js";
import { TokenType as tt } from "../sucrase/parser/tokenizer/types.js";
import { analyzeRange, inNestedFunction, signature } from "./cellAnalysis.js";
import { scheduleConstructorParamProps } from "./ctorParamProps.js";
import { PLAIN_KEY, cursor, hasNewlineBetween, isTsModifier, pushOut } from './state.js';
import type { CellContext } from './state.js';

function emitCellElement(context: CellContext): void {
  const a = cursor.i;
  const first = cursor.toks[a]!;
  const memo = context.memo.get(first.start);
  if (memo !== undefined) {
    const end = cursor.toks[a + memo.tokens - 1];
    if (end !== undefined && end.end === memo.srcEnd && end.type === tt.jsxTagEnd && memo.sig === signature(memo.free)) {
      pushOut(memo.code);
      cursor.i = a + memo.tokens;
      cursor.last = memo.srcEnd;
      cursor.elementCount += memo.elements;
      return;
    }
  }
  const mark = cursor.out.length;
  const before = cursor.elementCount;
  emitPlainElement();
  const b = cursor.i;
  const end = cursor.toks[b - 1];
  const elements = cursor.elementCount - before;
  // Closed: its cursor.last token is the `>` of its own closing tag, inside the real text.
  if (end === undefined || end.type !== tt.jsxTagEnd || end.end > context.realLength || elements < context.minElements) return;
  const analysis = analyzeRange(a, b);
  let code = cursor.out.slice(mark).join("");
  const innerLen = code.length;
  if (analysis.ok && (context.callbacks || !inNestedFunction(a)) && !(context.hoisted && analysis.lexical)) {
    const id = `${first.start}-${end.end}`;
    const deps = analysis.deps.join(",");
    if (context.hoisted) {
      context.hoisted.push({ id, params: analysis.deps, code });
      code = `${EMIT_RUNTIME_SYMBOL.CELL}("${id}",[${deps}])`;
      checkOutput(code.length);
    } else {
      code = `${EMIT_RUNTIME_SYMBOL.CELL}("${id}",[${deps}],()=>${code})`;
      checkOutput(code.length - innerLen);
    }
  }
  cursor.out.length = mark;
  cursor.out.push(code);
  context.memo.set(first.start, { tokens: b - a, srcEnd: end.end, code, elements, sig: signature(analysis.free), free: analysis.free });
}

export function skipToken(t: Token): void {
  // Leaving a token out must not join two lines into one statement.
  // Scan only [cursor.last, t.start) so disjoint token gaps stay strictly O(n) total across the file.
  if (t.start > cursor.last && hasNewlineBetween(cursor.last, t.start)) pushOut("\n");
  cursor.last = t.end;
  cursor.i++;
}

export function emitToken(limit: number = cursor.toks.length): void {
  checkTransformStep();
  const t = cursor.toks[cursor.i]!;
  if (t.isType || t.type === tt.nonNullAssertion || isTsModifier(t.type)) {
    skipToken(t);
  } else if (t.type === tt._enum) {
    throw new SyntaxError(
      "TypeScript `enum` declarations are not supported in Sprout; use `as const` objects or string union types instead.",
    );
  } else if (t.type === tt.jsxTagStart) {
    if (cursor.copied !== null) cursor.copied.push(cursor.out.length, cursor.last);
    pushOut(cursor.src.slice(cursor.last, t.start));
    emitElement();
  } else {
    if (
      t.type === tt.name &&
      t.end - t.start === 11 &&
      cursor.src.slice(t.start, t.end) === "constructor" &&
      (cursor.i === 0 || cursor.toks[cursor.i - 1]!.type !== tt.dot) &&
      cursor.i + 1 < limit &&
      cursor.toks[cursor.i + 1]!.type === tt.parenL
    ) {
      scheduleConstructorParamProps(cursor.i, limit);
    }
    const before = cursor.insertBefore === null ? undefined : cursor.insertBefore.get(cursor.i);
    if (before !== undefined) {
      pushOut(cursor.src.slice(cursor.last, t.start));
      pushOut(before);
      cursor.last = t.start;
    }
    if (cursor.copied !== null) cursor.copied.push(cursor.out.length, cursor.last);
    pushOut(cursor.src.slice(cursor.last, t.end));
    cursor.last = t.end;
    cursor.i++;
  }
  if (cursor.insertAfter !== null) {
    const after = cursor.insertAfter.get(cursor.i - 1);
    if (after !== undefined) pushOut(after);
  }
}

/** The expression after a `{` (already consumed), through its `}`. */
export function emitBracedExpression(): void {
  let depth = 0;
  if (cursor.i < cursor.toks.length) cursor.last = cursor.toks[cursor.i]!.start;
  while (cursor.i < cursor.toks.length) {
    const t = cursor.toks[cursor.i]!;
    if (!t.isType) {
      if (t.type === tt.braceR) {
        if (depth === 0) break;
        depth--;
      } else if (t.type === tt.braceL || t.type === tt.dollarBraceL) {
        depth++;
      }
    }
    emitToken();
  }
  if (cursor.i < cursor.toks.length) {
    cursor.last = cursor.toks[cursor.i]!.end;
    cursor.i++;
  }
}

/** A tag or attribute name: `Card`, `Foo.Bar`, `svg:rect`, `aria-label`. Type arguments are left cursor.out. */
export function readName(): string {
  let name = "";
  let wantName = true;
  while (cursor.i < cursor.toks.length) {
    checkTransformStep();
    const t = cursor.toks[cursor.i]!;
    if (t.isType) {
      cursor.i++;
    } else if (t.type === (wantName ? tt.jsxName : tt.dot) || (!wantName && t.type === tt.colon) || (wantName && t.type === tt.name)) {
      name += cursor.src.slice(t.start, t.end);
      wantName = !wantName;
      cursor.i++;
    } else {
      break;
    }
  }
  return name;
}

/** `cursor.toks[cursor.i]` is the `<` of an element; consumes through the `>` that ends it. */
export function emitElement(): void {
  if (cursor.cells === null) emitPlainElement();
  else emitCellElement(cursor.cells);
}

/** With a map: what is generated next stands for the source at `at`. */
export function mark(at: number): void {
  if (cursor.copied === null) return;
  cursor.copied.push(cursor.out.length, at);
  cursor.out.push("");
}

export function emitPlainElement(): void {
  checkTransformStep();
  cursor.elementCount++;
  mark(cursor.toks[cursor.i]!.start);
  cursor.i++;
  if (cursor.toks[cursor.i]!.type === tt.jsxTagEnd) {
    pushOut("__h(__F, null");
  } else {
    const name = readName();
    const first = name.charCodeAt(0);
    const isComponent = name.includes(".") || !((first >= 97 && first <= 122) || name.includes("-") || name.includes(":"));
    pushOut(isComponent ? `__h(${name}` : `__h(${JSON.stringify(name)}`);
    let hasProps = false;
    while (cursor.i < cursor.toks.length) {
      checkTransformStep();
      const t = cursor.toks[cursor.i]!;
      if (t.type === tt.slash || t.type === tt.jsxTagEnd) break;
      if (t.isType) {
        cursor.i++;
        continue;
      }
      mark(t.start);
      pushOut(hasProps ? ", " : ", {");
      hasProps = true;
      if (t.type === tt.braceL) {
        // {...spread}
        cursor.i += 2;
        pushOut("...");
        emitBracedExpression();
        continue;
      }
      const key = readName();
      pushOut(
        key === "__proto__"
          ? '["__proto__"]: '
          : PLAIN_KEY.test(key)
            ? `${key}: `
            : `${JSON.stringify(key)}: `,
      );
      if (cursor.toks[cursor.i]!.type !== tt.eq) {
        pushOut("true");
        continue;
      }
      cursor.i++;
      const value = cursor.toks[cursor.i]!;
      if (value.type === tt.string) {
        pushOut(formatJSXStringValueLiteral(cursor.src.slice(value.start + 1, value.end - 1)));
        cursor.i++;
      } else if (value.type === tt.braceL) {
        cursor.i++;
        emitBracedExpression();
      } else if (value.type === tt.jsxTagStart) {
        emitElement();
      } else {
        // Not a value the parser accepts; it has reported the error.
        pushOut("undefined");
        cursor.i++;
      }
    }
    pushOut(hasProps ? "}" : ", null");
    if (cursor.i < cursor.toks.length && cursor.toks[cursor.i]!.type === tt.slash) {
      // Self-closing: `/` and `>`.
      cursor.i += 2;
      pushOut(")");
      cursor.last = cursor.toks[cursor.i - 1]!.end;
      return;
    }
  }
  cursor.i++;
  // Children, up to the closing tag.
  while (cursor.i < cursor.toks.length) {
    checkTransformStep();
    const t = cursor.toks[cursor.i]!;
    if (t.type === tt.jsxTagStart) {
      if (cursor.toks[cursor.i + 1]?.type === tt.slash) {
        while (cursor.i < cursor.toks.length && cursor.toks[cursor.i]!.type !== tt.jsxTagEnd) {
          checkTransformStep();
          cursor.i++;
        }
        cursor.i++;
        break;
      }
      pushOut(", ");
      emitElement();
    } else if (t.type === tt.jsxText) {
      const literal = formatJSXTextLiteral(cursor.src.slice(t.start, t.end));
      if (literal !== '""') pushOut(`, ${literal}`);
      cursor.i++;
    } else if (t.type === tt.braceL) {
      cursor.i++;
      const inner = cursor.toks[cursor.i]!;
      if (inner.type === tt.braceR) {
        // `{}` and `{/* comment */}` are not children.
        cursor.i++;
      } else {
        pushOut(inner.type === tt.ellipsis ? ", ..." : ", ");
        if (inner.type === tt.ellipsis) cursor.i++;
        emitBracedExpression();
      }
    } else {
      // jsxEmptyText, and anything unexpected.
      cursor.i++;
    }
  }
  pushOut(")");
  cursor.last = cursor.toks[Math.min(cursor.i, cursor.toks.length) - 1]!.end;
}

