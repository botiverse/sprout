import { beforeAll, describe, expect, it } from "vitest";
import { ConfigurationError, prepare } from "../src/index";
import type { FrameResult, Prepared } from "../src/index";
import { allText, click, codes, fakeHost, prepareCounting, surfaceOf } from "./helpers";
import type { Counters } from "./helpers";

let prepared: Prepared;
let counters: Counters;
beforeAll(async () => {
  ({ prepared, counters } = await prepareCounting());
});

const CLOCK = `export default function Clock() {
  const [n, setN] = useState(0);
  const [t, setT] = useState(0);
  useEffect(() => {
    const id = setInterval(() => { setN((v) => v + 1); setT(Math.round(performance.now())); }, 100);
    return () => clearInterval(id);
  }, []);
  return <Text>n {n} t {t}</Text>;
}
`;
const RAF = `export default function Spin() {
  const [n, setN] = useState(0);
  useEffect(() => {
    let id = requestAnimationFrame(function step() { setN((v) => v + 1); id = requestAnimationFrame(step); });
    return () => cancelAnimationFrame(id);
  }, []);
  return <Text>n {n}</Text>;
}
`;

describe("tick: the host's clock drives the guest's timers", () => {
  it("a tick runs what is due and returns the frame; schedule() says when the next is", () => {
    const host = fakeHost();
    const surface = surfaceOf(prepared, { host: { now: host.now } });
    surface.setSource({ revision: 1, source: CLOCK, finished: true });
    expect(surface.schedule()).toEqual({ frame: false, nextAt: 1100, pausedUntil: 0, frozen: false });
    // Not due yet: no frame.
    host.advance(50);
    expect(surface.tick()).toMatchObject({ changed: false, diagnostics: [] });
    host.advance(50);
    const first = surface.tick();
    expect(first.changed).toBe(true);
    expect(allText(first.frame!.tree)).toBe("n 1 t 1100");
    expect(surface.schedule().nextAt).toBe(1200);
    // An explicit time is the same clock.
    expect(allText(surface.tick(1200).frame!.tree)).toBe("n 2 t 1100");
    surface.dispose();
  });

  it("with a host scheduler the surface arms itself and hands the frames to onFrame", () => {
    const host = fakeHost();
    const frames: FrameResult[] = [];
    const surface = surfaceOf(prepared, { host: { now: host.now, scheduler: host.scheduler, onFrame: (r) => frames.push(r) } });
    surface.setSource({ revision: 1, source: CLOCK, finished: true });
    expect(host.pending()).toBe(1);
    host.advance(100);
    host.timeouts();
    expect(frames.map((r) => allText(r.frame!.tree))).toEqual(["n 1 t 1100"]);
    host.advance(100);
    host.timeouts();
    expect(frames).toHaveLength(2);
    expect(host.pending()).toBe(1);
    surface.dispose();
    expect(host.pending()).toBe(0);

    // A frame callback of the guest is run from the host's frame.
    const spin = surfaceOf(prepared, { host: { now: host.now, scheduler: host.scheduler, onFrame: (r) => frames.push(r) } });
    frames.length = 0;
    spin.setSource({ revision: 1, source: RAF, finished: true });
    expect(spin.schedule().frame).toBe(true);
    host.frame();
    host.frame();
    expect(frames.map((r) => allText(r.frame!.tree))).toEqual(["n 1", "n 2"]);
    spin.dispose();
    host.frame();
    expect(frames).toHaveLength(2);
  });
});

describe("setVisibility", () => {
  it("not visible: ticks do not reach the guest and nothing is armed; back: the clock goes on from where it stopped (no catch-up)", () => {
    const host = fakeHost();
    const frames: FrameResult[] = [];
    const surface = surfaceOf(prepared, { host: { now: host.now, scheduler: host.scheduler, onFrame: (r) => frames.push(r) } });
    surface.setSource({ revision: 1, source: CLOCK, finished: true });
    host.advance(100);
    host.timeouts();
    expect(allText(surface.current()!.tree)).toBe("n 1 t 1100");

    expect(surface.setVisibility({ visible: false })).toMatchObject({ changed: false, diagnostics: [] });
    expect(surface.schedule().frozen).toBe(true);
    expect(host.pending()).toBe(0);
    const ticks = counters.tick;
    host.advance(60_000);
    host.timeouts();
    const refused = surface.tick();
    expect(refused.changed).toBe(false);
    expect(codes(refused)).toEqual(["NOT_VISIBLE"]);
    expect(counters.tick).toBe(ticks);
    expect(allText(surface.current()!.tree)).toBe("n 1 t 1100");

    // Back after a minute (ruling 7, maxCatchUpMs 0 by default): the guest's clock goes on
    // from 1100, where it stopped. Nothing is due at once: the interval's next deadline
    // (1200 on the guest's clock) is 100 ms away, and it is armed for then.
    surface.setVisibility({ visible: true });
    expect(host.pending()).toBe(1);
    host.timeouts();
    expect(allText(surface.current()!.tree)).toBe("n 1 t 1100");
    expect(counters.tick).toBe(ticks);
    expect(surface.schedule().nextAt).toBe(host.now() + 100);
    host.advance(100);
    host.timeouts();
    expect(allText(surface.current()!.tree)).toBe("n 2 t 1200");
    expect(counters.tick - ticks).toBe(1);
    host.advance(100);
    host.timeouts();
    expect(allText(surface.current()!.tree)).toBe("n 3 t 1300");
    surface.dispose();
  });

  it("a host may choose a catch-up of at most 1000 ms; an overdue interval then runs once", () => {
    const host = fakeHost();
    const surface = surfaceOf(prepared, { host: { now: host.now }, limits: { maxCatchUpMs: 1000 } });
    surface.setSource({ revision: 1, source: CLOCK, finished: true });
    surface.setVisibility({ visible: false });
    host.advance(60_000);
    surface.setVisibility({ visible: true });
    // The clock jumped by the chosen 1000, not by the minute, and the interval (100 ms)
    // ran once, not ten times.
    expect(allText(surface.tick().frame!.tree)).toBe("n 1 t 2000");
    surface.dispose();
  });

  it("an invalid host configuration refuses the surface or prepare(); nothing is brought into range (DECISIONS-step5 item 12)", async () => {
    const make = (limits: Record<string, unknown>) => () => surfaceOf(prepared, { limits: limits as never });
    for (const maxCatchUpMs of [60_000, 1000.5 + 1, -1, Number.NaN, Number.POSITIVE_INFINITY, "500", null]) {
      expect(make({ maxCatchUpMs }), String(maxCatchUpMs)).toThrow(ConfigurationError);
    }
    expect(make({ maxCatchUpMs: 60_000 })).toThrow(/limits\.maxCatchUpMs must be a finite number in 0\.\.1000; got 60000/);
    for (const limits of [{ callBudgetMs: 0 }, { callBudgetMs: Number.NaN }, { memoryBytes: -1 }, { memoryBytes: 1.5 }, { maxSourceChars: Number.POSITIVE_INFINITY }, { maxPendingOperations: 0 }, { maxPendingRequests: -3 }, { maxFrameBytes: "1048576" }, { stackBytes: 0 }]) {
      expect(make(limits), JSON.stringify(limits)).toThrow(ConfigurationError);
    }
    expect(() => surfaceOf(prepared, { stateSchemaVersion: 0 })).toThrow(ConfigurationError);
    expect(() => surfaceOf(prepared, { surfaceGeneration: -1 })).toThrow(ConfigurationError);
    await expect(prepare({ budget: { maxGuests: 0 } })).rejects.toThrow(ConfigurationError);
    await expect(prepare({ budget: { maxGuestMemoryBytes: Number.NaN } })).rejects.toThrow(ConfigurationError);
    // Valid edges, and a limit left undefined, are accepted.
    for (const limits of [{ maxCatchUpMs: 0 }, { maxCatchUpMs: 999.5 }, { callBudgetMs: 1.5 }, { maxCatchUpMs: undefined }]) surfaceOf(prepared, { limits }).dispose();
  });

  it("background (not foreground) freezes too; with a chosen catch-up a short absence is caught up exactly", () => {
    const host = fakeHost();
    const surface = surfaceOf(prepared, { host: { now: host.now }, limits: { maxCatchUpMs: 1000 } });
    surface.setSource({ revision: 1, source: CLOCK, finished: true });
    surface.setVisibility({ foreground: false, reducedMotion: true });
    expect(codes(surface.tick())).toEqual(["NOT_VISIBLE"]);
    host.advance(350);
    surface.setVisibility({ foreground: true });
    // 350 ms away, under the bound: the guest's clock is the host's again.
    expect(allText(surface.tick().frame!.tree)).toBe("n 1 t 1350");
    surface.dispose();
  });

  it("a click still works while frozen (the clock stands still)", () => {
    const host = fakeHost();
    const surface = surfaceOf(prepared, { host: { now: host.now } });
    surface.setSource({ revision: 1, finished: true, source: `export default function A() {\n  const [t, setT] = useState(0);\n  return <Button onClick={() => setT(Math.round(performance.now()))}>t {t}</Button>;\n}\n` });
    surface.setVisibility({ visible: false });
    host.advance(5000);
    expect(allText(click(surface, "t 0").frame!.tree)).toBe("t 1000");
    surface.dispose();
  });
});

describe("timers over their budget", () => {
  it("a timer that never returns is interrupted, reported, and the timers pause", () => {
    const host = fakeHost();
    const surface = surfaceOf(prepared, { host: { now: host.now }, limits: { callBudgetMs: 20 } });
    surface.setSource({ revision: 1, finished: true, source: `export default function A() {\n  useEffect(() => { const id = setInterval(() => { while (true) {} }, 10); return () => clearInterval(id); }, []);\n  return <Text>x</Text>;\n}\n` });
    host.advance(20);
    const stuck = surface.tick();
    expect(codes(stuck)).toEqual(["INTERRUPTED"]);
    expect(surface.schedule().pausedUntil).toBe(host.now() + 1000);
    const ticks = counters.tick;
    host.advance(500);
    expect(codes(surface.tick())).toEqual(["TIMERS_PAUSED"]);
    // Said once, not on every refused tick.
    expect(surface.tick().diagnostics).toEqual([]);
    expect(counters.tick).toBe(ticks);
    host.advance(600);
    surface.tick();
    expect(counters.tick).toBe(ticks + 1);
    surface.dispose();
  });

  it("a timer callback that throws is a diagnostic and the others still run", () => {
    const host = fakeHost();
    const logs: string[] = [];
    const surface = surfaceOf(prepared, { host: { now: host.now, log: (_level, message) => logs.push(message) } });
    surface.setSource({ revision: 1, finished: true, source: `export default function A() {\n  const [n, setN] = useState(0);\n  useEffect(() => { setTimeout(() => { throw new Error("boom"); }, 10); setTimeout(() => setN(1), 10); }, []);\n  return <Text>n {n}</Text>;\n}\n` });
    host.advance(20);
    const result = surface.tick();
    expect(result.diagnostics).toMatchObject([{ code: "RUNTIME_ERROR", phase: "timer" }]);
    expect(allText(result.frame!.tree)).toBe("n 1");
    expect(logs).toEqual(["timer callback: boom"]);
    surface.dispose();
  });
});
