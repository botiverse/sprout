# Session measurements

Written by `packages/session/scripts/bench.mjs` (`pnpm run bench` in `packages/session`). Not a test and not an acceptance result.

## What this is, and what it is not

- **Desktop, not a phone.** Nothing here says anything about Android, a native QuickJS, a Kotlin bridge or a renderer.
- **Which engine runs what.** The compiler (`@genui/compiler`: tolerant per append, strict at finish), the validator, `shareTree` and the session itself run in the **host's V8** (Node). The guest runtime and the agent's program (load, render, handlers, timers) run in **QuickJS compiled to WebAssembly** (quickjs-emscripten, release-sync), one QuickJS runtime per surface inside one WebAssembly instance. On Kotlin the compiler would run in a QuickJS of its own: that cost is not in these numbers.
- **What a call includes.** Wall time of one synchronous session call, from the call to the returned `FrameResult`: compile, guest load and render, JSON text out of the guest, parse, validation against the prototype's catalog (profile portable/1), tree sharing, envelope. **No renderer, no DOM commit, no paint**: input-to-visible time is not measured here.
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

- `prepare()` (WebAssembly module instantiation; once per process): 4.83 ms
- First `createSurface` of the process (QuickJS runtime + context + the guest runtime evaluated cold): 15.9 ms
- `createSurface` after that, 40 times: p50 2.08 ms, p95 2.95 ms, max 3.28 ms

## appendSource

Each sample streamed 5 times in chunks of 16 / 64 / 256 characters into a new surface; every call is one sample. "default": incremental compile, full trees. "cells": the optional cache cells and tree references. "p95 of calls with a frame": only the calls that returned a new frame (the others changed no compiled code and did not reach the guest). Times in ms.

| Sample | Mode | Chunk | Calls | p50 | p95 | max | p95 of calls with a frame | Frames per stream |
|---|---|---|---|---|---|---|---|---|
| small | default | 16 | 495 | 0.15 | 0.65 | 2.60 | 0.86 | 25 |
| small | default | 64 | 125 | 0.22 | 0.59 | 0.69 | 0.63 | 14 |
| small | default | 256 | 35 | 0.46 | 0.66 | 0.67 | 0.66 | 6 |
| small | cells | 16 | 495 | 0.13 | 0.50 | 0.80 | 0.55 | 31 |
| small | cells | 64 | 125 | 0.26 | 0.59 | 0.64 | 0.60 | 15 |
| small | cells | 256 | 35 | 0.39 | 0.73 | 0.75 | 0.73 | 6 |
| medium | default | 16 | 970 | 0.09 | 0.98 | 1.63 | 1.04 | 46 |
| medium | default | 64 | 245 | 0.16 | 0.99 | 1.42 | 1.00 | 25 |
| medium | default | 256 | 65 | 0.36 | 1.01 | 1.27 | 1.04 | 8 |
| medium | cells | 16 | 970 | 0.05 | 0.44 | 0.90 | 0.58 | 54 |
| medium | cells | 64 | 245 | 0.23 | 0.51 | 0.63 | 0.58 | 26 |
| medium | cells | 256 | 65 | 0.39 | 0.70 | 0.71 | 0.70 | 8 |
| large | default | 16 | 3355 | 0.11 | 2.56 | 4.71 | 3.53 | 121 |
| large | default | 64 | 840 | 0.18 | 3.40 | 4.12 | 3.62 | 70 |
| large | default | 256 | 210 | 0.29 | 3.40 | 3.60 | 3.56 | 21 |
| large | cells | 16 | 3355 | 0.07 | 0.56 | 1.70 | 0.92 | 151 |
| large | cells | 64 | 840 | 0.13 | 0.80 | 1.65 | 1.00 | 72 |
| large | cells | 256 | 210 | 0.48 | 1.14 | 1.52 | 1.31 | 21 |
| form | default | 16 | 610 | 0.08 | 0.40 | 0.73 | 0.43 | 23 |
| form | default | 64 | 155 | 0.18 | 0.42 | 0.46 | 0.43 | 13 |
| form | default | 256 | 40 | 0.24 | 0.47 | 0.55 | 0.52 | 5 |
| form | cells | 16 | 610 | 0.11 | 0.35 | 0.44 | 0.40 | 27 |
| form | cells | 64 | 155 | 0.21 | 0.37 | 0.51 | 0.48 | 14 |
| form | cells | 256 | 40 | 0.31 | 0.52 | 0.52 | 0.52 | 5 |
| counter | default | 16 | 45 | 0.08 | 0.12 | 0.13 | 0.13 | 2 |
| counter | default | 64 | 15 | 0.12 | 0.15 | 0.15 | 0.15 | 2 |
| counter | default | 256 | 5 | 0.14 | 0.15 | 0.15 | 0.15 | 1 |
| counter | cells | 16 | 45 | 0.08 | 0.13 | 0.13 | 0.13 | 2 |
| counter | cells | 64 | 15 | 0.13 | 0.14 | 0.14 | 0.14 | 2 |
| counter | cells | 256 | 5 | 0.15 | 0.16 | 0.16 | 0.16 | 1 |

## finishSource

After the 64-character streams above (5 each). A finish compiles the whole source strictly; when it does not reuse the loaded program (none of these samples does: they are loaded by statements while they stream) it starts a new guest instance, which costs about what createSurface costs (see above), then loads and renders. Times in ms.

| Sample | Mode | Calls | p50 | p95 | max |
|---|---|---|---|---|---|
| small | default | 5 | 2.73 | 2.78 | 2.78 |
| small | cells | 5 | 2.70 | 2.88 | 2.88 |
| medium | default | 5 | 3.16 | 3.18 | 3.18 |
| medium | cells | 5 | 3.22 | 3.30 | 3.30 |
| large | default | 5 | 6.29 | 6.69 | 6.69 |
| large | cells | 5 | 6.54 | 6.61 | 6.61 |
| form | default | 5 | 2.48 | 2.54 | 2.54 |
| form | cells | 5 | 2.49 | 2.50 | 2.50 |
| counter | default | 5 | 2.12 | 2.15 | 2.15 |
| counter | cells | 5 | 2.12 | 2.13 | 2.13 |

## One-shot: setSource({ finished: true })

The whole source in one call on a new surface (strict compile, load, render), 10 times each. Times in ms.

| Sample | Calls | p50 | p95 | max |
|---|---|---|---|---|
| small | 10 | 0.56 | 0.72 | 0.72 |
| medium | 10 | 1.12 | 1.14 | 1.14 |
| large | 10 | 4.08 | 4.16 | 4.16 |
| form | 10 | 0.47 | 0.47 | 0.47 |
| counter | 10 | 0.14 | 0.14 | 0.14 |

## dispatch

200 clicks, going round the nodes of the then-current frame that have a click handler. Includes the stale-event check, the guest handler, the re-render when state changed, validation and sharing. Times in ms.

| Sample | Nodes | Calls | p50 | p95 | max | Calls that returned a frame |
|---|---|---|---|---|---|---|
| small | 27 | 200 | 0.25 | 0.28 | 0.49 | 200 |
| medium | 82 | 0 | - | - | - | no click handler in the tree |
| large | 345 | 200 | 2.22 | 2.76 | 3.35 | 174 |
| form | 12 | 200 | 0.13 | 0.14 | 0.17 | 200 |
| counter | 1 | 200 | 0.03 | 0.03 | 0.05 | 200 |

## tick

None of the fixture samples has a timer, so this is a program written for the measurement (`TICKER` in the script): an interval of 16 ms that sets state, over 60 keyed rows. 300 ticks, the host clock advanced 16 ms before each. Times in ms.

| Case | Calls | p50 | p95 | max | Frames |
|---|---|---|---|---|---|
| ticker (242 nodes, every tick renders)  | 300 | 1.76 | 1.80 | 2.81 | 300 |
| ticker, nothing due (the guest is called, no render) | 300 | 0.01 | 0.01 | 0.03 | 0 |

## Memory for 1, 10 and 20 surfaces

Each surface holds the finished `medium` sample. "QuickJS used": `memory_used_size` of `JS_ComputeMemoryUsage` for each surface's runtime, summed: what QuickJS has allocated for that surface (its heap: the guest runtime, the program, the hook state, the last tree). "RSS", "V8 heap": difference of `process.memoryUsage()` before creating the surfaces and after, with `gc()` forced on both sides (the script runs with `--expose-gc`). RSS is noisy at this size and is NOT a per-surface cost: the WebAssembly linear memory is shared by all runtimes, grows in steps and never shrinks, so a row that fits in what earlier sections already grew shows little or nothing. The size of the linear memory itself is not exposed by quickjs-emscripten and is not reported; a peak was not measured. KiB.

| Surfaces | QuickJS used, sum | per surface | RSS delta | V8 heap delta | Time to create and render all, ms |
|---|---|---|---|---|---|
| 1 | 176 | 176 | 0 | 107 | 3.32 |
| 10 | 1757 | 176 | 1664 | 482 | 31.3 |
| 20 | 3514 | 176 | 1920 | 469 | 61.5 |

Process at the end, all surfaces disposed: RSS 151 MiB (Node itself included), V8 heap used 9.7 MiB.

## Against the draft targets of the design (section 10)

The design's provisional targets are for a 300-node, ~10 KiB sample: source update p95 <= 4 ms, dispatch and tick p95 <= 2 ms each. The tables above are what this desktop measured; whether a row meets a target can be read off it. They are not evidence for a phone, and they contain no renderer.

Total run time of the script: 6.6 s.
