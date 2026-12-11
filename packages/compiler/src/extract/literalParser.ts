import { FORBIDDEN_IDENTIFIER_NAMES, hasLoneSurrogate } from "@sprout-build/protocol";
import { ASI_FORBIDDEN_CONTINUATION, IDENT_CONT_RE, IDENT_START_RE, MAX_LITERAL_DEPTH, MAX_LITERAL_NODES, NUMBER_STICKY_RE, isHorizontalWhitespace, isLineBreakCode, lineColAt, readIdentAt } from './lexer.js';

export class LiteralParser {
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
