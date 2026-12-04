import { transform } from "sucrase";
import { extractSproutDeclaration } from "./extract.js";
import type { ExtractDeclarationResult } from "./extract.js";

export interface SourcePosition {
  readonly line: number;
  readonly column: number;
}

export interface CompileSproutResult {
  readonly ok: boolean;
  readonly code: string | null;
  readonly declaration: ExtractDeclarationResult["declaration"];
  readonly hasSharedExport: boolean;
  readonly error?: {
    readonly code: "COMPILE_ERROR" | "SHARED_SCHEMA_ERROR";
    readonly message: string;
    readonly line?: number;
    readonly column?: number;
  };
  readonly diagnostics: ExtractDeclarationResult["diagnostics"];
}

const SUCRASE_PREAMBLE =
  '"use strict";Object.defineProperty(exports, "__esModule", {value: true});';

const MAX_SOURCE_BYTES = 512_000;

/**
 * Pure, stateless TSX/JSX -> QuickJS-ready JavaScript compiler backed by upstream `sucrase`.
 *
 * Preserves 1:1 line numbering so QuickJS stack traces map directly back to author source.
 * Emits `__h(Tag, props, ...children)` and `__F` for fragments so author variables named `h`
 * never shadow JSX creation.
 */
export function compileStrict(source: string): string {
  if (typeof source !== "string") {
    throw new TypeError("Sprout source must be a string.");
  }
  if (source.length > MAX_SOURCE_BYTES) {
    throw new RangeError(`Sprout source exceeds maximum allowed length (${MAX_SOURCE_BYTES} chars).`);
  }
  const result = transform(source, {
    transforms: ["typescript", "jsx", "imports"],
    jsxRuntime: "classic",
    jsxPragma: "__h",
    jsxFragmentPragma: "__F",
    production: true,
    disableESTransforms: true,
    keepUnusedImports: true,
  });

  let code = result.code;
  if (code.startsWith(SUCRASE_PREAMBLE)) {
    code = code.slice(SUCRASE_PREAMBLE.length);
  }
  return code;
}

/**
 * Extracts and validates static top-level declarations (`shared`, `wake`,
 * `fallbackTemplate`, `catalogVersion`) without executing author code, then
 * compiles the TSX source strictly.
 */
export function compileSprout(source: string): CompileSproutResult {
  const extracted = extractSproutDeclaration(source);
  if (!extracted.ok) {
    const first = extracted.diagnostics[0];
    return {
      ok: false,
      code: null,
      declaration: extracted.declaration,
      hasSharedExport: extracted.hasSharedExport,
      error: {
        code: "SHARED_SCHEMA_ERROR",
        message: first ? `${first.path}: ${first.message}` : "Invalid Sprout declaration.",
        ...(first?.line !== undefined ? { line: first.line, column: first.column } : {}),
      },
      diagnostics: extracted.diagnostics,
    };
  }

  try {
    const code = compileStrict(source);
    return {
      ok: true,
      code,
      declaration: extracted.declaration,
      hasSharedExport: extracted.hasSharedExport,
      diagnostics: [],
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const pos = /\((\d+):(\d+)\)/.exec(message);
    return {
      ok: false,
      code: null,
      declaration: extracted.declaration,
      hasSharedExport: extracted.hasSharedExport,
      error: {
        code: "COMPILE_ERROR",
        message,
        ...(pos ? { line: Number(pos[1]), column: Number(pos[2]) } : {}),
      },
      diagnostics: [],
    };
  }
}

/**
 * Maps a compiled QuickJS error line/column back to the author TSX source.
 * Because `sucrase` preserves newlines 1:1, line numbers align directly.
 */
export function sourcePositionOf(
  source: string,
  line: number,
  column = 1,
): SourcePosition | null {
  if (!Number.isInteger(line) || line < 1) return null;
  const lines = source.split("\n");
  if (line > lines.length) return null;
  const clampedCol = Math.max(1, Math.min(column, (lines[line - 1]?.length ?? 0) + 1));
  return { line, column: clampedCol };
}
