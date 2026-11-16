# genui (working name)

Generative UI as a library: an agent writes JSX; a tolerant streaming compiler turns the
partial source into JS; a QuickJS sandbox runs a small React-like guest runtime and emits
a JSON tree; the host renders it. This repository is being extracted from a prototype
(slock repo, branch `agent/kirby/genui-exploration`, commit `64956a559d`,
`packages/web/src/features/genui`).

**Step 1:** the two pieces that were portable as they are (`@genui/compiler`,
`@genui/runtime`), moved without changes.
**Step 2 (this state):** the tree format as a versioned protocol (`@genui/protocol`,
`genui.tree/1`), the validator (`@genui/validator`), and the guest runtime changed to
emit that format, which is the first intentional behaviour change. `packages/compiler/src`
is still byte-identical to the prototype; what changed in `packages/runtime/src` is listed
in NOTES.md.

Architecture rule: core packages do not depend on React DOM, raft-ui, the Raft app,
sockets or message ids.

## Packages

| Package | What it is | Runtime dependencies |
|---|---|---|
| `@genui/compiler` (`packages/compiler`) | The tolerant streaming JSX compiler: `StreamCompiler` (`update(source)` per chunk; statements that cannot change are read once; optional cells mode), `compileTolerant`, `compileStrict` (one-shot, completes nothing), and `streamDisplayText` (what to draw of a message whose fence line is still arriving). Includes the vendored fork of the sucrase 3.35.1 parser (`src/sucrase`, with its `LICENSE` and `VENDORED.txt`). Pure string -> string: no DOM, no Node APIs; it typechecks with `lib: ["ES2022"]` and no `types`. | none |
| `@genui/protocol` (`packages/protocol`) | `genui.tree/1` as pure data: types and constants for the frame envelope, the compact node `{i,g,t,p,e,c}` and its long-key mapping, text nodes, the optional reference mode, event bindings, handler arguments (host to guest), diagnostics and their codes, the catalog model, limits; JSON Schemas (draft 2020-12) in `schema/`; test vectors in `vectors/` that another implementation (Kotlin) runs unchanged. See `packages/protocol/README.md`. | none |
| `@genui/validator` (`packages/validator`) | `validateFrame(raw, catalog, options) -> { tree, diagnostics, stats, envelope }`: the prototype's `validateTree`, driven by a catalog (plain data: component name -> prop schemas, events, children policy; optional open-mode policy). Also `TreeRefs` / `MissingPartError` (reference mode), `shareTree`, `boundHandlerArguments`, the prop checks, the open-mode floor (`WEB_OPEN_POLICY`), `scopeCss`, `parseTransform`. Pure functions, no React, no component implementations. Uses one platform global, the WHATWG `URL` parser. | `@genui/protocol` |
| `@genui/runtime` (`packages/runtime`) | The guest runtime (`SANDBOX_RUNTIME`, one ES2020 string evaluated in each QuickJS context: `h`, hooks, frame emit, handler table, timers, cells/references, shared state) and the web host on quickjs-emscripten (`initEngine`, `createBlock` -> `SandboxBlock`: load / loadParts / render / dispatch / tick / schedule / loadShared, with the prototype's limits: 32 MB memory, 256 KB stack, 50 ms per call, 2000 ms for context start), plus `TickBudget`. render / dispatch / tick return `genui.tree/1` frames as JSON text. | `@genui/protocol` (types only), `quickjs-emscripten-core`, `@jitl/quickjs-wasmfile-release-sync`, `@jitl/quickjs-asmjs-mjs-release-sync`, all `0.32.0` (the prototype's versions) |

The names `@genui/*` are placeholders; all four packages are `private: true`.

## Dependency direction

```
@genui/protocol   <--  @genui/validator
@genui/protocol   <--  @genui/runtime
@genui/compiler        (depends on nothing, nothing depends on it)
```

`A <-- B`: B imports A. No cycles. Tests may reach further: the runtime's tests use the
compiler and the validator (devDependencies), because the cells tests run the whole
pipeline. Data flows compiler -> runtime -> validator -> (renderer, a later step).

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
- `packages/protocol/dist/index.js`, `packages/validator/dist/index.js` (ESM, one file each) and `*.d.ts`.
  The schemas and vectors are used as they are (`@genui/protocol/schema/*`, `@genui/protocol/vectors/*`).
- After a change to the validator or to the vector inputs: `pnpm -r run build`, then
  `cd packages/validator && node scripts/write-vectors.mjs`, and read the diff of `packages/protocol/vectors`.

Typecheck (sources and tests): `cd packages/<name> && pnpm exec tsc --noEmit -p tsconfig.json`.

## Test

Vitest, node environment. **Single-worker rule: run one or a few files at a time, with one
worker. Never a bare full run with the default workers, never watch mode.**

```sh
cd packages/compiler
pnpm exec vitest run tests/genuiStreamCompiler.test.ts --maxWorkers=1
pnpm exec vitest run tests/genuiCells.test.ts tests/genuiStreamText.test.ts --maxWorkers=1

cd packages/protocol
pnpm exec vitest run tests/protocol.test.ts --maxWorkers=1

cd packages/validator
pnpm exec vitest run tests/genuiOpenMode.test.ts tests/shareTree.test.ts tests/vectors.test.ts --maxWorkers=1

cd packages/runtime
pnpm exec vitest run tests/genuiRuntime.test.ts tests/genuiTimers.test.ts tests/genuiSharedState.test.ts tests/genuiFrame.test.ts --maxWorkers=1
pnpm exec vitest run tests/genuiStreamCompiler.test.ts --maxWorkers=1
pnpm exec vitest run tests/genuiCells.test.ts --maxWorkers=1
```

The two `genuiStreamCompiler` files and the runtime's `genuiCells` walk every prefix of
every source (about 26 s, 16 s and 36 s). Tests use the other packages' sources through
aliases, so no build is needed first. Fixtures shared by both packages are in `test-fixtures/`.

## Left for later steps

Not in this repository yet (see NOTES.md for the files and the tests that wait for them):

- **Session**: the per-block pipeline that `GenUI.tsx` runs today (compile, load, render,
  validate, share, frame gate, tick scheduling, fallbacks), fence detection helpers. It
  also adds the host's envelope fields (`surfaceId`, `sourceRevision`, `stateRevision`),
  refuses events of an old frame or epoch, and makes the diagnostics the protocol
  reserves for it (compile error, interrupted, ...).
- **Renderers**: the web renderer (React DOM) and the Kotlin one; open mode, CSS scoping, motion.
- **Catalog**: the component registry (raft-ui wrappers, SVG set) and the agent guide generated from it.
  (`test-fixtures/prototypeCatalog.ts` holds the prototype registry's names and schemas as data, for tests.)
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
| `tests/genuiCells.test.ts` | `packages/compiler/tests/genuiCells.test.ts` (the emitter part), `packages/runtime/tests/genuiCells.test.ts` (every prefix with and without cells; cells under state and timers) |
| `tests/genuiOpenMode.test.ts` | `packages/validator/tests/genuiOpenMode.test.ts` |
| `tests/genuiStreamCompiler.test.ts`, `describe("shareTree")` | `packages/validator/tests/shareTree.test.ts` |
| `src/features/genui/registry.tsx` (`validateTree`, `TreeRefs`, `MissingPartError`, limits, notices; not the React wrappers) | `packages/validator/src/validate.ts`, `treeRefs.ts`; limits in `packages/protocol/src/limits.ts` |
| `src/features/genui/propSchema.ts` | schema model: `packages/protocol/src/catalog.ts`; checks: `packages/validator/src/propSchema.ts` |
| `src/features/genui/openMode.ts` | `packages/validator/src/openMode.ts` (lists as a policy) |
| `src/features/genui/scopeCss.ts`, `motion.ts` | `packages/validator/src/scopeCss.ts`, `motion.ts` (byte-identical) |
| `src/features/genui/shareTree.ts` | `packages/validator/src/shareTree.ts` |
| `src/features/genui/GenUI.tsx` (`plainArgument`, `EVENT_FIELDS` only) | `packages/validator/src/eventArgs.ts`, `packages/protocol/src/events.ts` |
| `src/features/genui/registry.tsx` + `svgRegistry.tsx` (names and schemas only) | `test-fixtures/prototypeCatalog.ts` |
| `src/features/genui/lab/cellSources.ts`, `lab/labSources.ts` | `test-fixtures/cellSources.ts`, `test-fixtures/labSources.ts` |
| (new) | `packages/protocol/**`, `packages/validator/src/index.ts`, `packages/validator/tests/vectors.test.ts`, `packages/runtime/tests/genuiFrame.test.ts` |
| `tests/genuiStreamText.test.ts` | `packages/compiler/tests/genuiStreamText.test.ts` (the `streamDisplayText` part) |
| `tests/genuiRuntime.test.ts` | `packages/runtime/tests/genuiRuntime.test.ts` |
| `tests/genuiTimers.test.ts` | `packages/runtime/tests/genuiTimers.test.ts` |
| `tests/genuiSharedState.test.ts` | `packages/runtime/tests/genuiSharedState.test.ts` (the `useSharedState` part) |
| `src/features/genui/compile.ts` (`compile` only) | `packages/runtime/tests/helpers/legacyCompile.ts` (test helper only) |
| `tests/fixtures/genuiExamples.ts` | `test-fixtures/genuiExamples.ts` |
| `src/features/genui/lab/largeSource.ts` | `test-fixtures/largeSource.ts` |
| `src/features/genui/lab/adversarialSources.ts` | `test-fixtures/adversarialSources.ts` |
