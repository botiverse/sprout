import {
  FORBIDDEN_IDENTIFIER_NAMES,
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

const DECLARATION_EXPORTS = new Set([
  "shared",
  "wake",
  "fallbackTemplate",
  "catalogVersion",
]);

const MAX_LITERAL_DEPTH = 12;

const STATEMENT_START_RE = /^(?:export|import|const|let|var|function|async|type|interface|class)\b/;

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

  constructor(src: string, startPos: number) {
    this.src = src;
    this.pos = startPos;
  }

  skipTrivia(): void {
    const len = this.src.length;
    while (this.pos < len) {
      const ch = this.src.charCodeAt(this.pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 0xfeff) {
        this.pos++;
      } else if (ch === 47 && this.src.charCodeAt(this.pos + 1) === 47) {
        this.pos += 2;
        while (this.pos < len && this.src.charCodeAt(this.pos) !== 10) this.pos++;
      } else if (ch === 47 && this.src.charCodeAt(this.pos + 1) === 42) {
        this.pos += 2;
        while (
          this.pos + 1 < len &&
          !(this.src.charCodeAt(this.pos) === 42 && this.src.charCodeAt(this.pos + 1) === 47)
        ) {
          this.pos++;
        }
        this.pos = Math.min(len, this.pos + 2);
      } else {
        break;
      }
    }
  }

  fail(code: string, message: string, at = this.pos): never {
    const { line, column } = lineColAt(this.src, at);
    throw { code, message, line, column };
  }

  parseValue(depth = 0): unknown {
    if (depth > MAX_LITERAL_DEPTH) {
      this.fail("SHARED_SCHEMA_DEPTH", `Literal nesting exceeds max depth ${MAX_LITERAL_DEPTH}.`);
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
    if (after && /[A-Za-z0-9_$]/.test(after)) return false;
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
    if (!first || !/[A-Za-z_$]/.test(first)) {
      this.fail("SHARED_SCHEMA_SYNTAX", "Expected property name.");
    }
    this.pos++;
    while (this.pos < this.src.length && /[A-Za-z0-9_$]/.test(this.src[this.pos]!)) {
      this.pos++;
    }
    return this.src.slice(start, this.pos);
  }

  private parseQuotedString(quote: string): string {
    const start = this.pos;
    this.pos++; // opening quote
    let out = "";
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (ch === quote) {
        this.pos++;
        return out;
      }
      if (ch === "\n" || ch === "\r") {
        this.fail("SHARED_SCHEMA_SYNTAX", "Unterminated string literal.", start);
      }
      if (ch === "\\") {
        this.pos++;
        const esc = this.src[this.pos];
        if (esc === undefined) this.fail("SHARED_SCHEMA_SYNTAX", "Unterminated escape sequence.", start);
        this.pos++;
        switch (esc) {
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          case "b":
            out += "\b";
            break;
          case "f":
            out += "\f";
            break;
          case "\\":
          case '"':
          case "'":
          case "/":
            out += esc;
            break;
          case "u": {
            const hex = this.src.slice(this.pos, this.pos + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              this.fail("SHARED_SCHEMA_SYNTAX", `Invalid unicode escape \\u${hex}.`);
            }
            out += String.fromCharCode(Number.parseInt(hex, 16));
            this.pos += 4;
            break;
          }
          default:
            out += esc;
        }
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
        const esc = this.src[this.pos];
        if (esc === undefined) this.fail("SHARED_SCHEMA_SYNTAX", "Unterminated template literal.", start);
        this.pos++;
        out += esc === "n" ? "\n" : esc === "t" ? "\t" : esc === "r" ? "\r" : esc;
      } else {
        out += ch;
        this.pos++;
      }
    }
    this.fail("SHARED_SCHEMA_SYNTAX", "Unterminated template literal.", start);
  }

  private parseNumber(): number {
    const start = this.pos;
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(this.src.slice(start));
    if (!match) {
      this.fail("SHARED_SCHEMA_SYNTAX", "Invalid numeric literal.", start);
    }
    this.pos += match[0].length;
    const num = Number(match[0]);
    if (!Number.isFinite(num)) {
      this.fail("SHARED_SCHEMA_NON_LITERAL", "Number literal must be finite.", start);
    }
    return num;
  }

  /** Verifies that no runtime expression operator trails the literal (e.g. `+ x`, `.map(...)`). */
  assertStatementEnd(): void {
    this.skipTrivia();
    // Allow optional `as const` or `satisfies Type` TypeScript assertions cleanly.
    if (this.matchKeyword("as")) {
      this.skipTrivia();
      if (!this.matchKeyword("const")) {
        this.fail("SHARED_SCHEMA_NON_LITERAL", 'Only `as const` is allowed after a literal declaration.');
      }
      this.skipTrivia();
    } else if (this.matchKeyword("satisfies")) {
      this.skipTrivia();
      while (this.pos < this.src.length && /[A-Za-z0-9_$.<>[\]|&\s]/.test(this.src[this.pos]!)) {
        if (this.src[this.pos] === "\n" || this.src[this.pos] === ";") break;
        this.pos++;
      }
      this.skipTrivia();
    }

    if (this.pos >= this.src.length) return;
    const next = this.src[this.pos]!;
    if (next === ";") {
      this.pos++;
      return;
    }
    // Allow automatic semicolon insertion ONLY if a newline precedes a fresh top-level statement keyword.
    const prevSlice = this.src.slice(0, this.pos);
    const lastNonWs = prevSlice.trimEnd().length;
    const between = this.src.slice(lastNonWs, this.pos);
    if (between.includes("\n") && STATEMENT_START_RE.test(this.src.slice(this.pos))) return;

    this.fail(
      "SHARED_SCHEMA_NON_LITERAL",
      `Unexpected trailing token "${next}" after literal declaration (expressions are forbidden).`,
    );
  }
}

interface TopLevelExportMatch {
  readonly name: string;
  readonly valueStart: number;
  readonly exportPos: number;
}

/**
 * Scans ONLY top-level `export const <name> [: Type] =` sites while accurately skipping
 * nested blocks, strings, template literals, and comments so nested locals never collide.
 */
function findTopLevelDeclarationExports(source: string): TopLevelExportMatch[] {
  const matches: TopLevelExportMatch[] = [];
  const len = source.length;
  let i = 0;
  let depth = 0;

  while (i < len) {
    const ch = source[i]!;
    // Comments
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i = Math.min(len, i + 2);
      continue;
    }
    // Strings & template literals
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      i++;
      while (i < len) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === q) {
          i++;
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
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }

    if (depth === 0 && source.startsWith("export", i)) {
      const before = i > 0 ? source[i - 1] : "";
      const after = source[i + 6] ?? "";
      if ((!before || !/[A-Za-z0-9_$]/.test(before)) && /[\s]/.test(after)) {
        const sub = source.slice(i);
        // Matches: `export const <name> [: <type>] =`
        const m = /^export\s+const\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=\n;]+)?\s*=/.exec(sub);
        if (m && DECLARATION_EXPORTS.has(m[1]!)) {
          matches.push({
            name: m[1]!,
            valueStart: i + m[0].length,
            exportPos: i,
          });
          i += m[0].length;
          continue;
        }
      }
    }
    i++;
  }

  return matches;
}

/**
 * Pure static extractor for Sprout V2 declarations (`shared`, `wake`,
 * `fallbackTemplate`, `catalogVersion`). Executes ZERO author code and
 * depends ONLY on `@sprout/protocol` (safe to run directly on the Raft server).
 */
export function extractSproutDeclaration(source: string): ExtractDeclarationResult {
  const diagnostics: ExtractDiagnostic[] = [];
  const found = findTopLevelDeclarationExports(source);
  const seenNames = new Set<string>();

  let rawShared: unknown;
  let hasSharedExport = false;
  let rawWake: unknown;
  let fallbackTemplate: string | undefined;
  let catalogVersion: string | undefined;

  for (const hit of found) {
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
      if (typeof value !== "string") {
        const pos = lineColAt(source, hit.exportPos);
        diagnostics.push({
          path: "fallbackTemplate",
          code: "INVALID_FALLBACK_TEMPLATE",
          message: "`export const fallbackTemplate` must be a string literal.",
          ...pos,
        });
      } else {
        fallbackTemplate = value;
      }
    } else if (hit.name === "catalogVersion") {
      if (typeof value !== "string" || value.trim().length === 0) {
        const pos = lineColAt(source, hit.exportPos);
        diagnostics.push({
          path: "catalogVersion",
          code: "INVALID_CATALOG_VERSION",
          message: "`export const catalogVersion` must be a non-empty string literal.",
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
