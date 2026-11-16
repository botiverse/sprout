# Notes for step 1 (faithful move)

Source of truth: slock repo, commit `64956a559d`, `packages/web/src/features/genui` and
`packages/web/tests`. Paths below are relative to `packages/web/` there.

## Deviations from the prototype source

Library sources: **none**. Checked with `diff -r` / `cmp` against the files at the commit:

- `packages/compiler/src/{streamCompiler.ts,emit.ts,sucrase/**}` = `src/features/genui/stream/**`, byte-identical (the relative imports between them did not need to change because the directory moved as a whole).
- `packages/compiler/src/streamText.ts`, `packages/runtime/src/{sandboxRuntime.ts,sandbox.ts,tickBudget.ts}`: byte-identical.

New files (not in the prototype):

- `packages/compiler/src/index.ts`: re-exports `StreamCompiler`, `compileTolerant`, `compileStrict`, the types `StreamCompileResult`, `CellOptions`, `CellDefinition`, `CompiledStatement` (everything `streamCompiler.ts` exports) and `streamDisplayText`.
- `packages/runtime/src/index.ts`: `export *` of `sandbox.ts` and `tickBudget.ts`, and `SANDBOX_RUNTIME`.
- Build scripts, `package.json`, `tsconfig*.json`, `vitest.config.ts`.

Things that are not source changes but are choices of this step:

- The IIFE global is named `GenUICompiler` (the name the earlier benchmark, `bench-compiler/compiler-only.ts`, used). It additionally carries `streamDisplayText` because the bundle is built from the package entry.
- `dist/index.js` of each package is bundled by esbuild rather than emitted by tsc: the prototype's imports have no file extensions (`moduleResolution: bundler`), and adding them would have touched every vendored file.
- `tsconfig` flags are the prototype's (`strict`, target ES2022, bundler resolution). The compiler is checked with `lib: ["ES2022"]` and `types: []`; the runtime with `lib: ["ES2022", "DOM"]` because `sandbox.ts` uses `performance.now()` and `console.error`.
- `vitest` resolved to 5.1.0 (`^5.0.3` as in the prototype), `typescript` 6.0.3, `esbuild` 0.28.2. `testTimeout: 0` / `hookTimeout: 0` / `pool: "forks"` as in the prototype's config; `maxWorkers: 1` is also set in the config files.

## Cut dependencies

None were needed: `streamCompiler.ts`, `emit.ts`, the parser fork, `streamText.ts`, `sandboxRuntime.ts`, `sandbox.ts` and `tickBudget.ts` import nothing app-specific at the commit. `sandbox.ts` imports only `quickjs-emscripten-core` (and, dynamically, the two `@jitl` variants) and `./sandboxRuntime`. So no injected interface was introduced.

Kept as it is, to be looked at in later steps (not changed here, because that would be a redesign):

- The guest global is still called `raft` (`raft.reply`, `raft.openLink`), and `BlockCallbacks` still has `onReply` / `onOpenLink`. They are already callbacks injected by the caller, with no import of the app; only the name is app-flavoured.
- `sandbox.ts` keeps module-level state (one shared QuickJS runtime, one deadline) and calls `console.error` when a host callback throws.
- The parser fork keeps module-level singleton state (one parse at a time).

## Left out

- Legacy compile path: `compile.ts` (`compilePartial`), `repair.ts`, the npm `sucrase` dependency. The streaming compiler does not import them. The 9-line `compile` function alone is copied into `packages/runtime/tests/helpers/legacyCompile.ts` because the prototype's runtime tests load their sources with it and the streaming test uses it as the reference; `sucrase@3.35.1` is a devDependency of `@genui/runtime` for that only.
- Everything else in the feature directory (registry, validators, shareTree, frameGate, open mode, CSS scoping, motion, GenUI components, shared-state store, replay, lab): later steps.

## Tests

Changes in ported tests are import paths, plus the removal of the blocks listed as skipped. Test bodies are unchanged.

| Prototype test file | Ported | Skipped, and why |
|---|---|---|
| `tests/genuiStreamCompiler.test.ts` | `compileTolerant` cases, `StreamCompiler` freezing, "every prefix: valid JavaScript, incrementally the same" -> `packages/compiler/tests/`. "every prefix: the tree never shrinks ... the end is the reference's" -> `packages/runtime/tests/` (needs the sandbox; `@genui/compiler` is a devDependency there). | `describe("shareTree")` (2 tests): `shareTree.ts` and the `VNode` type of `registry.tsx` belong to the protocol step. |
| `tests/genuiCells.test.ts` | `describe("the emitter: which elements become cells")` -> `packages/compiler/tests/`. | "every prefix: the tree with cells is the tree without", "cells under state, handlers, effects and timers": their `Streamer` needs `validateTree`, `TreeRefs`, `MissingPartError`, `HOST_COMPONENT_NAMES` (`registry.tsx`, imports React and raft-ui) and `shareTree`. `describe("FrameGate")`: `frameGate.ts` is not in this step. **Consequence: the guest's cells and references (`__c`, `__f`, `__delta`, `cellStats`, `render(true)`) are moved but have no test here until the validator step.** |
| `tests/genuiStreamText.test.ts` | `describe("streamDisplayText")` -> `packages/compiler/tests/`. | "a genui fence in a message that is still arriving": needs react, react-dom/server, react-markdown and `genuiSource.ts`. |
| `tests/genuiRuntime.test.ts` | whole file -> `packages/runtime/tests/`. | - |
| `tests/genuiTimers.test.ts` | whole file -> `packages/runtime/tests/`. | - |
| `tests/genuiSharedState.test.ts` | `describe("useSharedState")` -> `packages/runtime/tests/`. | `describe("genuiBlockIndexAt")`: tests `genuiSource.ts`. |
| `tests/genuiStreaming.test.ts` | - | react-markdown, `genuiSource.ts`, legacy `compilePartial`. |
| `tests/genuiRepair.test.ts` | - | legacy path only. |
| `tests/genuiOpenMode.test.ts` | - | registry, open mode, CSS scoping, motion. |
| `tests/genuiAgentGuide.test.ts` | - | registry and the agent guide. |

Fixtures: `tests/fixtures/genuiExamples.ts` (one import path changed), `lab/largeSource.ts`, `lab/adversarialSources.ts`, copied to `test-fixtures/`. `lab/cellSources.ts` and `lab/labSources.ts` are only used by the skipped parts.

## Test results

Each run as `pnpm exec vitest run <file> --maxWorkers=1` in the package directory (node v24.22.2, vitest 5.1.0).

| File | Tests passed |
|---|---|
| `packages/compiler/tests/genuiStreamCompiler.test.ts` | 57 / 57 (26 s) |
| `packages/compiler/tests/genuiCells.test.ts` | 18 / 18 |
| `packages/compiler/tests/genuiStreamText.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiRuntime.test.ts` | 12 / 12 |
| `packages/runtime/tests/genuiTimers.test.ts` | 9 / 9 |
| `packages/runtime/tests/genuiSharedState.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiStreamCompiler.test.ts` | 13 / 13 (15 s) |

`tsc --noEmit` passes for both packages (sources and tests).

Bundle: `packages/compiler/dist/compiler.iife.js` 271,564 bytes (39,807 gzip); `compiler.iife.min.js` 93,846 bytes (23,457 gzip). Both were loaded once into a QuickJS context (quickjs-emscripten 0.32.0, wasm) by hand: `GenUICompiler.compileStrict` and `new GenUICompiler.StreamCompiler(true, {}).update(...)` gave the outputs the tests expect. That check is not an automated test yet.
