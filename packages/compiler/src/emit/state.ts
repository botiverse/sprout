import { checkOutput } from "../budget.js";
import { IdentifierRole } from '../sucrase/parser/tokenizer/index.js';
import type { Token } from '../sucrase/parser/tokenizer/index.js';
import type { Scope } from "../sucrase/parser/tokenizer/state.js";
import { TokenType as tt } from "../sucrase/parser/tokenizer/types.js";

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

export interface Declaration {
  index: number;
  /** Tokens [start, end) in which the name is visible. */
  start: number;
  end: number;
}

export interface StatementInfo {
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

export const PLAIN_KEY = /^[A-Za-z_$][\w$]*$/;
export const IMPURE_GLOBALS = new Set(["Date", "performance", "crypto", "globalThis", "window", "self", "Reflect", "Proxy"]);
export const HOOK_NAME_RE = /^use[A-Z0-9_]/;

export const isTsModifier = (type: number): boolean =>
  type === tt._public ||
  type === tt._private ||
  type === tt._protected ||
  type === tt._readonly ||
  type === tt._abstract ||
  type === tt._override ||
  type === tt._declare;

export const isDeclarationRole = (role: IdentifierRole | null): boolean =>
  role === IdentifierRole.TopLevelDeclaration ||
  role === IdentifierRole.FunctionScopedDeclaration ||
  role === IdentifierRole.BlockScopedDeclaration ||
  role === IdentifierRole.ObjectShorthandTopLevelDeclaration ||
  role === IdentifierRole.ObjectShorthandFunctionScopedDeclaration ||
  role === IdentifierRole.ObjectShorthandBlockScopedDeclaration ||
  role === IdentifierRole.ImportDeclaration;

export const isAccessRole = (role: IdentifierRole | null): boolean =>
  role === IdentifierRole.Access ||
  role === IdentifierRole.ObjectShorthand ||
  role === IdentifierRole.ExportAccess;

export interface EmitCursor {
  src: string;
  toks: Token[];
  i: number;
  last: number;
  out: string[];
  copied: number[] | null;
  cells: CellContext | null;
  info: StatementInfo | null;
  insertBefore: Map<number, string> | null;
  insertAfter: Map<number, string> | null;
  elementCount: number;
}

export const cursor: EmitCursor = {
  src: "",
  toks: [],
  i: 0,
  last: 0,
  out: [],
  copied: null,
  cells: null,
  info: null,
  insertBefore: null,
  insertAfter: null,
  elementCount: 0,
};

export function resetCursor(): void {
  cursor.src = "";
  cursor.toks = [];
  cursor.i = 0;
  cursor.last = 0;
  cursor.out = [];
  cursor.copied = null;
  cursor.cells = null;
  cursor.info = null;
  cursor.insertBefore = null;
  cursor.insertAfter = null;
  cursor.elementCount = 0;
}

export function pushOut(chunk: string): void {
  if (chunk.length > 0) checkOutput(chunk.length);
  cursor.out.push(chunk);
}

export function tokText(t: Token): string {
  return cursor.src.slice(t.start, t.end);
}

export function hasNewlineBetween(start: number, end: number): boolean {
  const nl = cursor.src.indexOf("\n", start);
  return nl !== -1 && nl < end;
}
