# genui (working name)

Generative UI as a library: an agent writes JSX; a tolerant streaming compiler turns the
partial source into JS; a QuickJS sandbox runs a small React-like guest runtime and emits
a JSON tree; the host renders it. This repository is being extracted from a prototype
(slock repo, branch `agent/kirby/genui-exploration`, commit `64956a559d`,
`packages/web/src/features/genui`).

**Step 1 (this state): the two pieces that were portable as they are, moved without
changes.** Every source file under `packages/*/src` except the two `index.ts` files is
byte-identical to the prototype file it came from.

Architecture rule: core packages do not depend on React DOM, raft-ui, the Raft app,
sockets or message ids.

## Packages

| Package | What it is | Runtime dependencies |
|---|---|---|
| `@genui/compiler` (`packages/compiler`) | The tolerant streaming JSX compiler: `StreamCompiler` (`update(source)` per chunk; statements that cannot change are read once; optional cells mode), `compileTolerant`, `compileStrict` (one-shot, completes nothing), and `streamDisplayText` (what to draw of a message whose fence line is still arriving). Includes the vendored fork of the sucrase 3.35.1 parser (`src/sucrase`, with its `LICENSE` and `VENDORED.txt`). Pure string -> string: no DOM, no Node APIs; it typechecks with `lib: ["ES2022"]` and no `types`. | none |
| `@genui/runtime` (`packages/runtime`) | The guest runtime (`SANDBOX_RUNTIME`, one ES2020 string evaluated in each QuickJS context: `h`, hooks, tree emit, handler table, timers, cells/references, shared state) and the web host on quickjs-emscripten (`initEngine`, `createBlock` -> `SandboxBlock`: load / loadParts / render / dispatch / tick / schedule / loadShared, with the prototype's limits: 32 MB memory, 256 KB stack, 50 ms per call, 2000 ms for context start), plus `TickBudget`. | `quickjs-emscripten-core`, `@jitl/quickjs-wasmfile-release-sync`, `@jitl/quickjs-asmjs-mjs-release-sync`, all `0.32.0` (the prototype's versions) |

The names `@genui/*` are placeholders; both packages are `private: true`.

## Build

```sh
pnpm install
pnpm -r run build        # or: cd packages/<name> && pnpm run build
```

- `packages/compiler/dist/index.js` (ESM, one file) and `*.d.ts`.
- `packages/compiler/dist/compiler.iife.js` (es2020, one file, also `compiler.iife.min.js`):
  an IIFE that sets the global `GenUICompiler` (`{ StreamCompiler, compileStrict,
  compileTolerant, streamDisplayText }`). This is the file a non-JS host (Kotlin) loads
  into QuickJS.
- `packages/runtime/dist/index.js` (ESM, one file, the quickjs packages stay external) and `*.d.ts`.

Typecheck (sources and tests): `cd packages/<name> && pnpm exec tsc --noEmit -p tsconfig.json`.

## Test

Vitest, node environment. **Single-worker rule: run one or a few files at a time, with one
worker. Never a bare full run with the default workers, never watch mode.**

```sh
cd packages/compiler
pnpm exec vitest run tests/genuiStreamCompiler.test.ts --maxWorkers=1
pnpm exec vitest run tests/genuiCells.test.ts tests/genuiStreamText.test.ts --maxWorkers=1

cd packages/runtime
pnpm exec vitest run tests/genuiRuntime.test.ts tests/genuiTimers.test.ts tests/genuiSharedState.test.ts --maxWorkers=1
pnpm exec vitest run tests/genuiStreamCompiler.test.ts --maxWorkers=1
```

The two `genuiStreamCompiler` files walk every prefix of every source (about 26 s and
15 s). The runtime tests use the compiler's source through an alias, so no build is needed
first. Fixtures shared by both packages are in `test-fixtures/`.

## Left for later steps

Not in this repository yet (see NOTES.md for the files and the tests that wait for them):

- **Protocol / validator**: the tree format as a schema, `validateTree`, `TreeRefs`
  (the host side of references), limits (`MAX_NODES`, `MAX_DEPTH`), `shareTree`, prop schemas.
- **Session**: the per-block pipeline that `GenUI.tsx` runs today (compile, load, render,
  validate, share, frame gate, tick scheduling, fallbacks), fence detection helpers.
- **Renderers**: the web renderer (React DOM) and the Kotlin one; open mode, CSS scoping, motion.
- **Catalog**: the component registry (raft-ui wrappers, SVG set) and the agent guide generated from it.
- **State / actions**: shared-state store and sockets, `raft.reply` / `raft.openLink` as injected actions.
- A Kotlin binding for the host side (the guest runtime string and `compiler.iife.js` are what it will load).
- The legacy compile path (`compile.ts`, `repair.ts`, npm sucrase) is not taken at all.

## Prototype file -> new location

Prototype paths are relative to `packages/web/` at `64956a559d`.

| Prototype file | New location |
|---|---|
| `src/features/genui/stream/streamCompiler.ts` | `packages/compiler/src/streamCompiler.ts` |
| `src/features/genui/stream/emit.ts` | `packages/compiler/src/emit.ts` |
| `src/features/genui/stream/sucrase/**` (25 files, with `LICENSE`, `VENDORED.txt`) | `packages/compiler/src/sucrase/**` |
| `src/features/genui/streamText.ts` | `packages/compiler/src/streamText.ts` |
| (new) | `packages/compiler/src/index.ts` (re-exports only) |
| `src/features/genui/sandboxRuntime.ts` | `packages/runtime/src/sandboxRuntime.ts` |
| `src/features/genui/sandbox.ts` | `packages/runtime/src/sandbox.ts` |
| `src/features/genui/tickBudget.ts` | `packages/runtime/src/tickBudget.ts` |
| (new) | `packages/runtime/src/index.ts` (re-exports only) |
| `tests/genuiStreamCompiler.test.ts` | `packages/compiler/tests/genuiStreamCompiler.test.ts` (compiler only) and `packages/runtime/tests/genuiStreamCompiler.test.ts` (the test that needs the sandbox) |
| `tests/genuiCells.test.ts` | `packages/compiler/tests/genuiCells.test.ts` (the emitter part) |
| `tests/genuiStreamText.test.ts` | `packages/compiler/tests/genuiStreamText.test.ts` (the `streamDisplayText` part) |
| `tests/genuiRuntime.test.ts` | `packages/runtime/tests/genuiRuntime.test.ts` |
| `tests/genuiTimers.test.ts` | `packages/runtime/tests/genuiTimers.test.ts` |
| `tests/genuiSharedState.test.ts` | `packages/runtime/tests/genuiSharedState.test.ts` (the `useSharedState` part) |
| `src/features/genui/compile.ts` (`compile` only) | `packages/runtime/tests/helpers/legacyCompile.ts` (test helper only) |
| `tests/fixtures/genuiExamples.ts` | `test-fixtures/genuiExamples.ts` |
| `src/features/genui/lab/largeSource.ts` | `test-fixtures/largeSource.ts` |
| `src/features/genui/lab/adversarialSources.ts` | `test-fixtures/adversarialSources.ts` |
