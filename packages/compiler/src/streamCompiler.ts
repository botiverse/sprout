/**
 * The streaming compiler: one tolerant, resumable parser with no heuristic repair pass.
 *
 * `update(source)` takes the code of a block as it has arrived so far and returns
 * JavaScript for the sandbox. The parser (a fork of sucrase 3.35.1's parser in
 * `./sucrase`) completes the source where it stops and drops what cannot be shown yet;
 * the emitter (`./emit`) turns its tokens directly into `__h(...)` calls. Because a
 * stream only appends, statements that can no longer change are parsed and emitted once
 * ("frozen"); every later update reads only the unfinished tail.
 *
 * `compileStrict(source)` runs the exact same parser and emitter for a finished block:
 * nothing is completed, and a syntax error is thrown. Both strict and streaming paths
 * enforce strictly deterministic, counting-only compile budgets (`./budget`).
 */
import {
  MAX_SOURCE_BYTES,
  SproutCompileBudgetError,
  isCompileBudgetError,
  resolveCompileBudget,
  runWithCompileBudget,
} from "./budget.js";
import type { CompileStrictOptions } from "./budget.js";
import { emitStatement } from "./emit.js";
import type { CellContext, CellDefinition, CellMemo, CompiledStatement } from "./emit.js";
import { IdentifierRole } from "./sucrase/parser/tokenizer/index";
import type { Token } from "./sucrase/parser/tokenizer/index";
import { newTolerantSession, parseStrict, parseTolerant } from "./sucrase/parser/tolerant";
import type { TolerantSession } from "./sucrase/parser/tolerant";

export type { CellDefinition, CompiledStatement } from "./emit.js";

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
  /** Whether `code` changed compared to the previous update on this compiler instance. */
  changed: boolean;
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

const topLevelNamesOf = (
  source: string,
  tokens: Token[],
  from: number,
  to: number,
  into: Set<string>,
): void => {
  for (let k = from; k < to; k++) {
    const role = tokens[k]!.identifierRole;
    if (
      role === IdentifierRole.TopLevelDeclaration ||
      role === IdentifierRole.ObjectShorthandTopLevelDeclaration ||
      role === IdentifierRole.ImportDeclaration
    ) {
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
  private lastCode = "";
  private lastSource = "";

  /**
   * incremental = false parses the whole source on every update (for comparison).
   * cells: closed JSX elements are emitted as cache cells (the sandbox evaluates them once).
   */
  constructor(
    private readonly incremental = true,
    private readonly cells: CellOptions | null = null,
  ) {
    this.session = newTolerantSession(incremental);
  }

  reset(): void {
    this.session = newTolerantSession(this.incremental);
    this.frozenCode = "";
    this.frozenCount = 0;
    this.frozenTopLevel = new Set();
    this.frozenAccessed = new Set();
    this.memo = new Map();
    this.lateInTail = false;
    this.frozenDefault = false;
    this.lastCode = "";
    this.lastSource = "";
  }

  update(source: string, opts: CompileStrictOptions = {}): StreamCompileResult {
    if (typeof source !== "string" || source.length > MAX_SOURCE_BYTES) {
      const hadFrozen = this.frozenCount > 0;
      this.reset();
      return {
        code: "",
        appended: [],
        tail: [],
        reset: hadFrozen,
        frozenCount: 0,
        parsedChars: 0,
        hasDefault: false,
        changed: false,
        staleCells: false,
        cells: [],
      };
    }

    let reset = false;
    if (!this.incremental || !source.startsWith(this.session.frozenText)) {
      reset = this.frozenCount > 0;
      this.session = newTolerantSession(this.incremental);
      this.frozenCode = "";
      this.frozenCount = 0;
      this.frozenTopLevel = new Set();
      this.frozenAccessed = new Set();
      this.memo = new Map();
      this.lateInTail = false;
      this.frozenDefault = false;
    } else if (!source.startsWith(this.lastSource)) {
      // Non-append edit inside the unfrozen tail: discard tail element/cell memos so
      // previously cached closed JSX elements at the same offset are never reused stale.
      this.session.elements?.clear();
      this.memo.clear();
    }

    const budget = resolveCompileBudget(source.length, opts);
    try {
      return runWithCompileBudget(budget, () => {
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
          const statement = emitStatement(
            parsed.input,
            parsed.tokens,
            starts[k]!,
            end,
            context,
            parsed.realLength,
          );
          if (topLevel) {
            topLevelNamesOf(parsed.input, parsed.tokens, starts[k]!, end, topLevel);
            for (const name of statement.names) {
              if (!this.frozenAccessed.has(name)) continue;
              staleCells = true;
              if (!frozen) lateInTail = true;
            }
            // After the check: a statement that reads its own names compares them itself.
            if (statement.accessed) {
              for (const name of statement.accessed) this.frozenAccessed.add(name);
            }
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
          if (this.frozenCode.length + tailCode.length > budget.maxOutputChars) {
            throw new SproutCompileBudgetError(
              "Sprout compile budget exceeded (output size limit).",
            );
          }
        }
        if (topLevel) {
          for (let k = 0; k < parsed.frozen; k++) {
            topLevelNamesOf(
              parsed.input,
              parsed.tokens,
              starts[k]!,
              k + 1 < starts.length ? starts[k + 1]! : parsed.tokens.length,
              this.frozenTopLevel,
            );
          }
        }
        // Until that statement is finished its value is new on every load, also on a load
        // in which it is cut back to nothing.
        this.lateInTail = lateInTail || (this.lateInTail && parsed.frozen === 0);
        this.frozenCount += appended.length;
        const code = this.frozenCode + tailCode;
        const changed = code !== this.lastCode;
        this.lastCode = code;
        this.lastSource = source;
        return {
          code,
          appended,
          tail,
          reset,
          frozenCount: this.frozenCount,
          parsedChars: parsed.parsedChars,
          hasDefault,
          changed,
          staleCells,
          cells,
        };
      });
    } catch (err) {
      if (isCompileBudgetError(err) || err instanceof RangeError) {
        const hadFrozen = this.frozenCount > 0 || reset;
        this.reset();
        return {
          code: "",
          appended: [],
          tail: [],
          reset: hadFrozen,
          frozenCount: 0,
          parsedChars: 0,
          hasDefault: false,
          changed: false,
          staleCells: false,
          cells: [],
        };
      }
      throw err;
    }
  }
}

/** One tolerant compile of a source that may stop anywhere; nothing is kept. */
export function compileTolerant(source: string, opts: CompileStrictOptions = {}): string {
  if (typeof source !== "string" || source.length > MAX_SOURCE_BYTES) return "";
  return new StreamCompiler(false).update(source, opts).code;
}

export interface StrictCompileOutput {
  readonly code: string;
  readonly exportedNames: ReadonlySet<string>;
}

/**
 * Compile a finished block strictly and report all non-default exported names seen by the
 * emitter (used by `compileSprout` for post-header export diagnostics without re-parsing).
 */
export function compileStrictWithExports(
  source: string,
  opts: CompileStrictOptions = {},
): StrictCompileOutput {
  if (typeof source !== "string") {
    throw new TypeError("Sprout source must be a string.");
  }
  if (source.length > MAX_SOURCE_BYTES) {
    throw new RangeError(
      `Sprout source exceeds maximum allowed length (${MAX_SOURCE_BYTES} chars).`,
    );
  }
  const budget = resolveCompileBudget(source.length, opts);
  return runWithCompileBudget(budget, () => {
    const { tokens, statementStarts } = parseStrict(source);
    let code = "";
    const exportedNames = new Set<string>();
    for (let k = 0; k < statementStarts.length; k++) {
      const to = k + 1 < statementStarts.length ? statementStarts[k + 1]! : tokens.length;
      const statement = emitStatement(source, tokens, statementStarts[k]!, to);
      if (statement.exportedNames) {
        for (const name of statement.exportedNames) exportedNames.add(name);
      }
      if (statement.code !== "") {
        code += `${statement.code}\n`;
        if (code.length > budget.maxOutputChars) {
          throw new SproutCompileBudgetError(
            "Sprout compile budget exceeded (output size limit).",
          );
        }
      }
    }
    return { code, exportedNames };
  });
}

/** Compile a finished block. Throws a SyntaxError (message ends in `(line:column)`). */
export function compileStrict(source: string, opts: CompileStrictOptions = {}): string {
  return compileStrictWithExports(source, opts).code;
}

/** A place in a text: line and column, both from 1. */
export interface SourcePosition {
  readonly line: number;
  readonly column: number;
}

/**
 * Where in `source` the character at `line` (from 1) and `column` (from 1; without one:
 * the first character of the line that is not a space) of `compileStrict(source)` came
 * from. The code does not keep the source's lines (an element over five lines is one
 * call on one line, blank lines between statements are gone), so a line an engine
 * reports for the code is not the source's: this is the way back.
 *
 * Exact for what the code holds as it was written (every expression of the program);
 * for generated text (`__h(`, a prop's name) it is the end of the last copied piece
 * before it, which for a `__h(` is the `<` of its element. null: `source` is not a
 * program (a syntax error), or the code has no such line.
 *
 * It compiles `source` again (with the map): for an error path, not for every load.
 */
export function sourcePositionOf(
  source: string,
  line: number,
  column?: number,
): SourcePosition | null {
  if (
    typeof source !== "string" ||
    source.length > MAX_SOURCE_BYTES ||
    !Number.isInteger(line) ||
    line < 1 ||
    (column !== undefined && (!Number.isInteger(column) || column < 1))
  ) {
    return null;
  }
  const budget = resolveCompileBudget(source.length);
  let compiledCode = "";
  const map: number[] = [];
  try {
    runWithCompileBudget(budget, () => {
      const { tokens, statementStarts } = parseStrict(source);
      for (let k = 0; k < statementStarts.length; k++) {
        const to = k + 1 < statementStarts.length ? statementStarts[k + 1]! : tokens.length;
        const own: number[] = [];
        const statement = emitStatement(source, tokens, statementStarts[k]!, to, null, Infinity, own);
        if (statement.code === "") continue;
        // A statement that copies nothing (an import) is still somewhere: at its first token.
        map.push(compiledCode.length, tokens[statementStarts[k]!]!.start, 0);
        for (let m = 0; m < own.length; m += 3) {
          map.push(compiledCode.length + own[m]!, own[m + 1]!, own[m + 2]!);
        }
        compiledCode += `${statement.code}\n`;
      }
    });
  } catch {
    return null;
  }
  let lineStart = 0;
  for (let n = 1; n < line; n++) {
    const end = compiledCode.indexOf("\n", lineStart);
    if (end < 0) return null;
    lineStart = end + 1;
  }
  if (lineStart >= compiledCode.length) return null;
  let lineEnd = compiledCode.indexOf("\n", lineStart);
  if (lineEnd < 0) lineEnd = compiledCode.length;
  let at: number;
  if (column === undefined) {
    at = lineStart;
    while (at < lineEnd && (compiledCode[at] === " " || compiledCode[at] === "\t")) at++;
  } else {
    at = Math.min(lineStart + column - 1, lineEnd);
  }
  // The last piece that starts at or before `at`.
  let low = 0;
  let high = map.length / 3 - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (map[middle * 3]! <= at) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (found < 0) return null;
  const offset = map[found * 3 + 1]! + Math.min(at - map[found * 3]!, map[found * 3 + 2]!);
  let sourceLine = 1;
  let sourceLineStart = 0;
  for (
    let end = source.indexOf("\n");
    end >= 0 && end < offset;
    end = source.indexOf("\n", end + 1)
  ) {
    sourceLine++;
    sourceLineStart = end + 1;
  }
  return { line: sourceLine, column: offset - sourceLineStart + 1 };
}
