import { isCompileBudgetError } from "./budget.js";
import type { CompileStrictOptions } from "./budget.js";
import { extractSproutDeclaration } from "./extract.js";
import type { ExtractDeclarationResult, ExtractDiagnostic } from "./extract.js";
import {
  compileStrict,
  compileStrictWithExports,
  sourcePositionOf,
} from "./streamCompiler.js";
import type { SourcePosition } from "./streamCompiler.js";

export { compileStrict, isCompileBudgetError, sourcePositionOf };
export type { CompileStrictOptions, SourcePosition };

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

const DECLARATION_NAMES = ["shared", "wake", "fallbackTemplate", "catalogVersion"] as const;

/**
 * Best-effort author-DX advisory check: if a declaration name was exported after the file
 * header prologue (either via ES `export` syntax or direct CommonJS `exports.<decl>`),
 * warn the author so accidental post-header exports don't silently go unnoticed.
 *
 * NOTE: This is strictly an authoring diagnostic, NEVER a security boundary — the header
 * extraction result (`extractSproutDeclaration`) is always the single source of truth and
 * neither the server nor the host runtime ever reads `exports.<decl>` from executed code.
 */
function findExportLineCol(source: string, name: string): { line: number; column: number } | null {
  const re = new RegExp(`(?:\\bexport\\s+(?:const|let|var|function|class)\\s+${name}\\b|\\bexports\\.${name}\\s*=)`);
  const match = re.exec(source);
  if (!match) return null;
  let line = 1;
  let column = 1;
  for (let i = 0; i < match.index; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return { line, column };
}

function detectIgnoredPostHeaderExports(
  source: string,
  compiledCode: string,
  exportedNames: ReadonlySet<string>,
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
    if (
      exportedNames.has(name) ||
      directAssign.test(compiledCode) ||
      defineProp.test(compiledCode)
    ) {
      const lc = findExportLineCol(source, name);
      advisory.push({
        path: name,
        code: "DECLARATION_AFTER_HEADER",
        message: `\`${name}\` was exported after the file header and is ignored; declare \`export const ${name} = <literal>\` at the top of the file (only comments, imports, and type/interface declarations may precede it).`,
        ...(lc ? { line: lc.line, column: lc.column } : {}),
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
    const { code, exportedNames } = compileStrictWithExports(source);
    const advisory = detectIgnoredPostHeaderExports(source, code, exportedNames, extracted);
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
