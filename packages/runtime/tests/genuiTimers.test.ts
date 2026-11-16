import { beforeAll, describe, expect, it } from "vitest";
import { compile } from "./helpers/legacyCompile";
import { createBlock, initEngine, SandboxError } from "../src/index";
import type { SandboxBlock } from "../src/index";
import { TICK_BUDGET_MS, TickBudget } from "../src/index";

type Node = string | { i: string; g: string; t: string; p: Record<string, any>; e?: Record<string, { h: number; e: number }>; c: Node[] };
/** The items of a frame (genui.tree/1), from its JSON text. */
const root = (json: string): Node[] => JSON.parse(json).root;
interface Tick { t: Node[] | null; r: boolean; n: number | null; c: number }
const text = (n: Node): string => (typeof n === "string" ? n : n.c.map(text).join(""));

/** A block on a clock the test moves: the host's scheduler, by hand. */
function mount(source: string, logs: string[] = []) {
  let now = 1000;
  const block: SandboxBlock = createBlock(["Stack", "Button", "Text"], { onLog: (level, m) => logs.push(`${level}:${m}`), onReply() {}, onOpenLink() {} }, { now: () => now });
  block.load(compile(source));
  const tree: Node[] = root(block.render());
  return {
    block,
    tree,
    schedule: () => JSON.parse(block.schedule()) as Omit<Tick, "t">,
    /** Move the clock by `ms` and run what is due. */
    tick: (ms: number) => { now += ms; const r = JSON.parse(block.tick(now)); return { ...r, t: r.t ? r.t.root : null } as Tick; },
    now: () => now,
  };
}

beforeAll(async () => {
  await initEngine();
});

describe("timers and frames in the sandbox, driven by the host's clock", () => {
  it("setTimeout fires once through __tick, re-renders once, and leaves nothing pending", () => {
    const b = mount(`export default function A() { const [n, setN] = useState(0);
      useEffect(() => { const id = setTimeout(() => { setN((v) => v + 1); setN((v) => v + 1); }, 100); return () => clearTimeout(id); }, []);
      return <Text>{n}</Text>; }`);
    expect(text(b.tree[0])).toBe("0");
    expect(b.schedule()).toEqual({ r: false, n: 1100, c: 1 });
    expect(b.tick(50).t).toBeNull(); // not due: no call, no tree
    const fired = b.tick(60);
    expect(text(fired.t![0])).toBe("2"); // two setState in one callback, one tree
    expect(fired).toMatchObject({ r: false, n: null, c: 0 });
    expect(b.tick(1000).t).toBeNull();
    b.block.dispose();
  });

  it("setInterval repeats, and an interval that fell behind is called once, not once per missed period", () => {
    const b = mount(`export default function A() { const [n, setN] = useState(0);
      useEffect(() => { const id = setInterval(() => setN((v) => v + 1), 100); return () => clearInterval(id); }, []);
      return <Text>{n}</Text>; }`);
    expect(text(b.tick(100).t![0])).toBe("1");
    expect(text(b.tick(100).t![0])).toBe("2");
    // 10 s off screen: one call, and the next deadline is one period after now
    const back = b.tick(10000);
    expect(text(back.t![0])).toBe("3");
    expect(back.n).toBe(b.now() + 100);
    b.block.dispose();
  });

  it("requestAnimationFrame gets the tick's time, runs once per tick, and a loop keeps a frame pending", () => {
    const b = mount(`export default function A() { const [t, setT] = useState(0);
      useEffect(() => { let id; const frame = (now) => { setT(Math.round(now)); id = requestAnimationFrame(frame); }; id = requestAnimationFrame(frame); return () => cancelAnimationFrame(id); }, []);
      return <Text>{t}|{typeof performance.now()}|{typeof Date.now()}</Text>; }`);
    expect(b.schedule()).toMatchObject({ r: true, n: null, c: 1 });
    const first = b.tick(16);
    expect(text(first.t![0])).toBe("1016|number|number");
    expect(first).toMatchObject({ r: true, c: 1 }); // the callback asked for the next frame; it did not run twice
    expect(text(b.tick(16).t![0])).toBe("1032|number|number");
    b.block.dispose();
  });

  it("an effect's cleanup clears its timer: on unmount, and when its deps change", () => {
    const b = mount(`function Clock({ step }) { const [n, setN] = useState(0);
        useEffect(() => { const id = setInterval(() => setN((v) => v + step), 100); return () => clearInterval(id); }, [step]);
        return <Text>{n}</Text>; }
      export default function A() { const [mode, setMode] = useState(1);
        return <Stack><Button onClick={() => setMode(mode + 1)}>next</Button>{mode < 3 ? <Clock step={mode} /> : null}</Stack>; }`);
    const button = (tree: Node[]) => (tree[0] as any).c[0].e.click.h as number;
    expect(text((b.tick(100).t![0] as any).c[1])).toBe("1");
    let tree: Node[] = root(b.block.dispatch(button(b.tree), "[]")); // step 1 -> 2: old interval cleared, a new one set
    expect(b.schedule().c).toBe(1);
    expect(text((b.tick(100).t![0] as any).c[1])).toBe("3");
    tree = root(b.block.dispatch(button(tree), "[]")); // Clock unmounts
    expect(b.schedule()).toEqual({ r: false, n: null, c: 0 });
    expect(b.tick(1000).t).toBeNull();
    b.block.dispose();
  });

  it("a re-load while streaming keeps effect timers (not doubled) and restarts module-level ones", () => {
    const source = (label: string) => `let beats = 0; setInterval(() => { beats++; }, 50);
      export default function A() { const [n, setN] = useState(0);
        useEffect(() => { const id = setInterval(() => setN((v) => v + 1), 100); return () => clearInterval(id); }, []);
        return <Text>${label}{n}</Text>; }`;
    const b = mount(source("a"));
    expect(b.schedule().c).toBe(2);
    expect(text(b.tick(100).t![0])).toBe("a1");
    for (const label of ["b", "c", "d"]) {
      b.block.load(compile(source(label)), true);
      b.block.render();
    }
    expect(b.schedule().c).toBe(2); // still one effect interval and one module interval
    expect(text(b.tick(100).t![0])).toBe("d2"); // the effect's interval goes on, drawn by the new code
    b.block.dispose();
  });

  it("clamps a delay under 4 ms, and keeps at most 64 pending callbacks (the oldest go, one log line)", () => {
    const logs: string[] = [];
    const b = mount(`export default function A() { const [n, setN] = useState(0);
      useEffect(() => { setTimeout(() => setN(1), 0); for (let i = 0; i < 100; i++) setTimeout(() => setN((v) => v + 10), 500); }, []);
      return <Text>{n}</Text>; }`, logs);
    expect(b.schedule().c).toBe(64);
    expect(logs).toEqual(["warn:more than 64 pending timers: dropped the 37 oldest"]);
    // the 0 ms timer was among the oldest; the 64 that are left all fire at +500
    expect(b.tick(3).t).toBeNull();
    expect(text(b.tick(500).t![0])).toBe("640");
    const quick = mount(`export default function A() { const [n, setN] = useState(0); useEffect(() => { setTimeout(() => setN(1), 0); }, []); return <Text>{n}</Text>; }`);
    expect(quick.schedule().n).toBe(1004);
    expect(quick.tick(3).t).toBeNull();
    expect(text(quick.tick(1).t![0])).toBe("1");
    b.block.dispose();
    quick.block.dispose();
  });

  it("a callback that throws is logged and the others still run; one that never returns is interrupted and removed", () => {
    const logs: string[] = [];
    const b = mount(`export default function A() { const [n, setN] = useState(0);
      useEffect(() => { setTimeout(() => { throw new Error("boom"); }, 10); setTimeout(() => setN(7), 10); setInterval(() => { while (true) {} }, 50); }, []);
      return <Text>{n}</Text>; }`, logs);
    expect(text(b.tick(10).t![0])).toBe("7");
    expect(logs).toEqual(["error:timer callback: boom"]);
    let error: unknown;
    const t0 = performance.now();
    try { b.tick(50); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(SandboxError);
    expect((error as SandboxError).interrupted).toBe(true);
    expect(performance.now() - t0).toBeLessThan(500);
    // the next tick drops the interval that was interrupted; the block is usable
    expect(b.tick(50)).toMatchObject({ t: null, c: 0 });
    expect(root(b.block.render())).toHaveLength(1);
    b.block.dispose();
  });
});

describe("TickBudget", () => {
  it("pauses for a second once more than the budget was spent within a rolling second", () => {
    const budget = new TickBudget();
    for (let i = 0; i < 4; i++) budget.record(1000 + i * 100, TICK_BUDGET_MS / 4, false);
    expect(budget.pausedFor(1300)).toBe(0); // exactly the budget
    budget.record(1400, 1, false);
    expect(budget.pausedFor(1400)).toBe(1000);
    expect(budget.pausedFor(2400)).toBe(0);
    // the same work spread over more than a second never trips it
    const slow = new TickBudget();
    for (let i = 0; i < 20; i++) slow.record(i * 400, 60, false);
    expect(slow.pausedFor(20 * 400)).toBe(0);
  });

  it("an interrupted tick pauses at once, twice as long each time in a row, up to 30 s", () => {
    const budget = new TickBudget();
    budget.record(1000, 50, true);
    expect(budget.pausedFor(1000)).toBe(1000);
    budget.record(2000, 50, true);
    expect(budget.pausedFor(2000)).toBe(2000);
    for (let i = 0; i < 10; i++) budget.record(5000, 50, true);
    expect(budget.pausedFor(5000)).toBe(30000);
    budget.record(40000, 1, false);
    budget.record(40001, 50, true);
    expect(budget.pausedFor(40001)).toBe(1000);
  });
});

interface Reports { e: { l: string; m: string; n: number }[]; s: number }
const reportsOf = (b: { block: SandboxBlock }): Reports => JSON.parse(b.block.reports()!);

describe("a callback that throws goes on being called; its reports are merged and bounded", () => {
  it("the next call can work: an interval that throws until its data is there recovers; what it did before the throw stays", () => {
    const logs: string[] = [];
    const b = mount(`let data = null;
      export default function A() { const [n, setN] = useState(0); const [tries, setTries] = useState(0);
        useEffect(() => {
          setInterval(() => { setTries((v) => v + 1); setN(data.value); }, 10);
          setTimeout(() => { data = { value: 42 }; }, 25);
        }, []);
        return <Text>{n}/{tries}</Text>; }`, logs);
    // Three calls throw (data is null); the state set before each throw is kept and drawn.
    expect(text(b.tick(10).t![0])).toBe("0/1");
    expect(text(b.tick(10).t![0])).toBe("0/2");
    expect(b.schedule().c).toBe(2);
    expect(text(b.tick(10).t![0])).toBe("0/3");
    // The data arrived (the timeout, at 25 ms, ran after the interval in the third tick): the same interval works on its next call.
    expect(text(b.tick(10).t![0])).toBe("42/4");
    expect(text(b.tick(10).t![0])).toBe("42/5");
    expect(b.schedule().c).toBe(1);
    // Said once; the table has the count.
    expect(logs).toEqual(["error:timer callback: cannot read property 'value' of null"]);
    expect(reportsOf(b)).toEqual({ e: [{ l: "error", m: "timer callback: cannot read property 'value' of null", n: 3 }], s: 0 });
    b.block.dispose();
  });

  it("timers a callback armed before it threw are armed: a loop that re-arms itself and throws goes on, and so does a frame loop", () => {
    const logs: string[] = [];
    const b = mount(`export default function A() { const [n, setN] = useState(0);
      useEffect(() => {
        const loop = () => { setTimeout(loop, 10); setTimeout(() => setN((v) => v + 1), 5); throw new Error("loop"); };
        setTimeout(loop, 10);
        const frame = () => { requestAnimationFrame(frame); throw new Error("frame"); };
        requestAnimationFrame(frame);
      }, []);
      return <Text>{n}</Text>; }`, logs);
    for (let i = 0; i < 10; i++) b.tick(10);
    // The loop ran 10 times; each run armed the 5 ms timeout, 9 of which have fired.
    expect(text(root(b.block.render())[0]!)).toBe("9");
    expect(b.schedule()).toMatchObject({ c: 3, r: true });
    expect(logs.sort()).toEqual(["error:timer callback: frame", "error:timer callback: loop"]);
    expect(reportsOf(b).e.map((r) => [r.m, r.n]).sort()).toEqual([["timer callback: frame", 10], ["timer callback: loop", 10]]);
    b.block.dispose();
  });

  it("an interval that throws on every call: called every time, logged once, counted; a healthy interval beside it is untouched", () => {
    const logs: string[] = [];
    const b = mount(`let calls = 0;
      export default function A() { const [n, setN] = useState(0);
        useEffect(() => { setInterval(() => { calls++; notDefined.x; }, 10); setInterval(() => setN(calls), 10); }, []);
        return <Text>{n}</Text>; }`, logs);
    for (let i = 0; i < 1000; i++) b.tick(10);
    expect(text(root(b.block.render())[0]!)).toBe("1000");
    expect(b.schedule().c).toBe(2);
    expect(logs).toEqual(["error:timer callback: 'notDefined' is not defined"]);
    expect(reportsOf(b)).toEqual({ e: [{ l: "error", m: "timer callback: 'notDefined' is not defined", n: 1000 }], s: 0 });
    b.block.dispose();
  });

  it("many DIFFERENT errors: 32 are stored and logged, the rest are counted as suppressed; a stored one still counts up", () => {
    const logs: string[] = [];
    const b = mount(`let k = 0;
      export default function A() {
        useEffect(() => { setInterval(() => { k++; throw new Error("error number " + (k <= 100 ? k : 1)); }, 10); }, []);
        return <Text>x</Text>; }`, logs);
    for (let i = 0; i < 100; i++) b.tick(10);
    const table = reportsOf(b);
    expect(table.e).toHaveLength(32);
    expect(table.e.map((r) => r.m)).toEqual(Array.from({ length: 32 }, (_, i) => `timer callback: error number ${i + 1}`));
    expect(table.e.every((r) => r.n === 1)).toBe(true);
    expect(table.s).toBe(68);
    expect(logs).toHaveLength(32);
    // Errors the table holds go on being counted, also when it is full; nothing more is logged.
    for (let i = 0; i < 50; i++) b.tick(10);
    expect(reportsOf(b).e[0]).toEqual({ l: "error", m: "timer callback: error number 1", n: 51 });
    expect(reportsOf(b).s).toBe(68);
    expect(logs).toHaveLength(32);
    b.block.dispose();
  });

  it("the text of one entry is at most 300 units (never half a character), and all texts together at most 8192 bytes", () => {
    const logs: string[] = [];
    const b = mount(`let k = 0;
      export default function A() {
        useEffect(() => { setInterval(() => { k++; throw new Error(String(k).padStart(2, "0") + " " + (k === 1 ? "\u{1F600}".repeat(400) : "\u00e9".repeat(400))); }, 10); }, []);
        return <Text>x</Text>; }`, logs);
    for (let i = 0; i < 40; i++) b.tick(10);
    const table = reportsOf(b);
    for (const r of table.e) expect(r.m.length).toBeLessThanOrEqual(300);
    // "timer callback: 01 " is 19 units, then whole emoji (2 units each): 19 + 2 * 140 = 299, not 300 with half of one.
    expect(table.e[0]!.m.length).toBe(299);
    expect(table.e[0]!.m.endsWith("\u{1F600}")).toBe(true);
    expect(table.e[1]!.m.length).toBe(300);
    const bytes = table.e.reduce((sum, r) => sum + new TextEncoder().encode(r.m).length, 0);
    expect(bytes).toBeLessThanOrEqual(8192);
    // The first is 19 + 140 * 4 = 579 bytes, every other 19 + 281 * 2 = 581: 14 fit in 8192, the 15th does not.
    expect(table.e).toHaveLength(14);
    expect(bytes).toBe(579 + 13 * 581);
    expect(table.s).toBe(26);
    expect(logs).toHaveLength(14);
    b.block.dispose();
  });

  // The byte bound is counted in the guest and checked here with the HOST's encoder,
  // which knows nothing of the guest's arithmetic. A surrogate without its other half is
  // U+FFFD in UTF-8: three bytes, whichever half it is.
  const filled = (unit: string, count: number) => `let k = 0;
      export default function A() {
        useEffect(() => { setInterval(() => { k++; throw new Error(String(k).padStart(2, "0") + " " + ${unit}.repeat(${count})); }, 10); }, []);
        return <Text>x</Text>; }`;
  const hostBytes = (table: Reports) => table.e.reduce((sum, r) => sum + new TextEncoder().encode(r.m).length, 0);
  it.each([
    // [what, the unit as guest source, units of it per message, bytes of one stored text, entries that fit 8192]
    ["a lone LOW surrogate", `"\\uDC00"`, 400, 19 + 281 * 3, 9],
    ["a lone HIGH surrogate", `"\\uD83D"`, 400, 19 + 281 * 3, 9],
    ["a valid pair", `"\\uD83D\\uDE00"`, 400, 19 + 140 * 4, 14],
    // low, high, low, high ...: the first low is alone, every high after it has the next low: 1 lone + 140 pairs.
    ["a lone low and then pairs (a pair written the wrong way round, repeated)", `"\\uDE00\\uD83D"`, 400, 19 + 3 + 140 * 4, 14],
    // 281 units: 141 times U+00E9 (2 bytes) and 140 lone lows between them (3 bytes each).
    ["lone low surrogates between BMP characters", `"\\u00e9\\uDC00"`, 400, 19 + 141 * 2 + 140 * 3, 11],
    ["ASCII", `"a"`, 400, 300, 27],
  ] as const)("the 8192 bytes hold for %s (the host's TextEncoder counts)", (_what, unit, count, bytesEach, entries) => {
    const b = mount(filled(unit, count));
    for (let i = 0; i < 60; i++) b.tick(10);
    const table = reportsOf(b);
    for (const r of table.e) {
      expect(r.m.length).toBeLessThanOrEqual(300);
      expect(new TextEncoder().encode(r.m).length).toBe(bytesEach);
    }
    expect(hostBytes(table)).toBeLessThanOrEqual(8192);
    expect(table.e).toHaveLength(entries);
    expect(entries).toBe(Math.min(32, Math.floor(8192 / bytesEach)));
    expect(table.s).toBe(60 - entries);
    b.block.dispose();
  });

  it("the cut at 300 units: a pair across it goes whole (299 units); a lone surrogate at the cut stays; the bytes are what the host counts", () => {
    // "timer callback: " is 16 units: after 283 more, the next unit is the 300th.
    const one = (message: string): string => {
      const b = mount(`export default function A() {
        useEffect(() => { setTimeout(() => { throw new Error(${message}); }, 10); }, []);
        return <Text>x</Text>; }`);
      b.tick(10);
      const text = reportsOf(b).e[0]!.m;
      b.block.dispose();
      return text;
    };
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    // A valid pair whose high half is unit 300: a cut between the halves would leave a lone high (U+FFFD, 3 bytes). The pair goes.
    const split = one(`"x".repeat(283) + "\\uD83D\\uDE00tail"`);
    expect([split.length, bytes(split)]).toEqual([299, 299]);
    // A high surrogate at unit 300 that was alone already (an "a" follows): it stays, as U+FFFD: 299 + 3 bytes.
    const loneHigh = one(`"x".repeat(283) + "\\uD83Da-tail"`);
    expect([loneHigh.length, bytes(loneHigh)]).toEqual([300, 302]);
    // A lone low at unit 300: the same.
    const loneLow = one(`"x".repeat(283) + "\\uDE00a-tail"`);
    expect([loneLow.length, bytes(loneLow)]).toEqual([300, 302]);
    // A whole pair on units 299 and 300 is kept: 298 + 4 bytes.
    const whole = one(`"x".repeat(282) + "\\uD83D\\uDE00tail"`);
    expect([whole.length, bytes(whole), whole.endsWith("\u{1F600}")]).toEqual([300, 302, true]);
  });

  it("the timer cap is ONE report whatever number it carries: logged once, counted per tick", () => {
    const logs: string[] = [];
    const b = mount(`export default function A() { const [n, setN] = useState(0);
      useEffect(() => { for (let i = 0; i < 70; i++) setInterval(() => setN((v) => v + 1), 10); });
      return <Text>{n}</Text>; }`, logs);
    expect(b.schedule().c).toBe(64);
    expect(logs).toEqual(["warn:more than 64 pending timers: dropped the 6 oldest"]);
    for (let i = 0; i < 30; i++) b.tick(10);
    expect(logs).toHaveLength(1);
    expect(b.schedule().c).toBe(64);
    expect(reportsOf(b)).toEqual({ e: [{ l: "warn", m: "more than 64 pending timers: dropped the 6 oldest", n: 31 }], s: 0 });
    b.block.dispose();
  });

  it("a new instance starts with an empty table; a load into the same instance keeps it", () => {
    const logs: string[] = [];
    const source = `export default function A() { useEffect(() => { setInterval(() => { throw new Error("again"); }, 10); }, []); return <Text>x</Text>; }`;
    const b = mount(source, logs);
    b.tick(10);
    b.tick(10);
    b.block.load(compile(source));
    b.block.render();
    b.tick(10);
    expect(reportsOf(b).e).toEqual([{ l: "error", m: "timer callback: again", n: 3 }]);
    expect(logs).toHaveLength(1);
    const other = mount(source, logs);
    expect(reportsOf(other)).toEqual({ e: [], s: 0 });
    other.tick(10);
    expect(reportsOf(other).e).toEqual([{ l: "error", m: "timer callback: again", n: 1 }]);
    expect(logs).toHaveLength(2);
    b.block.dispose();
    other.block.dispose();
  });

  it("a program cannot read or call the table's entry point", () => {
    const b = mount(`export default function A() { let said = "no"; try { said = typeof __reports === "function" ? String(__reports()) : "none"; } catch (e) { said = e.message; } return <Text>{said}</Text>; }`);
    expect(text(b.tree[0]!)).toContain("is the host's to call");
    b.block.dispose();
  });
});
