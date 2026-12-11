/**
 * @sprout-build/compiler V2: tolerant incremental TSX streaming compiler (vendored Sucrase 3.35.1
 * parser fork with deterministic counting-only compile budgets) and zero-exec static
 * file-header declaration extractor (`@sprout-build/compiler/extract`).
 */
export { compileSprout } from "./compile.js";
export type { CompileSproutResult } from "./compile.js";
export {
  MAX_OUTPUT_CHARS,
  MAX_SOURCE_BYTES,
  isCompileBudgetError,
  isSourceOverLimit,
  utf8ByteLength,
} from "./budget.js";
export type { CompileStrictOptions } from "./budget.js";
export { decodeStringLiteral } from "./emit.js";
export { extractSproutDeclaration } from "./extract.js";
export type { ExtractDeclarationResult, ExtractDiagnostic } from "./extract.js";
export {
  StreamCompiler,
  compileStrict,
  compileTolerant,
  sourcePositionOf,
} from "./streamCompiler.js";
export type {
  CellDefinition,
  CellOptions,
  CompiledStatement,
  ImportDescriptor,
  SourcePosition,
  SourcePositionOptions,
  StreamCompileResult,
} from "./streamCompiler.js";
export { streamDisplayText } from "./streamText.js";
