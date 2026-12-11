import { checkTransformStep } from "../budget.js";
import { IdentifierRole } from "../sucrase/parser/tokenizer/index.js";
import type { Scope } from "../sucrase/parser/tokenizer/state.js";
import { ContextualKeyword } from "../sucrase/parser/tokenizer/keywords.js";
import { TokenType as tt } from "../sucrase/parser/tokenizer/types.js";
import { HOOK_NAME_RE, IMPURE_GLOBALS, cursor, isAccessRole, isDeclarationRole, tokText } from './state.js';
import type { CellContext, Declaration } from './state.js';

interface RangeAnalysis {
  ok: boolean;
  lexical: boolean;
  deps: string[];
  free: string[];
}

function findDeclaratorStart(from: number, eqIdx: number): number {
  let j = eqIdx - 1;
  let depth = 0;
  while (j >= from) {
    checkTransformStep();
    const t = cursor.toks[j]!;
    if (t.isType) {
      j--;
      continue;
    }
    if (t.type === tt.bracketR || t.type === tt.braceR || t.type === tt.parenR) {
      depth++;
    } else if (t.type === tt.bracketL || t.type === tt.braceL || t.type === tt.parenL) {
      if (depth > 0) depth--;
      else return j + 1;
    } else if (
      depth === 0 &&
      (t.type === tt._const || t.type === tt._let || t.type === tt._var || t.type === tt.comma || t.type === tt.semi)
    ) {
      return j + 1;
    }
    j--;
  }
  return from;
}

/** Find root identifier of a member/parenthesized/non-null LHS target ending at `idx`. */
function findLhsRoot(from: number, idx: number): { rootIdx: number; isMember: boolean } | null {
  let j = idx;
  let isMember = false;
  while (j >= from) {
    checkTransformStep();
    const t = cursor.toks[j]!;
    if (t.isType || t.type === tt.nonNullAssertion) {
      j--;
      continue;
    }
    if (t.type === tt.parenR) {
      // Unwrap `(n) = 2` or `(obj.v) = 2`
      let depth = 1;
      j--;
      while (j >= from && depth > 0) {
        const pt = cursor.toks[j]!;
        if (!pt.isType) {
          if (pt.type === tt.parenR) depth++;
          else if (pt.type === tt.parenL) depth--;
        }
        if (depth === 0) break;
        j--;
      }
      // Step inside the parens if this was `(expr)` directly
      let inner = idx - 1;
      while (inner > j && (cursor.toks[inner]!.isType || cursor.toks[inner]!.type === tt.nonNullAssertion)) inner--;
      if (inner > j) return findLhsRoot(j + 1, inner);
      return null;
    }
    if (t.type === tt.bracketR) {
      // `obj[k] = ...`: walk back across `[...]` to root
      isMember = true;
      let depth = 1;
      j--;
      while (j >= from && depth > 0) {
        const pt = cursor.toks[j]!;
        if (!pt.isType) {
          if (pt.type === tt.bracketR) depth++;
          else if (pt.type === tt.bracketL) depth--;
        }
        j--;
      }
      continue;
    }
    if (t.type === tt.name) {
      let prev = j - 1;
      while (prev >= from && cursor.toks[prev]!.isType) prev--;
      if (prev >= from && (cursor.toks[prev]!.type === tt.dot || cursor.toks[prev]!.type === tt.questionDot)) {
        isMember = true;
        j = prev - 1;
        continue;
      }
      return { rootIdx: j, isMember };
    }
    return null;
  }
  return null;
}

export function startCells(context: CellContext, from: number, to: number): void {
  cursor.cells = context;
  const declCount = new Map<string, number>();
  const lastAssign = new Map<string, number>();
  const mutatedObjects = new Set<string>();
  const initializers: number[] = [];
  let hasLoop = false;
  const assign = (k: number) => {
    const t = cursor.toks[k];
    if (t && !t.isType && isAccessRole(t.identifierRole)) lastAssign.set(tokText(t), k);
  };
  const assignLhs = (endIdx: number, atIdx: number) => {
    const target = findLhsRoot(from, endIdx);
    if (!target) return;
    const rt = cursor.toks[target.rootIdx];
    if (!rt || rt.isType || !isAccessRole(rt.identifierRole)) return;
    const name = tokText(rt);
    if (target.isMember) mutatedObjects.add(name);
    else lastAssign.set(name, atIdx);
  };
  for (let k = from; k < to; k++) {
    checkTransformStep();
    const t = cursor.toks[k]!;
    if (t.isType) continue;
    const type = t.type;
    if (type === tt.name || type === tt.jsxName) {
      if (isDeclarationRole(t.identifierRole)) {
        const name = tokText(t);
        declCount.set(name, (declCount.get(name) ?? 0) + 1);
      }
      // Track `for (n of ...)` / `for (n in ...)` assignments to existing variables
      if (t.contextualKeyword === ContextualKeyword._of && t.identifierRole === null) {
        assignLhs(k - 1, k);
      }
    } else if (type === tt._in) {
      assignLhs(k - 1, k);
    } else if (type === tt.eq || type === tt.assign) {
      if (t.rhsEndIndex !== null && type === tt.eq && !isAccessRole(cursor.toks[k - 1]?.identifierRole ?? null)) {
        initializers.push(findDeclaratorStart(from, k), k, t.rhsEndIndex);
      }
      let prevIdx = k - 1;
      while (prevIdx >= from && (cursor.toks[prevIdx]!.isType || cursor.toks[prevIdx]!.type === tt.nonNullAssertion)) prevIdx--;
      const before = prevIdx >= from ? cursor.toks[prevIdx] : undefined;
      if (before && (before.type === tt.bracketR || before.type === tt.braceR)) {
        // Could be destructuring assignment OR `obj[k] = ...`.
        if (before.type === tt.bracketR) {
          const lhs = findLhsRoot(from, prevIdx);
          if (lhs?.isMember) {
            assignLhs(prevIdx, k);
            continue;
          }
        }
        // A destructuring assignment: every name read inside the pattern is written.
        let depth = 0;
        for (let j = prevIdx; j >= from; j--) {
          checkTransformStep();
          const p = cursor.toks[j]!.type;
          if (p === tt.bracketR || p === tt.braceR) depth++;
          else if (p === tt.bracketL || p === tt.braceL || p === tt.dollarBraceL) depth--;
          else assign(j);
          if (depth === 0) break;
        }
      } else if (prevIdx >= from) {
        assignLhs(prevIdx, k);
      }
    } else if (type === tt.postIncDec) {
      assignLhs(k - 1, k);
    } else if (type === tt.preIncDec) {
      let nextIdx = k + 1;
      while (nextIdx < to && (cursor.toks[nextIdx]!.isType || cursor.toks[nextIdx]!.type === tt.parenL)) nextIdx++;
      if (nextIdx < to) {
        const nt = cursor.toks[nextIdx]!;
        if (nt.type === tt.name && isAccessRole(nt.identifierRole)) {
          const afterNt = cursor.toks[nextIdx + 1];
          if (afterNt && (afterNt.type === tt.dot || afterNt.type === tt.bracketL)) {
            mutatedObjects.add(tokText(nt));
          } else {
            lastAssign.set(tokText(nt), k);
          }
        }
      }
    } else if (type === tt._for || type === tt._while || type === tt._do) {
      hasLoop = true;
    }
  }
  // The scopes of this statement: they end inside it, and the list is ordered by end.
  const all = context.scopes;
  let lo = 0;
  let hi = all.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (all[mid]!.endTokenIndex <= from) lo = mid + 1;
    else hi = mid;
  }
  const scopes: Scope[] = [];
  for (let k = lo; k < all.length && all[k]!.endTokenIndex <= to; k++) if (all[k]!.startTokenIndex >= from) scopes.push(all[k]!);
  cursor.info = { from, to, declCount, lastAssign, mutatedObjects, hasLoop, initializers, scopes, declarations: null };
  tagFunctions(context);
}

/** Where each name of the statement is declared and visible. Built when first needed. */
function declarations(): Map<string, Declaration[]> {
  const st = cursor.info!;
  if (st.declarations) return st.declarations;
  const map = new Map<string, Declaration[]>();
  for (let k = st.from; k < st.to; k++) {
    checkTransformStep();
    const t = cursor.toks[k]!;
    if (t.isType || !isDeclarationRole(t.identifierRole)) continue;
    const role = t.identifierRole;
    const functionScoped = role === IdentifierRole.FunctionScopedDeclaration || role === IdentifierRole.ObjectShorthandFunctionScopedDeclaration;
    let start = st.from;
    let end = st.to;
    if (role !== IdentifierRole.TopLevelDeclaration && role !== IdentifierRole.ObjectShorthandTopLevelDeclaration && role !== IdentifierRole.ImportDeclaration) {
      // The innermost scope around the token (ordered by end, the first that contains it).
      for (const scope of st.scopes) {
        checkTransformStep();
        if (scope.endTokenIndex > k && scope.startTokenIndex <= k && (!functionScoped || scope.isFunctionScope)) {
          start = scope.startTokenIndex;
          end = scope.endTokenIndex;
          break;
        }
      }
    }
    const name = tokText(t);
    const list = map.get(name);
    if (list) list.push({ index: k, start, end });
    else map.set(name, [{ index: k, start, end }]);
  }
  st.declarations = map;
  return map;
}

/** Whether token `a` is inside a function that is itself inside a function. */
export function inNestedFunction(a: number): boolean {
  // A function has a scope for its parameters and one for its body; both end at the same token.
  let end = -1;
  for (const scope of cursor.info!.scopes) {
    checkTransformStep();
    if (!scope.isFunctionScope || scope.startTokenIndex > a || scope.endTokenIndex <= a || scope.endTokenIndex === end) continue;
    if (end !== -1) return true;
    end = scope.endTokenIndex;
  }
  return false;
}

interface RangeAnalysis {
  /** The values can be compared and the range evaluated later or not at all. */
  ok: boolean;
  /** Reads `this`, `arguments`, `super` or `new.target`: it must stay in its function. */
  lexical: boolean;
  deps: string[];
  /** Every name the range reads from outside itself. */
  free: string[];
}

/**
 * The names tokens [a, b) read from outside, and whether their values at `a` decide what
 * the range evaluates to.
 */
export function analyzeRange(a: number, b: number): RangeAnalysis {
  const st = cursor.info!;
  const decls = declarations();
  const free: string[] = [];
  const deps: string[] = [];
  const seen = new Set<string>();
  let ok = true;
  let lexical = false;
  for (let k = a; k < b; k++) {
    checkTransformStep();
    const t = cursor.toks[k]!;
    if (t.isType) continue;
    if (t.type === tt._this || t.type === tt._super || (t.type === tt._new && cursor.toks[k + 1]?.type === tt.dot)) lexical = true;
    if (t.type === tt._yield || (t.type === tt.name && t.contextualKeyword === ContextualKeyword._await && t.identifierRole === null)) ok = false;
    if ((t.type !== tt.name && t.type !== tt.jsxName) || !isAccessRole(t.identifierRole)) continue;
    const name = tokText(t);
    const list = decls.get(name);
    if (list) {
      let inside = false;
      for (const d of list) {
        checkTransformStep();
        if (d.index >= a && d.index < b && d.start <= k && k < d.end) {
          inside = true;
          break;
        }
      }
      if (inside) continue;
    }
    if (name === "Math" && cursor.toks[k + 1]?.type === tt.dot && cursor.toks[k + 2] !== undefined && tokText(cursor.toks[k + 2]!) === "random") ok = false;
    // P0-6: React/Sprout hooks (`useState`, `useShared`, `useCallback`, custom `use*`) MUST NEVER
    // be memoized inside a cell — skipping a hook call corrupts hook order on re-render!
    if (HOOK_NAME_RE.test(name)) ok = false;
    if (seen.has(name)) continue;
    seen.add(name);
    free.push(name);
    // Visible at `a`: declared in a scope of this statement around it, or at the top
    // level of an earlier statement.
    let visible = false;
    let ready = false;
    if (list) {
      for (const d of list) {
        checkTransformStep();
        if (d.start <= a && a < d.end && !(d.index >= a && d.index < b)) {
          visible = true;
          if (d.index < a && initialized(d.index, a)) ready = true;
        }
      }
    }
    if (!visible && cursor.cells!.topLevel.has(name)) {
      visible = true;
      ready = true;
    }
    if (!visible) {
      if (IMPURE_GLOBALS.has(name)) ok = false;
      if (name === "arguments") lexical = true;
      continue;
    }
    if (!ready) ok = false;
    if (st.mutatedObjects.has(name)) ok = false;
    const assigned = st.lastAssign.get(name);
    if (assigned !== undefined && (assigned >= a || st.hasLoop)) ok = false;
    deps.push(name);
  }
  return { ok, lexical, deps, free };
}

/**
 * A name declared at token `d` has its value at token `a`: `a` is not inside the
 * initializer of its OWN declarator (`const x = <A b={x} />`), unless a function starts
 * in between (it runs later). Earlier declarators (`const title = ...; const el = <A>{title}</A>`)
 * ARE already initialized (fixes P1-3).
 */
function initialized(d: number, a: number): boolean {
  const st = cursor.info!;
  for (let k = 0; k < st.initializers.length; k += 3) {
    checkTransformStep();
    const declStart = st.initializers[k]!;
    const eq = st.initializers[k + 1]!;
    const end = st.initializers[k + 2]!;
    if (declStart <= d && d < eq && eq < a && a < end) {
      let deferred = false;
      for (const scope of st.scopes) {
        checkTransformStep();
        if (scope.isFunctionScope && scope.startTokenIndex > eq && scope.startTokenIndex <= a && scope.endTokenIndex > a) {
          deferred = true;
          break;
        }
      }
      if (!deferred) return false;
    }
  }
  return true;
}

/** What a memo's validity depends on: how the names it reads are declared and assigned. */
export function signature(free: readonly string[]): string {
  const st = cursor.info!;
  let sig = st.hasLoop ? "L" : "";
  for (const name of free) sig += `|${name}:${st.declCount.get(name) ?? 0}:${st.lastAssign.get(name) ?? -1}:${cursor.cells!.topLevel.has(name) ? 1 : 0}`;
  return sig;
}


/**
 * Find the functions of the statement that get a tag and note what to write before and
 * after them. Only functions inside another scope (the top-level ones are made once).
 */
export function tagFunctions(context: CellContext): void {
  const st = cursor.info!;
  const named = new Set<string>();
  for (const scope of st.scopes) {
    if (scope.isFunctionScope) named.add(`${scope.startTokenIndex}:${scope.endTokenIndex}`);
  }
  for (const scope of st.scopes) {
    checkTransformStep();
    if (!scope.isFunctionScope) continue;
    const s = scope.startTokenIndex;
    const e = scope.endTokenIndex;
    const lastTok = cursor.toks[e - 1];
    if (s - 2 < st.from || e > st.to || lastTok === undefined || lastTok.end > context.realLength) continue;
    const prev = cursor.toks[s - 1]!;
    let start = s;
    let declared: string | null = null;
    let name = "";
    if (prev.type === tt._function) start = s - 1;
    else if (prev.type === tt.name && isDeclarationRole(prev.identifierRole) && cursor.toks[s - 2]!.type === tt._function) {
      // `function name(...) {...}`: a declaration, unless the name has a scope of its own (an expression).
      if (named.has(`${s - 1}:${e}`)) continue;
      start = s - 2;
      declared = tokText(prev);
    }
    const head = cursor.toks[start - 1];
    if (head && head.type === tt.name && head.contextualKeyword === ContextualKeyword._async && head.identifierRole === null && start - 1 > st.from) start--;
    let beforeIdx = start - 1;
    while (beforeIdx >= st.from && cursor.toks[beforeIdx]!.isType) beforeIdx--;
    const before = beforeIdx >= st.from ? cursor.toks[beforeIdx] : undefined;
    if (beforeIdx < st.from || !before || before.scopeDepth < 1) continue;
    if (declared === null) {
      if (before.type === tt.eq) {
        // P1-5: Skip TypeScript annotations (`const reset: () => void = () => ...`) before `=`.
        let targetIdx = beforeIdx - 1;
        while (targetIdx >= st.from && cursor.toks[targetIdx]!.isType) targetIdx--;
        const target = targetIdx >= st.from ? cursor.toks[targetIdx] : undefined;
        if (!target || target.type !== tt.name || !isDeclarationRole(target.identifierRole)) continue;
        name = tokText(target);
      } else if (before.type === tt.parenL) {
        // P1-5: Skip generic type arguments (`useCallback<() => void>(() => ...)`) before `(`.
        let calleeIdx = beforeIdx - 1;
        while (calleeIdx >= st.from && cursor.toks[calleeIdx]!.isType) calleeIdx--;
        const callee = calleeIdx >= st.from ? cursor.toks[calleeIdx] : undefined;
        if (!callee || callee.type !== tt.name || tokText(callee) !== "useCallback") continue;
      } else continue;
    }
    const srcStart = cursor.toks[start]!.start;
    let memo = context.memo.get(-srcStart - 1);
    if (memo === undefined || memo.srcEnd !== lastTok.end || memo.sig !== signature(memo.free)) {
      const analysis = analyzeRange(start, e);
      const ok = analysis.ok && !analysis.deps.includes(name);
      const code = ok ? `"${srcStart}-${lastTok.end}",[${analysis.deps.join(",")}],` : "";
      memo = { tokens: e - start, srcEnd: lastTok.end, code, elements: 0, sig: signature(analysis.free), free: analysis.free };
      context.memo.set(-srcStart - 1, memo);
    }
    if (memo.code === "") continue;
    cursor.insertBefore ??= new Map();
    cursor.insertAfter ??= new Map();
    if (declared !== null) cursor.insertAfter.set(e - 1, `;__f(${memo.code}${declared});`);
    else {
      cursor.insertBefore.set(start, `__f(${memo.code}`);
      cursor.insertAfter.set(e - 1, `${(cursor.insertAfter.get(e - 1) ?? "")},${JSON.stringify(name)})`);
    }
  }
}

export function accessedNames(from: number, to: number): string[] {
  const names = new Set<string>();
  for (let k = from; k < to; k++) {
    checkTransformStep();
    const t = cursor.toks[k]!;
    if (!t.isType && (t.type === tt.name || t.type === tt.jsxName) && isAccessRole(t.identifierRole)) names.add(tokText(t));
  }
  return [...names];
}

