import {checkRestore} from "../../../budget.js";
import type {Token} from "./index.js";
import {dropSyntheticAfter, input, isIncompleteError, noteIncompleteRestore} from "../traverser/base.js";
import {ContextualKeyword} from "./keywords.js";
import { TokenType as tt } from "./types.js";
import type { TokenType } from "./types.js";

export class Scope {
  startTokenIndex: number;
  endTokenIndex: number;
  isFunctionScope: boolean;

  constructor(startTokenIndex: number, endTokenIndex: number, isFunctionScope: boolean) {
    this.startTokenIndex = startTokenIndex;
    this.endTokenIndex = endTokenIndex;
    this.isFunctionScope = isFunctionScope;
  }
}

export class StateSnapshot {
  constructor(
    readonly potentialArrowAt: number,
    readonly noAnonFunctionType: boolean,
    readonly inDisallowConditionalTypesContext: boolean,
    readonly tokensLength: number,
    readonly scopesLength: number,
    readonly pos: number,
    readonly type: TokenType,
    readonly contextualKeyword: ContextualKeyword,
    readonly start: number,
    readonly end: number,
    readonly isType: boolean,
    readonly scopeDepth: number,
    readonly error: Error | null,
    readonly inputLength: number,
  ) {}
}

export default class State {
  // Used to signify the start of a potential arrow function
  potentialArrowAt: number = -1;

  // Used by Flow to handle an edge case involving function type parsing.
  noAnonFunctionType: boolean = false;

  // Used by TypeScript to handle ambiguities when parsing conditional types.
  inDisallowConditionalTypesContext: boolean = false;

  // Token store.
  tokens: Array<Token> = [];

  // Array of all observed scopes, ordered by their ending position.
  scopes: Array<Scope> = [];

  // The current position of the tokenizer in the input.
  pos: number = 0;

  // Information about the current token.
  type: TokenType = tt.eof;
  contextualKeyword: ContextualKeyword = ContextualKeyword.NONE;
  start: number = 0;
  end: number = 0;

  isType: boolean = false;
  scopeDepth: number = 0;

  /**
   * If the parser is in an error state, then the token is always tt.eof and all functions can
   * keep executing but should be written so they don't get into an infinite loop in this situation.
   *
   * This approach, combined with the ability to snapshot and restore state, allows us to implement
   * backtracking without exceptions and without needing to explicitly propagate error states
   * everywhere.
   */
  error: Error | null = null;

  snapshot(): StateSnapshot {
    return new StateSnapshot(
      this.potentialArrowAt,
      this.noAnonFunctionType,
      this.inDisallowConditionalTypesContext,
      this.tokens.length,
      this.scopes.length,
      this.pos,
      this.type,
      this.contextualKeyword,
      this.start,
      this.end,
      this.isType,
      this.scopeDepth,
      this.error,
      input.length,
    );
  }

  restoreFromSnapshot(snapshot: StateSnapshot): void {
    checkRestore();
    if (isIncompleteError()) {
      noteIncompleteRestore(snapshot.start);
    }
    this.potentialArrowAt = snapshot.potentialArrowAt;
    this.noAnonFunctionType = snapshot.noAnonFunctionType;
    this.inDisallowConditionalTypesContext = snapshot.inDisallowConditionalTypesContext;
    this.tokens.length = snapshot.tokensLength;
    this.scopes.length = snapshot.scopesLength;
    this.pos = snapshot.pos;
    this.type = snapshot.type;
    this.contextualKeyword = snapshot.contextualKeyword;
    this.start = snapshot.start;
    this.end = snapshot.end;
    this.isType = snapshot.isType;
    this.scopeDepth = snapshot.scopeDepth;
    this.error = snapshot.error;
    // Tolerant mode: what the abandoned attempt wrote after the input goes with it.
    dropSyntheticAfter(snapshot.inputLength);
  }
}
