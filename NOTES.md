# Notes for step 2 (protocol, validator, the guest emits genui.tree/1)

Design source: SPEC-v3 sections 2, 3 ("JSON 树契约") and 7, plus the architect's v4
decision on node kinds. Prototype source: slock `64956a559d`, `packages/web/src/features/genui`.
The step 1 notes follow below, unchanged; where they say the runtime sources are
byte-identical to the prototype, that held until this step (the compiler's still are).

## Decided (not open)

- **Node kind `g` has exactly three values**: `"c"` registered catalog component, `"p"`
  cross-platform primitive, `"h"` web open-mode HTML / CSS extension element.
- **Text children are bare strings.**
- **The validator sets `g`** from the catalog and the open policy; the guest's value is
  not read at all. Rule (`validate.ts`, `kindOf`): a tag in `PRIMITIVE_TAGS` is `"p"`; any
  other node that came through the open policy is `"h"`; any other node that came
  through a catalog entry is `"c"`. The guest still writes a `g` (the schema requires
  one): `"c"` for a host component marker, `"p"` / `"h"` for a lower-case tag by the same tag list.
- A renderer that meets `"h"`, or a `"c"` type it does not implement, can fall back
  deterministically: what the validator refuses is a `$notice` node whose only child is a text.

## Wire format: old -> new

Every change to `packages/runtime/src/sandboxRuntime.ts`:

| | Prototype | Now |
|---|---|---|
| What a render returns (`__render`, `__dispatch`, `__sharedLoad`, `t` of `__tick`) | JSON of an array `[header?, item*]` | JSON of `{ protocol: "genui.tree/1", runtimeEpoch, frameRevision, references?, diagnostics?, root: [item*] }` |
| `runtimeEpoch` | - | new field: the existing `codeVersion` (successful `__load` / `__loadParts` calls) |
| `frameRevision` | - | new counter `frameSeq`: frames that came out; a render that throws takes none |
| Node | `{ t, k, p, c }` | `{ i, g, t, p, e?, c }` (key order as written) |
| Node key / id | `k`: path relative to the nearest host element (`"0"`, `"k:a"`, `"0/r/2"`) | `i`: the full path from the root, the one that already keyed hook state (`"/0/r"`, `"/0/r/k:a/r"`). `k` is gone. |
| Kind | - | `g`: `"c"` for `{ $host }` types, else `"p"` if the tag is in the primitive list, else `"h"` |
| Handlers | in props: `p.onClick = { $fn: id }` | out of props: `e.click = { h: id, e: runtimeEpoch }`. `e` is absent when the node has no handler. The id numbering is unchanged (0.. by position, children before their parent; negative inside a kept part). |
| Event name | the prop name | the prop name without `on`, first letter lowered (`eventName`) |
| A function under a prop name that is not `on` + capital letter (`render`, `onclick`) | sent as `{ $fn }` (the host dropped it) | not sent, no handler id is taken; the frame gets a `PROP_DROPPED` diagnostic |
| Duplicate React key among siblings | made unique with `#index`, silently | the same, plus a `DUPLICATE_KEY` diagnostic |
| `diagnostics` | - | new: at most 8 per frame (`note`), only for what was rendered in that frame (a kept part is not walked again, so it reports nothing again) |
| Reference mode header | first array item `{ $e: refEpoch }` | envelope field `references: { epoch: refEpoch }`; present exactly when references are on |
| Part definition | `i: id` on the node | `d: id` on the node (`i` is now the node id) |
| Reference | `{ r: id }` | unchanged |
| `__tick` result | `{ t: tree or null, r, n, c }` | `{ t: frame or null, r, n, c }` |

Not changed: the guest global `raft`, hooks, cells, timers, shared state, `__dispatch(id, argsJson)`
and its argument format (`$event`), the handler tables, when a ref epoch ends, limits.

`packages/runtime/src/sandbox.ts`: comments only, plus `import type { GuestFrame }` and the
exported type `TickResult`. It returns the guest's JSON text as it is (no parse on the
hot path). **The host envelope fields are not added here**: marked `TODO(session step)` in
the file header. `validateFrame` takes them as `options.envelope` and returns the complete
`envelope`. `dispatch()` still takes a bare handler id and nobody checks a binding's epoch
or the frame revision yet; that check belongs to the session.

## Validator: differences from the prototype's `validateTree`

- Input is a frame; the envelope is checked first (`UNSUPPORTED_PROTOCOL`, `INVALID_FRAME`: empty tree, `envelope: null`).
- The registry is the `catalog` argument. Open mode is on when the catalog has `open` (it was `options.open`).
- Output node is `{ i, g, t, p, e, c }` (it was `{ t, k, p, c, o? }`); `o: true` became `g: "h"` or `"p"`.
- `$unknown` (`p.name`) and `$notice` (`p.code` `tooDeep` / `tooLarge`, `p.limit`) are one type now:
  `$notice`, kind `"c"`, `p.code` a diagnostic code, the English text fallback as the only child.
- Everything that was only counted is also a diagnostic. `stats` has `droppedEvents` and `diagnosticsOmitted` in addition.
- Handlers: the `handler` prop kind is gone; a component lists `events`. In open mode an event name must match
  `^[a-z][A-Za-z]{1,40}$` (the prototype's `on[A-Z][A-Za-z]{1,40}` without `on`); any `on*` attribute left in props is a string handler and is dropped.
- A reference in a frame when no `TreeRefs` was given throws `MissingPartError` (the prototype would have shown an unknown node).
- A node without a string `t` is an `INVALID_NODE` notice (it was `$unknown` with the name `?`).
- A registered name in the wrong place (svg child outside svg, component inside svg) is `UNSUPPORTED_CAPABILITY`, an unregistered capitalised name `UNKNOWN_COMPONENT`.
- `propSchema`: a pattern's `chars` is the regex source text (a catalog is JSON). `openMode`: the lists are a policy object; `WEB_OPEN_POLICY` is the prototype's.
- `scopeCss.ts` and `motion.ts` are byte-identical. Neither they nor `openMode.ts` need the DOM. `isSafeUrl` and `openUrl` call `new URL(...)`
  as in the prototype: the WHATWG URL parser is the validator's one platform dependency (declared in `src/url.d.ts`; a Kotlin port needs an equivalent).
- Kept as it was, on purpose: unknown inside `<svg>` gives no notice node (only the diagnostic); a children array below level 40 is too deep even when empty;
  string cut / number clamp rules; `ariaLabel` from `<title>`; ids prefixed; `<a>` gets `target` / `rel`.

## DECISION NEEDED

Each is what the spec leaves open, what is in the code now, and why.

1. **The "p" set.** `PRIMITIVE_TAGS = div, span, svg, path, circle, rect, g, text, linearGradient, stop` (the minimal set that was given). The prototype defines no such split.
   Consequence: the prototype's other strict SVG elements (ellipse, line, polyline, polygon, tspan, defs, radialGradient, clipPath, mask, title) are `"c"` when a catalog registers them and `"h"` in open mode; Stack / Row / Box are `"c"`.
2. **Props of a "p" node in open mode.** It is validated by the open-mode floor (className, style, any attribute pass), as every lower-case tag was in the prototype, not by a cross-platform prop schema. A Kotlin renderer must pick the props it knows.
3. **`root` is an array of items**, not one node as in the spec's example: a root component may return a fragment or text (prototype behaviour).
4. **Node id = the full path from the root**, including component levels (`/0/r/k:a/r`). It is unique by construction and stable; it is longer than the old relative key (more bytes per frame; not measured). The validator checks uniqueness among siblings only (frame-wide would need a walk of kept parts) and cuts ids at 1000 characters (the old key at 200). Keys are not escaped: a key containing `/` or `#` can still collide, as before.
5. **Handler id is an integer** (`h: 23`, negative in a kept part), not a string like the example's `"h23"`: it is the prototype's numbering, unchanged.
6. **`runtimeEpoch` = number of program loads into the guest; a binding's `e` = the `runtimeEpoch` when its id was issued.** While streaming it grows per chunk, and a kept part's bindings carry an older epoch that is still valid. Nothing rejects on it yet.
7. **`frameRevision` is the guest's own counter** (from 1 per context); it restarts with a new context.
8. **Event names drop `on`** (`click`, `checkedChange`), as the spec's `"change"` suggests. A function prop under any other name is dropped by the guest with a diagnostic (the validator never sees it, so `stats.droppedProps` does not count it).
9. **Type names are bare** (`Button`), not namespaced (`core.Checkbox`). Namespacing is left to the catalog step.
10. **Dropped props / events are reported one diagnostic each** (`PROP_DROPPED` / `EVENT_DROPPED`, with `nodeId`, the name in the message), at most 32 diagnostics per frame; the rest is counted in `stats.diagnosticsOmitted`, and `stats.droppedProps` / `droppedEvents` are exact. A tree-level diagnostic (too deep, too large) replaces the last one when the list is full.
11. **Notice nodes**: `{ g: "c", t: "$notice", p: { code, name? | limit? }, c: [English text] }`. The host can draw its own wording from `p.code`; the child is the fallback.
12. **`UNKNOWN_COMPONENT` vs `UNSUPPORTED_CAPABILITY`**: the first only for a capitalised name nobody registered; the second for every lower-case tag that is refused and for a registered name in a place it cannot be.
13. **Reference mode on the wire**: `references: { epoch }` in the envelope, `d` on a node, `{ r }` as an item. No `baseFrameRevision`: the prototype's references are relative to a table epoch, not to one frame. A missing part is a thrown `MissingPartError` (code `MISSING_REFERENCE`), then the host calls `render(full)`.
14. **The guest may put `diagnostics` in the envelope** (max 8). The spec does not name the field.
15. **`p`, `e`, `c` may be absent on the wire** (the guest leaves out only an empty `e`); validated nodes always have all three.
16. **Catalog model**: `{ components: { name: { props, events?, children?: false, svg?: "root" | "child" } }, open?: policy }`. `svg` is the prototype's only placement rule and is SVG-specific; the children policy is the prototype's boolean. No separate capability manifest was built: the catalog is the data it would be generated from.
17. **Diagnostic phases** `compile, load, render, validate, event, timer, engine`, and the codes reserved for the session step (see the protocol README) are a proposal; nothing emits them yet.

## Tests

Brought back from the prototype (bodies changed only for the encoding; each file says how):

| Prototype | Now |
|---|---|
| `tests/genuiCells.test.ts`: "every prefix: the tree with cells is the tree without" (21 sources + "the cells do skip work"), "cells under state, handlers, effects and timers" (7) | `packages/runtime/tests/genuiCells.test.ts` |
| `tests/genuiOpenMode.test.ts` (whole file) | `packages/validator/tests/genuiOpenMode.test.ts` |
| `tests/genuiStreamCompiler.test.ts`, `describe("shareTree")` | `packages/validator/tests/shareTree.test.ts` (+1 test for kind / id / epoch) |

Still skipped: `describe("FrameGate")` (session step); the react-markdown, legacy-repair and agent-guide tests (as in step 1).

Changed runtime tests: `genuiRuntime`, `genuiTimers`, `genuiSharedState` read `.root` of the frame and `e.<event>.h` instead of `p.<prop>.$fn`; two literal trees were rewritten.
`genuiStreamCompiler` compares the frames' `root` (two blocks that reach the same program by different ways do not count loads alike).
New: `packages/runtime/tests/genuiFrame.test.ts`, `packages/protocol/tests/protocol.test.ts` (ajv, draft 2020-12, a devDependency of that package only), `packages/validator/tests/vectors.test.ts`.

Results, each as `pnpm exec vitest run <file> --maxWorkers=1` in the package directory (node v24.22.2, vitest 5.1.0), after the last source change:

| File | Tests passed |
|---|---|
| `packages/protocol/tests/protocol.test.ts` | 13 / 13 |
| `packages/validator/tests/genuiOpenMode.test.ts` | 14 / 14 |
| `packages/validator/tests/shareTree.test.ts` | 3 / 3 |
| `packages/validator/tests/vectors.test.ts` | 37 / 37 |
| `packages/compiler/tests/genuiStreamCompiler.test.ts` | 57 / 57 (27 s) |
| `packages/compiler/tests/genuiCells.test.ts` | 18 / 18 |
| `packages/compiler/tests/genuiStreamText.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiRuntime.test.ts` | 12 / 12 |
| `packages/runtime/tests/genuiTimers.test.ts` | 9 / 9 |
| `packages/runtime/tests/genuiSharedState.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiFrame.test.ts` | 7 / 7 |
| `packages/runtime/tests/genuiStreamCompiler.test.ts` | 13 / 13 (17 s) |
| `packages/runtime/tests/genuiCells.test.ts` | 29 / 29 (35 s) |

`tsc --noEmit -p tsconfig.json` passes in all four packages; `pnpm -r run build` builds all four.

Checked once by hand, not an automated test: every frame the guest produced while streaming the 13 corpus and adversarial sources with cells and references on passed `genui.tree.v1.schema.json`, and every validated tree passed `$defs/validatedItems` (the runtime package has no JSON Schema validator among its dependencies).

## Not done in this step

- Session, renderers, state / actions, ESM loading (out of scope).
- The host envelope fields are not stamped by `sandbox.ts`, and stale events are not refused (session step).
- No Kotlin run of the vectors. Their expected values come from this validator (`scripts/write-vectors.mjs`) and were read case by case, not derived independently.
- No measurement of what the longer ids and the envelope cost per frame.
- `packages/protocol/vectors/limits.json` is 389 KB (two frames of 5000 nodes).

---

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
