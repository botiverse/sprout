/**
 * The streaming compiler: one parser, no repair pass.
 *
 * `update(source)` takes the code of a block as it has arrived so far and returns
 * JavaScript for the sandbox. The parser (a fork of sucrase's, ./sucrase) completes the
 * source where it stops and drops what cannot be shown yet; the emitter (./emit) turns
 * its tokens into `h(...)` calls. Because a stream only appends, statements that can no
 * longer change are parsed and emitted once ("frozen"); every later update reads only
 * the unfinished tail.
 *
 * `compileStrict(source)` is the same parser and emitter for a finished block: nothing
 * is completed, and a syntax error is thrown.
 */
import { emitStatement } from "./emit";
import type { CellContext, CellDefinition, CellMemo, CompiledStatement } from "./emit";
import { IdentifierRole } from "./sucrase/parser/tokenizer/index";
import type { Token } from "./sucrase/parser/tokenizer/index";
import { newTolerantSession, parseStrict, parseTolerant } from "./sucrase/parser/tolerant";
import type { TolerantSession } from "./sucrase/parser/tolerant";

export type { CellDefinition, CompiledStatement } from "./emit";

export interface StreamCompileResult {
  /** The whole program: every frozen statement, then the tail. */
  code: string;
  /** Statements frozen by this update, in order. They never change again. */
  appended: CompiledStatement[];
  /** The statements that can still change, as they stand now (completed). */
  tail: CompiledStatement[];
  /** This source does not continue the previous one: forget what was frozen before. */
  reset: boolean;
  /** How many frozen statements there are in all, after this update. */
  frozenCount: number;
  /** Characters of the source this update had to read. */
  parsedChars: number;
  /** The program has its `export default` (or runs statements, which may set one). A
   *  streaming block draws nothing before that, whatever the sandbox does. */
  hasDefault: boolean;
  /**
   * With cells: a statement of this update declares a name that an earlier, finished
   * statement reads. That statement's code was emitted before the name existed, so its
   * cells do not compare it: the sandbox must forget what its cells hold.
   */
  staleCells: boolean;
  /** With cells: the code of the cells this update made (see CellDefinition). The
   *  statements refer to them by id, so they go to the sandbox before or with them. */
  cells: CellDefinition[];
}

export interface CellOptions {
  /** An element gets a cell when it holds at least this many elements. Default 2. */
  minElements?: number;
  /** Cells inside functions nested in a component (`.map` callbacks). Default true. */
  callbacks?: boolean;
  /** The code of a cell is handed over on its own (compiled once) instead of staying in
   *  its statement (compiled on every load of the statement). Default true. */
  hoist?: boolean;
}

const topLevelNamesOf = (source: string, tokens: Token[], from: number, to: number, into: Set<string>): void => {
  for (let k = from; k < to; k++) {
    const role = tokens[k]!.identifierRole;
    if (role === IdentifierRole.TopLevelDeclaration || role === IdentifierRole.ObjectShorthandTopLevelDeclaration || role === IdentifierRole.ImportDeclaration) {
      into.add(source.slice(tokens[k]!.start, tokens[k]!.end));
    }
  }
};

export class StreamCompiler {
  private session: TolerantSession;
  private frozenCode = "";
  private frozenCount = 0;
  // Cells (see emit.ts): what the finished statements declare and read, and the emitted
  // code of closed elements.
  private frozenTopLevel = new Set<string>();
  private frozenAccessed = new Set<string>();
  private memo = new Map<number, CellMemo>();
  /** A statement that is still being written declares a name a finished one reads. */
  private lateInTail = false;
  private frozenDefault = false;

  /**
   * incremental = false parses the whole source on every update (for comparison).
   * cells: closed JSX elements are emitted as cache cells (the sandbox evaluates them once).
   */
  constructor(private readonly incremental = true, private readonly cells: CellOptions | null = null) {
    this.session = newTolerantSession(cells !== null && incremental);
  }

  update(source: string): StreamCompileResult {
    let reset = false;
    if (!this.incremental || !source.startsWith(this.session.frozenText)) {
      reset = this.frozenCount > 0;
      this.session = newTolerantSession(this.cells !== null && this.incremental);
      this.frozenCode = "";
      this.frozenCount = 0;
      this.frozenTopLevel = new Set();
      this.frozenAccessed = new Set();
      this.memo = new Map();
      this.lateInTail = false;
      this.frozenDefault = false;
    }
    const parsed = parseTolerant(source, this.session, this.incremental);
    const starts = parsed.statementStarts;
    const appended: CompiledStatement[] = [];
    const tail: CompiledStatement[] = [];
    let tailCode = "";
    const cells: CellDefinition[] = [];
    let staleCells = this.lateInTail;
    let lateInTail = false;
    let hasDefault = this.frozenDefault;
    // The names a statement can see at the top level: those of the statements before it.
    const topLevel = this.cells ? new Set(this.frozenTopLevel) : null;
    for (let k = 0; k < starts.length; k++) {
      const end = k + 1 < starts.length ? starts[k + 1]! : parsed.tokens.length;
      const frozen = k < parsed.frozen;
      let context: CellContext | null = null;
      if (this.cells && topLevel) {
        context = {
          realLength: parsed.realLength,
          scopes: parsed.scopes,
          topLevel,
          minElements: this.cells.minElements ?? 2,
          callbacks: this.cells.callbacks ?? true,
          memo: this.memo,
          collectAccessed: frozen,
          hoisted: this.cells.hoist === false ? null : cells,
        };
      }
      const statement = emitStatement(parsed.input, parsed.tokens, starts[k]!, end, context, parsed.realLength);
      if (topLevel) {
        topLevelNamesOf(parsed.input, parsed.tokens, starts[k]!, end, topLevel);
        for (const name of statement.names) {
          if (!this.frozenAccessed.has(name)) continue;
          staleCells = true;
          if (!frozen) lateInTail = true;
        }
        // After the check: a statement that reads its own names compares them itself.
        if (statement.accessed) for (const name of statement.accessed) this.frozenAccessed.add(name);
      }
      if (statement.code === "") continue;
      if (statement.exportsDefault || !statement.declaration) {
        hasDefault = true;
        if (frozen) this.frozenDefault = true;
      }
      if (frozen) {
        appended.push(statement);
        this.frozenCode += `${statement.code}\n`;
      } else {
        tail.push(statement);
        tailCode += `${statement.code}\n`;
      }
    }
    if (topLevel) {
      for (let k = 0; k < parsed.frozen; k++) topLevelNamesOf(parsed.input, parsed.tokens, starts[k]!, k + 1 < starts.length ? starts[k + 1]! : parsed.tokens.length, this.frozenTopLevel);
    }
    // Until that statement is finished its value is new on every load, also on a load
    // in which it is cut back to nothing.
    this.lateInTail = lateInTail || (this.lateInTail && parsed.frozen === 0);
    this.frozenCount += appended.length;
    return { code: this.frozenCode + tailCode, appended, tail, reset, frozenCount: this.frozenCount, parsedChars: parsed.parsedChars, hasDefault, staleCells, cells };
  }
}

/** One tolerant compile of a source that may stop anywhere; nothing is kept. */
export function compileTolerant(source: string): string {
  return new StreamCompiler(false).update(source).code;
}

/** Compile a finished block. Throws a SyntaxError (message ends in `(line:column)`). */
export function compileStrict(source: string): string {
  const { tokens, statementStarts } = parseStrict(source);
  let code = "";
  for (let k = 0; k < statementStarts.length; k++) {
    const to = k + 1 < statementStarts.length ? statementStarts[k + 1]! : tokens.length;
    const statement = emitStatement(source, tokens, statementStarts[k]!, to);
    if (statement.code !== "") code += `${statement.code}\n`;
  }
  return code;
}
