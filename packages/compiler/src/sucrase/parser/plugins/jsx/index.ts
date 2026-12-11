import {checkChars, checkToken} from "../../../../budget.js";
import {
  eat,
  finishToken,
  getTokenFromCode,
  IdentifierRole,
  JSXRole,
  match,
  next,
  skipSpace,
  synthesize,
  Token,
} from "../../tokenizer/index.js";
import { TokenType as tt } from "../../tokenizer/types.js";
import type { TokenType } from "../../tokenizer/types.js";
import {ContextualKeyword} from "../../tokenizer/keywords.js";
import {
  appendSynthetic,
  atLeastContextId,
  dropFrom,
  elementMemo,
  input,
  isIncompleteError,
  isTypeScriptEnabled,
  nextContextId,
  realLength,
  state,
  tolerant,
} from "../../traverser/base.js";
import {parseExpression, parseMaybeAssign} from "../../traverser/expression.js";
import {expect, unexpected} from "../../traverser/util.js";
import {charCodes} from "../../util/charcodes.js";
import {IS_IDENTIFIER_CHAR, IS_IDENTIFIER_START} from "../../util/identifier.js";
import {tsTryParseJSXTypeArgument} from "../typescript.js";

/**
 * Read token with JSX contents.
 *
 * In addition to detecting jsxTagStart and also regular tokens that might be
 * part of an expression, this code detects the start and end of text ranges
 * within JSX children. In order to properly count the number of children, we
 * distinguish jsxText from jsxEmptyText, which is a text range that simplifies
 * to the empty string after JSX whitespace trimming.
 *
 * It turns out that a JSX text range will simplify to the empty string if and
 * only if both of these conditions hold:
 * - The range consists entirely of whitespace characters (only counting space,
 *   tab, \r, and \n).
 * - The range has at least one newline.
 * This can be proven by analyzing any implementation of whitespace trimming,
 * e.g. formatJSXTextLiteral in Sucrase or cleanJSXElementLiteralChild in Babel.
 */
function jsxReadToken(): void {
  let sawNewline = false;
  let sawNonWhitespace = false;
  const scanStart = state.pos;
  while (true) {
    if (state.pos >= input.length) {
      if (state.pos > scanStart) checkChars(state.pos - scanStart);
      if (tolerant && state.pos === state.start && appendSynthetic("</>")) {
        // Tolerant mode: the element is still open where the input ends, so it is closed
        // there. (sucrase does not compare the names of a tag pair.)
        continue;
      }
      if (tolerant && state.pos > state.start) {
        // Text that runs to the end of the input is a child as far as it goes.
        finishToken(sawNewline && !sawNonWhitespace ? tt.jsxEmptyText : tt.jsxText);
        return;
      }
      unexpected("Unterminated JSX contents");
      return;
    }

    const ch = input.charCodeAt(state.pos);
    if (ch === charCodes.lessThan || ch === charCodes.leftCurlyBrace) {
      if (state.pos > scanStart) checkChars(state.pos - scanStart);
      if (state.pos === state.start) {
        if (ch === charCodes.lessThan) {
          state.pos++;
          finishToken(tt.jsxTagStart);
          return;
        }
        getTokenFromCode(ch);
        return;
      }
      if (sawNewline && !sawNonWhitespace) {
        finishToken(tt.jsxEmptyText);
      } else {
        finishToken(tt.jsxText);
      }
      return;
    }

    // This is part of JSX text.
    if (ch === charCodes.lineFeed) {
      sawNewline = true;
    } else if (ch !== charCodes.space && ch !== charCodes.carriageReturn && ch !== charCodes.tab) {
      sawNonWhitespace = true;
    }
    state.pos++;
  }
}

function jsxReadString(quote: number): void {
  const scanStart = state.pos;
  state.pos++;
  for (;;) {
    if (state.pos >= input.length) {
      checkChars(state.pos - scanStart);
      // (Tolerant mode: an error at the end of the input; the tag is dropped.)
      unexpected("Unterminated string constant", tolerant ? input.length : state.start);
      return;
    }

    const ch = input.charCodeAt(state.pos);
    if (ch === quote) {
      state.pos++;
      break;
    }
    state.pos++;
  }
  checkChars(state.pos - scanStart);
  finishToken(tt.string);
}

// Read a JSX identifier (valid tag or attribute name).
//
// Optimized version since JSX identifiers can't contain
// escape characters and so can be read as single slice.
// Also assumes that first character was already checked
// by isIdentifierStart in readToken.

function jsxReadWord(): void {
  let ch: number;
  do {
    if (state.pos > input.length) {
      unexpected("Unexpectedly reached the end of input.");
      return;
    }
    ch = input.charCodeAt(++state.pos);
  } while (IS_IDENTIFIER_CHAR[ch] || ch === charCodes.dash);
  finishToken(tt.jsxName);
}

// Parse next token as JSX identifier
function jsxParseIdentifier(): void {
  nextJSXTagToken();
}

// Parse namespaced identifier.
function jsxParseNamespacedName(identifierRole: IdentifierRole): void {
  jsxParseIdentifier();
  if (!eat(tt.colon)) {
    // Plain identifier, so this is an access.
    state.tokens[state.tokens.length - 1].identifierRole = identifierRole;
    return;
  }
  // Process the second half of the namespaced name.
  jsxParseIdentifier();
}

// Parses element name in any form - namespaced, member
// or single identifier. Returns canonical name slice for matching-tag validation.
function jsxParseElementName(): string {
  const firstTokenIndex = state.tokens.length;
  const nameStart = state.start;
  jsxParseNamespacedName(IdentifierRole.Access);
  let hadDot = false;
  while (match(tt.dot)) {
    hadDot = true;
    nextJSXTagToken();
    jsxParseIdentifier();
  }
  const lastToken = state.tokens[state.tokens.length - 1];
  const nameEnd = lastToken ? lastToken.end : nameStart;
  // For tags like <div> with a lowercase letter and no dots, the name is
  // actually *not* an identifier access, since it's referring to a built-in
  // tag name. Remove the identifier role in this case so that it's not
  // accidentally transformed by the imports transform when preserving JSX.
  if (!hadDot) {
    const firstToken = state.tokens[firstTokenIndex];
    const firstChar = input.charCodeAt(firstToken.start);
    if (firstChar >= charCodes.lowercaseA && firstChar <= charCodes.lowercaseZ) {
      firstToken.identifierRole = null;
    }
  }
  return input.slice(nameStart, nameEnd);
}

// Parses any type of JSX attribute value.
function jsxParseAttributeValue(): void {
  switch (state.type) {
    case tt.braceL:
      next();
      parseExpression();
      jsxCloseTagExpression();
      if (!match(tt.braceR)) {
        unexpected('Unexpected token, expected "}"');
        return;
      }
      nextJSXTagToken();
      return;

    case tt.jsxTagStart:
      if (jsxParseElement()) {
        // Tolerant mode: an element that is dropped takes the tag it is a value in with it.
        unexpected();
        return;
      }
      nextJSXTagToken();
      return;

    case tt.string:
      nextJSXTagToken();
      return;

    default:
      unexpected("JSX value should be either an expression or a quoted JSX text");
  }
}

/** Tolerant mode: the input ended inside a `{...}` of an opening tag; the tag is dropped anyway. */
function jsxCloseTagExpression(): void {
  if (tolerant && state.type === tt.eof && state.error === null) synthesize("}");
}

// Parse JSX spread child, after already processing the {
// Does not parse the closing }
function jsxParseSpreadChild(): void {
  expect(tt.ellipsis);
  parseExpression();
}

// Parses JSX opening tag starting after "<".
// Returns { isSelfClosing, name }.
// Does not parse the last token.
function jsxParseOpeningElement(initialTokenIndex: number): {isSelfClosing: boolean; name: string} {
  if (match(tt.jsxTagEnd)) {
    // This is an open-fragment.
    return {isSelfClosing: false, name: ""};
  }
  const name = jsxParseElementName();
  if (isTypeScriptEnabled) {
    tsTryParseJSXTypeArgument();
  }
  let hasSeenPropSpread = false;
  while (!match(tt.slash) && !match(tt.jsxTagEnd) && !state.error) {
    if (eat(tt.braceL)) {
      hasSeenPropSpread = true;
      expect(tt.ellipsis);
      parseMaybeAssign();
      // }
      jsxCloseTagExpression();
      if (!match(tt.braceR)) {
        unexpected('Unexpected token, expected "}"');
        return {isSelfClosing: false, name};
      }
      nextJSXTagToken();
      continue;
    }
    if (
      hasSeenPropSpread &&
      state.end - state.start === 3 &&
      input.charCodeAt(state.start) === charCodes.lowercaseK &&
      input.charCodeAt(state.start + 1) === charCodes.lowercaseE &&
      input.charCodeAt(state.start + 2) === charCodes.lowercaseY
    ) {
      state.tokens[initialTokenIndex].jsxRole = JSXRole.KeyAfterPropSpread;
    }
    jsxParseNamespacedName(IdentifierRole.ObjectKey);
    if (match(tt.eq)) {
      nextJSXTagToken();
      jsxParseAttributeValue();
    }
  }
  const isSelfClosing = match(tt.slash);
  if (isSelfClosing) {
    // /
    nextJSXTagToken();
  }
  return {isSelfClosing, name};
}

// Parses JSX closing tag starting after "</".
// Returns canonical name slice ("" for fragment `</>`).
// Does not parse the last token.
function jsxParseClosingElement(): string {
  if (match(tt.jsxTagEnd)) {
    // Fragment syntax, so we immediately have a tag end.
    return "";
  }
  return jsxParseElementName();
}

// Parses entire JSX element, including its opening tag
// (starting after "<"), attributes, contents and closing tag.
// Does not parse the last token.
// Returns true when the element has to be dropped (tolerant mode: its opening tag is not
// complete); the caller then cuts the input back to the element's `<`.
function jsxParseElementAt(): boolean {
  const initialTokenIndex = state.tokens.length - 1;
  state.tokens[initialTokenIndex].jsxRole = JSXRole.NoChildren;
  let numExplicitChildren = 0;
  const {isSelfClosing, name: openName} = jsxParseOpeningElement(initialTokenIndex);
  if (tolerant && (state.error !== null ? isIncompleteError() : state.start >= realLength)) {
    // The `>` of the opening tag is not in the input (the parser wrote it, or failed
    // before it). An element appears once all its props are there, never earlier.
    return true;
  }
  if (!isSelfClosing) {
    nextJSXExprToken();
    while (true) {
      switch (state.type) {
        case tt.jsxTagStart: {
          const tokensLength = state.tokens.length;
          const scopesLength = state.scopes.length;
          const start = state.start;
          const scopeDepth = state.scopeDepth;
          const isType = state.isType;
          if (reuseElement()) {
            numExplicitChildren++;
            nextJSXExprToken();
            break;
          }
          nextJSXTagToken();
          if (match(tt.slash)) {
            const closeStart = start;
            nextJSXTagToken();
            const closeName = jsxParseClosingElement();
            if (!match(tt.jsxTagEnd)) {
              unexpected('Unexpected token, expected ">"');
              return false;
            }
            // In strict mode (and for complete real closing tags in tolerant mode), enforce matching JSX tags.
            // In tolerant mode, a half-typed closing tag like `</Te` gets synthetic `>` (`state.start >= realLength`).
            const isSyntheticClose = tolerant && state.start >= realLength;
            if (!isSyntheticClose && closeName !== openName) {
              unexpected(`Expected corresponding JSX closing tag for <${openName || ""}>`, closeStart);
              return false;
            }
            // Key after prop spread takes precedence over number of children,
            // since it means we switch to createElement, which doesn't care
            // about number of children.
            if ((state.tokens[initialTokenIndex].jsxRole as JSXRole) !== JSXRole.KeyAfterPropSpread) {
              if (numExplicitChildren === 1) {
                state.tokens[initialTokenIndex].jsxRole = JSXRole.OneChild;
              } else if (numExplicitChildren > 1) {
                state.tokens[initialTokenIndex].jsxRole = JSXRole.StaticChildren;
              }
            }
            return false;
          }
          numExplicitChildren++;
          if (jsxParseElementAt()) {
            // Dropped: the children end where this child started.
            numExplicitChildren--;
            dropFrom(tokensLength, scopesLength, start, scopeDepth, isType);
            jsxReadToken();
            break;
          }
          rememberElement(start, tokensLength, scopesLength, scopeDepth);
          nextJSXExprToken();
          break;
        }

        case tt.jsxText:
          numExplicitChildren++;
          nextJSXExprToken();
          break;

        case tt.jsxEmptyText:
          nextJSXExprToken();
          break;

        case tt.braceL: {
          const tokensLength = state.tokens.length;
          const scopesLength = state.scopes.length;
          const start = state.start;
          const scopeDepth = state.scopeDepth;
          const isType = state.isType;
          next();
          if (match(tt.ellipsis)) {
            jsxParseSpreadChild();
            if (jsxDropOpenChildExpression(tokensLength, scopesLength, start, scopeDepth, isType, false)) {
              break;
            }
            if (!match(tt.braceR)) {
              unexpected('Unexpected token, expected "}"');
              return false;
            }
            nextJSXExprToken();
            // Spread children are a mechanism to explicitly mark children as
            // static, so count it as 2 children to satisfy the "more than one
            // child" condition.
            numExplicitChildren += 2;
          } else {
            // If we see {}, this is an empty pseudo-expression that doesn't
            // count as a child.
            let counted = false;
            if (!match(tt.braceR) && !(tolerant && (state.type as TokenType) === tt.eof)) {
              numExplicitChildren++;
              counted = true;
              parseExpression();
            }
            if (jsxDropOpenChildExpression(tokensLength, scopesLength, start, scopeDepth, isType, true)) {
              if (counted) numExplicitChildren--;
              break;
            }
            if (!match(tt.braceR)) {
              unexpected('Unexpected token, expected "}"');
              return false;
            }
            nextJSXExprToken();
          }

          break;
        }

        // istanbul ignore next - should never happen
        default:
          unexpected();
          return false;
      }
    }
  }
  return false;
}

/**
 * Tolerant mode, after the expression of a `{...}` child: when the input ended inside it,
 * either write its `}` or drop the whole child and end the children where it started.
 * It is dropped when it could not be completed, when it is empty, and when it is so far
 * only a name (`{tot`, `{options`): the name is still being typed or about to be called,
 * and drawing its value meanwhile would flash text that the next chunk takes away.
 * Returns true when it was dropped (the current token is then read again).
 */
function jsxDropOpenChildExpression(
  tokensLength: number,
  scopesLength: number,
  start: number,
  scopeDepth: number,
  isType: boolean,
  dropNames: boolean,
): boolean {
  if (!tolerant) return false;
  if (state.error !== null) {
    if (!isIncompleteError()) return false;
  } else if (state.type !== tt.eof) {
    return false;
  } else {
    let onlyNames = dropNames;
    for (let i = tokensLength + 1; onlyNames && i < state.tokens.length; i++) {
      const type = state.tokens[i].type;
      onlyNames = type === tt.name || type === tt.dot || type === tt.questionDot || type === tt._this;
    }
    if (!onlyNames) {
      // More than a name: the expression is drawn as far as it goes.
      return !synthesize("}") && dropChild(tokensLength, scopesLength, start, scopeDepth, isType);
    }
  }
  return dropChild(tokensLength, scopesLength, start, scopeDepth, isType);
}

function dropChild(tokensLength: number, scopesLength: number, start: number, scopeDepth: number, isType: boolean): boolean {
  dropFrom(tokensLength, scopesLength, start, scopeDepth, isType);
  jsxReadToken();
  return true;
}

// Parses entire JSX element from current position.
// Does not parse the last token.
// Returns true when the element has to be dropped (see jsxParseElementAt).
export function jsxParseElement(): boolean {
  if (reuseElement()) return false;
  const start = state.start;
  const tokensLength = state.tokens.length;
  const scopesLength = state.scopes.length;
  const scopeDepth = state.scopeDepth;
  nextJSXTagToken();
  if (jsxParseElementAt()) return true;
  rememberElement(start, tokensLength, scopesLength, scopeDepth);
  return false;
}

// Not in sucrase: a closed element is parsed once per session (traverser/base, ElementMemo).
const MIN_REUSED_TOKENS = 12;
// P0-9 Bypass C: cap total cached token slots across an ElementMemo map to prevent O(D * T) heap OOM
// on deeply nested JSX wrappers (`<a>`.repeat(600) + `<x/>`.repeat(20_000)).
const MAX_ELEMENT_MEMO_SLOTS = 120_000;
const elementMemoSlots = new WeakMap<Map<number, unknown>, number>();

/**
 * The current token is the `<` of an element. If the session has parsed this element
 * before, in the same place, take its tokens and stand on the `>` that ends it, as
 * jsxParseElementAt would leave the parser.
 */
function reuseElement(): boolean {
  if (elementMemo === null || state.isType || state.error !== null) return false;
  const memo = elementMemo.get(state.start);
  if (memo === undefined || memo.tokenIndex !== state.tokens.length || memo.scopeDepth !== state.scopeDepth || memo.end > realLength) return false;
  for (const token of memo.tokens) state.tokens.push(token);
  for (const scope of memo.scopes) state.scopes.push(scope);
  atLeastContextId(memo.contextId);
  state.type = tt.jsxTagEnd;
  state.contextualKeyword = ContextualKeyword.NONE;
  state.start = memo.end - 1;
  state.end = memo.end;
  state.pos = memo.end;
  return true;
}

/** The element that started at `start` has just been parsed; the current token is its last `>`. */
function rememberElement(start: number, tokenIndex: number, scopesLength: number, scopeDepth: number): void {
  if (elementMemo === null || state.error !== null || state.isType || state.type !== tt.jsxTagEnd || state.end > realLength) return;
  const tokLen = state.tokens.length - tokenIndex;
  if (tokLen < MIN_REUSED_TOKENS) return;
  const existing = elementMemo.get(start);
  const currentSlots = elementMemo.size === 0 ? 0 : (elementMemoSlots.get(elementMemo) ?? 0);
  const delta = tokLen - (existing ? existing.tokens.length : 0);
  if (currentSlots + delta > MAX_ELEMENT_MEMO_SLOTS) return;
  elementMemo.set(start, {
    tokenIndex,
    scopeDepth,
    tokens: state.tokens.slice(tokenIndex),
    scopes: state.scopes.slice(scopesLength),
    end: state.end,
    contextId: nextContextId,
  });
  elementMemoSlots.set(elementMemo, Math.max(0, currentSlots + delta));
}

// ==================================
// Overrides
// ==================================

export function nextJSXTagToken(): void {
  checkToken();
  state.tokens.push(new Token());
  skipSpace();
  state.start = state.pos;
  if (tolerant && state.pos >= input.length && state.error === null) {
    // Tolerant mode: the input ends inside a tag. A closing tag gets its `>`; an opening
    // tag is closed the same way and then dropped by jsxParseElementAt, which sees that
    // its `>` is not part of the input.
    if (!appendSynthetic(">")) {
      unexpected("Unexpectedly reached the end of input.");
      return;
    }
    state.pos = state.start = input.length - 1;
  }
  const code = input.charCodeAt(state.pos);

  if (IS_IDENTIFIER_START[code]) {
    jsxReadWord();
  } else if (code === charCodes.quotationMark || code === charCodes.apostrophe) {
    jsxReadString(code);
  } else {
    // The following tokens are just one character each.
    ++state.pos;
    switch (code) {
      case charCodes.greaterThan:
        finishToken(tt.jsxTagEnd);
        break;
      case charCodes.lessThan:
        finishToken(tt.jsxTagStart);
        break;
      case charCodes.slash:
        finishToken(tt.slash);
        break;
      case charCodes.equalsTo:
        finishToken(tt.eq);
        break;
      case charCodes.leftCurlyBrace:
        finishToken(tt.braceL);
        break;
      case charCodes.dot:
        finishToken(tt.dot);
        break;
      case charCodes.colon:
        finishToken(tt.colon);
        break;
      default:
        unexpected();
    }
  }
}

function nextJSXExprToken(): void {
  checkToken();
  state.tokens.push(new Token());
  state.start = state.pos;
  jsxReadToken();
}
