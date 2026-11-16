# genui (working name)

Generative UI as a library: an agent writes JSX; a tolerant streaming compiler turns the
partial source into JS; a QuickJS sandbox runs a small React-like guest runtime and emits
a JSON tree; the host renders it. This repository is being extracted from a prototype
(slock repo, branch `agent/kirby/genui-exploration`, commit `64956a559d`,
`packages/web/src/features/genui`).

**Step 1:** the two pieces that were portable as they are (`@genui/compiler`,
`@genui/runtime`), moved without changes.
**Step 2:** the tree format as a versioned protocol (`@genui/protocol`,
`genui.tree/1`), the validator (`@genui/validator`), and the guest runtime changed to
emit that format, which is the first intentional behaviour change.
**Step 3 (this state):** the session (`@genui/session`): synchronous source / event /
state -> frame for one surface, without React; and the architect's 17 protocol decisions
applied across protocol, validator, runtime and session (profiles, node ids, runtime
epochs, atomic references, quotas). `packages/compiler/src` is still byte-identical to
the prototype; everything else that changed is listed in NOTES.md.

Architecture rule: core packages do not depend on React DOM, raft-ui, the Raft app,
sockets or message ids.

## Packages

| Package | What it is | Runtime dependencies |
|---|---|---|
| `@genui/compiler` (`packages/compiler`) | The tolerant streaming JSX compiler: `StreamCompiler` (`update(source)` per chunk; statements that cannot change are read once; optional cells mode), `compileTolerant`, `compileStrict` (one-shot, completes nothing), and `streamDisplayText` (what to draw of a message whose fence line is still arriving). Includes the vendored fork of the sucrase 3.35.1 parser (`src/sucrase`, with its `LICENSE` and `VENDORED.txt`). Pure string -> string: no DOM, no Node APIs; it typechecks with `lib: ["ES2022"]` and no `types`. | none |
| `@genui/protocol` (`packages/protocol`) | `genui.tree/1` as pure data: types and constants for the frame envelope, the compact node `{i,g,t,p,e,c}` and its long-key mapping, text nodes, the optional reference mode, event bindings, handler arguments (host to guest), diagnostics and their codes, the catalog model, limits; JSON Schemas (draft 2020-12) in `schema/`; test vectors in `vectors/` that another implementation (Kotlin) runs unchanged. See `packages/protocol/README.md`. | none |
| `@genui/validator` (`packages/validator`) | `validateFrame(raw, catalog, options) -> { tree, diagnostics, stats, envelope }`: the prototype's `validateTree`, driven by a catalog (plain data: component name -> prop schemas, events, children policy; optional open-mode policy). Also `TreeRefs` / `MissingPartError` (reference mode), `shareTree`, `boundHandlerArguments`, the prop checks, the open-mode floor (`WEB_OPEN_POLICY`), `scopeCss`, `parseTransform`. Pure functions, no React, no component implementations. Uses one platform global, the WHATWG `URL` parser. | `@genui/protocol` |
| `@genui/runtime` (`packages/runtime`) | The guest runtime (`SANDBOX_RUNTIME`, one ES2020 string evaluated in each QuickJS context: `h`, hooks, frame emit, handler table, timers, cells/references, shared state) and the web host on quickjs-emscripten (`initEngine`, `createBlock` -> `SandboxBlock`: load / loadParts / render / dispatch / tick / schedule / loadShared / sharedDefaults / memory, with the prototype's limits: 32 MB memory, 256 KB stack, 50 ms per call, 2000 ms for context start), plus `TickBudget`. render / dispatch / tick return `genui.tree/1` frames as JSON text. A block shares one QuickJS runtime (the prototype's behaviour, still the default of `createBlock`) or, with `isolated: true`, has a runtime of its own; the session always asks for its own. | `@genui/protocol` (types only), `quickjs-emscripten-core`, `@jitl/quickjs-wasmfile-release-sync`, `@jitl/quickjs-asmjs-mjs-release-sync`, all `0.32.0` (the prototype's versions) |
| `@genui/session` (`packages/session`) | `prepare(options) -> Prepared` (the one async entry: instantiates the QuickJS WebAssembly module, or takes an injected guest factory) and `prepared.createSurface({ surfaceId, surfaceGeneration?, catalog, profile?, limits?, initialState?, host, scheduling?, compiler? }) -> Surface`. Every `Surface` method is synchronous and returns a `FrameResult { changed, frame, diagnostics, effects, status }`: `setSource` / `appendSource` / `finishSource`, `dispatch`, `tick`, `setVisibility`, `applyState` / `applyResult`, `dispose`. What the guest asks of the host (shared-state writes, `raft.reply`, `raft.openLink`) comes out as `effects` data and is never executed here. The host's clock and timers are injected; the default scheduling is immediate, `coalescePerFrame` (the prototype's `FrameGate`) is an explicit option. No React, no DOM types (it builds with `lib: ["ES2022"]`), no sockets, no message ids. See "Session" below and `packages/session/BENCH.md`. | `@genui/compiler`, `@genui/protocol`, `@genui/runtime`, `@genui/validator` |

The names `@genui/*` are placeholders; all five packages are `private: true`.

## Dependency direction

```
@genui/protocol   <--  @genui/validator  <--+
@genui/protocol   <--  @genui/runtime    <--+--  @genui/session
@genui/compiler   <-------------------------+
@genui/protocol   <-------------------------+
```

`A <-- B`: B imports A. No cycles; the session is the only package that sees the other
four, and nothing depends on it yet (a renderer will: it draws `FrameResult.frame.tree`
and sends events back through `Surface.dispatch`). Tests may reach further: the runtime's
tests use the compiler and the validator (devDependencies). Data flows
source -> compiler -> runtime (guest) -> validator -> session's `FrameResult` -> (renderer,
a later step); the only way back is `dispatch`, checked against the committed frame.

## Session

```ts
const prepared = await prepare();                       // once; loads the wasm QuickJS
const surface = prepared.createSurface({ surfaceId: "todos", catalog, host: { now: () => performance.now() } });
let r = surface.appendSource({ revision: 1, offset: 0, text: chunk });   // synchronous, r.frame or r.changed === false
r = surface.finishSource({ revision: 1 });              // strict compile; r.status "ready" | "final-invalid" | "error"
r = surface.dispatch({ epoch, frameRevision, nodeId, name: "click", handler });  // from the committed frame's binding
for (const effect of r.effects) host.send(effect);       // proposeState / initState / emitAction / navigate: data
surface.applyState({ type: "accepted", operationId, revision, state });         // re-renders from confirmed state
surface.tick(); surface.setVisibility({ visible: false }); surface.dispose();
```

- **Source.** A duplicate segment is a no-op; a gap is `SOURCE_GAP` and nothing is
  applied; text that differs from what was received is `SOURCE_CONFLICT` (an edit is a
  new revision). `finishSource` compiles the complete source strictly: a compile error is
  status `final-invalid` and the last valid tree stays. The loaded program is reused only
  when it was loaded whole from the same bytes and its render is on screen; otherwise the
  finished program is loaded once, into a new guest instance unless a person used the
  preview (see NOTES.md for why).
- **Events.** One function (`staleEventReason`, `src/eventValidity.ts`) decides whether an
  event may reach the guest: surface, runtime epoch, frame revision, node id, event name
  and handler id must all be the committed frame's. Anything else is `STALE_EVENT` and
  the guest is not called.
- **Effects.** While the source streams (before a successful `finishSource`) nothing
  leaves and nothing is queued: a shared-state write is taken back in the same call
  (`EFFECT_SUPPRESSED`). Local state and timers run. After finish: a setter is one
  `{ op: "set", key, value }` operation per key (`src/sharedOps.ts` documents the mapping
  from the guest's whole-object write), with a bounded list of unconfirmed operations.
- **Time.** `tick(now)` runs what is due on the host's clock; with `host.scheduler` the
  surface arms itself and delivers through `host.onFrame`. Not visible / not foreground:
  no tick reaches the guest and its clock stands still; back, it moves on by at most
  `maxCatchUpMs` (1 s), so an interval that fell behind runs once.
- **Isolation.** Each surface has its own QuickJS runtime (memory limit, stack limit,
  interrupt deadline, heap). All of them live in ONE WebAssembly module instance and share
  its linear memory: this is not a separate wasm instance per surface (NOTES.md).
- **Profiles.** `profile: "portable/1"` (default) or `"web-open/1"`, fixed at creation.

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
- `packages/protocol/dist/index.js`, `packages/validator/dist/index.js`, `packages/session/dist/index.js` (ESM, one file each, the other `@genui` packages external) and `*.d.ts`.
- After a change to `packages/protocol/src/primitives.ts`: build, then `cd packages/protocol && node scripts/write-primitives.mjs`.
- `packages/protocol/vectors/semantic.json` is written by hand and no script touches it.
  The schemas and vectors are used as they are (`@genui/protocol/schema/*`, `@genui/protocol/vectors/*`).
- After a change to the validator or to the vector inputs: `pnpm -r run build`, then
  `cd packages/validator && node scripts/write-vectors.mjs`, and read the diff of `packages/protocol/vectors`.

Typecheck (sources and tests): `cd packages/<name> && pnpm exec tsrs --noEmit -p tsconfig.json` (`tsrs` is the product repository's checker, a devDependency of the workspace root; `pnpm run typecheck:tsc` runs `tsc` instead). Steps 1 and 2 were checked with `tsc`; their recorded results are not relabelled.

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

cd packages/session          # one file per run
pnpm exec vitest run tests/sessionStreaming.test.ts --maxWorkers=1
pnpm exec vitest run tests/sessionSource.test.ts --maxWorkers=1
pnpm exec vitest run tests/sessionEvents.test.ts --maxWorkers=1
pnpm exec vitest run tests/sessionEffects.test.ts --maxWorkers=1
pnpm exec vitest run tests/sessionTimers.test.ts --maxWorkers=1
pnpm exec vitest run tests/frameGate.test.ts --maxWorkers=1
pnpm exec vitest run tests/semantic.test.ts --maxWorkers=1
pnpm exec vitest run tests/contract.test.ts --maxWorkers=1
```

Measurements (not a test): `cd packages/session && pnpm run bench` writes
`packages/session/BENCH.md` (about 7 s, one process).

The two `genuiStreamCompiler` files and the runtime's `genuiCells` walk every prefix of
every source (about 26 s, 16 s and 36 s). Tests use the other packages' sources through
aliases, so no build is needed first. Fixtures shared by both packages are in `test-fixtures/`.

## Left for later steps

Not in this repository yet (see NOTES.md for the files and the tests that wait for them):

- Fence detection helpers (`genuiSource.ts`: which part of a message is a block, is it closed).
- **Renderers**: the web renderer (React DOM) and the Kotlin one; open mode, CSS scoping, motion.
- **Catalog**: the component registry (raft-ui wrappers, SVG set) and the agent guide generated from it.
  (`test-fixtures/prototypeCatalog.ts` holds the prototype registry's names and schemas as data, for tests.)
- **State / actions**: the server-facing side (compare-and-set, the outbox, receipts) is another package
  (`packages/state-action`, not in this checkout). The session only emits `effects` and takes receipts.
- **ESM loading** (`packages/esm-loader`, not in this checkout): the session has no module table yet.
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
| `src/features/genui/GenUI.tsx` (the pipeline: `runSource`, `readTree`, `dispatch`, the tick scheduler `arm` / `runTick`, visibility, the shared-state effect; not the React rendering) | `packages/session/src/surface.ts` |
| `src/features/genui/frameGate.ts` | `packages/session/src/frameGate.ts` (no default browser clock), used through `coalescePerFrame` (`scheduling.ts`) |
| `src/features/genui/sharedState.ts` (what a block's write means; not the HTTP / socket store) | `packages/session/src/sharedOps.ts` (per-key operations, bounded pending list) |
| `tests/genuiCells.test.ts`, `describe("FrameGate")` | `packages/session/tests/frameGate.test.ts` |
| (new) | `packages/session/src/{prepare,eventValidity,scheduling,types,index}.ts`, `packages/session/tests/*`, `packages/session/scripts/*`, `packages/session/BENCH.md`, `packages/protocol/src/primitives.ts`, `packages/protocol/schema/genui.primitives.v1.json`, `packages/protocol/vectors/{portable,semantic}.json`, `packages/validator/src/{catalog,text}.ts`, `packages/validator/tests/semantic.test.ts` |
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
