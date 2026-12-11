import { compileSprout, extractSproutDeclaration } from "@sprout-build/compiler";
import { computeSourceHash } from "@sprout-build/protocol";
import type { Diagnostic } from "../types.js";
import {
  errorFrom,
  finalizeFrame,
  flushCallbacks,
  invalidateSandbox,
  withActiveSandbox,
} from "./sandboxHost.js";
import {
  applyDeclaration,
  buildGuestSharedPayloadJson,
  restoreSharedState,
  snapshotSharedState,
} from "./sharedOps.js";
import { flushPendingDiagnostics } from "./state.js";
import type { RuntimeState } from "./state.js";
import { isInterruptedSandboxError } from "./types.js";
import type { SproutRuntimeUpdateResult } from "./types.js";

/**
 * Compiles and executes Sprout V2 TSX source (strict or streaming).
 * Strict mode (`streaming: false`, default) uses `compileSprout` (header-only static extraction
 * + strict Sucrase compilation) and surfaces `DECLARATION_AFTER_HEADER` / `SHARED_SCHEMA_ERROR`.
 */
export function executeUpdateSource(
  s: RuntimeState,
  source: string,
  opts: { streaming?: boolean } = {},
): SproutRuntimeUpdateResult {
  if (s.disposed) {
    return { frame: null, declaration: s.currentDeclaration, diagnostics: [] };
  }
  if (s.sandboxDepth > 0) {
    const error = {
      code: "RUNTIME_ERROR" as const,
      message: "Re-entrant updateSource() is not allowed while the sandbox is executing.",
    };
    return {
      frame: s.lastFrame,
      declaration: s.currentDeclaration,
      error,
      diagnostics: [{ code: error.code, message: error.message }],
    };
  }

  s.pendingDiagnostics = [];
  const wantStreaming = opts.streaming === true;

  if (wantStreaming) {
    const prevStreaming = s.streaming;
    const prevDecl = s.currentDeclaration;
    const prevState = {
      declaration: s.currentDeclaration,
      compileDiagnostics: s.compileDiagnostics,
      compiledCode: s.compiledCode,
      strictSource: s.strictSource,
      strictSourceHash: s.strictSourceHash,
      confirmedSnapshot: s.confirmedSnapshot,
      shared: snapshotSharedState(s),
    };
    s.streaming = true;
    const extracted = extractSproutDeclaration(source);
    const schemaCancelEffects: Array<() => void> = [];
    if (extracted.ok) {
      applyDeclaration(s, extracted.declaration, [], schemaCancelEffects);
    }
    let compiled;
    try {
      compiled = s.streamCompiler.update(source);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const pos = /\((\d+):(\d+)\)/.exec(message);
      const error = {
        code: "COMPILE_ERROR" as const,
        message,
        ...(pos ? { line: Number(pos[1]), column: Number(pos[2]) } : {}),
      };
      s.currentDeclaration = prevState.declaration;
      s.compileDiagnostics = prevState.compileDiagnostics;
      s.confirmedSnapshot = prevState.confirmedSnapshot;
      restoreSharedState(s, prevState.shared);
      s.streaming = s.compiledCode === null ? true : prevStreaming;
      return {
        frame: s.lastFrame,
        declaration: s.currentDeclaration,
        error,
        diagnostics: [
          ...flushPendingDiagnostics(s),
          { code: error.code, message: error.message },
        ],
      };
    }
    s.lastImports = compiled.imports ?? [];
    if (!compiled.hasDefault || !compiled.code) {
      flushCallbacks(s, schemaCancelEffects, { stopOnDispose: true });
      return {
        frame: s.lastFrame,
        declaration: s.currentDeclaration,
        imports: compiled.imports,
        diagnostics: flushPendingDiagnostics(s),
      };
    }
    if (
      prevStreaming &&
      !compiled.changed &&
      s.lastFrame !== null &&
      s.compiledCode === compiled.code &&
      s.currentDeclaration === prevDecl &&
      !s.staleWhileEvicted &&
      schemaCancelEffects.length === 0
    ) {
      return {
        frame: s.lastFrame,
        declaration: s.currentDeclaration,
        imports: compiled.imports,
        diagnostics: s.lastFrame.diagnostics ?? [],
      };
    }
    s.compiledCode = compiled.code;
    s.strictSource = undefined;
    s.strictSourceHash = undefined;
    try {
      const frame = withActiveSandbox(
        s,
        (sandbox) => {
          sandbox.setSharedV2(buildGuestSharedPayloadJson(s), false);
          sandbox.load(compiled.code, true);
          return finalizeFrame(s, sandbox.render());
        },
        true,
      );
      s.staleWhileEvicted = false;
      s.sandboxRanAfterInitialRender = false;
      s.deferredSyncPending = false;
      flushCallbacks(s, schemaCancelEffects, { stopOnDispose: true });
      return {
        frame,
        declaration: s.currentDeclaration,
        imports: compiled.imports,
        diagnostics: frame.diagnostics ?? [],
      };
    } catch (err) {
      s.currentDeclaration = prevState.declaration;
      s.compileDiagnostics = prevState.compileDiagnostics;
      s.compiledCode = prevState.compiledCode;
      s.strictSource = prevState.strictSource;
      s.strictSourceHash = prevState.strictSourceHash;
      s.confirmedSnapshot = prevState.confirmedSnapshot;
      restoreSharedState(s, prevState.shared);
      // Keep streaming=true if the previous loaded frame was streaming, else preserve prior flag.
      s.streaming = prevState.compiledCode === null ? true : prevStreaming;
      if (isInterruptedSandboxError(err) || !prevStreaming) {
        // If a failed streaming load ran untrusted module code inside a previously strict sandbox,
        // invalidate the sandbox so failed streaming side effects cannot leak into strict mode.
        invalidateSandbox(s);
      }
      const error = errorFrom(s, err);
      return {
        frame: s.lastFrame,
        declaration: s.currentDeclaration,
        imports: compiled.imports,
        error,
        diagnostics: [
          ...flushPendingDiagnostics(s),
          {
            code: error.code,
            message: error.message,
            ...(error.line !== undefined ? { line: error.line, column: error.column } : {}),
          },
        ],
      };
    }
  }

  // Strict V2 build: header extraction is the single source of truth.
  // Do NOT clear `s.streaming` until strict compile + load + render all succeed!
  const compiled = compileSprout(source);
  if (!compiled.ok || compiled.code === null) {
    const errInfo = compiled.error ?? {
      code: "COMPILE_ERROR" as const,
      message: "Failed to compile Sprout source.",
    };
    const diags: Diagnostic[] =
      compiled.diagnostics.length > 0
        ? compiled.diagnostics.map((d) => ({
            code: errInfo.code,
            message: `${d.path}: ${d.message}`,
            ...(d.line !== undefined ? { line: d.line, column: d.column } : {}),
          }))
        : [
            {
              code: errInfo.code,
              message: errInfo.message,
              ...(errInfo.line !== undefined ? { line: errInfo.line, column: errInfo.column } : {}),
            },
          ];
    return {
      frame: s.lastFrame,
      declaration: s.currentDeclaration,
      imports: compiled.imports,
      error: errInfo,
      diagnostics: diags,
    };
  }
  s.lastImports = compiled.imports ?? [];

  const advisoryDiags: Diagnostic[] = compiled.diagnostics.map((d) => ({
    code: d.code === "DECLARATION_AFTER_HEADER" ? "DECLARATION_AFTER_HEADER" : "SHARED_SCHEMA_ERROR",
    message: d.message,
    ...(d.line !== undefined ? { line: d.line, column: d.column } : {}),
  }));

  // Snapshot committed host state so failed load/render rolls back atomically.
  const prevState = {
    declaration: s.currentDeclaration,
    compileDiagnostics: s.compileDiagnostics,
    compiledCode: s.compiledCode,
    strictSource: s.strictSource,
    strictSourceHash: s.strictSourceHash,
    confirmedSnapshot: s.confirmedSnapshot,
    shared: snapshotSharedState(s),
  };

  const schemaCancelEffects: Array<() => void> = [];
  applyDeclaration(s, compiled.declaration, advisoryDiags, schemaCancelEffects);
  s.compiledCode = compiled.code;
  s.strictSource = source;
  s.strictSourceHash = computeSourceHash(source);

  try {
    const frame = withActiveSandbox(
      s,
      (sandbox) => {
        sandbox.setSharedV2(buildGuestSharedPayloadJson(s), false);
        sandbox.load(compiled.code!, false);
        return finalizeFrame(s, sandbox.render());
      },
      true,
    );
    s.streaming = false;
    s.staleWhileEvicted = false;
    s.sandboxRanAfterInitialRender = false;
    s.deferredSyncPending = false;
    flushCallbacks(s, schemaCancelEffects, { stopOnDispose: true });
    return {
      frame,
      declaration: s.currentDeclaration,
      imports: compiled.imports,
      diagnostics: frame.diagnostics ?? [],
    };
  } catch (err) {
    const error = errorFrom(s, err, source);
    const failedDiags: Diagnostic[] = [
      ...s.compileDiagnostics,
      ...flushPendingDiagnostics(s),
      {
        code: error.code,
        message: error.message,
        ...(error.line !== undefined ? { line: error.line, column: error.column } : {}),
      },
    ];
    s.currentDeclaration = prevState.declaration;
    s.compileDiagnostics = prevState.compileDiagnostics;
    s.compiledCode = prevState.compiledCode;
    s.strictSource = prevState.strictSource;
    s.strictSourceHash = prevState.strictSourceHash;
    s.confirmedSnapshot = prevState.confirmedSnapshot;
    restoreSharedState(s, prevState.shared);
    // Issue #33 #1: ALWAYS invalidate the sandbox on failed strict load/render so partially
    // executed untrusted top-level code can never pollute the surviving live sandbox.
    invalidateSandbox(s);
    return {
      frame: s.lastFrame,
      declaration: s.currentDeclaration,
      imports: compiled.imports,
      error,
      diagnostics: failedDiags,
    };
  }
}
