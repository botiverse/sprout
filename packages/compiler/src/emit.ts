/**
 * Tokens -> the JavaScript the sandbox runs, one top-level statement at a time.
 *
 * The parser (the sucrase fork next door) gives a flat token list with positions into
 * the source; there is no syntax tree. Emitting is one walk over the tokens of a
 * statement: plain code is copied as it stands, and only three things are rewritten:
 *   - JSX becomes `__h(Tag, props, ...children)` and `<>` `__h(__F, null, ...)`: the
 *     sandbox runtime's element function and fragment under names of their own. NOT `h`
 *     / `Fragment`: a program's own `h` (`habits.map((h) => <Row key={h.id} />)`, a
 *     height, an hour) would be what the emitted call reaches, and the render throws
 *     "not a function" (seen with a real model's habit tracker),
 *   - TypeScript-only tokens are left out (the parser marks them `isType`),
 *   - `export default` becomes `exports.default = ...`, other `export`s lose the
 *     keyword, and an `import` becomes a `const` that reads its bindings from
 *     `require("name")` (see importStatement; what `require` answers is the sandbox's:
 *     without a module table it rejects every name with its own message).
 * Not rewritten, unlike sucrase's transform: optional chaining, `??`, class fields
 * (QuickJS runs them as they are) and TypeScript that needs code of its own (enum,
 * namespace, parameter properties). Source maps are not produced.
 */
import { checkOutput, checkTransformStep } from "./budget.js";
import { formatJSXStringValueLiteral, formatJSXTextLiteral } from "./sucrase/jsxText";
import { IdentifierRole } from "./sucrase/parser/tokenizer/index";
import type { Token } from "./sucrase/parser/tokenizer/index";
import type { Scope } from "./sucrase/parser/tokenizer/state";
import { ContextualKeyword } from "./sucrase/parser/tokenizer/keywords";
import { TokenType as tt } from "./sucrase/parser/tokenizer/types";

export interface ImportDescriptor {
  /** Decoded module specifier string (e.g. "lucide-react", "dayjs"). */
  readonly specifier: string;
  readonly kind: "static" | "reexport" | "dynamic";
  readonly sideEffectOnly: boolean;
  readonly defaultBinding?: string;
  readonly namespaceBinding?: string;
  readonly namedImports: readonly string[];
  readonly complete: boolean;
}

export interface CompiledStatement {
  code: string;
  /** Names the statement declares at the top level, in source order. */
  names: string[];
  /** The statement only declares (const / let / var / function / class / export /
   *  import). Anything else at the top level (a call, a loop, an `if`) acts on what is
   *  already there, so it must not be run again and again while the block streams. */
  declaration: boolean;
  /** The statement is the program's `export default`. */
  exportsDefault?: boolean;
  /** Non-default exported binding names (used for post-header advisory diagnostics). */
  exportedNames?: string[];
  /** Structured module imports discovered in this statement (for Multi-CDN streaming prefetch). */
  imports?: ImportDescriptor[];
  /** With cells: every name the statement reads (see StreamCompiler, late names). */
  accessed?: string[];
}

// One emit at a time (the parser it follows is a module-level singleton too).
let src = "";
let toks: Token[] = [];
let i = 0;
/** End of the source text that has been copied or deliberately left out. */
let last = 0;
let out: string[] = [];
/** With a map (emitStatement's `map`): for every piece of the source copied as it is,
 *  its index in `out` and its start in the source. */
let copied: number[] | null = null;

const PLAIN_KEY = /^[A-Za-z_$][\w$]*$/;

const isTsModifier = (type: number): boolean =>
  type === tt._public ||
  type === tt._private ||
  type === tt._protected ||
  type === tt._readonly ||
  type === tt._abstract ||
  type === tt._override ||
  type === tt._declare;

function pushOut(chunk: string): void {
  if (chunk.length > 0) checkOutput(chunk.length);
  out.push(chunk);
}

/** Decode a JS single- or double-quoted string literal into its canonical string value. */
export function decodeStringLiteral(raw: string): string {
  if (raw.length < 2) return raw;
  const inner = raw.slice(1, -1);
  if (!inner.includes("\\")) return inner;
  let result = "";
  for (let idx = 0; idx < inner.length; idx++) {
    const ch = inner[idx]!;
    if (ch !== "\\" || idx + 1 >= inner.length) {
      result += ch;
      continue;
    }
    const next = inner[++idx]!;
    switch (next) {
      case "n":
        result += "\n";
        break;
      case "r":
        result += "\r";
        break;
      case "t":
        result += "\t";
        break;
      case "b":
        result += "\b";
        break;
      case "f":
        result += "\f";
        break;
      case "v":
        result += "\v";
        break;
      case "0":
        result += "\0";
        break;
      case "\\":
      case "'":
      case '"':
        result += next;
        break;
      case "x": {
        const hex = inner.slice(idx + 1, idx + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          result += String.fromCharCode(parseInt(hex, 16));
          idx += 2;
        } else {
          result += "x";
        }
        break;
      }
      case "u": {
        if (inner[idx + 1] === "{") {
          const close = inner.indexOf("}", idx + 2);
          if (close !== -1) {
            const hex = inner.slice(idx + 2, close);
            const cp = parseInt(hex, 16);
            if (/^[0-9a-fA-F]+$/.test(hex) && cp >= 0 && cp <= 0x10ffff) {
              result += String.fromCodePoint(cp);
              idx = close;
              break;
            }
          }
          result += "u";
        } else {
          const hex = inner.slice(idx + 1, idx + 5);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            result += String.fromCharCode(parseInt(hex, 16));
            idx += 4;
          } else {
            result += "u";
          }
        }
        break;
      }
      case "\n":
        break;
      case "\r":
        if (inner[idx + 1] === "\n") idx++;
        break;
      default:
        result += next;
        break;
    }
  }
  return result;
}

/**
 * If `toks[ctorIdx]` is a class `constructor(...) { ... }` containing TypeScript
 * parameter properties (`public`/`private`/`protected`/`readonly`/`override`), schedule
 * `this.<name> = <name>;` assignments at the start of its body (or right after every
 * constructor-level `super(...)` call, handling `super().init()`, expression `super()`,
 * conditional `if (x) { super(); }`, and ignoring nested arrows/functions/classes).
 */
function scheduleConstructorParamProps(ctorIdx: number, limit: number): void {
  const openParen = ctorIdx + 1;
  if (openParen >= limit || toks[openParen]!.type !== tt.parenL) return;
  const paramProps: string[] = [];
  let k = openParen + 1;
  let depth = 0;
  let sawMod = false;
  while (k < limit) {
    checkTransformStep();
    const t = toks[k]!;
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
        paramProps.push(src.slice(t.start, t.end));
        sawMod = false;
      }
    }
    k++;
  }
  if (paramProps.length === 0 || k >= limit || toks[k]!.type !== tt.parenR) return;
  k++;
  while (k < limit && toks[k]!.isType) {
    checkTransformStep();
    k++;
  }
  if (k >= limit || toks[k]!.type !== tt.braceL) return;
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
    const t = toks[j]!;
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
      while (m < limit && toks[m]!.type !== tt.braceL) {
        checkTransformStep();
        m++;
      }
      if (m < limit && toks[m]!.type === tt.braceL) {
        braceDepth++;
        nestedFnBraceDepth = braceDepth;
        j = m;
      }
      continue;
    }
    if (t.type === tt.arrow) {
      let nextIdx = j + 1;
      while (nextIdx < limit && toks[nextIdx]!.isType) nextIdx++;
      if (nextIdx < limit && toks[nextIdx]!.type === tt.braceL) {
        braceDepth++;
        nestedFnBraceDepth = braceDepth;
        j = nextIdx;
      } else {
        skipArrowExprUntilSemiOrBrace = true;
        arrowExprParenDepth = 0;
      }
      continue;
    }
    if (t.type === tt._super && j + 1 < limit && toks[j + 1]!.type === tt.parenL) {
      let pDepth = 0;
      let m = j + 1;
      while (m < limit) {
        checkTransformStep();
        const pt = toks[m]!;
        if (!pt.isType) {
          if (pt.type === tt.parenL) pDepth++;
          else if (pt.type === tt.parenR) {
            pDepth--;
            if (pDepth === 0) break;
          }
        }
        m++;
      }
      if (m < limit && toks[m]!.type === tt.parenR) {
        let prevIdx = j - 1;
        while (prevIdx > bodyOpen && toks[prevIdx]!.isType) prevIdx--;
        const prevType = prevIdx >= bodyOpen ? toks[prevIdx]!.type : tt.braceL;
        const atStmtStart =
          prevType === tt.braceL || prevType === tt.semi || prevType === tt.braceR || prevType === tt.parenR;
        let nextIdx = m + 1;
        while (nextIdx < limit && toks[nextIdx]!.isType) nextIdx++;
        const nextTok = nextIdx < limit ? toks[nextIdx] : undefined;
        const atStmtEnd =
          nextTok === undefined ||
          nextTok.type === tt.semi ||
          nextTok.type === tt.braceR ||
          (hasNewlineBetween(toks[m]!.end, nextTok.start) &&
            nextTok.type !== tt.dot &&
            nextTok.type !== tt.questionDot &&
            nextTok.type !== tt.parenL &&
            nextTok.type !== tt.bracketL);
        superCalls.push({ superIdx: j, closeParenIdx: m, isStatement: atStmtStart && atStmtEnd });
      }
    }
  }

  insertAfter ??= new Map();
  if (superCalls.length === 0) {
    insertAfter.set(bodyOpen, `${insertAfter.get(bodyOpen) ?? ""} ${assigns}`);
    return;
  }
  insertBefore ??= new Map();
  for (const call of superCalls) {
    if (call.isStatement) {
      const nextIdx = call.closeParenIdx + 1;
      if (nextIdx < limit && toks[nextIdx]!.type === tt.semi) {
        insertAfter.set(nextIdx, `${insertAfter.get(nextIdx) ?? ""} ${assigns}`);
      } else {
        insertAfter.set(call.closeParenIdx, `${insertAfter.get(call.closeParenIdx) ?? ""}; ${assigns}`);
      }
    } else {
      // Expression-position `super(...)` (e.g. `super().init()`, `const x = super() + 1`):
      // evaluate `super(...)` first, bind param props via arrow inheriting `this`, return `super` result.
      insertBefore.set(call.superIdx, `((__sp) => (${exprAssigns}, __sp))(${insertBefore.get(call.superIdx) ?? ""}`);
      insertAfter.set(call.closeParenIdx, `${insertAfter.get(call.closeParenIdx) ?? ""})`);
    }
  }
}

// ---------------------------------------------------------------------------
// Cells: a closed JSX element is evaluated once.
//
// A stream only appends, so an element whose closing tag has been read never changes.
// With a CellContext the emitter writes, in place of such an element,
//     __c("start-end", [free names])
// and hands its code over on its own, as a function of those names (CellDefinition):
// the sandbox compiles it once, however often the statement around it is loaded again,
// and `__c` returns the element object of the previous run when the values of the names
// are the same: the h() calls inside are not made again. (Without `hoisted` the code
// stays in place: __c("start-end", [free names], () => h(...)).)
// What makes that sound is decided here, per element:
//   - the dependency list is every name the element reads that is declared somewhere
//     the element can see (a local, a parameter, a top-level name of the program); names
//     that are declared nowhere are the sandbox's globals (hooks, host components) and
//     are not compared;
//   - no cell when a name it reads is declared after it, may not be initialized yet, or
//     is assigned to after the element (a closure made inside would see the later
//     value); none around `await` / `yield`, a clock or a random number, and none
//     around `this` / `arguments` when the code moves into a function of its own.
// Functions written in a component body (`function vote(i) {...}`,
// `const submit = () => {...}`, the argument of useCallback) are new objects on every
// run, which would make every cell that mentions them miss. They are tagged with what
// they close over: __f("start-end", [captured names], fn). Two functions of the same
// place whose captured values are the same are the same function to a cell.
// ---------------------------------------------------------------------------

export interface CellContext {
  /** End of the real text in the parser's input: tokens after it were written by the parser. */
  realLength: number;
  /** The parser's scopes (every statement's, ordered by their end). */
  scopes: readonly Scope[];
  /** Top-level names declared by the statements before the one being emitted. */
  topLevel: ReadonlySet<string>;
  /** An element gets a cell when it holds at least this many elements (itself included). */
  minElements: number;
  /** Also inside functions nested in a component (`.map((row) => <Row ... />)`). */
  callbacks: boolean;
  /** Emitted code of closed elements and tagged functions, by their start in the source. */
  memo: Map<number, CellMemo>;
  /** Report the names the statement reads (for statements that will not be emitted again). */
  collectAccessed: boolean;
  /** The code of the cells goes here instead of staying in the statement. */
  hoisted: CellDefinition[] | null;
}

/** The code of a cell: `function (params) { return code; }`, compiled once by the sandbox. */
export interface CellDefinition {
  id: string;
  params: string[];
  code: string;
}

export interface CellMemo {
  tokens: number;
  srcEnd: number;
  code: string;
  elements: number;
  /** What the names it reads looked like when it was analyzed (see signature()). */
  sig: string;
  free: string[];
}

interface Declaration {
  index: number;
  /** Tokens [start, end) in which the name is visible. */
  start: number;
  end: number;
}

interface StatementInfo {
  from: number;
  to: number;
  /** How many times each name is declared in the statement. */
  declCount: Map<string, number>;
  /** The last token that assigns to each name. */
  lastAssign: Map<string, number>;
  /** Identifiers whose properties/members are mutated (e.g. `ref.current++`, `obj.v = 2`). */
  mutatedObjects: Set<string>;
  hasLoop: boolean;
  /** `=` of declarators and their bounds: [declStart, eqIndex, rhsEndIndex] triples. */
  initializers: number[];
  /** Scopes of this statement, ordered by end. */
  scopes: Scope[];
  declarations: Map<string, Declaration[]> | null;
}

let cells: CellContext | null = null;
let info: StatementInfo | null = null;
let insertBefore: Map<number, string> | null = null;
let insertAfter: Map<number, string> | null = null;
let elementCount = 0;

const IMPURE_GLOBALS = new Set(["Date", "performance", "crypto", "globalThis", "window", "self", "Reflect", "Proxy"]);
const HOOK_NAME_RE = /^use[A-Z0-9_]/;

const isDeclarationRole = (role: IdentifierRole | null): boolean =>
  role === IdentifierRole.TopLevelDeclaration || role === IdentifierRole.FunctionScopedDeclaration || role === IdentifierRole.BlockScopedDeclaration ||
  role === IdentifierRole.ObjectShorthandTopLevelDeclaration || role === IdentifierRole.ObjectShorthandFunctionScopedDeclaration ||
  role === IdentifierRole.ObjectShorthandBlockScopedDeclaration || role === IdentifierRole.ImportDeclaration;
const isAccessRole = (role: IdentifierRole | null): boolean =>
  role === IdentifierRole.Access || role === IdentifierRole.ObjectShorthand || role === IdentifierRole.ExportAccess;
const text = (t: Token): string => src.slice(t.start, t.end);

function findDeclaratorStart(from: number, eqIdx: number): number {
  let j = eqIdx - 1;
  let depth = 0;
  while (j >= from) {
    checkTransformStep();
    const t = toks[j]!;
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
    const t = toks[j]!;
    if (t.isType || t.type === tt.nonNullAssertion) {
      j--;
      continue;
    }
    if (t.type === tt.parenR) {
      // Unwrap `(n) = 2` or `(obj.v) = 2`
      let depth = 1;
      j--;
      while (j >= from && depth > 0) {
        const pt = toks[j]!;
        if (!pt.isType) {
          if (pt.type === tt.parenR) depth++;
          else if (pt.type === tt.parenL) depth--;
        }
        if (depth === 0) break;
        j--;
      }
      // Step inside the parens if this was `(expr)` directly
      let inner = idx - 1;
      while (inner > j && (toks[inner]!.isType || toks[inner]!.type === tt.nonNullAssertion)) inner--;
      if (inner > j) return findLhsRoot(j + 1, inner);
      return null;
    }
    if (t.type === tt.bracketR) {
      // `obj[k] = ...`: walk back across `[...]` to root
      isMember = true;
      let depth = 1;
      j--;
      while (j >= from && depth > 0) {
        const pt = toks[j]!;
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
      while (prev >= from && toks[prev]!.isType) prev--;
      if (prev >= from && (toks[prev]!.type === tt.dot || toks[prev]!.type === tt.questionDot)) {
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

function startCells(context: CellContext, from: number, to: number): void {
  cells = context;
  const declCount = new Map<string, number>();
  const lastAssign = new Map<string, number>();
  const mutatedObjects = new Set<string>();
  const initializers: number[] = [];
  let hasLoop = false;
  const assign = (k: number) => {
    const t = toks[k];
    if (t && !t.isType && isAccessRole(t.identifierRole)) lastAssign.set(text(t), k);
  };
  const assignLhs = (endIdx: number, atIdx: number) => {
    const target = findLhsRoot(from, endIdx);
    if (!target) return;
    const rt = toks[target.rootIdx];
    if (!rt || rt.isType || !isAccessRole(rt.identifierRole)) return;
    const name = text(rt);
    if (target.isMember) mutatedObjects.add(name);
    else lastAssign.set(name, atIdx);
  };
  for (let k = from; k < to; k++) {
    checkTransformStep();
    const t = toks[k]!;
    if (t.isType) continue;
    const type = t.type;
    if (type === tt.name || type === tt.jsxName) {
      if (isDeclarationRole(t.identifierRole)) {
        const name = text(t);
        declCount.set(name, (declCount.get(name) ?? 0) + 1);
      }
      // Track `for (n of ...)` / `for (n in ...)` assignments to existing variables
      if (t.contextualKeyword === ContextualKeyword._of && t.identifierRole === null) {
        assignLhs(k - 1, k);
      }
    } else if (type === tt._in) {
      assignLhs(k - 1, k);
    } else if (type === tt.eq || type === tt.assign) {
      if (t.rhsEndIndex !== null && type === tt.eq && !isAccessRole(toks[k - 1]?.identifierRole ?? null)) {
        initializers.push(findDeclaratorStart(from, k), k, t.rhsEndIndex);
      }
      let prevIdx = k - 1;
      while (prevIdx >= from && (toks[prevIdx]!.isType || toks[prevIdx]!.type === tt.nonNullAssertion)) prevIdx--;
      const before = prevIdx >= from ? toks[prevIdx] : undefined;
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
          const p = toks[j]!.type;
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
      while (nextIdx < to && (toks[nextIdx]!.isType || toks[nextIdx]!.type === tt.parenL)) nextIdx++;
      if (nextIdx < to) {
        const nt = toks[nextIdx]!;
        if (nt.type === tt.name && isAccessRole(nt.identifierRole)) {
          const afterNt = toks[nextIdx + 1];
          if (afterNt && (afterNt.type === tt.dot || afterNt.type === tt.bracketL)) {
            mutatedObjects.add(text(nt));
          } else {
            lastAssign.set(text(nt), k);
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
  info = { from, to, declCount, lastAssign, mutatedObjects, hasLoop, initializers, scopes, declarations: null };
  tagFunctions(context);
}

/** Where each name of the statement is declared and visible. Built when first needed. */
function declarations(): Map<string, Declaration[]> {
  const st = info!;
  if (st.declarations) return st.declarations;
  const map = new Map<string, Declaration[]>();
  for (let k = st.from; k < st.to; k++) {
    checkTransformStep();
    const t = toks[k]!;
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
    const name = text(t);
    const list = map.get(name);
    if (list) list.push({ index: k, start, end });
    else map.set(name, [{ index: k, start, end }]);
  }
  st.declarations = map;
  return map;
}

/** Whether token `a` is inside a function that is itself inside a function. */
function inNestedFunction(a: number): boolean {
  // A function has a scope for its parameters and one for its body; both end at the same token.
  let end = -1;
  for (const scope of info!.scopes) {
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
function analyzeRange(a: number, b: number): RangeAnalysis {
  const st = info!;
  const decls = declarations();
  const free: string[] = [];
  const deps: string[] = [];
  const seen = new Set<string>();
  let ok = true;
  let lexical = false;
  for (let k = a; k < b; k++) {
    checkTransformStep();
    const t = toks[k]!;
    if (t.isType) continue;
    if (t.type === tt._this || t.type === tt._super || (t.type === tt._new && toks[k + 1]?.type === tt.dot)) lexical = true;
    if (t.type === tt._yield || (t.type === tt.name && t.contextualKeyword === ContextualKeyword._await && t.identifierRole === null)) ok = false;
    if ((t.type !== tt.name && t.type !== tt.jsxName) || !isAccessRole(t.identifierRole)) continue;
    const name = text(t);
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
    if (name === "Math" && toks[k + 1]?.type === tt.dot && toks[k + 2] !== undefined && text(toks[k + 2]!) === "random") ok = false;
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
    if (!visible && cells!.topLevel.has(name)) {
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
  const st = info!;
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
function signature(free: readonly string[]): string {
  const st = info!;
  let sig = st.hasLoop ? "L" : "";
  for (const name of free) sig += `|${name}:${st.declCount.get(name) ?? 0}:${st.lastAssign.get(name) ?? -1}:${cells!.topLevel.has(name) ? 1 : 0}`;
  return sig;
}

function emitCellElement(context: CellContext): void {
  const a = i;
  const first = toks[a]!;
  const memo = context.memo.get(first.start);
  if (memo !== undefined) {
    const end = toks[a + memo.tokens - 1];
    if (end !== undefined && end.end === memo.srcEnd && end.type === tt.jsxTagEnd && memo.sig === signature(memo.free)) {
      pushOut(memo.code);
      i = a + memo.tokens;
      last = memo.srcEnd;
      elementCount += memo.elements;
      return;
    }
  }
  const mark = out.length;
  const before = elementCount;
  emitPlainElement();
  const b = i;
  const end = toks[b - 1];
  const elements = elementCount - before;
  // Closed: its last token is the `>` of its own closing tag, inside the real text.
  if (end === undefined || end.type !== tt.jsxTagEnd || end.end > context.realLength || elements < context.minElements) return;
  const analysis = analyzeRange(a, b);
  let code = out.slice(mark).join("");
  const innerLen = code.length;
  if (analysis.ok && (context.callbacks || !inNestedFunction(a)) && !(context.hoisted && analysis.lexical)) {
    const id = `${first.start}-${end.end}`;
    const deps = analysis.deps.join(",");
    if (context.hoisted) {
      context.hoisted.push({ id, params: analysis.deps, code });
      code = `__c("${id}",[${deps}])`;
      checkOutput(code.length);
    } else {
      code = `__c("${id}",[${deps}],()=>${code})`;
      checkOutput(code.length - innerLen);
    }
  }
  out.length = mark;
  out.push(code);
  context.memo.set(first.start, { tokens: b - a, srcEnd: end.end, code, elements, sig: signature(analysis.free), free: analysis.free });
}

/**
 * Find the functions of the statement that get a tag and note what to write before and
 * after them. Only functions inside another scope (the top-level ones are made once).
 */
function tagFunctions(context: CellContext): void {
  const st = info!;
  const named = new Set<string>();
  for (const scope of st.scopes) {
    if (scope.isFunctionScope) named.add(`${scope.startTokenIndex}:${scope.endTokenIndex}`);
  }
  for (const scope of st.scopes) {
    checkTransformStep();
    if (!scope.isFunctionScope) continue;
    const s = scope.startTokenIndex;
    const e = scope.endTokenIndex;
    const last = toks[e - 1];
    if (s - 2 < st.from || e > st.to || last === undefined || last.end > context.realLength) continue;
    const prev = toks[s - 1]!;
    let start = s;
    let declared: string | null = null;
    let name = "";
    if (prev.type === tt._function) start = s - 1;
    else if (prev.type === tt.name && isDeclarationRole(prev.identifierRole) && toks[s - 2]!.type === tt._function) {
      // `function name(...) {...}`: a declaration, unless the name has a scope of its own (an expression).
      if (named.has(`${s - 1}:${e}`)) continue;
      start = s - 2;
      declared = text(prev);
    }
    const head = toks[start - 1];
    if (head && head.type === tt.name && head.contextualKeyword === ContextualKeyword._async && head.identifierRole === null && start - 1 > st.from) start--;
    let beforeIdx = start - 1;
    while (beforeIdx >= st.from && toks[beforeIdx]!.isType) beforeIdx--;
    const before = beforeIdx >= st.from ? toks[beforeIdx] : undefined;
    if (beforeIdx < st.from || !before || before.scopeDepth < 1) continue;
    if (declared === null) {
      if (before.type === tt.eq) {
        // P1-5: Skip TypeScript annotations (`const reset: () => void = () => ...`) before `=`.
        let targetIdx = beforeIdx - 1;
        while (targetIdx >= st.from && toks[targetIdx]!.isType) targetIdx--;
        const target = targetIdx >= st.from ? toks[targetIdx] : undefined;
        if (!target || target.type !== tt.name || !isDeclarationRole(target.identifierRole)) continue;
        name = text(target);
      } else if (before.type === tt.parenL) {
        // P1-5: Skip generic type arguments (`useCallback<() => void>(() => ...)`) before `(`.
        let calleeIdx = beforeIdx - 1;
        while (calleeIdx >= st.from && toks[calleeIdx]!.isType) calleeIdx--;
        const callee = calleeIdx >= st.from ? toks[calleeIdx] : undefined;
        if (!callee || callee.type !== tt.name || text(callee) !== "useCallback") continue;
      } else continue;
    }
    const srcStart = toks[start]!.start;
    let memo = context.memo.get(-srcStart - 1);
    if (memo === undefined || memo.srcEnd !== last.end || memo.sig !== signature(memo.free)) {
      const analysis = analyzeRange(start, e);
      const ok = analysis.ok && !analysis.deps.includes(name);
      const code = ok ? `"${srcStart}-${last.end}",[${analysis.deps.join(",")}],` : "";
      memo = { tokens: e - start, srcEnd: last.end, code, elements: 0, sig: signature(analysis.free), free: analysis.free };
      context.memo.set(-srcStart - 1, memo);
    }
    if (memo.code === "") continue;
    insertBefore ??= new Map();
    insertAfter ??= new Map();
    if (declared !== null) insertAfter.set(e - 1, `;__f(${memo.code}${declared});`);
    else {
      insertBefore.set(start, `__f(${memo.code}`);
      insertAfter.set(e - 1, `${(insertAfter.get(e - 1) ?? "")},${JSON.stringify(name)})`);
    }
  }
}

function accessedNames(from: number, to: number): string[] {
  const names = new Set<string>();
  for (let k = from; k < to; k++) {
    checkTransformStep();
    const t = toks[k]!;
    if (!t.isType && (t.type === tt.name || t.type === tt.jsxName) && isAccessRole(t.identifierRole)) names.add(text(t));
  }
  return [...names];
}

function hasNewlineBetween(start: number, end: number): boolean {
  for (let k = start; k < end; k++) {
    if (src.charCodeAt(k) === 10) return true;
  }
  return false;
}

function skipToken(t: Token): void {
  // Leaving a token out must not join two lines into one statement.
  // Scan only [last, t.start) so disjoint token gaps stay strictly O(n) total across the file.
  if (t.start > last && hasNewlineBetween(last, t.start)) pushOut("\n");
  last = t.end;
  i++;
}

function emitToken(limit: number = toks.length): void {
  checkTransformStep();
  const t = toks[i]!;
  if (t.isType || t.type === tt.nonNullAssertion || isTsModifier(t.type)) {
    skipToken(t);
  } else if (t.type === tt._enum) {
    throw new SyntaxError(
      "TypeScript `enum` declarations are not supported in Sprout; use `as const` objects or string union types instead.",
    );
  } else if (t.type === tt.jsxTagStart) {
    if (copied !== null) copied.push(out.length, last);
    pushOut(src.slice(last, t.start));
    emitElement();
  } else {
    if (
      t.type === tt.name &&
      t.end - t.start === 11 &&
      src.slice(t.start, t.end) === "constructor" &&
      (i === 0 || toks[i - 1]!.type !== tt.dot) &&
      i + 1 < limit &&
      toks[i + 1]!.type === tt.parenL
    ) {
      scheduleConstructorParamProps(i, limit);
    }
    const before = insertBefore === null ? undefined : insertBefore.get(i);
    if (before !== undefined) {
      pushOut(src.slice(last, t.start));
      pushOut(before);
      last = t.start;
    }
    if (copied !== null) copied.push(out.length, last);
    pushOut(src.slice(last, t.end));
    last = t.end;
    i++;
  }
  if (insertAfter !== null) {
    const after = insertAfter.get(i - 1);
    if (after !== undefined) pushOut(after);
  }
}

/** The expression after a `{` (already consumed), through its `}`. */
function emitBracedExpression(): void {
  let depth = 0;
  if (i < toks.length) last = toks[i]!.start;
  while (i < toks.length) {
    const t = toks[i]!;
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
  if (i < toks.length) {
    last = toks[i]!.end;
    i++;
  }
}

/** A tag or attribute name: `Card`, `Foo.Bar`, `svg:rect`, `aria-label`. Type arguments are left out. */
function readName(): string {
  let name = "";
  let wantName = true;
  while (i < toks.length) {
    checkTransformStep();
    const t = toks[i]!;
    if (t.isType) {
      i++;
    } else if (t.type === (wantName ? tt.jsxName : tt.dot) || (!wantName && t.type === tt.colon) || (wantName && t.type === tt.name)) {
      name += src.slice(t.start, t.end);
      wantName = !wantName;
      i++;
    } else {
      break;
    }
  }
  return name;
}

/** `toks[i]` is the `<` of an element; consumes through the `>` that ends it. */
function emitElement(): void {
  if (cells === null) emitPlainElement();
  else emitCellElement(cells);
}

/** With a map: what is generated next stands for the source at `at`. */
function mark(at: number): void {
  if (copied === null) return;
  copied.push(out.length, at);
  out.push("");
}

function emitPlainElement(): void {
  checkTransformStep();
  elementCount++;
  mark(toks[i]!.start);
  i++;
  if (toks[i]!.type === tt.jsxTagEnd) {
    pushOut("__h(__F, null");
  } else {
    const name = readName();
    const first = name.charCodeAt(0);
    const isComponent = name.includes(".") || !((first >= 97 && first <= 122) || name.includes("-") || name.includes(":"));
    pushOut(isComponent ? `__h(${name}` : `__h(${JSON.stringify(name)}`);
    let hasProps = false;
    while (i < toks.length) {
      checkTransformStep();
      const t = toks[i]!;
      if (t.type === tt.slash || t.type === tt.jsxTagEnd) break;
      if (t.isType) {
        i++;
        continue;
      }
      mark(t.start);
      pushOut(hasProps ? ", " : ", {");
      hasProps = true;
      if (t.type === tt.braceL) {
        // {...spread}
        i += 2;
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
      if (toks[i]!.type !== tt.eq) {
        pushOut("true");
        continue;
      }
      i++;
      const value = toks[i]!;
      if (value.type === tt.string) {
        pushOut(formatJSXStringValueLiteral(src.slice(value.start + 1, value.end - 1)));
        i++;
      } else if (value.type === tt.braceL) {
        i++;
        emitBracedExpression();
      } else if (value.type === tt.jsxTagStart) {
        emitElement();
      } else {
        // Not a value the parser accepts; it has reported the error.
        pushOut("undefined");
        i++;
      }
    }
    pushOut(hasProps ? "}" : ", null");
    if (i < toks.length && toks[i]!.type === tt.slash) {
      // Self-closing: `/` and `>`.
      i += 2;
      pushOut(")");
      last = toks[i - 1]!.end;
      return;
    }
  }
  i++;
  // Children, up to the closing tag.
  while (i < toks.length) {
    checkTransformStep();
    const t = toks[i]!;
    if (t.type === tt.jsxTagStart) {
      if (toks[i + 1]?.type === tt.slash) {
        while (i < toks.length && toks[i]!.type !== tt.jsxTagEnd) {
          checkTransformStep();
          i++;
        }
        i++;
        break;
      }
      pushOut(", ");
      emitElement();
    } else if (t.type === tt.jsxText) {
      const literal = formatJSXTextLiteral(src.slice(t.start, t.end));
      if (literal !== '""') pushOut(`, ${literal}`);
      i++;
    } else if (t.type === tt.braceL) {
      i++;
      const inner = toks[i]!;
      if (inner.type === tt.braceR) {
        // `{}` and `{/* comment */}` are not children.
        i++;
      } else {
        pushOut(inner.type === tt.ellipsis ? ", ..." : ", ");
        if (inner.type === tt.ellipsis) i++;
        emitBracedExpression();
      }
    } else {
      // jsxEmptyText, and anything unexpected.
      i++;
    }
  }
  pushOut(")");
  last = toks[Math.min(i, toks.length) - 1]!.end;
}

function topLevelNames(from: number, to: number): string[] {
  const names: string[] = [];
  for (let k = from; k < to; k++) {
    checkTransformStep();
    const t = toks[k]!;
    if (t.identifierRole === IdentifierRole.TopLevelDeclaration || t.identifierRole === IdentifierRole.ObjectShorthandTopLevelDeclaration) {
      names.push(src.slice(t.start, t.end));
    }
  }
  return names;
}

/**
 * The module string of an import / re-export, only when it is all there: the token ends
 * inside the real text (a quote the tolerant parser wrote for a string that is still
 * arriving lies after it). Until then the statement emits nothing, so a half-written
 * module name is never asked for.
 */
function completeModule(from: number, to: number, realLength: number): string | null {
  for (let k = to - 1; k > from; k--) {
    checkTransformStep();
    const t = toks[k]!;
    if (t.type === tt.string && !t.isType) {
      const before = toks[k - 1]!;
      if (before.type !== tt._import && before.contextualKeyword !== ContextualKeyword._from) continue;
      const text = src.slice(t.start, t.end);
      return t.end <= realLength && text.length >= 2 && text[text.length - 1] === text[0] ? text : null;
    }
  }
  return null;
}

/** Collect any static-literal dynamic `import("spec")` descriptors inside [from, to). */
function collectDynamicImports(from: number, to: number, realLength: number): ImportDescriptor[] {
  const found: ImportDescriptor[] = [];
  for (let k = from; k + 2 < to; k++) {
    const t = toks[k]!;
    if (t.type !== tt._import || t.isType) continue;
    if (toks[k + 1]!.type !== tt.parenL) continue;
    const arg = toks[k + 2]!;
    if (arg.type !== tt.string || arg.isType) continue;
    const close = toks[k + 3];
    if (!close || (close.type !== tt.parenR && close.type !== tt.comma)) continue;
    const raw = src.slice(arg.start, arg.end);
    if (arg.end <= realLength && raw.length >= 2 && raw[raw.length - 1] === raw[0]) {
      found.push({
        specifier: decodeStringLiteral(raw),
        kind: "dynamic",
        sideEffectOnly: false,
        namedImports: [],
        complete: true,
      });
    }
  }
  return found;
}

/**
 * `import` -> one line of CommonJS that keeps the bindings (tokens [from, to), the first
 * is `import`, `module` is the module string as written):
 *   import "m"                    require("m");
 *   import X from "m"             const X = require("m").default;
 *   import { a, b as c } from "m" const { a, b: c } = require("m");
 *   import * as N from "m"        const N = require("m");
 *   import X, { a } from "m"      const X = require("m").default, { a } = require("m");
 *   import X, * as N from "m"     const X = require("m").default, N = require("m");
 * Type-only bindings (`import { type T }`, TypeScript) are left out; an import that has
 * only those, or `{}`, still asks for the module. The code is one line whatever the
 * source's line breaks, as every import was before (`require("m");`).
 */
function importStatement(from: number, to: number, module: string): CompiledStatement {
  const tokText = (t: Token): string => src.slice(t.start, t.end);
  const request = `require(${module})`;
  const names: string[] = [];
  const parts: string[] = [];
  const namedImports: string[] = [];
  let defaultBinding: string | undefined;
  let namespaceBinding: string | undefined;
  let k = from + 1;
  // `import type { T } from "m"`, `import type * as N from "m"`, `import type T from "m"`:
  // nothing at run time. (`import type from "m"` imports the default under the name "type".)
  const second = toks[k]!;
  const third = toks[k + 1];
  if (second.contextualKeyword === ContextualKeyword._type && third && k + 1 < to && (third.type === tt.braceL || third.type === tt.star || (third.type === tt.name && third.contextualKeyword !== ContextualKeyword._from))) {
    return { code: "", names: [], declaration: true };
  }
  // P1-11: `from` only terminates the clause when followed by the module string (`import from from "m"`!).
  const end = (): boolean =>
    k >= to ||
    (toks[k]!.type === tt.string && !toks[k]!.isType) ||
    (toks[k]!.contextualKeyword === ContextualKeyword._from && toks[k + 1]?.type === tt.string);
  while (!end()) {
    checkTransformStep();
    const t = toks[k]!;
    if (t.isType) {
      k++;
    } else if (t.type === tt.name) {
      // The default binding.
      const localName = tokText(t);
      defaultBinding = localName;
      names.push(localName);
      parts.push(`${localName} = ${request}.default`);
      k++;
    } else if (t.type === tt.star) {
      // `* as N`
      const local = toks[k + 2];
      if (toks[k + 1]?.contextualKeyword === ContextualKeyword._as && local && local.type === tt.name && k + 2 < to) {
        const localName = tokText(local);
        namespaceBinding = localName;
        names.push(localName);
        parts.push(`${localName} = ${request}`);
      }
      k += 3;
    } else if (t.type === tt.braceL) {
      const specifiers: string[] = [];
      k++;
      while (k < to && toks[k]!.type !== tt.braceR) {
        checkTransformStep();
        const imported = toks[k]!;
        if (imported.isType || imported.type === tt.comma) {
          k++;
          continue;
        }
        const renamed = toks[k + 1]?.contextualKeyword === ContextualKeyword._as && !toks[k + 1]!.isType && k + 2 < to && toks[k + 2]!.type === tt.name;
        const local = renamed ? toks[k + 2]! : imported;
        k += renamed ? 3 : 1;
        // `{ default as X }`, `{ "a-b" as c }`: a name that is not an identifier needs `as`.
        if (local.type !== tt.name || local.isType) continue;
        const key = tokText(imported);
        const importedName = imported.type === tt.string ? decodeStringLiteral(key) : key;
        namedImports.push(importedName);
        names.push(tokText(local));
        specifiers.push(renamed ? `${key}: ${tokText(local)}` : key);
      }
      k++;
      if (specifiers.length > 0) parts.push(`{ ${specifiers.join(", ")} } = ${request}`);
    } else {
      k++;
    }
  }
  const code = parts.length > 0 ? `const ${parts.join(", ")};` : `${request};`;
  checkOutput(code.length);
  const descriptor: ImportDescriptor = {
    specifier: decodeStringLiteral(module),
    kind: "static",
    sideEffectOnly: parts.length === 0,
    ...(defaultBinding !== undefined ? { defaultBinding } : {}),
    ...(namespaceBinding !== undefined ? { namespaceBinding } : {}),
    namedImports,
    complete: true,
  };
  return { code, names, declaration: true, imports: [descriptor] };
}

/** Extract exported specifiers `{ local, exported }` from `export { a, b as c }` (skipping `type` specifiers). */
function exportBraceSpecifiers(from: number, to: number): Array<{ local: string; exported: string }> {
  const result: Array<{ local: string; exported: string }> = [];
  let k = from + 2;
  while (k < to && toks[k]!.type !== tt.braceR) {
    checkTransformStep();
    const local = toks[k]!;
    if (local.isType || local.type === tt.comma) {
      k++;
      continue;
    }
    const renamed =
      toks[k + 1]?.contextualKeyword === ContextualKeyword._as &&
      !toks[k + 1]!.isType &&
      k + 2 < to;
    const target = renamed ? toks[k + 2]! : local;
    k += renamed ? 3 : 1;
    if (target.isType) continue;
    const rawLocal = src.slice(local.start, local.end);
    const rawTarget = src.slice(target.start, target.end);
    const localName = local.type === tt.string ? decodeStringLiteral(rawLocal) : rawLocal;
    const targetName = target.type === tt.string ? decodeStringLiteral(rawTarget) : rawTarget;
    if (targetName.length > 0) {
      result.push({ local: localName, exported: targetName });
    }
  }
  return result;
}

/**
 * Emit the top-level statement whose tokens are [from, to) of `tokens` over `source`.
 * `realLength`: where the real text ends in `source` when a tolerant parse wrote more
 * after it (only an import's module string is checked against it here).
 * `map` (without cells only): gets three numbers for every piece of the source that is
 * in the code as it was written: its start in the statement's code, its start in the
 * source, its length. In code order. What lies between two pieces was generated.
 */
export function emitStatement(source: string, tokens: Token[], from: number, to: number, cellContext: CellContext | null = null, realLength: number = Infinity, map: number[] | null = null): CompiledStatement {
  src = source;
  toks = tokens;
  out = [];
  copied = null;
  i = from;
  cells = null;
  info = null;
  insertBefore = null;
  insertAfter = null;
  elementCount = 0;
  try {
    // Tokens the parser pushed at the very end of the input have no text.
    while (to > from && tokens[to - 1]!.type === tt.eof) to--;
    if (from >= to) return { code: "", names: [], declaration: true };
    const names = topLevelNames(from, to);
    const first = tokens[from]!;
    last = first.start;
    let after = "";
    let exportsDefault = false;
    let exportedNames: string[] | undefined;

    if (first.type === tt._import && !first.isType) {
      const next = tokens[from + 1];
      if (next && next.type !== tt.parenL && next.type !== tt.dot) {
        // What require() answers is the sandbox's business (no module table: it says so).
        const module = completeModule(from, to, realLength);
        if (module === null) return { code: "", names: [], declaration: true };
        return importStatement(from, to, module);
      }
    } else if (first.type === tt._export && !first.isType) {
      const second = tokens[from + 1];
      if (!second || second.isType) {
        i++;
      } else if (second.type === tt._default) {
        exportsDefault = true;
        let k = from + 2;
        if (tokens[k]?.contextualKeyword === ContextualKeyword._async && tokens[k + 1]?.type === tt._function) k++;
        const head = tokens[k];
        let name: Token | undefined;
        if (head?.type === tt._function) name = tokens[k + 1]?.type === tt.star ? tokens[k + 2] : tokens[k + 1];
        else if (head?.type === tt._class) name = tokens[k + 1];
        i = from + 2;
        if (i < to) last = tokens[i]!.start;
        if (name && name.type === tt.name && name.identifierRole !== null && name.identifierRole !== IdentifierRole.Access) {
          after = `\nexports.default = ${src.slice(name.start, name.end)};`;
        } else {
          pushOut("exports.default = ");
          after = ";";
        }
      } else if (second.type === tt.braceL || second.type === tt.star) {
        const specs = second.type === tt.braceL ? exportBraceSpecifiers(from, to) : [];
        if (specs.length > 0) exportedNames = specs.map((s) => s.exported);
        const module = completeModule(from, to, realLength);
        const defaultSpec = specs.find((s) => s.exported === "default");
        let code = "";
        let isDefaultExport = false;
        const reexportImports: ImportDescriptor[] = [];
        if (module !== null) {
          reexportImports.push({
            specifier: decodeStringLiteral(module),
            kind: "reexport",
            sideEffectOnly: specs.length === 0 && second.type !== tt.star,
            namedImports: specs.map((s) => s.local),
            complete: true,
          });
          if (defaultSpec) {
            isDefaultExport = true;
            code = `exports.default = require(${module})[${JSON.stringify(defaultSpec.local)}];`;
          } else {
            code = `require(${module});`;
          }
        } else if (defaultSpec && PLAIN_KEY.test(defaultSpec.local)) {
          // P1-12: `export { App as default };` assigns `exports.default = App;` and sets `exportsDefault = true`.
          isDefaultExport = true;
          code = `exports.default = ${defaultSpec.local};`;
        }
        checkOutput(code.length);
        const statement: CompiledStatement = { code, names: [], declaration: true };
        if (isDefaultExport) statement.exportsDefault = true;
        if (exportedNames) statement.exportedNames = exportedNames;
        if (reexportImports.length > 0) statement.imports = reexportImports;
        return statement;
      } else {
        // `export const`, `export function`, ...: the declaration without the keyword.
        if (names.length > 0) exportedNames = names;
        i = from + 1;
        last = second.start;
      }
    }
    if (cellContext !== null) startCells(cellContext, from, to);
    else if (map !== null) copied = [];
    while (i < to) emitToken(to);
    if (copied !== null && map !== null) {
      let at = 0;
      let next = 0;
      for (let k = 0; k < out.length && next < copied.length; k++) {
        const length = out[k]!.length;
        if (copied[next] === k) {
          map.push(at, copied[next + 1]!, length);
          next += 2;
        }
        at += length;
      }
      copied = null;
    }
    const kind = first.type;
    const declaration =
      kind === tt._const || kind === tt._let || kind === tt._var || kind === tt._function || kind === tt._class || kind === tt._export || first.isType ||
      (first.contextualKeyword === ContextualKeyword._async && tokens[from + 1]?.type === tt._function);
    checkOutput(after.length);
    const code = out.join("") + after;
    const accessed = cellContext !== null && cellContext.collectAccessed ? accessedNames(from, to) : undefined;
    const dynamicImports = collectDynamicImports(from, to, realLength);
    const statement: CompiledStatement = { code, names, declaration };
    if (exportsDefault) statement.exportsDefault = true;
    if (exportedNames) statement.exportedNames = exportedNames;
    if (dynamicImports.length > 0) statement.imports = dynamicImports;
    if (accessed) statement.accessed = accessed;
    return statement;
  } finally {
    out = [];
    toks = [];
    src = "";
    copied = null;
    cells = null;
    info = null;
    insertBefore = null;
    insertAfter = null;
    elementCount = 0;
    i = 0;
    last = 0;
  }
}
