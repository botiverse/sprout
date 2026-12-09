import {
  FORBIDDEN_IDENTIFIER_NAMES,
  countCodePoints,
  hasForbiddenUnicode,
  hasLoneSurrogate,
  utf8ByteLength,
  validateSharedSchema,
  validateWakeRules,
} from "@sprout/protocol";
import type {
  SchemaDiagnostic,
  SharedSchema,
  SproutDeclaration,
  WakeRule,
} from "@sprout/protocol";

export interface ExtractDiagnostic extends SchemaDiagnostic {
  readonly line?: number;
  readonly column?: number;
}

export interface ExtractDeclarationResult {
  readonly ok: boolean;
  readonly declaration: SproutDeclaration;
  readonly hasSharedExport: boolean;
  readonly diagnostics: readonly ExtractDiagnostic[];
  /** Byte offsets of each extracted header `export const <name>` statement (used for parser cross-check). */
  readonly declarationOffsets?: Readonly<Record<string, number>>;
}

const DECLARATION_EXPORTS: ReadonlySet<string> = new Set([
  "shared",
  "wake",
  "fallbackTemplate",
  "catalogVersion",
]);

const MAX_SOURCE_BYTES = 512_000;
const MAX_LITERAL_DEPTH = 12;
const MAX_LITERAL_NODES = 2_000;
const MAX_FALLBACK_TEMPLATE_CODE_POINTS = 4_000;
const CATALOG_VERSION_RE = /^[a-zA-Z0-9._/@-]{1,128}$/;

const NUMBER_STICKY_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const IDENT_START_RE = /[A-Za-z_$]/;
const IDENT_CONT_RE = /[A-Za-z0-9_$]/;
const ASI_FORBIDDEN_CONTINUATION = new Set([
  ".",
  "[",
  "(",
  "+",
  "-",
  "*",
  "/",
  "%",
  "?",
  ":",
  "&",
  "|",
  "^",
  "=",
  "<",
  ">",
  ",",
  "`",
]);
const TYPE_PREFIX_KEYWORDS = new Set([
  "extends",
  "keyof",
  "readonly",
  "typeof",
  "infer",
  "unique",
  "asserts",
  "is",
  "new",
  "abstract",
]);

function isHorizontalWhitespace(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 11 ||
    code === 12 ||
    code === 0xa0 ||
    code === 0xfeff ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function isLineBreakCode(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

/** Precomputed line-start table for O(log L) offset -> (line, column) lookup (P1-10). */
class LineIndex {
  private starts: number[] | null = null;
  constructor(private readonly src: string) {}

  private ensure(): number[] {
    if (this.starts !== null) return this.starts;
    const starts = [0];
    const s = this.src;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 10) {
        starts.push(i + 1);
      } else if (c === 13) {
        if (s.charCodeAt(i + 1) === 10) i++;
        starts.push(i + 1);
      }
    }
    this.starts = starts;
    return starts;
  }

  at(index: number): { line: number; column: number } {
    const starts = this.ensure();
    const clamped = Math.max(0, Math.min(index, this.src.length));
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= clamped) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: clamped - starts[lo]! + 1 };
  }
}

function lineColAt(src: string, index: number): { line: number; column: number } {
  let line = 1;
  let col = 1;
  for (let i = 0; i < index && i < src.length; i++) {
    if (src.charCodeAt(i) === 10) {
      line++;
      col = 1;
    } else {
      col++;
    }
  }
  return { line, column: col };
}

function skipTriviaAt(
  src: string,
  pos: number,
): { pos: number; sawNewline: boolean; unterminatedComment: boolean } {
  const len = src.length;
  let i = pos;
  let sawNewline = false;
  while (i < len) {
    const ch = src.charCodeAt(i);
    if (isHorizontalWhitespace(ch)) {
      i++;
    } else if (isLineBreakCode(ch)) {
      sawNewline = true;
      i++;
    } else if (ch === 47 && src.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < len && !isLineBreakCode(src.charCodeAt(i))) i++;
    } else if (ch === 47 && src.charCodeAt(i + 1) === 42) {
      i += 2;
      let closed = false;
      while (i + 1 < len) {
        if (src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47) {
          i += 2;
          closed = true;
          break;
        }
        if (isLineBreakCode(src.charCodeAt(i))) sawNewline = true;
        i++;
      }
      if (!closed) return { pos: len, sawNewline, unterminatedComment: true };
    } else {
      break;
    }
  }
  return { pos: i, sawNewline, unterminatedComment: false };
}

function readIdentAt(
  src: string,
  pos: number,
): { name: string; end: number; hasEscape: boolean } | null {
  if (pos >= src.length) return null;
  if (!IDENT_START_RE.test(src[pos]!) && src[pos] !== "\\") return null;
  let end = pos;
  let hasEscape = false;
  while (end < src.length) {
    const c = src[end]!;
    if (c === "\\" && src[end + 1] === "u") {
      hasEscape = true;
      end += 2;
      if (src[end] === "{") {
        const close = src.indexOf("}", end + 1);
        end = close === -1 ? src.length : close + 1;
      } else {
        end = Math.min(src.length, end + 4);
      }
      continue;
    }
    if (end === pos ? IDENT_START_RE.test(c) : IDENT_CONT_RE.test(c)) {
      end++;
      continue;
    }
    break;
  }
  if (end === pos) return null;
  return { name: src.slice(pos, end), end, hasEscape };
}

function scanQuotedStringEnd(src: string, pos: number): number {
  const q = src[pos]!;
  let i = pos + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === q) return i + 1;
    if (isLineBreakCode(ch.charCodeAt(0))) return -1;
    i++;
  }
  return -1;
}

class LiteralParser {
  readonly src: string;
  pos: number;
  nodeCount = 0;
  readonly keyOffsets = new Map<string, number>();
  readonly valOffsets = new Map<string, number>();

  constructor(src: string, startPos: number) {
    this.src = src;
    this.pos = startPos;
  }

  skipTrivia(): boolean {
    const len = this.src.length;
    let sawNewline = false;
    while (this.pos < len) {
      const ch = this.src.charCodeAt(this.pos);
      if (isHorizontalWhitespace(ch)) {
        this.pos++;
      } else if (isLineBreakCode(ch)) {
        sawNewline = true;
        this.pos++;
      } else if (ch === 47 && this.src.charCodeAt(this.pos + 1) === 47) {
        this.pos += 2;
        while (this.pos < len && !isLineBreakCode(this.src.charCodeAt(this.pos))) this.pos++;
      } else if (ch === 47 && this.src.charCodeAt(this.pos + 1) === 42) {
        const commentStart = this.pos;
        this.pos += 2;
        let closed = false;
        while (this.pos + 1 < len) {
          if (isLineBreakCode(this.src.charCodeAt(this.pos))) sawNewline = true;
          if (this.src.charCodeAt(this.pos) === 42 && this.src.charCodeAt(this.pos + 1) === 47) {
            this.pos += 2;
            closed = true;
            break;
          }
          this.pos++;
        }
        if (!closed) {
          this.fail("SHARED_SCHEMA_SYNTAX", "Unterminated block comment.", commentStart);
        }
      } else {
        break;
      }
    }
    return sawNewline;
  }

  fail(code: string, message: string, at = this.pos): never {
    const { line, column } = lineColAt(this.src, at);
    throw { code, message, line, column };
  }

  parseValue(depth = 0, path = ""): unknown {
    if (depth > MAX_LITERAL_DEPTH) {
      this.fail("SHARED_SCHEMA_DEPTH", `Literal nesting exceeds max depth ${MAX_LITERAL_DEPTH}.`);
    }
    this.nodeCount++;
    if (this.nodeCount > MAX_LITERAL_NODES) {
      this.fail(
        "SHARED_SCHEMA_TOO_COMPLEX",
        `Literal declaration exceeds maximum complexity (${MAX_LITERAL_NODES} nodes).`,
      );
    }

    this.skipTrivia();
    if (this.pos >= this.src.length) {
      this.fail("SHARED_SCHEMA_NON_LITERAL", "Unexpected end of input while parsing literal declaration.");
    }
    if (path) {
      this.valOffsets.set(path, this.pos);
    }
    const ch = this.src[this.pos]!;
    if (ch === "{") return this.parseObject(depth + 1, path);
    if (ch === "[") return this.parseArray(depth + 1, path);
    if (ch === '"' || ch === "'") return this.parseQuotedString(ch);
    if (ch === "`") return this.parseStaticTemplate();
    if (ch === "-" || (ch >= "0" && ch <= "9")) return this.parseNumber();

    if (this.matchKeyword("true")) return true;
    if (this.matchKeyword("false")) return false;
    if (this.matchKeyword("null")) return null;

    this.fail(
      "SHARED_SCHEMA_NON_LITERAL",
      "Declaration must be a pure JSON-style literal (no variables, function calls, or expressions).",
    );
  }

  private matchKeyword(kw: string): boolean {
    if (!this.src.startsWith(kw, this.pos)) return false;
    const after = this.src[this.pos + kw.length];
    if (after && IDENT_CONT_RE.test(after)) return false;
    this.pos += kw.length;
    return true;
  }

  private parseObject(depth: number, path: string): Record<string, unknown> {
    this.pos++; // '{'
    const obj: Record<string, unknown> = {};
    const seen = new Set<string>();
    while (true) {
      this.skipTrivia();
      if (this.pos >= this.src.length) {
        this.fail("SHARED_SCHEMA_SYNTAX", "Unterminated object literal.");
      }
      if (this.src[this.pos] === "}") {
        this.pos++;
        return obj;
      }

      const keyPos = this.pos;
      let key: string;
      const ch = this.src[this.pos]!;
      if (ch === '"' || ch === "'") {
        key = this.parseQuotedString(ch);
      } else if (ch === "[") {
        this.fail("SHARED_SCHEMA_NON_LITERAL", "Computed property keys are not allowed in declarations.");
      } else if (this.src.startsWith("...", this.pos)) {
        this.fail("SHARED_SCHEMA_NON_LITERAL", "Spread properties are not allowed in declarations.");
      } else {
        key = this.parseIdentifier();
      }

      if (FORBIDDEN_IDENTIFIER_NAMES.has(key)) {
        this.fail("SHARED_SCHEMA_FORBIDDEN_KEY", `Property key "${key}" is forbidden.`, keyPos);
      }
      if (seen.has(key)) {
        this.fail("SHARED_SCHEMA_DUPLICATE_KEY", `Duplicate property key "${key}".`, keyPos);
      }
      seen.add(key);

      const childPath = path ? `${path}.${key}` : key;
      this.keyOffsets.set(childPath, keyPos);

      this.skipTrivia();
      if (this.src[this.pos] !== ":") {
        this.fail(
          "SHARED_SCHEMA_NON_LITERAL",
          `Expected ":" after property "${key}" (shorthand properties and methods are not allowed).`,
        );
      }
      this.pos++; // ':'
      Object.defineProperty(obj, key, {
        value: this.parseValue(depth, childPath),
        writable: true,
        enumerable: true,
        configurable: true,
      });

      this.skipTrivia();
      if (this.src[this.pos] === ",") {
        this.pos++;
      } else if (this.src[this.pos] === "}") {
        this.pos++;
        return obj;
      } else {
        this.fail("SHARED_SCHEMA_SYNTAX", 'Expected "," or "}" in object literal.');
      }
    }
  }

  private parseArray(depth: number, path: string): unknown[] {
    this.pos++; // '['
    const arr: unknown[] = [];
    while (true) {
      this.skipTrivia();
      if (this.pos >= this.src.length) {
        this.fail("SHARED_SCHEMA_SYNTAX", "Unterminated array literal.");
      }
      if (this.src[this.pos] === "]") {
        this.pos++;
        return arr;
      }
      if (this.src.startsWith("...", this.pos)) {
        this.fail("SHARED_SCHEMA_NON_LITERAL", "Spread elements are not allowed in declarations.");
      }
      const elemPath = `${path}[${arr.length}]`;
      arr.push(this.parseValue(depth, elemPath));
      this.skipTrivia();
      if (this.src[this.pos] === ",") {
        this.pos++;
      } else if (this.src[this.pos] === "]") {
        this.pos++;
        return arr;
      } else {
        this.fail("SHARED_SCHEMA_SYNTAX", 'Expected "," or "]" in array literal.');
      }
    }
  }

  private parseIdentifier(): string {
    const start = this.pos;
    const first = this.src[this.pos];
    if (!first || !IDENT_START_RE.test(first)) {
      this.fail("SHARED_SCHEMA_SYNTAX", "Expected property name.");
    }
    this.pos++;
    while (this.pos < this.src.length && IDENT_CONT_RE.test(this.src[this.pos]!)) {
      this.pos++;
    }
    return this.src.slice(start, this.pos);
  }

  /**
   * Parses strictly canonical JSON/JS escape sequences (rejecting `\x`, `\0`, `\v`, octal,
   * line continuations `\\\n`, and unknown escapes) so the extractor never diverges from JS.
   */
  private parseEscapeSequence(allowTemplateEscapes: boolean): string {
    const escPos = this.pos;
    const esc = this.src[this.pos];
    if (esc === undefined) {
      this.fail("SHARED_SCHEMA_SYNTAX", "Unterminated escape sequence.", escPos);
    }
    this.pos++;
    switch (esc) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "\\":
      case '"':
      case "'":
      case "/":
        return esc;
      case "`":
      case "$":
        if (allowTemplateEscapes) return esc;
        this.fail("SHARED_SCHEMA_SYNTAX", `Unsupported escape sequence \\${esc}.`, escPos);
      case "u": {
        if (this.src[this.pos] === "{") {
          const closeIdx = this.src.indexOf("}", this.pos + 1);
          if (closeIdx === -1 || closeIdx - this.pos > 8) {
            this.fail("SHARED_SCHEMA_SYNTAX", "Invalid Unicode code-point escape \\u{...}.", escPos);
          }
          const hex = this.src.slice(this.pos + 1, closeIdx);
          if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            this.fail("SHARED_SCHEMA_SYNTAX", "Invalid Unicode code-point escape \\u{...}.", escPos);
          }
          const cp = Number.parseInt(hex, 16);
          if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
            this.fail(
              "SHARED_SCHEMA_INVALID_UNICODE",
              "Unicode escape must be a valid non-surrogate scalar value.",
              escPos,
            );
          }
          this.pos = closeIdx + 1;
          return String.fromCodePoint(cp);
        }
        const hex = this.src.slice(this.pos, this.pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          this.fail("SHARED_SCHEMA_SYNTAX", "Invalid unicode escape \\uXXXX.", escPos);
        }
        this.pos += 4;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      default:
        this.fail(
          "SHARED_SCHEMA_SYNTAX",
          "Unsupported string escape sequence (use standard JSON escapes or \\uXXXX).",
          escPos,
        );
    }
  }

  private parseQuotedString(quote: string): string {
    const start = this.pos;
    this.pos++; // opening quote
    let out = "";
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (ch === quote) {
        this.pos++;
        if (hasLoneSurrogate(out)) {
          this.fail(
            "SHARED_SCHEMA_INVALID_UNICODE",
            "String literal contains an unpaired UTF-16 surrogate.",
            start,
          );
        }
        return out;
      }
      if (isLineBreakCode(ch.charCodeAt(0))) {
        this.fail("SHARED_SCHEMA_SYNTAX", "Unterminated string literal.", start);
      }
      if (ch === "\\") {
        this.pos++;
        out += this.parseEscapeSequence(false);
      } else {
        out += ch;
        this.pos++;
      }
    }
    this.fail("SHARED_SCHEMA_SYNTAX", "Unterminated string literal.", start);
  }

  private parseStaticTemplate(): string {
    const start = this.pos;
    this.pos++; // opening `
    let out = "";
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (ch === "`") {
        this.pos++;
        if (hasLoneSurrogate(out)) {
          this.fail(
            "SHARED_SCHEMA_INVALID_UNICODE",
            "Template literal contains an unpaired UTF-16 surrogate.",
            start,
          );
        }
        return out;
      }
      if (ch === "$" && this.src[this.pos + 1] === "{") {
        this.fail(
          "SHARED_SCHEMA_NON_LITERAL",
          "Template literal interpolations (${...}) are not allowed in declarations.",
        );
      }
      if (ch === "\\") {
        this.pos++;
        out += this.parseEscapeSequence(true);
      } else if (ch === "\r") {
        if (this.src[this.pos + 1] === "\n") this.pos++;
        out += "\n";
        this.pos++;
      } else {
        out += ch;
        this.pos++;
      }
    }
    this.fail("SHARED_SCHEMA_SYNTAX", "Unterminated template literal.", start);
  }

  private parseNumber(): number {
    const start = this.pos;
    NUMBER_STICKY_RE.lastIndex = start;
    const match = NUMBER_STICKY_RE.exec(this.src);
    if (!match) {
      this.fail("SHARED_SCHEMA_SYNTAX", "Invalid numeric literal.", start);
    }
    this.pos += match[0].length;
    const after = this.src[this.pos];
    if (after && (IDENT_CONT_RE.test(after) || after === ".")) {
      this.fail(
        "SHARED_SCHEMA_SYNTAX",
        "Unsupported numeric literal format (hex, binary, octal, bigint, and numeric separators are disallowed).",
        start,
      );
    }
    const num = Number(match[0]);
    if (!Number.isFinite(num)) {
      this.fail("SHARED_SCHEMA_NON_LITERAL", "Number literal must be finite.", start);
    }
    return Object.is(num, -0) ? 0 : num;
  }

  private consumeSimpleTypeRef(): void {
    this.parseIdentifier();
    while (this.pos < this.src.length && this.src[this.pos] === ".") {
      this.pos++;
      this.parseIdentifier();
    }
    if (this.src[this.pos] === "<") {
      let angleDepth = 1;
      this.pos++;
      while (this.pos < this.src.length && angleDepth > 0) {
        const c = this.src[this.pos]!;
        if (c === "\n" || c === ";") {
          this.fail("SHARED_SCHEMA_SYNTAX", "Unterminated type arguments after `satisfies`.");
        }
        if (c === "<") angleDepth++;
        else if (c === ">") angleDepth--;
        else if (!/[A-Za-z0-9_$,.\s[\]|?]/.test(c)) {
          this.fail("SHARED_SCHEMA_NON_LITERAL", "Unsupported expression inside `satisfies` type arguments.");
        }
        this.pos++;
      }
      if (angleDepth !== 0) {
        this.fail("SHARED_SCHEMA_SYNTAX", "Unterminated type arguments after `satisfies`.");
      }
    }
  }

  /** Verifies that no runtime expression operator trails the literal (e.g. `+ x`, `.map(...)`). */
  assertStatementEnd(): void {
    let sawNewline = this.skipTrivia();
    // P1-9: TypeScript forbids a newline before `as` or `satisfies`, and allows chaining `as const satisfies T`.
    if (!sawNewline && this.matchKeyword("as")) {
      this.skipTrivia();
      if (!this.matchKeyword("const")) {
        this.fail("SHARED_SCHEMA_NON_LITERAL", "Only `as const` is allowed after a literal declaration.");
      }
      sawNewline = this.skipTrivia();
    }
    if (!sawNewline && this.matchKeyword("satisfies")) {
      this.skipTrivia();
      this.consumeSimpleTypeRef();
      sawNewline = this.skipTrivia();
    }

    if (this.pos >= this.src.length) return;
    const next = this.src[this.pos]!;
    if (next === ";") {
      this.pos++;
      return;
    }
    if (sawNewline) {
      const nextWord = readIdentAt(this.src, this.pos)?.name;
      if (nextWord === "as" || nextWord === "satisfies") {
        this.fail(
          "SHARED_SCHEMA_NON_LITERAL",
          `\`${nextWord}\` cannot follow a line break after a literal declaration.`,
        );
      }
      if (!ASI_FORBIDDEN_CONTINUATION.has(next)) {
        return;
      }
    }

    this.fail(
      "SHARED_SCHEMA_NON_LITERAL",
      `Unexpected trailing token "${next}" after literal declaration (expressions are forbidden).`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Header-Only Prologue Helpers (comments, imports, type/interface, exports)  */
/* -------------------------------------------------------------------------- */

const MAX_HEADER_TYPE_DEPTH = 16;

interface HeaderConsumeResult {
  readonly pos: number;
  readonly error?: string;
  readonly errorPos?: number;
}

/**
 * Scans a TypeScript template literal type (`` `...${Type}...` ``) inside a header
 * `type` or `interface` declaration in strictly O(n) time, supporting escaped characters
 * and nested `${...}` type expressions (up to `MAX_HEADER_TYPE_DEPTH`).
 */
function scanTemplateLiteralTypeEnd(src: string, openPos: number, depth: number): number {
  if (depth > MAX_HEADER_TYPE_DEPTH) return -1;
  let i = openPos + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i + 1;
    if (ch === "$" && src[i + 1] === "{") {
      const closePos = consumeBalanced(src, i + 1, "{", "}", depth + 1, true);
      if (closePos < 0) return -1;
      i = closePos;
      continue;
    }
    i++;
  }
  return -1;
}

function consumeBalanced(
  src: string,
  openPos: number,
  openCh: string,
  closeCh: string,
  depth = 0,
  allowTemplateTypes = false,
): number {
  if (depth > MAX_HEADER_TYPE_DEPTH) return -1;
  let nest = 1;
  let i = openPos + 1;
  while (i < src.length && nest > 0) {
    i = skipTriviaAt(src, i).pos;
    if (i >= src.length) return -1;
    const c = src[i]!;
    if (c === '"' || c === "'") {
      const end = scanQuotedStringEnd(src, i);
      if (end === -1) return -1;
      i = end;
      continue;
    }
    if (c === "`") {
      if (!allowTemplateTypes) return -1;
      const end = scanTemplateLiteralTypeEnd(src, i, depth + 1);
      if (end === -1) return -2;
      i = end;
      continue;
    }
    // P1-8: `=>` inside `<T extends () => void>` must NOT decrement `< ... >` nesting!
    if (openCh === "<" && closeCh === ">" && c === "=" && src[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (c === openCh) nest++;
    else if (c === closeCh) nest--;
    i++;
  }
  return nest === 0 ? i : -1;
}

/**
 * Consumes a static header `import ...` statement (never contains JSX, regexes, or expressions).
 * Returns next cursor position, or -1 if this is not a static import statement (e.g. `import(...)`).
 */
function consumeHeaderImport(src: string, afterImportPos: number): number {
  let i = skipTriviaAt(src, afterImportPos).pos;
  if (i >= src.length) return -1;
  // `import(...)` or `import.meta` is a runtime expression, not a header import.
  if (src[i] === "(" || src[i] === ".") return -1;

  // Side-effect import: `import "mod";`
  if (src[i] === '"' || src[i] === "'") {
    const end = scanQuotedStringEnd(src, i);
    if (end === -1) return -1;
    i = skipTriviaAt(src, end).pos;
    if (src[i] === ";") i++;
    return i;
  }

  // Optional `import type ...`
  const maybeType = readIdentAt(src, i);
  if (maybeType?.name === "type") {
    const nextP = skipTriviaAt(src, maybeType.end).pos;
    const nc = src[nextP];
    if (nc && (nc === "{" || nc === "*" || IDENT_START_RE.test(nc))) {
      // Make sure it's not `import type from "x"`
      const afterWord = readIdentAt(src, nextP);
      if (afterWord?.name !== "from") {
        i = nextP;
      }
    }
  }

  // Consume import clause (default, `* as ns`, `{ ... }`) until `from`
  let seenFrom = false;
  while (i < src.length) {
    i = skipTriviaAt(src, i).pos;
    if (i >= src.length) return -1;
    const ch = src[i]!;
    if (ch === "{") {
      const end = consumeBalanced(src, i, "{", "}");
      if (end === -1) return -1;
      i = end;
      continue;
    }
    if (ch === "*" || ch === ",") {
      i++;
      continue;
    }
    const id = readIdentAt(src, i);
    if (!id) return -1;
    i = id.end;
    if (id.name === "from") {
      const afterFrom = skipTriviaAt(src, i).pos;
      if (src[afterFrom] === '"' || src[afterFrom] === "'") {
        seenFrom = true;
        break;
      }
    }
  }
  if (!seenFrom) return -1;

  i = skipTriviaAt(src, i).pos;
  if (src[i] !== '"' && src[i] !== "'") return -1;
  const specEnd = scanQuotedStringEnd(src, i);
  if (specEnd === -1) return -1;
  i = skipTriviaAt(src, specEnd).pos;

  // Optional `with { ... }` / `assert { ... }` import attributes
  const attrKw = readIdentAt(src, i);
  if (attrKw && (attrKw.name === "with" || attrKw.name === "assert")) {
    const bracePos = skipTriviaAt(src, attrKw.end).pos;
    if (src[bracePos] === "{") {
      const end = consumeBalanced(src, bracePos, "{", "}");
      if (end === -1) return -1;
      i = skipTriviaAt(src, end).pos;
    }
  }

  if (src[i] === ";") i++;
  return i;
}

/** Consumes a header `interface Name ... { ... }` declaration. */
function consumeHeaderInterface(src: string, afterKeywordPos: number): HeaderConsumeResult {
  let i = skipTriviaAt(src, afterKeywordPos).pos;
  const name = readIdentAt(src, i);
  if (!name) return { pos: -1 };
  i = name.end;
  while (i < src.length) {
    i = skipTriviaAt(src, i).pos;
    if (i >= src.length) return { pos: -1 };
    const ch = src[i]!;
    if (ch === "<") {
      const end = consumeBalanced(src, i, "<", ">", 0, true);
      if (end === -2) {
        return {
          pos: -1,
          error: "Unterminated or overly nested template literal type in header interface.",
          errorPos: i,
        };
      }
      if (end === -1) return { pos: -1 };
      i = end;
      continue;
    }
    if (ch === "{") {
      const end = consumeBalanced(src, i, "{", "}", 0, true);
      if (end === -2) {
        return {
          pos: -1,
          error: "Unterminated or overly nested template literal type in header interface.",
          errorPos: i,
        };
      }
      if (end === -1) return { pos: -1 };
      i = skipTriviaAt(src, end).pos;
      if (src[i] === ";") i++;
      return { pos: i };
    }
    if (ch === ";") return { pos: -1 };
    i++;
  }
  return { pos: -1 };
}

/** Consumes a header `type Name [<...>] = <Type>;` alias declaration. */
function consumeHeaderTypeAlias(src: string, afterKeywordPos: number): HeaderConsumeResult {
  let i = skipTriviaAt(src, afterKeywordPos).pos;
  // Support `export type { ... } [from "..."]`
  if (src[i] === "{") {
    const end = consumeBalanced(src, i, "{", "}");
    if (end < 0) return { pos: -1 };
    i = skipTriviaAt(src, end).pos;
    const maybeFrom = readIdentAt(src, i);
    if (maybeFrom?.name === "from") {
      i = skipTriviaAt(src, maybeFrom.end).pos;
      if (src[i] !== '"' && src[i] !== "'") return { pos: -1 };
      const specEnd = scanQuotedStringEnd(src, i);
      if (specEnd === -1) return { pos: -1 };
      i = skipTriviaAt(src, specEnd).pos;
    }
    if (src[i] === ";") i++;
    return { pos: i };
  }

  const name = readIdentAt(src, i);
  if (!name) return { pos: -1 };
  i = skipTriviaAt(src, name.end).pos;
  if (src[i] === "<") {
    const end = consumeBalanced(src, i, "<", ">", 0, true);
    if (end === -2) {
      return {
        pos: -1,
        error: "Unterminated or overly nested template literal type in header type alias.",
        errorPos: i,
      };
    }
    if (end === -1) return { pos: -1 };
    i = skipTriviaAt(src, end).pos;
  }
  if (src[i] !== "=") return { pos: -1 };
  i++;

  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let seenAtom = false;
  while (i < src.length) {
    const triv = skipTriviaAt(src, i);
    if (triv.unterminatedComment) return { pos: -1 };
    i = triv.pos;
    if (i >= src.length) return { pos: i };
    const ch = src[i]!;
    if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      if (ch === ";") return { pos: i + 1 };
      // P0-8: TypeScript types NEVER contain a bare `/` (RegExp/division). Stopping before `/`
      // and before any non-continuation token after a newline closes RegExp/runtime smuggling.
      if (ch === "/") return { pos: i };
      if (triv.sawNewline && seenAtom) {
        const nextWord = readIdentAt(src, i);
        const isExtends = nextWord?.name === "extends";
        if (!("|&?:.[".includes(ch) || src.startsWith("=>", i) || isExtends)) {
          return { pos: i };
        }
      }
    }
    if (ch === '"' || ch === "'") {
      const end = scanQuotedStringEnd(src, i);
      if (end === -1) return { pos: -1 };
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = true;
      i = end;
      continue;
    }
    if (ch === "`") {
      const end = scanTemplateLiteralTypeEnd(src, i, 0);
      if (end === -1) {
        return {
          pos: -1,
          error: "Unterminated or overly nested template literal type in header type alias.",
          errorPos: i,
        };
      }
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = true;
      i = end;
      continue;
    }
    if (ch === "=" && src[i + 1] === ">") {
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = false;
      i += 2;
      continue;
    }
    if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      if ("|&?:".includes(ch)) {
        seenAtom = false;
        i++;
        continue;
      }
      const word = readIdentAt(src, i);
      if (word) {
        seenAtom = !TYPE_PREFIX_KEYWORDS.has(word.name);
        i = word.end;
        continue;
      }
    }
    if (ch === "<") angle++;
    else if (ch === ">" && angle > 0) {
      angle--;
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = true;
    } else if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) {
      paren--;
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = true;
    } else if (ch === "{") brace++;
    else if (ch === "}" && brace > 0) {
      brace--;
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = true;
    } else if (ch === "[") bracket++;
    else if (ch === "]" && bracket > 0) {
      bracket--;
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) seenAtom = true;
    } else if (angle === 0 && paren === 0 && brace === 0 && bracket === 0 && ch >= "0" && ch <= "9") {
      seenAtom = true;
    }
    i++;
  }
  return { pos: i };
}

function scanTypeAnnotationUntilEquals(
  src: string,
  pos: number,
): { pos: number; error?: string } {
  let i = pos;
  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  while (i < src.length) {
    i = skipTriviaAt(src, i).pos;
    if (i >= src.length) return { pos: -1 };
    const ch = src[i]!;
    if (ch === '"' || ch === "'") {
      const end = scanQuotedStringEnd(src, i);
      if (end === -1) return { pos: -1 };
      i = end;
      continue;
    }
    if (ch === "`") {
      return {
        pos: -1,
        error: "Template literal types (`...`) are not allowed in header declaration type annotations.",
      };
    }
    if (ch === "=" && src[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      if (ch === "=") return { pos: i };
      if (ch === ";") return { pos: -1 };
    }
    if (ch === "<") angle++;
    else if (ch === ">" && angle > 0) angle--;
    else if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) paren--;
    else if (ch === "{") brace++;
    else if (ch === "}" && brace > 0) brace--;
    else if (ch === "[") bracket++;
    else if (ch === "]" && bracket > 0) bracket--;
    i++;
  }
  return { pos: -1 };
}

/**
 * Pure zero-execution static extractor for Sprout V2 header declarations
 * (`shared`, `wake`, `fallbackTemplate`, `catalogVersion`).
 *
 * **SINGLE SOURCE OF TRUTH CONTRACT**:
 * - The returned `declaration` is the **sole authoritative source** of `shared`, `wake`,
 *   `fallbackTemplate`, and `catalogVersion` for both the Raft server and host runtime.
 * - Server and host runtime MUST NEVER read these four fields from executed QuickJS/JS
 *   module `exports` (so post-header mutations like `(shared as any).x = ...` or direct
 *   CommonJS assignments like `exports.shared = ...` have zero effect).
 * - Declarations MUST appear in the **file header prologue**: only comments, `import`
 *   statements, `type` / `interface` declarations, and standalone
 *   `export const <name> = <literal>` statements are parsed. Parsing stops immediately at
 *   the first non-prologue statement (eliminating JSX/regex/expression scanner ambiguity).
 * - Depends ONLY on `@sprout/protocol` (zero `sucrase`, QuickJS, or DOM dependencies).
 */
export function extractSproutDeclaration(source: string): ExtractDeclarationResult {
  if (typeof source !== "string") {
    return {
      ok: false,
      declaration: { shared: {} },
      hasSharedExport: false,
      diagnostics: [
        { path: "source", code: "INVALID_SOURCE", message: "Sprout source must be a string." },
      ],
    };
  }
  if (source.length > MAX_SOURCE_BYTES || utf8ByteLength(source) > MAX_SOURCE_BYTES) {
    return {
      ok: false,
      declaration: { shared: {} },
      hasSharedExport: false,
      diagnostics: [
        {
          path: "source",
          code: "SOURCE_TOO_LARGE",
          message: `Sprout source exceeds maximum allowed size (${MAX_SOURCE_BYTES} bytes).`,
        },
      ],
    };
  }

  const lineIndex = new LineIndex(source);
  const diagnostics: ExtractDiagnostic[] = [];
  const seenNames = new Set<string>();
  const declarationOffsets: Record<string, number> = {};

  let rawShared: unknown;
  let hasSharedExport = false;
  let sharedKeyOffsets: Map<string, number> | null = null;
  let sharedValOffsets: Map<string, number> | null = null;
  let rawWake: unknown;
  let wakeKeyOffsets: Map<string, number> | null = null;
  let wakeValOffsets: Map<string, number> | null = null;
  let fallbackTemplate: string | undefined;
  let catalogVersion: string | undefined;

  let pos = 0;
  const len = source.length;
  // P1-9: Skip optional hashbang `#!...` line at file start (matching parseStrict/parseTolerant).
  if (source.charCodeAt(0) === 35 && source.charCodeAt(1) === 33) {
    pos = 2;
    while (pos < len && !isLineBreakCode(source.charCodeAt(pos))) pos++;
  }

  while (pos < len) {
    const startTriv = skipTriviaAt(source, pos);
    if (startTriv.unterminatedComment) break;
    pos = startTriv.pos;
    while (pos < len && source[pos] === ";") {
      const semiTriv = skipTriviaAt(source, pos + 1);
      if (semiTriv.unterminatedComment) {
        pos = len;
        break;
      }
      pos = semiTriv.pos;
    }
    if (pos >= len) break;

    // Optional `"use strict";` directive prologue
    if (source[pos] === '"' || source[pos] === "'") {
      const end = scanQuotedStringEnd(source, pos);
      if (end !== -1 && source.slice(pos + 1, end - 1) === "use strict") {
        const after = skipTriviaAt(source, end);
        if (source[after.pos] === ";" || after.sawNewline || after.pos >= len) {
          pos = source[after.pos] === ";" ? after.pos + 1 : after.pos;
          continue;
        }
      }
      break;
    }

    const kw = readIdentAt(source, pos);
    if (!kw || kw.hasEscape) break;

    if (kw.name === "import") {
      const nextPos = consumeHeaderImport(source, kw.end);
      if (nextPos === -1) break;
      pos = nextPos;
      continue;
    }

    if (kw.name === "declare") {
      // Ambient header declaration (`declare const/let/var/function/type/interface ...;`)
      const afterDecl = skipTriviaAt(source, kw.end);
      if (afterDecl.unterminatedComment || afterDecl.sawNewline) break;
      const declKw = readIdentAt(source, afterDecl.pos);
      if (!declKw || declKw.hasEscape) break;
      if (declKw.name === "type") {
        const res = consumeHeaderTypeAlias(source, declKw.end);
        if (res.pos === -1) break;
        pos = res.pos;
        continue;
      }
      if (declKw.name === "interface") {
        const res = consumeHeaderInterface(source, declKw.end);
        if (res.pos === -1) break;
        pos = res.pos;
        continue;
      }
      if (declKw.name === "const" || declKw.name === "let" || declKw.name === "var" || declKw.name === "function") {
        // Consume ambient declaration up to `;` or balanced block end, without crossing bare `/`.
        let j = declKw.end;
        let depth = 0;
        let ok = false;
        while (j < len) {
          const t = skipTriviaAt(source, j);
          if (t.unterminatedComment) break;
          j = t.pos;
          if (j >= len) break;
          const ch = source[j]!;
          if (depth === 0 && ch === ";") {
            j++;
            ok = true;
            break;
          }
          if (depth === 0 && ch === "/") break;
          if (ch === '"' || ch === "'") {
            const end = scanQuotedStringEnd(source, j);
            if (end === -1) break;
            j = end;
            continue;
          }
          if (ch === "(" || ch === "{" || ch === "[" || ch === "<") depth++;
          else if (ch === ")" || ch === "}" || ch === "]" || ch === ">") {
            if (depth > 0) depth--;
          }
          j++;
        }
        if (!ok) break;
        pos = j;
        continue;
      }
      break;
    }

    if (kw.name === "interface") {
      const res = consumeHeaderInterface(source, kw.end);
      if (res.error) {
        const lc = lineIndex.at(res.errorPos ?? pos);
        diagnostics.push({
          path: "header",
          code: "INVALID_HEADER_TYPE",
          message: res.error,
          ...lc,
        });
        break;
      }
      if (res.pos === -1) break;
      pos = res.pos;
      continue;
    }

    if (kw.name === "type") {
      const res = consumeHeaderTypeAlias(source, kw.end);
      if (res.error) {
        const lc = lineIndex.at(res.errorPos ?? pos);
        diagnostics.push({
          path: "header",
          code: "INVALID_HEADER_TYPE",
          message: res.error,
          ...lc,
        });
        break;
      }
      if (res.pos === -1) break;
      pos = res.pos;
      continue;
    }

    if (kw.name !== "export") {
      // First runtime statement (const/let/function/class/JSX/if/exports...) ends the header.
      break;
    }

    const exportPos = pos;
    const afterExport = skipTriviaAt(source, kw.end).pos;
    const sub = readIdentAt(source, afterExport);

    // `export type ...` / `export interface ...` stay inside the header prologue.
    if (sub && !sub.hasEscape && sub.name === "type") {
      const res = consumeHeaderTypeAlias(source, sub.end);
      if (res.error) {
        const lc = lineIndex.at(res.errorPos ?? pos);
        diagnostics.push({
          path: "header",
          code: "INVALID_HEADER_TYPE",
          message: res.error,
          ...lc,
        });
        break;
      }
      if (res.pos === -1) break;
      pos = res.pos;
      continue;
    }
    if (sub && !sub.hasEscape && sub.name === "interface") {
      const res = consumeHeaderInterface(source, sub.end);
      if (res.error) {
        const lc = lineIndex.at(res.errorPos ?? pos);
        diagnostics.push({
          path: "header",
          code: "INVALID_HEADER_TYPE",
          message: res.error,
          ...lc,
        });
        break;
      }
      if (res.pos === -1) break;
      pos = res.pos;
      continue;
    }

    // `export default ...` starts the component — end of header.
    if (sub && !sub.hasEscape && sub.name === "default") {
      break;
    }

    // `export const <declName> [: Type] = <literal>`
    if (sub && !sub.hasEscape && sub.name === "const") {
      const namePos = skipTriviaAt(source, sub.end).pos;
      const varName = readIdentAt(source, namePos);
      if (!varName) break;

      if (varName.hasEscape) {
        const lc = lineIndex.at(exportPos);
        diagnostics.push({
          path: "shared",
          code: "SHARED_SCHEMA_NON_LITERAL",
          message: "Unicode-escaped export identifiers are not allowed in Sprout declarations.",
          ...lc,
        });
        break;
      }

      if (!DECLARATION_EXPORTS.has(varName.name)) {
        if (varName.name === "sprout") {
          const lc = lineIndex.at(exportPos);
          diagnostics.push({
            path: "sprout",
            code: "SHARED_SCHEMA_INVALID",
            message:
              "`export const sprout = {...}` is not supported; declare top-level `export const shared = {...}`, `wake`, `fallbackTemplate`, and `catalogVersion` separately.",
            ...lc,
          });
        }
        // Non-declaration `export const foo = ...` ends the header prologue.
        break;
      }

      if (seenNames.has(varName.name)) {
        const lc = lineIndex.at(exportPos);
        diagnostics.push({
          path: varName.name,
          code: "DUPLICATE_EXPORT",
          message: `Duplicate \`export const ${varName.name}\` declaration.`,
          ...lc,
        });
        break;
      }
      seenNames.add(varName.name);
      declarationOffsets[varName.name] = exportPos;

      let eqPos = skipTriviaAt(source, varName.end).pos;
      let typeErr: string | undefined;
      if (source[eqPos] === ":") {
        const scanned = scanTypeAnnotationUntilEquals(source, eqPos + 1);
        eqPos = scanned.pos;
        typeErr = scanned.error;
      }
      if (eqPos === -1 || source[eqPos] !== "=" || source[eqPos + 1] === "=") {
        const lc = lineIndex.at(exportPos);
        diagnostics.push({
          path: varName.name,
          code: "SHARED_SCHEMA_NON_LITERAL",
          message:
            typeErr ??
            `\`export const ${varName.name}\` must be initialized with a static literal.`,
          ...lc,
        });
        break;
      }

      const parser = new LiteralParser(source, eqPos + 1);
      let value: unknown;
      try {
        value = parser.parseValue(0, varName.name);
        parser.assertStatementEnd();
      } catch (err) {
        const e = err as { code?: string; message?: string; line?: number; column?: number };
        diagnostics.push({
          path: varName.name,
          code: e.code ?? "SHARED_SCHEMA_NON_LITERAL",
          message: e.message ?? `Failed to parse static literal for \`${varName.name}\`.`,
          ...(e.line !== undefined ? { line: e.line, column: e.column } : {}),
        });
        break;
      }

      if (varName.name === "shared") {
        hasSharedExport = true;
        rawShared = value;
        sharedKeyOffsets = parser.keyOffsets;
        sharedValOffsets = parser.valOffsets;
      } else if (varName.name === "wake") {
        rawWake = value;
        wakeKeyOffsets = parser.keyOffsets;
        wakeValOffsets = parser.valOffsets;
      } else if (varName.name === "fallbackTemplate") {
        if (
          typeof value !== "string" ||
          hasForbiddenUnicode(value) ||
          hasLoneSurrogate(value) ||
          countCodePoints(value) > MAX_FALLBACK_TEMPLATE_CODE_POINTS
        ) {
          const lc = lineIndex.at(exportPos);
          diagnostics.push({
            path: "fallbackTemplate",
            code: "INVALID_FALLBACK_TEMPLATE",
            message: `\`export const fallbackTemplate\` must be a valid Unicode string literal (<= ${MAX_FALLBACK_TEMPLATE_CODE_POINTS} code points).`,
            ...lc,
          });
        } else {
          fallbackTemplate = value;
        }
      } else if (varName.name === "catalogVersion") {
        if (typeof value !== "string" || !CATALOG_VERSION_RE.test(value)) {
          const lc = lineIndex.at(exportPos);
          diagnostics.push({
            path: "catalogVersion",
            code: "INVALID_CATALOG_VERSION",
            message:
              '`export const catalogVersion` must be a valid version identifier string (e.g. "raft-ui@1").',
            ...lc,
          });
        } else {
          catalogVersion = value;
        }
      }

      pos = parser.pos;
      continue;
    }

    // Reject non-const header declarations of the four reserved declaration names (`export let shared`, etc.).
    if (
      sub &&
      !sub.hasEscape &&
      (sub.name === "let" || sub.name === "var" || sub.name === "function" || sub.name === "class")
    ) {
      const targetPos = skipTriviaAt(source, sub.end).pos;
      const target = readIdentAt(source, targetPos);
      if (target && (target.hasEscape || DECLARATION_EXPORTS.has(target.name))) {
        const lc = lineIndex.at(exportPos);
        diagnostics.push({
          path: target.hasEscape ? "shared" : target.name,
          code: "SHARED_SCHEMA_NON_LITERAL",
          message: target.hasEscape
            ? "Unicode-escaped export identifiers are not allowed in Sprout declarations."
            : `\`${target.name}\` must be declared with \`export const ${target.name} = <literal>\` in the file header.`,
          ...lc,
        });
      }
      break;
    }

    // Any other export ends the header prologue.
    break;
  }

  const attachLocation = (
    diag: SchemaDiagnostic,
    keyMap: Map<string, number> | null,
    valMap: Map<string, number> | null,
  ): ExtractDiagnostic => {
    if (!keyMap && !valMap) return diag;
    const preferKey =
      diag.code === "UNKNOWN_SCHEMA_KEY" ||
      diag.code === "FORBIDDEN_IDENTIFIER" ||
      diag.code === "INVALID_STATE_KEY" ||
      diag.code === "INVALID_STAGE_TRANSITION";
    let curPath = diag.path;
    while (curPath) {
      const off = preferKey
        ? (keyMap?.get(curPath) ?? valMap?.get(curPath))
        : (valMap?.get(curPath) ?? keyMap?.get(curPath));
      if (off !== undefined) {
        return { ...diag, ...lineIndex.at(off) };
      }
      const bracketIdx = curPath.lastIndexOf("[");
      const dotIdx = curPath.lastIndexOf(".");
      const cut = Math.max(bracketIdx, dotIdx);
      if (cut <= 0) break;
      curPath = curPath.slice(0, cut);
    }
    return diag;
  };

  let shared: SharedSchema = {};
  if (hasSharedExport) {
    const schemaCheck = validateSharedSchema(rawShared);
    if (!schemaCheck.ok) {
      for (const d of schemaCheck.diagnostics) {
        diagnostics.push(attachLocation(d, sharedKeyOffsets, sharedValOffsets));
      }
    } else {
      shared = rawShared as SharedSchema;
    }
  }

  let wake: readonly WakeRule[] | undefined;
  if (rawWake !== undefined) {
    const wakeCheck = validateWakeRules(shared, rawWake);
    if (!wakeCheck.ok) {
      for (const d of wakeCheck.diagnostics) {
        diagnostics.push(attachLocation(d, wakeKeyOffsets, wakeValOffsets));
      }
    } else {
      wake = rawWake as readonly WakeRule[];
    }
  }

  const declaration: SproutDeclaration = {
    shared,
    ...(catalogVersion !== undefined ? { catalogVersion } : {}),
    ...(wake !== undefined ? { wake } : {}),
    ...(fallbackTemplate !== undefined ? { fallbackTemplate } : {}),
  };

  return {
    ok: diagnostics.length === 0,
    declaration,
    hasSharedExport,
    diagnostics,
    ...(Object.keys(declarationOffsets).length > 0 ? { declarationOffsets } : {}),
  };
}
