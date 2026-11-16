# Session measurements

Written by `packages/session/scripts/bench.mjs` (`pnpm run bench` in `packages/session`). Not a test and not an acceptance result.

## What this is, and what it is not

- **Desktop, not a phone.** Nothing here says anything about Android, a native QuickJS, a Kotlin bridge or a renderer.
- **Which engine runs what.** The compiler (`@genui/compiler`: tolerant per append, strict at finish), the validator, `shareTree` and the session itself run in the **host's V8** (Node). The guest runtime and the agent's program (load, render, handlers, timers) run in **QuickJS compiled to WebAssembly** (quickjs-emscripten, release-sync), one QuickJS runtime per surface inside one WebAssembly instance. On Kotlin the compiler would run in a QuickJS of its own: that cost is not in these numbers.
- **What a call includes.** Wall time of one synchronous session call, from the call to the returned `FrameResult`: compile, guest load and render, JSON text out of the guest, parse, validation against the prototype's catalog (profile portable/1), tree sharing, envelope. **No renderer, no DOM commit, no paint**: input-to-visible time is not measured here.
- **Settings.** Every surface uses the session's defaults: `maxCatchUpMs` 0 (a resumed clock does not jump), no page budget, no resource resolver. Since step 5 a finished stream ALWAYS runs the strict program in a new guest instance (these samples are loaded by statements while they stream), a dispatch checks its arguments against the event's schema, and the guest runtime guards its entry points and tracks the origin of agent code.
- **Memory.** "QuickJS used" is QuickJS's own account of one runtime's heap. It is not the browser's total: all runtimes share ONE WebAssembly instance whose linear memory is not reported here, and no peak was measured.
- Timer resolution is `performance.now()`; single process, no warm-up beyond what the order of the sections gives; the first surface of the process is reported separately.

## Machine

- CPU: AMD Ryzen 7 PRO 8700GE w/ Radeon 780M Graphics (8 logical cores), 62 GiB RAM
- OS: Linux 7.0.0-43-generic x64
- Node v24.22.2 (V8 13.6.233.17-node.63)
- quickjs-emscripten-core 0.32.0, variant @jitl/quickjs-wasmfile-release-sync; engine reported by prepare(): quickjs-emscripten (wasm); one runtime per surface: true
- Date: 2026-11-16

## Samples

The fixture sources of `test-fixtures/genuiExamples.ts` (the prototype's corpus). Nodes: elements of the final validated tree.

| Sample | Source characters | Nodes |
|---|---|---|
| small | 1576 | 27 |
| medium | 3103 | 82 |
| large | 10733 | 345 |
| form | 1938 | 12 |
| counter | 144 | 1 |

## prepare and createSurface

- `prepare()` (WebAssembly module instantiation; once per process): 14.2 ms
- First `createSurface` of the process (QuickJS runtime + context + the guest runtime evaluated cold): 14.5 ms
- `createSurface` after that, 40 times: p50 2.21 ms, p95 3.85 ms, max 4.51 ms

## appendSource

Each sample streamed 5 times in chunks of 16 / 64 / 256 characters into a new surface; every call is one sample. "default": incremental compile, full trees. "cells": the optional cache cells and tree references. "p95 of calls with a frame": only the calls that returned a new frame (the others changed no compiled code and did not reach the guest). Times in ms.

| Sample | Mode | Chunk | Calls | p50 | p95 | max | p95 of calls with a frame | Frames per stream |
|---|---|---|---|---|---|---|---|---|
| small | default | 16 | 495 | 0.17 | 0.65 | 2.56 | 0.76 | 25 |
| small | default | 64 | 125 | 0.26 | 0.61 | 0.82 | 0.63 | 14 |
| small | default | 256 | 35 | 0.47 | 0.77 | 0.93 | 0.77 | 6 |
| small | cells | 16 | 495 | 0.17 | 0.56 | 1.17 | 0.65 | 31 |
| small | cells | 64 | 125 | 0.29 | 0.65 | 1.04 | 0.68 | 15 |
| small | cells | 256 | 35 | 0.42 | 0.77 | 1.19 | 0.77 | 6 |
| medium | default | 16 | 970 | 0.12 | 1.01 | 1.57 | 1.11 | 46 |
| medium | default | 64 | 245 | 0.22 | 1.00 | 1.47 | 1.01 | 25 |
| medium | default | 256 | 65 | 0.39 | 1.01 | 1.05 | 1.02 | 8 |
| medium | cells | 16 | 970 | 0.06 | 0.46 | 0.87 | 0.58 | 54 |
| medium | cells | 64 | 245 | 0.23 | 0.54 | 0.79 | 0.62 | 26 |
| medium | cells | 256 | 65 | 0.42 | 0.70 | 0.73 | 0.71 | 8 |
| large | default | 16 | 3355 | 0.13 | 2.55 | 3.93 | 3.51 | 121 |
| large | default | 64 | 840 | 0.21 | 3.37 | 3.98 | 3.53 | 70 |
| large | default | 256 | 210 | 0.32 | 3.49 | 3.80 | 3.54 | 21 |
| large | cells | 16 | 3355 | 0.08 | 0.59 | 3.71 | 0.95 | 151 |
| large | cells | 64 | 840 | 0.17 | 0.79 | 1.39 | 1.01 | 72 |
| large | cells | 256 | 210 | 0.47 | 1.15 | 1.53 | 1.34 | 21 |
| form | default | 16 | 610 | 0.11 | 0.42 | 0.93 | 0.44 | 23 |
| form | default | 64 | 155 | 0.23 | 0.44 | 0.46 | 0.45 | 13 |
| form | default | 256 | 40 | 0.25 | 0.45 | 0.48 | 0.45 | 5 |
| form | cells | 16 | 610 | 0.14 | 0.36 | 1.32 | 0.41 | 27 |
| form | cells | 64 | 155 | 0.25 | 0.39 | 0.51 | 0.51 | 14 |
| form | cells | 256 | 40 | 0.33 | 0.54 | 0.55 | 0.54 | 5 |
| counter | default | 16 | 45 | 0.10 | 0.14 | 0.14 | 0.14 | 2 |
| counter | default | 64 | 15 | 0.14 | 0.16 | 0.16 | 0.16 | 2 |
| counter | default | 256 | 5 | 0.16 | 0.16 | 0.16 | 0.16 | 1 |
| counter | cells | 16 | 45 | 0.10 | 0.14 | 0.15 | 0.15 | 2 |
| counter | cells | 64 | 15 | 0.14 | 0.16 | 0.16 | 0.16 | 2 |
| counter | cells | 256 | 5 | 0.17 | 0.17 | 0.17 | 0.17 | 1 |

## finishSource

After the 64-character streams above (5 each). A finish compiles the whole source strictly; when it does not reuse the loaded program (none of these samples does: they are loaded by statements while they stream) it starts a new guest instance, which costs about what createSurface costs (see above), then loads and renders. Times in ms.

| Sample | Mode | Calls | p50 | p95 | max |
|---|---|---|---|---|---|
| small | default | 5 | 2.96 | 3.01 | 3.01 |
| small | cells | 5 | 2.88 | 2.93 | 2.93 |
| medium | default | 5 | 3.36 | 3.40 | 3.40 |
| medium | cells | 5 | 3.42 | 3.46 | 3.46 |
| large | default | 5 | 6.37 | 6.52 | 6.52 |
| large | cells | 5 | 6.74 | 7.01 | 7.01 |
| form | default | 5 | 2.65 | 3.60 | 3.60 |
| form | cells | 5 | 2.67 | 2.75 | 2.75 |
| counter | default | 5 | 2.30 | 2.42 | 2.42 |
| counter | cells | 5 | 2.30 | 2.31 | 2.31 |

## One-shot: setSource({ finished: true })

The whole source in one call on a new surface (strict compile, load, render), 10 times each. Times in ms.

| Sample | Calls | p50 | p95 | max |
|---|---|---|---|---|
| small | 10 | 0.58 | 0.72 | 0.72 |
| medium | 10 | 1.11 | 1.23 | 1.23 |
| large | 10 | 4.02 | 4.08 | 4.08 |
| form | 10 | 0.48 | 0.49 | 0.49 |
| counter | 10 | 0.15 | 0.16 | 0.16 |

## dispatch

200 clicks, going round the nodes of the then-current frame that have a click handler. Includes the stale-event check, the guest handler, the re-render when state changed, validation and sharing. Times in ms.

| Sample | Nodes | Calls | p50 | p95 | max | Calls that returned a frame |
|---|---|---|---|---|---|---|
| small | 27 | 200 | 0.26 | 0.30 | 1.77 | 200 |
| medium | 82 | 0 | - | - | - | no click handler in the tree |
| large | 345 | 200 | 2.22 | 2.74 | 3.31 | 174 |
| form | 12 | 200 | 0.14 | 0.16 | 1.17 | 200 |
| counter | 1 | 200 | 0.04 | 0.04 | 0.06 | 200 |

## tick

None of the fixture samples has a timer, so this is a program written for the measurement (`TICKER` in the script): an interval of 16 ms that sets state, over 60 keyed rows. 300 ticks, the host clock advanced 16 ms before each. Times in ms.

| Case | Calls | p50 | p95 | max | Frames |
|---|---|---|---|---|---|
| ticker (242 nodes, every tick renders)  | 300 | 1.74 | 1.78 | 3.37 | 300 |
| ticker, nothing due (the guest is called, no render) | 300 | 0.01 | 0.01 | 0.03 | 0 |

## Memory for 1, 10 and 20 surfaces

Each surface holds the finished `medium` sample. "QuickJS used": `memory_used_size` of `JS_ComputeMemoryUsage` for each surface's runtime, summed: what QuickJS has allocated for that surface (its heap: the guest runtime, the program, the hook state, the last tree). "RSS", "V8 heap": difference of `process.memoryUsage()` before creating the surfaces and after, with `gc()` forced on both sides (the script runs with `--expose-gc`). RSS is noisy at this size and is NOT a per-surface cost: the WebAssembly linear memory is shared by all runtimes, grows in steps and never shrinks, so a row that fits in what earlier sections already grew shows little or nothing. The size of the linear memory itself is not exposed by quickjs-emscripten and is not reported; a peak was not measured. KiB.

| Surfaces | QuickJS used, sum | per surface | RSS delta | V8 heap delta | Time to create and render all, ms |
|---|---|---|---|---|---|
| 1 | 181 | 181 | 0 | 111 | 3.58 |
| 10 | 1809 | 181 | 896 | 489 | 33.4 |
| 20 | 3617 | 181 | 1536 | 477 | 66.0 |

Process at the end, all surfaces disposed: RSS 228 MiB (Node itself included), V8 heap used 10.6 MiB.

## Against the draft targets of the design (section 10)

The design's provisional targets are for a 300-node, ~10 KiB sample: source update p95 <= 4 ms, dispatch and tick p95 <= 2 ms each. The tables above are what this desktop measured; whether a row meets a target can be read off it. They are not evidence for a phone, and they contain no renderer.

Total run time of the script: 6.9 s.

## Earlier run: step 3 (before the finish transaction and the step 5 rulings)

Same machine, same script, commit `6573d62` (2026-11-16). Kept by hand in `scripts/bench-history.md`; not measured again. At that commit a finish started a new guest instance without the transaction (the old instance was disposed first), a dispatch cut its arguments instead of checking them, and the guest runtime had no entry guard and no origin tracking.

| Measure | Step 3 |
|---|---|
| `createSurface`, first of the process | 15.9 ms |
| `createSurface` after that | p50 2.08 ms, p95 2.95 ms |
| appendSource, large (345 nodes), default, 16 / 64 / 256 | p95 2.56 / 3.40 / 3.40 ms |
| appendSource, large, cells, 16 / 64 / 256 | p95 0.56 / 0.80 / 1.14 ms |
| finishSource after a 64-character stream: small / medium / large / form / counter (default) | p95 2.78 / 3.18 / 6.69 / 2.54 / 2.15 ms |
| one-shot setSource: small / medium / large | p95 0.72 / 1.14 / 4.16 ms |
| dispatch: small / large / form / counter | p95 0.28 / 2.76 / 0.14 / 0.03 ms |
| tick, 242 nodes, every tick renders | p50 1.76 ms, p95 1.80 ms |
| QuickJS used per surface (medium) | 176 KiB; 20 surfaces 3514 KiB |
