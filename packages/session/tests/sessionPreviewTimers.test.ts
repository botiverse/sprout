// A program that streams starts timers in its previews. A preview is the completion of
// an unfinished text: `setLeft((l) => l - 1)` is `setLeft((l))` for a moment (a read of a
// name nobody declared), its interval has no delay yet (due on every tick), and the
// effect has no dependency list and no cleanup yet (it runs on every render and leaks its
// interval). Each throw was one RUNTIME_ERROR, each tick over the cap one TIMERS_DROPPED:
// a real pomodoro timer reported 2461 diagnostics before its source had arrived.
//
// The program is NOT changed to make that quiet (a callback that throws is called again:
// its next call may work). The REPORTS are merged: the guest runtime says a report the
// first time and counts it afterwards, per guest instance, within bounds
// (Surface.repeatedDiagnostics()).
import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "../src/index";
import type { Prepared, SessionDiagnostic, Surface } from "../src/index";
import { allText, click, surfaceOf } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

const POMODORO = `const WORK = 25 * 60;
const pad = (n) => String(n).padStart(2, "0");

export default function Pomodoro() {
  const [left, setLeft] = useState(WORK);
  const [running, setRunning] = useState(true);
  const lastTick = useRef(0);
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => {
      lastTick.current = performance.now();
      setLeft((l) => Math.max(0, l - 1));
    }, 1000);
    return () => clearInterval(id);
  }, [running]);
  return (
    <Stack gap="md">
      <Text>{pad(Math.floor(left / 60))}:{pad(left % 60)}</Text>
      <Button onClick={() => setRunning(!running)}>{running ? "Pause" : "Start"}</Button>
      <Button onClick={() => { setRunning(false); setLeft(WORK); }}>Reset</Button>
    </Stack>
  );
}
`;

/** Stream `source` in chunks of `size`, with `ticksBetween` ticks of 16 ms after each chunk (a page's frames while the model writes). */
function stream(source: string, size: number, ticksBetween: number) {
  let now = 1000;
  const surface = surfaceOf(prepared, { host: { now: () => now } });
  const seen: SessionDiagnostic[] = [];
  let chunks = 0;
  for (let offset = 0; offset < source.length; offset += size) {
    chunks++;
    seen.push(...surface.appendSource({ revision: 1, offset, text: source.slice(offset, offset + size) }).diagnostics);
    for (let i = 0; i < ticksBetween; i++) {
      now += 16;
      seen.push(...surface.tick().diagnostics);
    }
  }
  return { surface, seen, chunks, advance: (ms: number) => (now += ms) };
}

/** Timer diagnostics a host is handed for the streamed pomodoro, by chunk size / ticks between (measured; see the test). */
const MEASURED: Record<string, number> = { "1/20": 2, "1/100": 2, "3/20": 2, "16/50": 1, "64/200": 0 };
/** The guest's bounds on the reports that repeat (sandboxRuntime.ts). */
const MAX_REPORTS = 32;
const MAX_REPORT_TEXT = 300;
const MAX_REPORT_BYTES = 8192;
const ticksOf = (surface: Surface, clock: { now: number }, count: number, step = 16): SessionDiagnostic[] => {
  const found: SessionDiagnostic[] = [];
  for (let i = 0; i < count; i++) {
    clock.now += step;
    found.push(...surface.tick().diagnostics);
  }
  return found;
};

describe("timers of a preview", () => {
  it.each([[1, 20], [1, 100], [3, 20], [16, 50], [64, 200]])("a pomodoro timer, %i character(s) at a time with %i ticks between: the timer diagnostics do not grow with the ticks; the finish is ready and counts down", (size, ticksBetween) => {
    const { surface, seen, chunks: _chunks, advance } = stream(POMODORO, size, ticksBetween);
    const timer = seen.filter((d) => d.phase === "timer");
    // One per different report and guest instance, never one per tick. A stream is one
    // instance unless a statement-by-statement load has to start over; measured: 2 for
    // 1 / 20 (17180 ticks) and 1 / 100 (85900 ticks), 2 for 3 / 20, 1 for 16 / 50, 0 for 64 / 200.
    expect(timer.length).toBeLessThanOrEqual(MAX_REPORTS);
    expect(timer.length).toBe(MEASURED[`${size}/${ticksBetween}`]!);
    for (const d of timer) expect(`${d.code} ${d.message}`).toMatch(/^(RUNTIME_ERROR timer callback: 'l' is not defined|TIMERS_DROPPED more than 64 pending timers: .*)$/);
    // What was merged is counted, within the bounds.
    const merged = surface.repeatedDiagnostics();
    expect(merged.entries.length).toBeLessThanOrEqual(MAX_REPORTS);
    expect(merged.suppressed).toBe(0);

    const end = surface.finishSource({ revision: 1, length: POMODORO.length });
    expect(end).toMatchObject({ status: "ready", inert: false, diagnostics: [] });
    // The finished program runs in an instance of its own: the preview's counts are not its.
    expect(surface.repeatedDiagnostics()).toEqual({ available: true, entries: [], suppressed: 0 });
    expect(allText(surface.current()!.tree)).toContain("25:00");
    advance(1000);
    const first = surface.tick();
    expect(first.diagnostics).toEqual([]);
    expect(allText(first.frame!.tree)).toContain("24:59");
    advance(1000);
    expect(allText(surface.tick().frame!.tree)).toContain("24:58");
    click(surface, "Pause");
    advance(5000);
    expect(surface.tick().diagnostics).toEqual([]);
    expect(allText(surface.current()!.tree)).toContain("24:58");
    expect(surface.repeatedDiagnostics()).toEqual({ available: true, entries: [], suppressed: 0 });
    surface.dispose();
  });

  it("the case itself: a preview whose interval callback is cut inside a name is reported once and counted after; the interval is still there", () => {
    const cut = POMODORO.indexOf("setLeft((l)") + "setLeft((l)".length;
    const clock = { now: 1000 };
    const surface = surfaceOf(prepared, { host: { now: () => clock.now } });
    expect(surface.appendSource({ revision: 1, offset: 0, text: POMODORO.slice(0, cut) }).status).toBe("preview");
    const seen = ticksOf(surface, clock, 500);
    expect(seen).toMatchObject([{ code: "RUNTIME_ERROR", phase: "timer", message: "timer callback: 'l' is not defined" }]);
    const merged = surface.repeatedDiagnostics();
    expect(merged).toMatchObject({ entries: [{ code: "RUNTIME_ERROR", phase: "timer", message: "timer callback: 'l' is not defined" }], suppressed: 0 });
    // It was called on every tick it was due, not cancelled after the first throw.
    expect(merged.entries[0]!.count).toBe(500);
    expect(surface.schedule().nextAt).not.toBe(null);
    expect(surface.finishSource({ revision: 1, length: cut }).status).toBe("final-invalid");
    surface.setSource({ revision: 2, finished: true, source: POMODORO });
    expect(surface.status()).toBe("ready");
    expect(surface.repeatedDiagnostics()).toEqual({ available: true, entries: [], suppressed: 0 });
    surface.dispose();
  });
});

describe("a finished program whose timers throw", () => {
  it("recovers: an interval that throws until a click gives it its data works from the next tick on, and was never cancelled", () => {
    const source = `export default function A() {
  const [n, setN] = useState(0);
  const data = useRef(null);
  useEffect(() => {
    const id = setInterval(() => setN((v) => v + data.current.step), 100);
    return () => clearInterval(id);
  }, []);
  return (
    <Stack>
      <Text>n {n}</Text>
      <Button onClick={() => { data.current = { step: 5 }; }}>Load</Button>
    </Stack>
  );
}
`;
    const clock = { now: 1000 };
    const surface = surfaceOf(prepared, { host: { now: () => clock.now } });
    expect(surface.setSource({ revision: 1, finished: true, source }).status).toBe("ready");
    const before = ticksOf(surface, clock, 10, 100);
    expect(before).toMatchObject([{ code: "RUNTIME_ERROR", phase: "timer", message: "timer callback: cannot read property 'step' of null" }]);
    expect(surface.repeatedDiagnostics().entries).toMatchObject([{ code: "RUNTIME_ERROR", count: 10 }]);
    expect(allText(surface.current()!.tree)).toContain("n 0");
    click(surface, "Load");
    // The very next tick works.
    clock.now += 100;
    const next = surface.tick();
    expect(next.diagnostics).toEqual([]);
    expect(allText(next.frame!.tree)).toContain("n 5");
    expect(ticksOf(surface, clock, 9, 100)).toEqual([]);
    expect(allText(surface.current()!.tree)).toContain("n 50");
    // The count stopped where the errors stopped.
    expect(surface.repeatedDiagnostics().entries).toMatchObject([{ count: 10 }]);
    surface.dispose();
  });

  it("continuous errors: one diagnostic, a count; a healthy interval beside it keeps running", () => {
    const clock = { now: 1000 };
    const surface = surfaceOf(prepared, { host: { now: () => clock.now } });
    const source = `export default function A() {\n  const [n, setN] = useState(0);\n  useEffect(() => {\n    setInterval(() => { missing.value += 1; }, 100);\n    setInterval(() => setN((v) => v + 1), 100);\n  }, []);\n  return <Text>n {n}</Text>;\n}\n`;
    expect(surface.setSource({ revision: 1, finished: true, source }).status).toBe("ready");
    const seen = ticksOf(surface, clock, 3000, 100);
    expect(seen).toMatchObject([{ code: "RUNTIME_ERROR", phase: "timer", message: "timer callback: 'missing' is not defined" }]);
    expect(allText(surface.current()!.tree)).toBe("n 3000");
    expect(surface.repeatedDiagnostics()).toEqual({ available: true, entries: [{ code: "RUNTIME_ERROR", phase: "timer", message: "timer callback: 'missing' is not defined", count: 3000 }], suppressed: 0 });
    surface.dispose();
  });

  it("many DIFFERENT errors (a healthy callback that keeps arming failing ones): the caps hold and the rest is counted as suppressed", () => {
    const clock = { now: 1000 };
    const surface = surfaceOf(prepared, { host: { now: () => clock.now } });
    // Every 100 ms one more timeout whose error text is new and long.
    const source = `export default function A() {\n  const [n, setN] = useState(0);\n  const k = useRef(0);\n  useEffect(() => {\n    setInterval(() => {\n      const id = ++k.current;\n      setN(id);\n      setTimeout(() => { throw new Error("failure " + id + " " + "x".repeat(1000)); }, 10);\n    }, 100);\n  }, []);\n  return <Text>n {n}</Text>;\n}\n`;
    expect(surface.setSource({ revision: 1, finished: true, source }).status).toBe("ready");
    const seen = ticksOf(surface, clock, 4000, 50).filter((d) => d.phase === "timer");
    // The healthy interval never stopped: it armed 2000 timeouts, 1999 of which have fired and thrown (the last is due after the last tick).
    expect(allText(surface.current()!.tree)).toBe("n 2000");
    const merged = surface.repeatedDiagnostics();
    // The byte cap comes first here: 8192 / 300 = 27 entries of 300 units.
    expect(merged.entries).toHaveLength(27);
    expect(merged.entries.length).toBeLessThanOrEqual(MAX_REPORTS);
    for (const entry of merged.entries) expect(entry.message.length).toBeLessThanOrEqual(MAX_REPORT_TEXT);
    expect(merged.entries.reduce((sum, entry) => sum + new TextEncoder().encode(entry.message).length, 0)).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(merged.entries.every((entry) => entry.count === 1)).toBe(true);
    expect(merged.suppressed).toBe(1999 - 27);
    // What a host was handed: the stored ones, once each.
    expect(seen).toHaveLength(27);
    expect(seen.map((d) => d.message)).toEqual(merged.entries.map((entry) => entry.message));
    surface.dispose();
  });

  it("short different errors: the entry cap (32) holds", () => {
    const clock = { now: 1000 };
    const surface = surfaceOf(prepared, { host: { now: () => clock.now } });
    const source = `let k = 0;\nexport default function A() {\n  useEffect(() => {\n    setInterval(() => { throw new Error("e" + (++k)); }, 100);\n  }, []);\n  return <Text>x</Text>;\n}\n`;
    surface.setSource({ revision: 1, finished: true, source });
    const seen = ticksOf(surface, clock, 500, 100);
    expect(seen).toHaveLength(MAX_REPORTS);
    expect(surface.repeatedDiagnostics()).toMatchObject({ suppressed: 500 - MAX_REPORTS });
    expect(surface.repeatedDiagnostics().entries).toHaveLength(MAX_REPORTS);
    surface.dispose();
  });

  it("a program that leaks intervals: the cap warning is one diagnostic and a count, as a preview and after the finish", () => {
    const leak = `export default function A() {\n  const [n, setN] = useState(0);\n  useEffect(() => {\n    setInterval(() => setN((v) => v + 1), 10);\n  });\n  return <Text>n {n}</Text>;\n}\n`;
    const clock = { now: 1000 };
    const surface = surfaceOf(prepared, { host: { now: () => clock.now } });
    expect(surface.appendSource({ revision: 1, offset: 0, text: leak }).status).toBe("preview");
    expect(ticksOf(surface, clock, 500)).toMatchObject([{ code: "TIMERS_DROPPED", phase: "timer" }]);
    const preview = surface.repeatedDiagnostics();
    expect(preview.entries).toMatchObject([{ code: "TIMERS_DROPPED", phase: "timer" }]);
    expect(preview.entries[0]!.count).toBeGreaterThan(100);
    // The finish is a new instance: said once more, counted from 1.
    expect(surface.finishSource({ revision: 1, length: leak.length }).status).toBe("ready");
    expect(surface.repeatedDiagnostics()).toEqual({ available: true, entries: [], suppressed: 0 });
    expect(ticksOf(surface, clock, 500)).toMatchObject([{ code: "TIMERS_DROPPED", phase: "timer" }]);
    expect(ticksOf(surface, clock, 500)).toEqual([]);
    expect(surface.repeatedDiagnostics().entries).toMatchObject([{ code: "TIMERS_DROPPED" }]);
    surface.dispose();
  });

  it("another source: the old instance's timers are gone and its counts are not the new program's", () => {
    const clock = { now: 1000 };
    const logs: string[] = [];
    const surface = surfaceOf(prepared, { host: { now: () => clock.now, log: (_level, message) => logs.push(message) } });
    const thrower = (word: string) => `export default function A() {\n  const [n, setN] = useState(0);\n  useEffect(() => {\n    setInterval(() => { setN((v) => v + 1); throw new Error("${word}"); }, 100);\n  }, []);\n  return <Text>${word} {n}</Text>;\n}\n`;
    surface.setSource({ revision: 1, finished: true, source: thrower("first") });
    expect(ticksOf(surface, clock, 50, 100)).toHaveLength(1);
    expect(surface.repeatedDiagnostics().entries).toEqual([{ code: "RUNTIME_ERROR", phase: "timer", message: "timer callback: first", count: 50 }]);
    // Revision 2, a program without timers: nothing is scheduled, nothing of revision 1 runs or is counted.
    expect(surface.setSource({ revision: 2, finished: true, source: `export default function A() {\n  return <Text>quiet</Text>;\n}\n` }).status).toBe("ready");
    expect(surface.schedule()).toMatchObject({ frame: false, nextAt: null });
    expect(surface.repeatedDiagnostics()).toEqual({ available: true, entries: [], suppressed: 0 });
    expect(ticksOf(surface, clock, 50, 100)).toEqual([]);
    expect(allText(surface.current()!.tree)).toBe("quiet");
    expect(logs.filter((m) => m.includes("first"))).toHaveLength(1);
    // Revision 3 throws the SAME text as revision 1 did: it is this instance's first, reported again, counted from 1.
    surface.setSource({ revision: 3, finished: true, source: thrower("first") });
    expect(ticksOf(surface, clock, 7, 100)).toMatchObject([{ code: "RUNTIME_ERROR", message: "timer callback: first" }]);
    expect(surface.repeatedDiagnostics().entries).toEqual([{ code: "RUNTIME_ERROR", phase: "timer", message: "timer callback: first", count: 7 }]);
    expect(allText(surface.current()!.tree)).toBe("first 7");
    surface.dispose();
    // Disposed: nothing is known any more (not "nothing repeated").
    expect(surface.repeatedDiagnostics()).toEqual({ available: false, entries: [], suppressed: 0 });
  });
});
