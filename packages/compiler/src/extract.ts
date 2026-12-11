/**
 * Zero-execution static file-header declaration extractor (`@sprout-build/compiler/extract`).
 * Stays 100% free of the Sucrase TSX parser/emitter for lightweight server-side use.
 */
export { extractSproutDeclaration } from "./extract/extractDeclaration.js";
export type { ExtractDeclarationResult, ExtractDiagnostic } from "./extract/lexer.js";
