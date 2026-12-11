/**
 * Not part of sucrase: the entry of the tolerant, resumable parse (see base.ts for what
 * tolerant mode does where the input ends).
 *
 * A stream only appends, and a top-level statement that is followed by a finished token
 * can never be parsed differently again. So a session keeps the parser state up to the
 * start of the last such statement ("frozen"), and the next parse starts there: its cost
 * follows the length of the unfinished tail, not of the whole program.
 */
import type {Token} from "./tokenizer/index.js";
import {nextToken, skipLineComment} from "./tokenizer/index.js";
import type State from "./tokenizer/state.js";
import {TokenType as tt} from "./tokenizer/types.js";
import type {Scope} from "./tokenizer/state.js";
import type {ElementMemo} from "./traverser/base.js";
import {augmentError, initParser, initTolerantParser, input, realLength, setElementMemo, state} from "./traverser/base.js";
import {parseStatement} from "./traverser/statement.js";
import {charCodes} from "./util/charcodes.js";

export interface TolerantSession {
  /** Parser state; its token list is cut back to `frozenTokens` at the start of every parse. */
  state: State | null;
  /** The real text of the frozen statements (a prefix of every later input). */
  frozenText: string;
  frozenTokens: number;
  frozenScopes: number;
  /** Closed JSX elements of the statements that are parsed again (null: read them every time). */
  elements: Map<number, ElementMemo> | null;
}

export interface TolerantParse {
  /** The real text plus what the parser wrote after it; token positions refer to this. */
  input: string;
  tokens: Token[];
  /** First token of each top-level statement parsed by this call (not the frozen ones). */
  statementStarts: number[];
  /** How many of those statements are frozen from now on. */
  frozen: number;
  /** Characters of the real text this call read (the tail after the frozen statements). */
  parsedChars: number;
  /** End of the real text in `input` (what was dropped at the end is not in it). */
  realLength: number;
  /** Every scope of the tokens, ordered by where it ends. */
  scopes: Scope[];
}

export function newTolerantSession(reuseElements: boolean = false): TolerantSession {
  return {state: null, frozenText: "", frozenTokens: 0, frozenScopes: 0, elements: reuseElements ? new Map() : null};
}

/** Whether `source` continues what this session has frozen (so the parse can start there). */
export function continuesSession(session: TolerantSession, source: string): boolean {
  return session.state !== null && source.startsWith(session.frozenText);
}

/**
 * Parse `source` (JSX + TypeScript syntax), completing it where it stops. Throws a
 * SyntaxError only for an error that is not at the end of the input. With `freeze`, the
 * session moves forward to the last statement boundary that cannot change any more.
 */
export function parseTolerant(source: string, session: TolerantSession, freeze: boolean = true): TolerantParse {
  const resume = continuesSession(session, source);
  if (!resume) {
    session.state = null;
    session.frozenText = "";
    session.frozenTokens = 0;
    session.frozenScopes = 0;
    session.elements?.clear();
  }
  initTolerantParser(source, session.state, true, true);
  setElementMemo(freeze ? session.elements : null);
  try {
    session.state = state;
    const from = session.frozenText.length;
    state.tokens.length = session.frozenTokens;
    state.scopes.length = session.frozenScopes;
    state.error = null;
    state.scopeDepth = 0;
    state.isType = false;
    state.potentialArrowAt = -1;
    state.noAnonFunctionType = false;
    state.inDisallowConditionalTypesContext = false;
    state.pos = from;
    if (from === 0 && source.charCodeAt(0) === charCodes.numberSign && source.charCodeAt(1) === charCodes.exclamationMark) {
      skipLineComment(2);
    }
    nextToken();

    const statementStarts: number[] = [];
    let frozen = 0;
    let frozenTokens = session.frozenTokens;
    let frozenScopes = session.frozenScopes;
    let frozenPos = from;
    while (state.type !== tt.eof && state.error === null) {
      // The statements before this one are final once its first token is: a token that
      // does not touch the end of the text cannot grow into another one.
      if (state.end < source.length) {
        frozen = statementStarts.length;
        frozenTokens = state.tokens.length;
        frozenScopes = state.scopes.length;
        frozenPos = state.start;
      }
      statementStarts.push(state.tokens.length);
      parseStatement(true);
    }
    if (state.error !== null) {
      throw augmentError(state.error);
    }
    if (freeze && frozen > 0) {
      session.frozenText = source.slice(0, frozenPos);
      session.frozenTokens = frozenTokens;
      session.frozenScopes = frozenScopes;
      // What is frozen is not parsed again.
      if (session.elements) for (const start of session.elements.keys()) if (start < frozenPos) session.elements.delete(start);
    } else {
      frozen = 0;
    }
    return {input, tokens: state.tokens, statementStarts, frozen, parsedChars: source.length - from, realLength, scopes: state.scopes};
  } finally {
    setElementMemo(null);
  }
}

/**
 * The ordinary (strict) parse of a complete program, with the first token of each
 * top-level statement. Throws the first syntax error.
 */
export function parseStrict(source: string): {tokens: Token[]; statementStarts: number[]} {
  initParser(source, true, true, false);
  if (source.charCodeAt(0) === charCodes.numberSign && source.charCodeAt(1) === charCodes.exclamationMark) {
    skipLineComment(2);
  }
  nextToken();
  const statementStarts: number[] = [];
  while (state.type !== tt.eof && state.error === null) {
    statementStarts.push(state.tokens.length);
    parseStatement(true);
  }
  if (state.error !== null) {
    throw augmentError(state.error);
  }
  return {tokens: state.tokens, statementStarts};
}
