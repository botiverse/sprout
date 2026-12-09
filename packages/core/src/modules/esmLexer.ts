const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "do",
  "else",
  "yield",
  "await",
  "of",
]);

function isIdentStartCh(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 0x80;
}

function isIdentPartCh(c: number): boolean {
  return isIdentStartCh(c) || (c >= 48 && c <= 57);
}

export interface EsmToken {
  readonly kind: "ident" | "string" | "punct" | "other";
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly newlineBefore: boolean;
}

export function unquoteJsString(raw: string): string {
  if (raw.length < 2) return raw;
  const inner = raw.slice(1, -1);
  if (!inner.includes("\\")) return inner;
  return inner.replace(/\\(['"\\])/g, "$1");
}

export function scanNextToken(
  src: string,
  pos: number,
  allowRegex: boolean,
): { token: EsmToken | null; nextPos: number; newlineSkipped: boolean } {
  const len = src.length;
  let i = pos;
  let newlineSkipped = false;

  // Skip whitespace & comments
  while (i < len) {
    const c = src.charCodeAt(i);
    if (c === 32 || c === 9 || c === 12 || c === 11) {
      i++;
      continue;
    }
    if (c === 10 || c === 13) {
      newlineSkipped = true;
      i++;
      continue;
    }
    if (c === 47 && i + 1 < len) {
      const n = src.charCodeAt(i + 1);
      if (n === 47) {
        i += 2;
        while (i < len && src.charCodeAt(i) !== 10 && src.charCodeAt(i) !== 13) i++;
        continue;
      }
      if (n === 42) {
        i += 2;
        while (i + 1 < len && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) {
          if (src.charCodeAt(i) === 10 || src.charCodeAt(i) === 13) newlineSkipped = true;
          i++;
        }
        i = Math.min(len, i + 2);
        continue;
      }
    }
    break;
  }

  if (i >= len) return { token: null, nextPos: len, newlineSkipped };

  const start = i;
  const c = src.charCodeAt(i);

  // String literal
  if (c === 34 || c === 39) {
    const quote = c;
    i++;
    while (i < len) {
      const ch = src.charCodeAt(i);
      if (ch === 92) {
        i += 2;
        continue;
      }
      if (ch === quote) {
        i++;
        break;
      }
      i++;
    }
    return {
      token: { kind: "string", text: src.slice(start, i), start, end: i, newlineBefore: newlineSkipped },
      nextPos: i,
      newlineSkipped,
    };
  }

  // Template literal (consume full balanced template including nested ${...})
  if (c === 96) {
    i++;
    let exprDepth = 0;
    const exprStack: number[] = [];
    while (i < len) {
      const ch = src.charCodeAt(i);
      if (exprDepth === 0) {
        if (ch === 92) {
          i += 2;
          continue;
        }
        if (ch === 96) {
          i++;
          break;
        }
        if (ch === 36 && i + 1 < len && src.charCodeAt(i + 1) === 123) {
          exprStack.push(0);
          exprDepth = 1;
          i += 2;
          continue;
        }
        i++;
      } else {
        // Inside ${...}: skip nested strings/comments/braces safely
        if (ch === 34 || ch === 39) {
          const q = ch;
          i++;
          while (i < len) {
            if (src.charCodeAt(i) === 92) {
              i += 2;
              continue;
            }
            if (src.charCodeAt(i) === q) {
              i++;
              break;
            }
            i++;
          }
          continue;
        }
        if (ch === 47 && i + 1 < len && src.charCodeAt(i + 1) === 47) {
          i += 2;
          while (i < len && src.charCodeAt(i) !== 10 && src.charCodeAt(i) !== 13) i++;
          continue;
        }
        if (ch === 47 && i + 1 < len && src.charCodeAt(i + 1) === 42) {
          i += 2;
          while (i + 1 < len && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) i++;
          i = Math.min(len, i + 2);
          continue;
        }
        if (ch === 123) {
          exprStack[exprStack.length - 1] = (exprStack[exprStack.length - 1] ?? 0) + 1;
          i++;
          continue;
        }
        if (ch === 125) {
          const cur = exprStack[exprStack.length - 1] ?? 0;
          if (cur === 0) {
            exprStack.pop();
            exprDepth = exprStack.length;
          } else {
            exprStack[exprStack.length - 1] = cur - 1;
          }
          i++;
          continue;
        }
        i++;
      }
    }
    return {
      token: { kind: "other", text: "`", start, end: i, newlineBefore: newlineSkipped },
      nextPos: i,
      newlineSkipped,
    };
  }

  // Regex literal
  if (c === 47 && allowRegex) {
    i++;
    let inClass = false;
    while (i < len) {
      const ch = src.charCodeAt(i);
      if (ch === 92) {
        i += 2;
        continue;
      }
      if (ch === 91) {
        inClass = true;
      } else if (ch === 93) {
        inClass = false;
      } else if (ch === 47 && !inClass) {
        i++;
        while (i < len && isIdentPartCh(src.charCodeAt(i))) i++;
        break;
      } else if (ch === 10 || ch === 13) {
        break;
      }
      i++;
    }
    return {
      token: { kind: "other", text: "/re/", start, end: i, newlineBefore: newlineSkipped },
      nextPos: i,
      newlineSkipped,
    };
  }

  // Identifier / keyword
  if (isIdentStartCh(c)) {
    i++;
    while (i < len && isIdentPartCh(src.charCodeAt(i))) i++;
    return {
      token: { kind: "ident", text: src.slice(start, i), start, end: i, newlineBefore: newlineSkipped },
      nextPos: i,
      newlineSkipped,
    };
  }

  // Number
  if (c >= 48 && c <= 57) {
    i++;
    while (i < len && (isIdentPartCh(src.charCodeAt(i)) || src.charCodeAt(i) === 46)) i++;
    return {
      token: { kind: "other", text: src.slice(start, i), start, end: i, newlineBefore: newlineSkipped },
      nextPos: i,
      newlineSkipped,
    };
  }

  // Multi-char punctuators relevant to scanner (`?.`, `...`, `=>`, `++`, `--`)
  if (c === 63 && src.charCodeAt(i + 1) === 46) {
    return {
      token: { kind: "punct", text: "?.", start, end: i + 2, newlineBefore: newlineSkipped },
      nextPos: i + 2,
      newlineSkipped,
    };
  }
  if (c === 61 && src.charCodeAt(i + 1) === 62) {
    return {
      token: { kind: "punct", text: "=>", start, end: i + 2, newlineBefore: newlineSkipped },
      nextPos: i + 2,
      newlineSkipped,
    };
  }
  if ((c === 43 && src.charCodeAt(i + 1) === 43) || (c === 45 && src.charCodeAt(i + 1) === 45)) {
    return {
      token: { kind: "punct", text: src.slice(start, i + 2), start, end: i + 2, newlineBefore: newlineSkipped },
      nextPos: i + 2,
      newlineSkipped,
    };
  }

  return {
    token: { kind: "punct", text: src.charAt(i), start, end: i + 1, newlineBefore: newlineSkipped },
    nextPos: i + 1,
    newlineSkipped,
  };
}

export function canRegexFollow(prev: EsmToken | null): boolean {
  if (!prev) return true;
  if (prev.kind === "ident") return REGEX_PREV_KEYWORDS.has(prev.text);
  if (prev.kind === "string" || prev.kind === "other") return false;
  return (
    prev.text !== ")" &&
    prev.text !== "]" &&
    prev.text !== "}" &&
    prev.text !== "++" &&
    prev.text !== "--"
  );
}

export function readSpecifierName(tok: EsmToken): string {
  return tok.kind === "string" ? unquoteJsString(tok.text) : tok.text;
}

