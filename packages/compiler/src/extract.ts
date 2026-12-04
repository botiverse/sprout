import {
  FORBIDDEN_IDENTIFIER_NAMES,
  countCodePoints,
  hasLoneSurrogate,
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

const STATEMENT_START_RE = /^(?:export|import|const|let|var|function|async|type|interface|class)\b/;
const NUMBER_STICKY_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const IDENT_START_RE = /[A-Za-z_$]/;
const IDENT_CONT_RE = /[A-Za-z0-9_$]/;
const REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
  "return",
  "typeof",
  "void",
  "in",
  "of",
  "case",
  "throw",
  "else",
  "do",
  "yield",
  "await",
  "delete",
  "new",
  "export",
  "default",
]);

function isLineBreakCode(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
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

class LiteralParser {
  readonly src: string;
  pos: number;
  nodeCount = 0;

  constructor(src: string, startPos: number) {
    this.src = src;
    this.pos = startPos;
  }

  /** Skips whitespace and comments; returns true if any line break was crossed. */
  skipTrivia(): boolean {
    const len = this.src.length;
    let sawNewline = false;
    while (this.pos < len) {
      const ch = this.src.charCodeAt(this.pos);
      if (ch === 32 || ch === 9 || ch === 0xfeff) {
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

  parseValue(depth = 0): unknown {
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
    const ch = this.src[this.pos]!;
    if (ch === "{") return this.parseObject(depth + 1);
    if (ch === "[") return this.parseArray(depth + 1);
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

  private parseObject(depth: number): Record<string, unknown> {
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

      this.skipTrivia();
      if (this.src[this.pos] !== ":") {
        this.fail(
          "SHARED_SCHEMA_NON_LITERAL",
          `Expected ":" after property "${key}" (shorthand properties and methods are not allowed).`,
        );
      }
      this.pos++; // ':'
      Object.defineProperty(obj, key, {
        value: this.parseValue(depth),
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

  private parseArray(depth: number): unknown[] {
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
      arr.push(this.parseValue(depth));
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
   * Parses strictly canonical JS/JSON escape sequences so the static extractor NEVER
   * disagrees with QuickJS runtime evaluation (rejects `\x`, `\0`, octal, `\v`, line
   * continuations `\\\n`, and unknown escapes).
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
      const code = ch.charCodeAt(0);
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
      if (isLineBreakCode(code)) {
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
        // ECMAScript TV normalization: CR and CRLF normalize to LF inside template literals.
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

  /** Consumes a simple TypeScript type reference after `satisfies` (e.g. `SharedSchema` or `Record<string, unknown>`). */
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
    // Allow optional `as const` or `satisfies TypeRef` TypeScript assertions cleanly.
    if (this.matchKeyword("as")) {
      this.skipTrivia();
      if (!this.matchKeyword("const")) {
        this.fail("SHARED_SCHEMA_NON_LITERAL", "Only `as const` is allowed after a literal declaration.");
      }
      sawNewline = this.skipTrivia();
    } else if (this.matchKeyword("satisfies")) {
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
    // Allow automatic semicolon insertion ONLY if a line break precedes a fresh top-level statement keyword.
    if (sawNewline && STATEMENT_START_RE.test(this.src.slice(this.pos, this.pos + 16))) {
      return;
    }

    this.fail(
      "SHARED_SCHEMA_NON_LITERAL",
      `Unexpected trailing token "${next}" after literal declaration (expressions are forbidden).`,
    );
  }
}

type TopLevelExportHit =
  | {
      readonly kind: "const_literal";
      readonly name: string;
      readonly valueStart: number;
      readonly exportPos: number;
    }
  | {
      readonly kind: "forbidden_export";
      readonly name: string;
      readonly message: string;
      readonly exportPos: number;
    };

function skipTriviaAt(src: string, pos: number): number {
  const len = src.length;
  let i = pos;
  while (i < len) {
    const ch = src.charCodeAt(i);
    if (ch === 32 || ch === 9 || isLineBreakCode(ch) || ch === 0xfeff) {
      i++;
    } else if (ch === 47 && src.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < len && !isLineBreakCode(src.charCodeAt(i))) i++;
    } else if (ch === 47 && src.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i + 1 < len && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) i++;
      i = Math.min(len, i + 2);
    } else {
      break;
    }
  }
  return i;
}

function readIdentAt(src: string, pos: number): { name: string; end: number; hasEscape: boolean } | null {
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
    if (src[i] === "\\") {
      i += 2;
      continue;
    }
    if (src[i] === q) return i + 1;
    i++;
  }
  return src.length;
}

function scanTypeAnnotationUntilEquals(src: string, pos: number): number {
  let i = pos;
  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  while (i < src.length) {
    i = skipTriviaAt(src, i);
    if (i >= src.length) return -1;
    const ch = src[i]!;
    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(src, i);
      continue;
    }
    if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      if (ch === "=" && src[i + 1] !== ">") return i;
      if (ch === ";") return -1;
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
  return -1;
}

/**
 * Scans top-level ESM `export` statements while accurately tracking comments, strings,
 * nested template literals (`${`...`}`), regex literals, and block depth.
 *
 * Accepts ONLY standalone `export const <name> [: Type] = <literal>` for declaration names
 * (`shared`, `wake`, `fallbackTemplate`, `catalogVersion`) and actively flags bypasses like
 * `export let shared`, `export { x as shared }`, `export const a = 1, shared = ...`,
 * `export const { shared } = ...`, `export function shared`, and `export * from ...`.
 */
function findTopLevelDeclarationExports(source: string): TopLevelExportHit[] {
  const hits: TopLevelExportHit[] = [];
  const len = source.length;
  let i = 0;
  let depth = 0;
  const templateBraceDepths: number[] = [];
  let prevSigChar = "";
  let prevWord = "";

  const canPrecedeRegex = (): boolean =>
    prevSigChar === "" ||
    "([{,;:?=!&|+-*%^~<>".includes(prevSigChar) ||
    REGEX_PRECEDING_KEYWORDS.has(prevWord);

  while (i < len) {
    const ch = source[i]!;

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\ufeff") {
      i++;
      continue;
    }

    // Comments
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && !isLineBreakCode(source.charCodeAt(i))) i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i = Math.min(len, i + 2);
      continue;
    }

    // Regex literal
    if (ch === "/" && canPrecedeRegex()) {
      i++;
      let inClass = false;
      while (i < len) {
        const rc = source[i]!;
        if (rc === "\\") {
          i += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          i++;
          while (i < len && /[a-z]/i.test(source[i]!)) i++;
          break;
        } else if (isLineBreakCode(rc.charCodeAt(0))) {
          break;
        }
        i++;
      }
      prevSigChar = "/";
      prevWord = "";
      continue;
    }

    // Quoted strings
    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(source, i);
      prevSigChar = ch;
      prevWord = "";
      continue;
    }

    // Template literal start or continuation after `${...}`
    if (ch === "`") {
      i++;
      while (i < len) {
        const tc = source[i]!;
        if (tc === "\\") {
          i += 2;
          continue;
        }
        if (tc === "`") {
          i++;
          break;
        }
        if (tc === "$" && source[i + 1] === "{") {
          templateBraceDepths.push(depth);
          depth++;
          i += 2;
          prevSigChar = "{";
          prevWord = "";
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === "{" || ch === "(" || ch === "[") {
      depth++;
      prevSigChar = ch;
      prevWord = "";
      i++;
      continue;
    }
    if (ch === "}" || ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      i++;
      // If closing a `${...}` inside a template literal, immediately resume scanning template text.
      if (
        ch === "}" &&
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === depth
      ) {
        templateBraceDepths.pop();
        while (i < len) {
          const tc = source[i]!;
          if (tc === "\\") {
            i += 2;
            continue;
          }
          if (tc === "`") {
            i++;
            prevSigChar = "`";
            prevWord = "";
            break;
          }
          if (tc === "$" && source[i + 1] === "{") {
            templateBraceDepths.push(depth);
            depth++;
            i += 2;
            prevSigChar = "{";
            prevWord = "";
            break;
          }
          i++;
        }
        continue;
      }
      prevSigChar = ch;
      prevWord = "";
      continue;
    }

    // Identifiers & top-level `export` inspection
    if (IDENT_START_RE.test(ch)) {
      const ident = readIdentAt(source, i)!;
      if (depth === 0 && ident.name === "export") {
        const exportPos = i;
        let p = skipTriviaAt(source, ident.end);

        // `export * ...` (wildcard re-exports disallowed in single-file Sprouts)
        if (source[p] === "*") {
          hits.push({
            kind: "forbidden_export",
            name: "shared",
            message: "Wildcard `export *` re-exports are not allowed in Sprout modules.",
            exportPos,
          });
          i = p + 1;
          prevSigChar = "*";
          prevWord = "";
          continue;
        }

        // `export { ... }` (check every exported binding/alias)
        if (source[p] === "{") {
          const closeBrace = scanExportSpecifiers(source, p, exportPos, hits);
          i = closeBrace;
          prevSigChar = "}";
          prevWord = "";
          continue;
        }

        const kw = readIdentAt(source, p);
        if (kw) {
          // Pure TS type-only exports have zero runtime effect.
          if (kw.name === "type" || kw.name === "interface" || kw.name === "declare") {
            i = kw.end;
            prevSigChar = "";
            prevWord = kw.name;
            continue;
          }

          if (kw.name === "const") {
            p = skipTriviaAt(source, kw.end);
            // Destructuring `export const { shared } = ...` or `export const [shared] = ...`
            if (source[p] === "{" || source[p] === "[") {
              scanDestructuredExportNames(source, p, exportPos, hits);
              i = kw.end;
              prevSigChar = "";
              prevWord = "const";
              continue;
            }
            const varName = readIdentAt(source, p);
            if (varName) {
              if (varName.hasEscape) {
                hits.push({
                  kind: "forbidden_export",
                  name: "shared",
                  message: "Unicode-escaped export identifiers are not allowed in Sprout modules.",
                  exportPos,
                });
                i = varName.end;
                prevSigChar = "";
                prevWord = "";
                continue;
              }
              if (DECLARATION_EXPORTS.has(varName.name)) {
                let eqPos = skipTriviaAt(source, varName.end);
                if (source[eqPos] === ":") {
                  eqPos = scanTypeAnnotationUntilEquals(source, eqPos + 1);
                }
                if (eqPos !== -1 && source[eqPos] === "=" && source[eqPos + 1] !== "=") {
                  hits.push({
                    kind: "const_literal",
                    name: varName.name,
                    valueStart: eqPos + 1,
                    exportPos,
                  });
                  i = eqPos + 1;
                  prevSigChar = "=";
                  prevWord = "";
                  continue;
                }
                hits.push({
                  kind: "forbidden_export",
                  name: varName.name,
                  message: `\`export const ${varName.name}\` must be initialized with a static literal.`,
                  exportPos,
                });
                i = varName.end;
                prevSigChar = "";
                prevWord = varName.name;
                continue;
              }
              // Non-declaration `export const a = 1, shared = ...` — inspect comma-separated declarators!
              scanAdditionalDeclarators(source, varName.end, exportPos, hits);
            }
          } else if (
            kw.name === "let" ||
            kw.name === "var" ||
            kw.name === "function" ||
            kw.name === "class" ||
            kw.name === "async"
          ) {
            let np = skipTriviaAt(source, kw.end);
            if (kw.name === "async") {
              const fnKw = readIdentAt(source, np);
              if (fnKw?.name === "function") np = skipTriviaAt(source, fnKw.end);
            }
            if (source[np] === "*") np = skipTriviaAt(source, np + 1);
            if (source[np] === "{" || source[np] === "[") {
              scanDestructuredExportNames(source, np, exportPos, hits);
            } else {
              const target = readIdentAt(source, np);
              if (target && (target.hasEscape || DECLARATION_EXPORTS.has(target.name))) {
                hits.push({
                  kind: "forbidden_export",
                  name: target.hasEscape ? "shared" : target.name,
                  message: target.hasEscape
                    ? "Unicode-escaped export identifiers are not allowed in Sprout modules."
                    : `\`${target.name}\` must be declared with a standalone \`export const ${target.name} = <literal>\`.`,
                  exportPos,
                });
              } else if (target && (kw.name === "let" || kw.name === "var")) {
                scanAdditionalDeclarators(source, target.end, exportPos, hits);
              }
            }
          }
        }
      }
      prevWord = ident.name;
      prevSigChar = ident.name[ident.name.length - 1]!;
      i = ident.end;
      continue;
    }

    prevSigChar = ch;
    prevWord = "";
    i++;
  }

  return hits;
}

/** Scans `export { a, b as shared, "wake" as shared }` and rejects any declaration export alias. */
function scanExportSpecifiers(
  source: string,
  bracePos: number,
  exportPos: number,
  hits: TopLevelExportHit[],
): number {
  let i = bracePos + 1;
  while (i < source.length) {
    i = skipTriviaAt(source, i);
    if (i >= source.length) return source.length;
    if (source[i] === "}") return i + 1;

    // Optional `type` modifier on an individual specifier: `export { type shared }`
    const maybeType = readIdentAt(source, i);
    let isTypeSpec = false;
    if (maybeType?.name === "type") {
      const afterType = skipTriviaAt(source, maybeType.end);
      const nextCh = source[afterType];
      if (nextCh && nextCh !== "," && nextCh !== "}" && !source.startsWith("as", afterType)) {
        isTypeSpec = true;
        i = afterType;
      }
    }

    let localName: string | null = null;
    let sawEscape = false;
    if (source[i] === '"' || source[i] === "'") {
      const end = scanQuotedStringEnd(source, i);
      const rawStr = source.slice(i + 1, Math.max(i + 1, end - 1));
      if (rawStr.includes("\\")) sawEscape = true;
      localName = rawStr;
      i = end;
    } else {
      const id = readIdentAt(source, i);
      if (id) {
        localName = id.name;
        if (id.hasEscape) sawEscape = true;
        i = id.end;
      } else {
        i++;
        continue;
      }
    }

    i = skipTriviaAt(source, i);
    let exportedName = localName;
    const maybeAs = readIdentAt(source, i);
    if (maybeAs?.name === "as") {
      i = skipTriviaAt(source, maybeAs.end);
      if (source[i] === '"' || source[i] === "'") {
        const end = scanQuotedStringEnd(source, i);
        const rawStr = source.slice(i + 1, Math.max(i + 1, end - 1));
        if (rawStr.includes("\\")) sawEscape = true;
        exportedName = rawStr;
        i = end;
      } else {
        const alias = readIdentAt(source, i);
        if (alias) {
          exportedName = alias.name;
          if (alias.hasEscape) sawEscape = true;
          i = alias.end;
        }
      }
    }

    if (!isTypeSpec && (sawEscape || (exportedName && DECLARATION_EXPORTS.has(exportedName)))) {
      hits.push({
        kind: "forbidden_export",
        name: exportedName && DECLARATION_EXPORTS.has(exportedName) ? exportedName : "shared",
        message: sawEscape
          ? "Escaped export specifier names are not allowed in Sprout modules."
          : `Re-exporting \`${exportedName}\` via \`export { ... }\` is forbidden; use a standalone \`export const ${exportedName} = <literal>\`.`,
        exportPos,
      });
    }

    i = skipTriviaAt(source, i);
    if (source[i] === ",") i++;
  }
  return source.length;
}

/** Rejects destructured exports like `export const { shared } = obj` or `export const { x: shared } = obj`. */
function scanDestructuredExportNames(
  source: string,
  startPos: number,
  exportPos: number,
  hits: TopLevelExportHit[],
): void {
  const open = source[startPos]!;
  const close = open === "{" ? "}" : "]";
  let depth = 1;
  let i = startPos + 1;
  while (i < source.length && depth > 0) {
    i = skipTriviaAt(source, i);
    if (i >= source.length) return;
    const ch = source[i]!;
    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(source, i);
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) depth--;
    else if (IDENT_START_RE.test(ch) || ch === "\\") {
      const id = readIdentAt(source, i);
      if (!id) {
        i++;
        continue;
      }
      if (id.hasEscape || DECLARATION_EXPORTS.has(id.name)) {
        hits.push({
          kind: "forbidden_export",
          name: id.hasEscape ? "shared" : id.name,
          message: id.hasEscape
            ? "Unicode-escaped export identifiers are not allowed in Sprout modules."
            : `Destructured export of \`${id.name}\` is forbidden; use a standalone \`export const ${id.name} = <literal>\`.`,
          exportPos,
        });
      }
      i = id.end;
      continue;
    }
    i++;
  }
}

/** Rejects multi-declarator exports like `export const foo = 1, shared = ...`. */
function scanAdditionalDeclarators(
  source: string,
  startPos: number,
  exportPos: number,
  hits: TopLevelExportHit[],
): void {
  let i = startPos;
  let depth = 0;
  const tplDepths: number[] = [];
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && !isLineBreakCode(source.charCodeAt(i))) i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i + 1 < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i = Math.min(source.length, i + 2);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(source, i);
      continue;
    }
    if (ch === "`") {
      i++;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === "`") {
          i++;
          break;
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          tplDepths.push(depth);
          depth++;
          i += 2;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}" || ch === ")" || ch === "]") {
      if (depth === 0) return;
      depth--;
      i++;
      if (ch === "}" && tplDepths.length > 0 && tplDepths[tplDepths.length - 1] === depth) {
        tplDepths.pop();
        while (i < source.length) {
          if (source[i] === "\\") {
            i += 2;
            continue;
          }
          if (source[i] === "`") {
            i++;
            break;
          }
          if (source[i] === "$" && source[i + 1] === "{") {
            tplDepths.push(depth);
            depth++;
            i += 2;
            break;
          }
          i++;
        }
      }
      continue;
    }
    if (depth === 0) {
      if (ch === ";") return;
      if (isLineBreakCode(ch.charCodeAt(0))) {
        const afterNl = skipTriviaAt(source, i + 1);
        if (STATEMENT_START_RE.test(source.slice(afterNl, afterNl + 16))) return;
      }
      if (ch === ",") {
        const nextPos = skipTriviaAt(source, i + 1);
        if (source[nextPos] === "{" || source[nextPos] === "[") {
          scanDestructuredExportNames(source, nextPos, exportPos, hits);
        } else {
          const nextId = readIdentAt(source, nextPos);
          if (nextId && (nextId.hasEscape || DECLARATION_EXPORTS.has(nextId.name))) {
            hits.push({
              kind: "forbidden_export",
              name: nextId.hasEscape ? "shared" : nextId.name,
              message: nextId.hasEscape
                ? "Unicode-escaped export identifiers are not allowed in Sprout modules."
                : `\`${nextId.name}\` must be declared in its own standalone \`export const ${nextId.name} = <literal>\` statement.`,
              exportPos,
            });
          }
        }
      }
    }
    i++;
  }
}

/**
 * Pure static extractor for Sprout V2 declarations (`shared`, `wake`,
 * `fallbackTemplate`, `catalogVersion`). Executes ZERO author code and
 * depends ONLY on `@sprout/protocol` (safe to run directly on the Raft server).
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
  if (source.length > MAX_SOURCE_BYTES) {
    return {
      ok: false,
      declaration: { shared: {} },
      hasSharedExport: false,
      diagnostics: [
        {
          path: "source",
          code: "SOURCE_TOO_LARGE",
          message: `Sprout source exceeds maximum allowed length (${MAX_SOURCE_BYTES} chars).`,
        },
      ],
    };
  }

  const diagnostics: ExtractDiagnostic[] = [];
  const found = findTopLevelDeclarationExports(source);
  const seenNames = new Set<string>();

  let rawShared: unknown;
  let hasSharedExport = false;
  let rawWake: unknown;
  let fallbackTemplate: string | undefined;
  let catalogVersion: string | undefined;

  for (const hit of found) {
    if (hit.kind === "forbidden_export") {
      const pos = lineColAt(source, hit.exportPos);
      diagnostics.push({
        path: hit.name,
        code: "SHARED_SCHEMA_NON_LITERAL",
        message: hit.message,
        ...pos,
      });
      continue;
    }

    if (seenNames.has(hit.name)) {
      const pos = lineColAt(source, hit.exportPos);
      diagnostics.push({
        path: hit.name,
        code: "DUPLICATE_EXPORT",
        message: `Duplicate \`export const ${hit.name}\` declaration.`,
        ...pos,
      });
      continue;
    }
    seenNames.add(hit.name);

    const parser = new LiteralParser(source, hit.valueStart);
    let value: unknown;
    try {
      value = parser.parseValue();
      parser.assertStatementEnd();
    } catch (err) {
      const e = err as { code?: string; message?: string; line?: number; column?: number };
      diagnostics.push({
        path: hit.name,
        code: e.code ?? "SHARED_SCHEMA_NON_LITERAL",
        message: e.message ?? `Failed to parse static literal for \`${hit.name}\`.`,
        ...(e.line !== undefined ? { line: e.line, column: e.column } : {}),
      });
      continue;
    }

    if (hit.name === "shared") {
      hasSharedExport = true;
      rawShared = value;
    } else if (hit.name === "wake") {
      rawWake = value;
    } else if (hit.name === "fallbackTemplate") {
      if (
        typeof value !== "string" ||
        hasLoneSurrogate(value) ||
        countCodePoints(value) > MAX_FALLBACK_TEMPLATE_CODE_POINTS
      ) {
        const pos = lineColAt(source, hit.exportPos);
        diagnostics.push({
          path: "fallbackTemplate",
          code: "INVALID_FALLBACK_TEMPLATE",
          message: `\`export const fallbackTemplate\` must be a valid Unicode string literal (<= ${MAX_FALLBACK_TEMPLATE_CODE_POINTS} code points).`,
          ...pos,
        });
      } else {
        fallbackTemplate = value;
      }
    } else if (hit.name === "catalogVersion") {
      if (typeof value !== "string" || !CATALOG_VERSION_RE.test(value)) {
        const pos = lineColAt(source, hit.exportPos);
        diagnostics.push({
          path: "catalogVersion",
          code: "INVALID_CATALOG_VERSION",
          message:
            '`export const catalogVersion` must be a valid version identifier string (e.g. "raft-ui@1").',
          ...pos,
        });
      } else {
        catalogVersion = value;
      }
    }
  }

  let shared: SharedSchema = {};
  if (hasSharedExport) {
    const schemaCheck = validateSharedSchema(rawShared);
    if (!schemaCheck.ok) {
      diagnostics.push(...schemaCheck.diagnostics);
    } else {
      shared = rawShared as SharedSchema;
    }
  }

  let wake: readonly WakeRule[] | undefined;
  if (rawWake !== undefined) {
    const wakeCheck = validateWakeRules(shared, rawWake);
    if (!wakeCheck.ok) {
      diagnostics.push(...wakeCheck.diagnostics);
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
  };
}
