import { checkTransformStep } from "../budget.js";
import { TokenType as tt } from "../sucrase/parser/tokenizer/types.js";
import { cursor, hasNewlineBetween, isTsModifier } from "./state.js";

/**
 * If `cursor.toks[ctorIdx]` is a class `constructor(...) { ... }` containing TypeScript
 * parameter properties (`public`/`private`/`protected`/`readonly`/`override`), schedule
 * `this.<name> = <name>;` assignments at the start of its body (or right after every
 * constructor-level `super(...)` call, handling `super().init()`, expression `super()`,
 * conditional `if (x) { super(); }`, and ignoring nested arrows/functions/classes).
 */
export function scheduleConstructorParamProps(ctorIdx: number, limit: number): void {
  const openParen = ctorIdx + 1;
  if (openParen >= limit || cursor.toks[openParen]!.type !== tt.parenL) return;
  const paramProps: string[] = [];
  let k = openParen + 1;
  let depth = 0;
  let sawMod = false;
  while (k < limit) {
    checkTransformStep();
    const t = cursor.toks[k]!;
    if (t.isType) {
      k++;
      continue;
    }
    if (t.type === tt.parenR && depth === 0) break;
    if (t.type === tt.parenL || t.type === tt.bracketL || t.type === tt.braceL) {
      depth++;
    } else if (t.type === tt.parenR || t.type === tt.bracketR || t.type === tt.braceR) {
      if (depth > 0) depth--;
    } else if (depth === 0) {
      if (t.type === tt.comma) {
        sawMod = false;
      } else if (isTsModifier(t.type)) {
        sawMod = true;
      } else if (sawMod && t.type === tt.name) {
        paramProps.push(cursor.src.slice(t.start, t.end));
        sawMod = false;
      }
    }
    k++;
  }
  if (paramProps.length === 0 || k >= limit || cursor.toks[k]!.type !== tt.parenR) return;
  k++;
  while (k < limit && cursor.toks[k]!.isType) {
    checkTransformStep();
    k++;
  }
  if (k >= limit || cursor.toks[k]!.type !== tt.braceL) return;
  const bodyOpen = k;
  const assigns = paramProps.map((p) => `this.${p} = ${p};`).join(" ");
  const exprAssigns = paramProps.map((p) => `this.${p} = ${p}`).join(", ");

  // Walk the constructor body finding every `super(...)` at constructor function scope
  // (ignoring nested `function` / `class` bodies and arrow functions).
  const superCalls: Array<{ superIdx: number; closeParenIdx: number; isStatement: boolean }> = [];
  let braceDepth = 0;
  let nestedFnBraceDepth = -1;
  let skipArrowExprUntilSemiOrBrace = false;
  let arrowExprParenDepth = 0;
  for (let j = bodyOpen + 1; j < limit; j++) {
    checkTransformStep();
    const t = cursor.toks[j]!;
    if (t.isType) continue;
    if (skipArrowExprUntilSemiOrBrace) {
      if (t.type === tt.parenL || t.type === tt.bracketL || t.type === tt.braceL || t.type === tt.dollarBraceL) {
        arrowExprParenDepth++;
      } else if (t.type === tt.parenR || t.type === tt.bracketR || t.type === tt.braceR) {
        if (arrowExprParenDepth > 0) {
          arrowExprParenDepth--;
        } else {
          skipArrowExprUntilSemiOrBrace = false;
          if (t.type === tt.braceR) {
            if (braceDepth === 0) break;
            braceDepth--;
          }
        }
      } else if (arrowExprParenDepth === 0 && (t.type === tt.semi || t.type === tt.comma)) {
        skipArrowExprUntilSemiOrBrace = false;
      }
      continue;
    }
    if (t.type === tt.braceL || t.type === tt.dollarBraceL) {
      braceDepth++;
      continue;
    }
    if (t.type === tt.braceR) {
      if (braceDepth === 0) break;
      if (nestedFnBraceDepth === braceDepth) nestedFnBraceDepth = -1;
      braceDepth--;
      continue;
    }
    if (nestedFnBraceDepth !== -1) continue;
    if (t.type === tt._function || t.type === tt._class) {
      // Skip until opening `{` of nested function/class, then track until its matching `}`.
      let m = j + 1;
      while (m < limit && cursor.toks[m]!.type !== tt.braceL) {
        checkTransformStep();
        m++;
      }
      if (m < limit && cursor.toks[m]!.type === tt.braceL) {
        braceDepth++;
        nestedFnBraceDepth = braceDepth;
        j = m;
      }
      continue;
    }
    if (t.type === tt.arrow) {
      let nextIdx = j + 1;
      while (nextIdx < limit && cursor.toks[nextIdx]!.isType) nextIdx++;
      if (nextIdx < limit && cursor.toks[nextIdx]!.type === tt.braceL) {
        braceDepth++;
        nestedFnBraceDepth = braceDepth;
        j = nextIdx;
      } else {
        skipArrowExprUntilSemiOrBrace = true;
        arrowExprParenDepth = 0;
      }
      continue;
    }
    if (t.type === tt._super && j + 1 < limit && cursor.toks[j + 1]!.type === tt.parenL) {
      let pDepth = 0;
      let m = j + 1;
      while (m < limit) {
        checkTransformStep();
        const pt = cursor.toks[m]!;
        if (!pt.isType) {
          if (pt.type === tt.parenL) pDepth++;
          else if (pt.type === tt.parenR) {
            pDepth--;
            if (pDepth === 0) break;
          }
        }
        m++;
      }
      if (m < limit && cursor.toks[m]!.type === tt.parenR) {
        let prevIdx = j - 1;
        while (prevIdx > bodyOpen && cursor.toks[prevIdx]!.isType) prevIdx--;
        const prevType = prevIdx >= bodyOpen ? cursor.toks[prevIdx]!.type : tt.braceL;
        const atStmtStart =
          prevType === tt.braceL || prevType === tt.semi || prevType === tt.braceR || prevType === tt.parenR;
        let nextIdx = m + 1;
        while (nextIdx < limit && cursor.toks[nextIdx]!.isType) nextIdx++;
        const nextTok = nextIdx < limit ? cursor.toks[nextIdx] : undefined;
        const atStmtEnd =
          nextTok === undefined ||
          nextTok.type === tt.semi ||
          nextTok.type === tt.braceR ||
          (hasNewlineBetween(cursor.toks[m]!.end, nextTok.start) &&
            nextTok.type !== tt.dot &&
            nextTok.type !== tt.questionDot &&
            nextTok.type !== tt.parenL &&
            nextTok.type !== tt.bracketL);
        superCalls.push({ superIdx: j, closeParenIdx: m, isStatement: atStmtStart && atStmtEnd });
      }
    }
  }

  cursor.insertAfter ??= new Map();
  if (superCalls.length === 0) {
    cursor.insertAfter.set(bodyOpen, `${cursor.insertAfter.get(bodyOpen) ?? ""} ${assigns}`);
    return;
  }
  cursor.insertBefore ??= new Map();
  for (const call of superCalls) {
    if (call.isStatement) {
      const nextIdx = call.closeParenIdx + 1;
      if (nextIdx < limit && cursor.toks[nextIdx]!.type === tt.semi) {
        cursor.insertAfter.set(nextIdx, `${cursor.insertAfter.get(nextIdx) ?? ""} ${assigns}`);
      } else {
        cursor.insertAfter.set(call.closeParenIdx, `${cursor.insertAfter.get(call.closeParenIdx) ?? ""}; ${assigns}`);
      }
    } else {
      // Expression-position `super(...)` (e.g. `super().init()`, `const x = super() + 1`):
      // evaluate `super(...)` first, bind param props via arrow inheriting `this`, return `super` result.
      cursor.insertBefore.set(call.superIdx, `((__sp) => (${exprAssigns}, __sp))(${cursor.insertBefore.get(call.superIdx) ?? ""}`);
      cursor.insertAfter.set(call.closeParenIdx, `${cursor.insertAfter.get(call.closeParenIdx) ?? ""})`);
    }
  }
}
