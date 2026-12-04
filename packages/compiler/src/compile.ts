import { transformWithBudget } from "#sucrase-budget";
import { extractSproutDeclaration } from "./extract.js";
import type { ExtractDeclarationResult, ExtractDiagnostic } from "./extract.js";

export interface CompileStrictOptions {
  /** Deterministic parser backtracking limit (defaults to `max(4_000, floor(source.length / 4))`). */
  readonly maxRestores?: number;
  /** Deterministic parser token-work limit (defaults to `max(80_000, source.length * 4)`). */
  readonly maxTokens?: number;
  /** Deterministic transform-phase step limit (defaults to `max(120_000, source.length * 4)`). */
  readonly maxTransformSteps?: number;
  /** Deterministic compiled output-size limit in chars (defaults to `min(2_097_152, max(64_000, source.length * 6))`). */
  readonly maxOutputChars?: number;
}

export function isCompileBudgetError(err: unknown): boolean {
  return (
    err instanceof RangeError &&
    (err as { code?: unknown }).code === "COMPILE_BUDGET_EXCEEDED"
  );
}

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

const MAX_SOURCE_BYTES = 512_000;
const MAX_OUTPUT_CHARS = 2_097_152;
const SUCRASE_PREAMBLE =
  '"use strict";Object.defineProperty(exports, "__esModule", {value: true});';

const DECLARATION_NAMES = ["shared", "wake", "fallbackTemplate", "catalogVersion"] as const;

/**
 * Pure, stateless TSX/JSX -> QuickJS-ready JavaScript compiler backed by upstream `sucrase@3.35.1`
 * instrumented at build time with strictly deterministic, counting-only parser and transform
 * budgets (no wall-clock gating).
 *
 * Preserves 1:1 line numbering so QuickJS stack traces map directly back to author source.
 * Emits `__h(Tag, props, ...children)` and `__F` for fragments so author variables named `h`
 * never shadow JSX creation.
 */
export function compileStrict(source: string, opts: CompileStrictOptions = {}): string {
  if (typeof source !== "string") {
    throw new TypeError("Sprout source must be a string.");
  }
  if (source.length > MAX_SOURCE_BYTES) {
    throw new RangeError(`Sprout source exceeds maximum allowed length (${MAX_SOURCE_BYTES} chars).`);
  }

  const maxRestores =
    typeof opts.maxRestores === "number" && Number.isFinite(opts.maxRestores) && opts.maxRestores > 0
      ? Math.floor(opts.maxRestores)
      : Math.max(4_000, Math.floor(source.length / 4));
  const maxTokens =
    typeof opts.maxTokens === "number" && Number.isFinite(opts.maxTokens) && opts.maxTokens > 0
      ? Math.floor(opts.maxTokens)
      : Math.max(80_000, source.length * 4);
  const maxTransformSteps =
    typeof opts.maxTransformSteps === "number" &&
    Number.isFinite(opts.maxTransformSteps) &&
    opts.maxTransformSteps > 0
      ? Math.floor(opts.maxTransformSteps)
      : Math.max(120_000, source.length * 4);
  const maxOutputChars =
    typeof opts.maxOutputChars === "number" &&
    Number.isFinite(opts.maxOutputChars) &&
    opts.maxOutputChars > 0
      ? Math.floor(opts.maxOutputChars)
      : Math.min(MAX_OUTPUT_CHARS, Math.max(64_000, source.length * 6));

  const result = transformWithBudget(
    source,
    {
      transforms: ["typescript", "jsx", "imports"],
      jsxRuntime: "classic",
      jsxPragma: "__h",
      jsxFragmentPragma: "__F",
      production: true,
      disableESTransforms: true,
      keepUnusedImports: true,
    },
    {
      maxRestores,
      maxTokens,
      maxTransformSteps,
      maxOutputChars,
    },
  );

  let code = result.code;
  if (code.startsWith(SUCRASE_PREAMBLE)) {
    code = code.slice(SUCRASE_PREAMBLE.length);
  }
  return code;
}

/**
 * Best-effort author-DX advisory check: if Sucrase emitted a CommonJS `exports.<decl>`
 * binding for a declaration name that was NOT present in the file header prologue, warn
 * the author so accidental post-header exports don't silently go unnoticed.
 *
 * NOTE: This is strictly an authoring diagnostic, NEVER a security boundary — the header
 * extraction result (`extractSproutDeclaration`) is always the single source of truth and
 * neither the server nor the host runtime ever reads `exports.<decl>` from executed code.
 */
function detectIgnoredPostHeaderExports(
  compiledCode: string,
  extracted: ExtractDeclarationResult,
): ExtractDiagnostic[] {
  const advisory: ExtractDiagnostic[] = [];
  const extractedPresent = new Set<string>();
  if (extracted.hasSharedExport) extractedPresent.add("shared");
  if (extracted.declaration.wake !== undefined) extractedPresent.add("wake");
  if (extracted.declaration.fallbackTemplate !== undefined) extractedPresent.add("fallbackTemplate");
  if (extracted.declaration.catalogVersion !== undefined) extractedPresent.add("catalogVersion");

  for (const name of DECLARATION_NAMES) {
    if (extractedPresent.has(name)) continue;
    const directAssign = new RegExp(`\\bexports\\.${name}\\s*=`);
    const defineProp = new RegExp(`Object\\.defineProperty\\(\\s*exports\\s*,\\s*["']${name}["']`);
    if (directAssign.test(compiledCode) || defineProp.test(compiledCode)) {
      advisory.push({
        path: name,
        code: "DECLARATION_AFTER_HEADER",
        message: `\`${name}\` was exported after the file header and is ignored; declare \`export const ${name} = <literal>\` at the top of the file (only comments, imports, and type/interface declarations may precede it).`,
      });
    }
  }
  return advisory;
}

/**
 * Extracts and validates static file-header declarations (`shared`, `wake`,
 * `fallbackTemplate`, `catalogVersion`) without executing author code, then
 * compiles the TSX source strictly.
 *
 * **SINGLE SOURCE OF TRUTH CONTRACT**:
 * `result.declaration` comes exclusively from `extractSproutDeclaration(source)`.
 * Neither the Raft server nor the host runtime ever reads these four fields from the
 * executed module's `exports`.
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
    const advisory = detectIgnoredPostHeaderExports(code, extracted);
    return {
      ok: true,
      code,
      declaration: extracted.declaration,
      hasSharedExport: extracted.hasSharedExport,
      diagnostics: advisory,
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
