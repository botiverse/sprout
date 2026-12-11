import type {Token} from "../tokenizer/index.js";
import State from "../tokenizer/state.js";
import type {Scope} from "../tokenizer/state.js";
import {charCodes} from "../util/charcodes.js";

export let isJSXEnabled: boolean;
export let isTypeScriptEnabled: boolean;
export const isFlowEnabled = false;
export let state: State;
export let input: string;
export let nextContextId: number;

export function getNextContextId(): number {
  return nextContextId++;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function augmentError(error: any): any {
  if ("pos" in error) {
    const loc = locationForIndex(error.pos);
    error.message += ` (${loc.line}:${loc.column})`;
    error.loc = loc;
  }
  return error;
}

export class Loc {
  line: number;
  column: number;
  constructor(line: number, column: number) {
    this.line = line;
    this.column = column;
  }
}

export function locationForIndex(pos: number): Loc {
  let line = 1;
  let column = 1;
  for (let i = 0; i < pos; i++) {
    if (input.charCodeAt(i) === charCodes.lineFeed) {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return new Loc(line, column);
}

export function initParser(
  inputCode: string,
  isJSXEnabledArg: boolean,
  isTypeScriptEnabledArg: boolean,
  _isFlowEnabledArg: boolean = false,
): void {
  input = inputCode;
  state = new State();
  nextContextId = 1;
  tolerant = false;
  elementMemo = null;
  incompleteRestorePos = -1;
  realLength = inputCode.length;
  isJSXEnabled = isJSXEnabledArg;
  isTypeScriptEnabled = isTypeScriptEnabledArg;
}

// ---------------------------------------------------------------------------
// Tolerant mode (not in sucrase): parsing an input that stops early.
//
// The input is a prefix of a program that is still arriving. Where it ends, the parser
// writes what it was about to ask for (a closing bracket, `null` for a missing operand,
// `</>` for an element that is still open) AFTER the real text and goes on, so a parse
// always ends with a complete token stream over `input`, which is then the real text
// plus that synthetic tail. Whatever cannot be completed sensibly (an opening tag whose
// `>` has not arrived, a declaration without its name) is dropped instead: the input is
// cut back to where that construct starts, and the rest is closed from there.
// ---------------------------------------------------------------------------

/** The parser completes an input that stops early instead of failing at its end. */
export let tolerant = false;
/** Length of the real text in `input`; everything after it was written by the parser. */
export let realLength = 0;
/** How many more synthetic pieces this parse may write (ends a runaway completion). */
let synthBudget = 0;
/**
 * Earliest snapshot start where a speculative parse branch reached EOF cleanly before
 * being abandoned (e.g. a typed arrow return annotation `: T` awaiting `=>`). A fallback
 * error at or after this position still represents an incomplete prefix, not a real syntax error.
 */
let incompleteRestorePos = -1;

const SYNTH_BUDGET = 4096;

/** Start (or continue, with a state kept from an earlier parse) a tolerant parse of `inputCode`. */
export function initTolerantParser(inputCode: string, existingState: State | null, isJSX: boolean, isTypeScript: boolean): void {
  input = inputCode;
  state = existingState ?? new State();
  if (!existingState) nextContextId = 1;
  isJSXEnabled = isJSX;
  isTypeScriptEnabled = isTypeScript;
  tolerant = true;
  realLength = inputCode.length;
  synthBudget = SYNTH_BUDGET;
  incompleteRestorePos = -1;
}

export function noteIncompleteRestore(pos: number): void {
  if (!tolerant) return;
  if (incompleteRestorePos === -1 || pos < incompleteRestorePos) {
    incompleteRestorePos = pos;
  }
}

export function getIncompleteRestorePos(): number {
  return incompleteRestorePos;
}

export function setIncompleteRestorePos(pos: number): void {
  incompleteRestorePos = pos;
}

/**
 * A JSX element whose closing tag has been read, as it was parsed: a stream only
 * appends, so the next parse of the statement around it finds the same text at the same
 * place and takes these tokens instead of reading it again (plugins/jsx, reuseElement).
 */
export interface ElementMemo {
  /** Where its `<` was in the token list, and the scope depth there. */
  tokenIndex: number;
  scopeDepth: number;
  /** From its `<` to the token before the `>` that ends it. */
  tokens: Token[];
  scopes: Scope[];
  /** End of that `>` in the input. */
  end: number;
  contextId: number;
}
/** The closed elements of the session being parsed, by the position of their `<`. */
export let elementMemo: Map<number, ElementMemo> | null = null;

export function setElementMemo(memo: Map<number, ElementMemo> | null): void {
  elementMemo = memo;
}

export function atLeastContextId(id: number): void {
  if (id > nextContextId) nextContextId = id;
}

/** Cut the input back to `length` (a construct that starts there is dropped). */
export function truncateInput(length: number): void {
  if (length < input.length) input = input.slice(0, length);
  if (length < realLength) realLength = length;
}

/** Write `text` after the input. False when the budget for this parse is used up. */
export function appendSynthetic(text: string): boolean {
  if (synthBudget-- <= 0) return false;
  input += text;
  return true;
}

/** Whether the error the parser is in comes from the input stopping early. */
export function isIncompleteError(): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!tolerant || state.error === null) return false;
  const pos: number = (state.error as any).pos;
  if (pos >= realLength) return true;
  if (incompleteRestorePos !== -1 && pos >= incompleteRestorePos) return true;
  // An operator that is still being typed (`..` of `...`) fails just before the end.
  if (pos < realLength - 3) return false;
  for (let i = pos; i < realLength; i++) {
    const code = input.charCodeAt(i);
    if (code === 32 || code === 10 || code === 9 || code === 13) return false;
  }
  return true;
}

/**
 * Drop a construct that started at `start` when the token and scope lists had these
 * lengths: forget its tokens, cut the input there and leave the error state. The caller
 * reads the next token itself (it knows which tokenizer mode it is in).
 */
export function dropFrom(tokensLength: number, scopesLength: number, start: number, scopeDepth: number, isType: boolean): void {
  state.tokens.length = tokensLength;
  state.scopes.length = scopesLength;
  truncateInput(start);
  state.error = null;
  incompleteRestorePos = -1;
  state.scopeDepth = scopeDepth;
  state.isType = isType;
  state.potentialArrowAt = -1;
  state.pos = start;
  state.start = start;
  state.end = start;
}

/** A snapshot is restored: text written after the input since then is taken back. */
export function dropSyntheticAfter(length: number): void {
  if (input.length > length && length >= realLength) input = input.slice(0, length);
}
