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
