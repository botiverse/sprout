/**
 * @sprout/compiler V2: stateless TSX compiler (upstream sucrase), zero-exec static
 * declaration extractor (@sprout/compiler/extract), and lightweight streaming completion.
 */
export { compileSprout, compileStrict, isCompileBudgetError, sourcePositionOf } from "./compile.js";
export type { CompileSproutResult, CompileStrictOptions, SourcePosition } from "./compile.js";
export { extractSproutDeclaration } from "./extract.js";
export type { ExtractDeclarationResult, ExtractDiagnostic } from "./extract.js";
export { StreamCompiler, compileTolerant, completeStreamingSource } from "./streaming.js";
export type { StreamCompileResult, StreamCompletion } from "./streaming.js";
export { streamDisplayText } from "./streamText.js";
