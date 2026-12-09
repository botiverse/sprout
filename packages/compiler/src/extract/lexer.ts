import type { SchemaDiagnostic, SproutDeclaration } from "@sprout/protocol";
import { DECLARATION_EXPORT_NAME, EXTRACT_LIMITS } from "../constants.js";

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

export const DECLARATION_EXPORTS: ReadonlySet<string> = new Set([
  DECLARATION_EXPORT_NAME.SHARED,
  DECLARATION_EXPORT_NAME.WAKE,
  DECLARATION_EXPORT_NAME.CATALOG_VERSION,
  DECLARATION_EXPORT_NAME.FALLBACK_TEMPLATE,
]);

export const MAX_SOURCE_BYTES = EXTRACT_LIMITS.MAX_SOURCE_BYTES;
export const MAX_LITERAL_DEPTH = EXTRACT_LIMITS.MAX_LITERAL_DEPTH;
export const MAX_LITERAL_NODES = EXTRACT_LIMITS.MAX_LITERAL_NODES;
export const MAX_FALLBACK_TEMPLATE_CODE_POINTS = EXTRACT_LIMITS.MAX_FALLBACK_TEMPLATE_CODE_POINTS;
export const MAX_HEADER_TYPE_DEPTH = EXTRACT_LIMITS.MAX_HEADER_TYPE_DEPTH;

export const CATALOG_VERSION_RE = /^[a-zA-Z0-9._/@-]{1,128}$/;

export const NUMBER_STICKY_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
export const IDENT_START_RE = /[A-Za-z_$]/;
export const IDENT_CONT_RE = /[A-Za-z0-9_$]/;
export const ASI_FORBIDDEN_CONTINUATION = new Set([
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
export const TYPE_PREFIX_KEYWORDS = new Set([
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

export function isHorizontalWhitespace(code: number): boolean {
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

export function isLineBreakCode(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

/** Precomputed line-start table for O(log L) offset -> (line, column) lookup (P1-10). */
export class LineIndex {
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

export function lineColAt(src: string, index: number): { line: number; column: number } {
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

export function skipTriviaAt(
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

export function readIdentAt(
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

export function scanQuotedStringEnd(src: string, pos: number): number {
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
