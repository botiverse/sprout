// Measures the session on this machine and writes packages/session/BENCH.md.
//   pnpm run bench        (= node scripts/build-bench.mjs && node --expose-gc dist-bench/bench.mjs)
// One process, no workers. Not a test: nothing here passes or fails.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CORPUS, COUNTER_SOURCE, PROTOTYPE_CATALOG, prepare } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const started = performance.now();
const now = () => performance.now();
const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0;
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1] ?? 0 };
};
const ms = (v) => (v < 10 ? v.toFixed(2) : v.toFixed(1));
const row = (label, s, more = "") => `| ${label} | ${s.n} | ${ms(s.p50)} | ${ms(s.p95)} | ${ms(s.max)} |${more}`;
const countNodes = (list) => list.reduce((n, x) => n + (typeof x === "string" ? 0 : 1 + countNodes(x.c)), 0);
const clickable = (list, into = []) => {
  for (const node of list) {
    if (typeof node === "string") continue;
    if (node.e.click) into.push(node);
    clickable(node.c, into);
  }
  return into;
};

const TICKER = `export default function Ticker() {
  const [n, setN] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setN((v) => v + 1), 16);
    return () => clearInterval(id);
  }, []);
  return (
    <Stack gap="sm">
      <Text>tick {n}</Text>
      {Array.from({ length: 60 }, (_, i) => (
        <Row key={i} gap="sm"><Badge variant={(i + n) % 3 === 0 ? "success" : "muted"}>{i}</Badge><Text>{(i * n) % 97}</Text><Progress value={(i + n) % 100} max={100} /></Row>
      ))}
    </Stack>
  );
}
`;
const SAMPLES = { ...CORPUS, counter: COUNTER_SOURCE };

const t0 = now();
const prepared = await prepare();
const prepareMs = now() - t0;
let clock = 0;
const surfaceOf = (id, compiler) => prepared.createSurface({ surfaceId: id, catalog: PROTOTYPE_CATALOG, host: { now: () => clock }, compiler });

const out = [];
const say = (line = "") => out.push(line);

// ---- createSurface -----------------------------------------------------------------------
const createTimes = [];
const firstCreate = (() => {
  const t = now();
  const s = surfaceOf("first");
  const d = now() - t;
  s.dispose();
  return d;
})();
for (let i = 0; i < 40; i++) {
  const t = now();
  const s = surfaceOf(`c${i}`);
  createTimes.push(now() - t);
  s.dispose();
}

// ---- appendSource / finishSource ----------------------------------------------------------
const appendRows = [];
const finishRows = [];
const sampleInfo = [];
const REPEAT = 5;
for (const [name, source] of Object.entries(SAMPLES)) {
  for (const [mode, compiler] of [["default", {}], ["cells", { cells: true }]]) {
    for (const size of [16, 64, 256]) {
      const calls = [];
      const withFrame = [];
      const finishes = [];
      let frames = 0;
      let nodes = 0;
      for (let r = 0; r < REPEAT; r++) {
        const surface = surfaceOf(`${name}-${size}-${r}`, compiler);
        for (let offset = 0; offset < source.length; offset += size) {
          const text = source.slice(offset, offset + size);
          const t = now();
          const result = surface.appendSource({ revision: 1, offset, text });
          const d = now() - t;
          calls.push(d);
          if (result.changed) {
            withFrame.push(d);
            frames++;
          }
        }
        const t = now();
        const end = surface.finishSource({ revision: 1 });
        finishes.push(now() - t);
        if (end.status !== "ready") throw new Error(`${name}: ${end.status} ${JSON.stringify(end.diagnostics)}`);
        nodes = countNodes(surface.current().tree);
        surface.dispose();
      }
      appendRows.push(row(`${name} | ${mode} | ${size}`, stats(calls), ` ${ms(stats(withFrame).p95)} | ${Math.round(frames / REPEAT)} |`));
      if (size === 64) finishRows.push(row(`${name} | ${mode}`, stats(finishes)));
      if (mode === "default" && size === 16) sampleInfo.push(`| ${name} | ${source.length} | ${nodes} |`);
    }
  }
}

// One-shot: the whole source in one call.
const oneShotRows = [];
for (const [name, source] of Object.entries(SAMPLES)) {
  const times = [];
  for (let r = 0; r < 10; r++) {
    const surface = surfaceOf(`one-${name}-${r}`);
    const t = now();
    surface.setSource({ revision: 1, source, finished: true });
    times.push(now() - t);
    surface.dispose();
  }
  oneShotRows.push(row(name, stats(times)));
}

// ---- dispatch -----------------------------------------------------------------------------
const dispatchRows = [];
for (const [name, source] of Object.entries(SAMPLES)) {
  const surface = surfaceOf(`d-${name}`);
  surface.setSource({ revision: 1, source, finished: true });
  const times = [];
  let rerendered = 0;
  for (let i = 0; i < 200; i++) {
    const frame = surface.current();
    // Every click handler of the tree in turn (found outside the timed part).
    const nodes = clickable(frame.tree);
    if (!nodes.length) break;
    const node = nodes[i % nodes.length];
    const event = { surfaceId: frame.envelope.surfaceId, epoch: frame.envelope.runtimeEpoch, frameRevision: frame.envelope.frameRevision, nodeId: node.i, name: "click", handler: node.e.click.h };
    const t = now();
    const result = surface.dispatch(event);
    times.push(now() - t);
    if (result.changed) rerendered++;
  }
  if (times.length) dispatchRows.push(row(`${name} | ${countNodes(surface.current().tree)}`, stats(times), ` ${rerendered} |`));
  else dispatchRows.push(`| ${name} | ${countNodes(surface.current().tree)} | 0 | - | - | - | no click handler in the tree |`);
  surface.dispose();
}

// ---- tick ---------------------------------------------------------------------------------
const tickRows = [];
{
  const surface = surfaceOf("ticker");
  clock = 0;
  surface.setSource({ revision: 1, source: TICKER, finished: true });
  const times = [];
  let frames = 0;
  for (let i = 0; i < 300; i++) {
    clock += 16;
    const t = now();
    const result = surface.tick();
    times.push(now() - t);
    if (result.changed) frames++;
  }
  tickRows.push(row(`ticker (${countNodes(surface.current().tree)} nodes, every tick renders) `, stats(times), ` ${frames} |`));
  const idle = [];
  for (let i = 0; i < 300; i++) {
    const t = now();
    surface.tick(clock);
    idle.push(now() - t);
  }
  tickRows.push(row("ticker, nothing due (the guest is called, no render)", stats(idle), " 0 |"));
  surface.dispose();
}

// ---- memory -------------------------------------------------------------------------------
const memoryRows = [];
const settle = () => {
  if (globalThis.gc) for (let i = 0; i < 3; i++) globalThis.gc();
  return process.memoryUsage();
};
for (const count of [1, 10, 20]) {
  const before = settle();
  const surfaces = [];
  const t = now();
  for (let i = 0; i < count; i++) {
    const surface = surfaceOf(`m${count}-${i}`);
    surface.setSource({ revision: 1, source: CORPUS.medium, finished: true });
    surfaces.push(surface);
  }
  const buildMs = now() - t;
  const after = settle();
  const used = surfaces.reduce((n, s) => n + s.memory().used, 0);
  const kb = (v) => (v / 1024).toFixed(0);
  memoryRows.push(`| ${count} | ${kb(used)} | ${kb(used / count)} | ${kb(after.rss - before.rss)} | ${kb(after.heapUsed - before.heapUsed)} | ${ms(buildMs)} |`);
  for (const s of surfaces) s.dispose();
}
const finalMemory = settle();

// ---- the report ---------------------------------------------------------------------------
const version = (name) => {
  try {
    return JSON.parse(readFileSync(join(dirname(require.resolve(name)), "..", "package.json"), "utf8")).version;
  } catch {
    try {
      return JSON.parse(readFileSync(require.resolve(`${name}/package.json`), "utf8")).version;
    } catch {
      return "?";
    }
  }
};
const cpu = os.cpus();
say("# Session measurements");
say();
say("Written by `packages/session/scripts/bench.mjs` (`pnpm run bench` in `packages/session`). Not a test and not an acceptance result.");
say();
say("## What this is, and what it is not");
say();
say("- **Desktop, not a phone.** Nothing here says anything about Android, a native QuickJS, a Kotlin bridge or a renderer.");
say("- **Which engine runs what.** The compiler (`@genui/compiler`: tolerant per append, strict at finish), the validator, `shareTree` and the session itself run in the **host's V8** (Node). The guest runtime and the agent's program (load, render, handlers, timers) run in **QuickJS compiled to WebAssembly** (quickjs-emscripten, release-sync), one QuickJS runtime per surface inside one WebAssembly instance. On Kotlin the compiler would run in a QuickJS of its own: that cost is not in these numbers.");
say("- **What a call includes.** Wall time of one synchronous session call, from the call to the returned `FrameResult`: compile, guest load and render, JSON text out of the guest, parse, validation against the prototype's catalog (profile portable/1), tree sharing, envelope. **No renderer, no DOM commit, no paint**: input-to-visible time is not measured here.");
say("- **Settings.** Every surface uses the session's defaults: `maxCatchUpMs` 0 (a resumed clock does not jump), no page budget, no resource resolver. Since step 5 a finished stream ALWAYS runs the strict program in a new guest instance (these samples are loaded by statements while they stream), a dispatch checks its arguments against the event's schema, and the guest runtime guards its entry points and tracks the origin of agent code.");
say("- **Memory.** \"QuickJS used\" is QuickJS's own account of one runtime's heap. It is not the browser's total: all runtimes share ONE WebAssembly instance whose linear memory is not reported here, and no peak was measured.");
say("- Timer resolution is `performance.now()`; single process, no warm-up beyond what the order of the sections gives; the first surface of the process is reported separately.");
say();
say("## Machine");
say();
say(`- CPU: ${cpu[0]?.model ?? "?"} (${cpu.length} logical cores), ${(os.totalmem() / 2 ** 30).toFixed(0)} GiB RAM`);
say(`- OS: ${os.type()} ${os.release()} ${os.arch()}`);
say(`- Node ${process.version} (V8 ${process.versions.v8})`);
say(`- quickjs-emscripten-core ${version("quickjs-emscripten-core")}, variant @jitl/quickjs-wasmfile-release-sync; engine reported by prepare(): ${prepared.engine}; one runtime per surface: ${prepared.isolated}`);
say(`- Date: ${new Date().toISOString().slice(0, 10)}`);
say();
say("## Samples");
say();
say("The fixture sources of `test-fixtures/genuiExamples.ts` (the prototype's corpus). Nodes: elements of the final validated tree.");
say();
say("| Sample | Source characters | Nodes |");
say("|---|---|---|");
for (const line of sampleInfo) say(line);
say();
say("## prepare and createSurface");
say();
say(`- \`prepare()\` (WebAssembly module instantiation; once per process): ${ms(prepareMs)} ms`);
say(`- First \`createSurface\` of the process (QuickJS runtime + context + the guest runtime evaluated cold): ${ms(firstCreate)} ms`);
const cs = stats(createTimes);
say(`- \`createSurface\` after that, ${cs.n} times: p50 ${ms(cs.p50)} ms, p95 ${ms(cs.p95)} ms, max ${ms(cs.max)} ms`);
say();
say("## appendSource");
say();
say(`Each sample streamed ${REPEAT} times in chunks of 16 / 64 / 256 characters into a new surface; every call is one sample. \"default\": incremental compile, full trees. \"cells\": the optional cache cells and tree references. \"p95 of calls with a frame\": only the calls that returned a new frame (the others changed no compiled code and did not reach the guest). Times in ms.`);
say();
say("| Sample | Mode | Chunk | Calls | p50 | p95 | max | p95 of calls with a frame | Frames per stream |");
say("|---|---|---|---|---|---|---|---|---|");
for (const line of appendRows) say(line);
say();
say("## finishSource");
say();
say(`After the 64-character streams above (${REPEAT} each). A finish compiles the whole source strictly; when it does not reuse the loaded program (none of these samples does: they are loaded by statements while they stream) it starts a new guest instance, which costs about what createSurface costs (see above), then loads and renders. Times in ms.`);
say();
say("| Sample | Mode | Calls | p50 | p95 | max |");
say("|---|---|---|---|---|---|");
for (const line of finishRows) say(line);
say();
say("## One-shot: setSource({ finished: true })");
say();
say("The whole source in one call on a new surface (strict compile, load, render), 10 times each. Times in ms.");
say();
say("| Sample | Calls | p50 | p95 | max |");
say("|---|---|---|---|---|");
for (const line of oneShotRows) say(line);
say();
say("## dispatch");
say();
say("200 clicks, going round the nodes of the then-current frame that have a click handler. Includes the stale-event check, the guest handler, the re-render when state changed, validation and sharing. Times in ms.");
say();
say("| Sample | Nodes | Calls | p50 | p95 | max | Calls that returned a frame |");
say("|---|---|---|---|---|---|---|");
for (const line of dispatchRows) say(line);
say();
say("## tick");
say();
say("None of the fixture samples has a timer, so this is a program written for the measurement (`TICKER` in the script): an interval of 16 ms that sets state, over 60 keyed rows. 300 ticks, the host clock advanced 16 ms before each. Times in ms.");
say();
say("| Case | Calls | p50 | p95 | max | Frames |");
say("|---|---|---|---|---|---|");
for (const line of tickRows) say(line);
say();
say("## Memory for 1, 10 and 20 surfaces");
say();
say("Each surface holds the finished `medium` sample. \"QuickJS used\": `memory_used_size` of `JS_ComputeMemoryUsage` for each surface's runtime, summed: what QuickJS has allocated for that surface (its heap: the guest runtime, the program, the hook state, the last tree). \"RSS\", \"V8 heap\": difference of `process.memoryUsage()` before creating the surfaces and after, with `gc()` forced on both sides (the script runs with `--expose-gc`). RSS is noisy at this size and is NOT a per-surface cost: the WebAssembly linear memory is shared by all runtimes, grows in steps and never shrinks, so a row that fits in what earlier sections already grew shows little or nothing. The size of the linear memory itself is not exposed by quickjs-emscripten and is not reported; a peak was not measured. KiB.");
say();
say("| Surfaces | QuickJS used, sum | per surface | RSS delta | V8 heap delta | Time to create and render all, ms |");
say("|---|---|---|---|---|---|");
for (const line of memoryRows) say(line);
say();
say(`Process at the end, all surfaces disposed: RSS ${(finalMemory.rss / 2 ** 20).toFixed(0)} MiB (Node itself included), V8 heap used ${(finalMemory.heapUsed / 2 ** 20).toFixed(1)} MiB.`);
say();
say("## Against the draft targets of the design (section 10)");
say();
say("The design's provisional targets are for a 300-node, ~10 KiB sample: source update p95 <= 4 ms, dispatch and tick p95 <= 2 ms each. The tables above are what this desktop measured; whether a row meets a target can be read off it. They are not evidence for a phone, and they contain no renderer.");
say();
say(`Total run time of the script: ${((now() - started) / 1000).toFixed(1)} s.`);
// Numbers of earlier runs, kept by hand next to the script (they are not measured again).
const history = join(here, "..", "scripts", "bench-history.md");
if (existsSync(history)) {
  say();
  say(readFileSync(history, "utf8").trimEnd());
}
writeFileSync(join(here, "..", "BENCH.md"), out.join("\n") + "\n");
console.log(out.join("\n"));
