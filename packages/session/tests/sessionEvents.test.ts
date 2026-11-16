import { beforeAll, describe, expect, it } from "vitest";
import type { VNode } from "@genui/protocol";
import { collectBindings, staleEventReason } from "../src/index";
import type { Prepared } from "../src/index";
import { allText, button, click, codes, prepareCounting, surfaceOf } from "./helpers";
import type { Counters } from "./helpers";

let prepared: Prepared;
let counters: Counters;
beforeAll(async () => {
  ({ prepared, counters } = await prepareCounting());
});

describe("staleEventReason: the one rule for whether an event may reach the guest", () => {
  const tree: VNode[] = [
    { i: "a", g: "c", t: "Stack", p: {}, e: {}, c: ["text", { i: "b", g: "c", t: "Button", p: {}, e: { click: { h: 0, e: 7 } }, c: [] }, { i: "c", g: "c", t: "Button", p: {}, e: { click: { h: -3, e: 2 } }, c: [] }] },
  ];
  const bindings = collectBindings(tree);
  const base = { disposed: false, currentFrameRevision: 12, tableIsCurrent: true, bindings };

  it("collects every binding of the tree, whatever its epoch", () => {
    expect([...bindings]).toEqual([[0, 7], [-3, 2]]);
  });
  it("live: the binding is in the current tree and names the current frame", () => {
    expect(staleEventReason({ ...base, event: { frameRevision: 12, handler: 0, epoch: 7 } })).toBeNull();
    // A part kept from an earlier load carries an older epoch and is live all the same.
    expect(staleEventReason({ ...base, event: { frameRevision: 12, handler: -3, epoch: 2 } })).toBeNull();
  });
  it("stale: another frame, an unknown handler, another epoch, a replaced table, no frame, disposed", () => {
    expect(staleEventReason({ ...base, event: { frameRevision: 11, handler: 0, epoch: 7 } })).toMatch(/not the current frame/);
    expect(staleEventReason({ ...base, event: { frameRevision: 12, handler: 1, epoch: 7 } })).toMatch(/not in the current frame/);
    expect(staleEventReason({ ...base, event: { frameRevision: 12, handler: 0.5, epoch: 7 } })).toMatch(/not in the current frame/);
    expect(staleEventReason({ ...base, event: { frameRevision: 12, handler: 0, epoch: 6 } })).toMatch(/epoch/);
    expect(staleEventReason({ ...base, tableIsCurrent: false, event: { frameRevision: 12, handler: 0, epoch: 7 } })).toMatch(/replaced/);
    expect(staleEventReason({ ...base, currentFrameRevision: null, bindings: null, event: { frameRevision: 12, handler: 0, epoch: 7 } })).toMatch(/no frame/);
    expect(staleEventReason({ ...base, disposed: true, event: { frameRevision: 12, handler: 0, epoch: 7 } })).toMatch(/disposed/);
  });
});

const HEAD = `export default function A() {
  const [n, setN] = useState(0);
  const [m, setM] = useState(0);
  return (
    <Stack>
      <Card><CardContent><Text>n {n}</Text><Button onClick={() => setN(n + 1)}>first</Button></CardContent></Card>
`;
const TAIL = `      <Card><CardContent><Text>m {m}</Text><Button onClick={() => setM(m + 1)}>second</Button></CardContent></Card>
    </Stack>
  );
}
`;

describe("dispatch", () => {
  it.each([["default", {}], ["cells and references", { cells: true }]])("a handler of a part that is still there after an appended chunk keeps working (%s)", (_mode, compiler) => {
    const surface = surfaceOf(prepared, { compiler });
    surface.appendSource({ revision: 1, offset: 0, text: HEAD });
    expect(allText(surface.current()!.tree)).toBe("n 0first");
    surface.appendSource({ revision: 1, offset: HEAD.length, text: TAIL });
    expect(allText(surface.current()!.tree)).toBe("n 0firstm 0second");
    // The first card was not replaced by the chunk: its button works, and so does the new one.
    expect(allText(click(surface, "first").frame!.tree)).toBe("n 1firstm 0second");
    expect(allText(click(surface, "second").frame!.tree)).toBe("n 1firstm 1second");
    surface.finishSource({ revision: 1 });
    expect(allText(click(surface, "first").frame!.tree)).toMatch(/^n \d+firstm \d+second$/);
    surface.dispose();
  });

  it("refuses the binding of an older frame, without calling the guest", () => {
    const surface = surfaceOf(prepared);
    surface.setSource({ revision: 1, source: HEAD + TAIL, finished: true });
    const old = surface.current()!;
    const binding = button(old.tree, "first").e.click!;
    click(surface, "second");
    const before = counters.dispatch;
    const stale = surface.dispatch({ frameRevision: old.envelope.frameRevision, handler: binding.h, epoch: binding.e });
    expect(stale).toMatchObject({ changed: false, frame: null, effects: [] });
    expect(codes(stale)).toEqual(["STALE_EVENT"]);
    expect(counters.dispatch).toBe(before);
    expect(allText(surface.current()!.tree)).toBe("n 0firstm 1second");
    surface.dispose();
  });

  it("refuses a handler that is not in the current frame, and a wrong epoch", () => {
    const surface = surfaceOf(prepared);
    surface.setSource({ revision: 1, source: HEAD + TAIL, finished: true });
    const frame = surface.current()!;
    const binding = button(frame.tree, "first").e.click!;
    const before = counters.dispatch;
    for (const event of [
      { frameRevision: frame.envelope.frameRevision, handler: 99, epoch: binding.e },
      { frameRevision: frame.envelope.frameRevision, handler: -1, epoch: binding.e },
      { frameRevision: frame.envelope.frameRevision, handler: binding.h, epoch: binding.e + 1 },
      { frameRevision: frame.envelope.frameRevision + 1, handler: binding.h, epoch: binding.e },
    ]) expect(codes(surface.dispatch(event))).toEqual(["STALE_EVENT"]);
    expect(counters.dispatch).toBe(before);
    surface.dispose();
  });

  it("refuses the handlers of a tree that was replaced: a reload (new revision), and a part that was removed", () => {
    const surface = surfaceOf(prepared);
    surface.setSource({ revision: 1, source: HEAD + TAIL, finished: true });
    const old = surface.current()!;
    const second = button(old.tree, "second").e.click!;
    // Revision 2 has no second card.
    surface.setSource({ revision: 2, source: `${HEAD}    </Stack>\n  );\n}\n`, finished: true });
    expect(allText(surface.current()!.tree)).toBe("n 0first");
    const before = counters.dispatch;
    expect(codes(surface.dispatch({ frameRevision: old.envelope.frameRevision, handler: second.h, epoch: second.e }))).toEqual(["STALE_EVENT"]);
    // Even with the new frame's number, the removed button's binding is not in the tree.
    const now = surface.current()!;
    const first = button(now.tree, "first").e.click!;
    if (second.h !== first.h || second.e !== first.e) {
      expect(codes(surface.dispatch({ frameRevision: now.envelope.frameRevision, handler: second.h, epoch: second.e }))).toEqual(["STALE_EVENT"]);
    }
    expect(counters.dispatch).toBe(before);
    expect(click(surface, "first").changed).toBe(true);
    surface.dispose();
  });

  it("refuses the handlers on screen after the guest was replaced at finish, until the new frame is used", () => {
    const surface = surfaceOf(prepared);
    surface.appendSource({ revision: 1, offset: 0, text: HEAD + TAIL });
    const preview = surface.current()!;
    const binding = button(preview.tree, "first").e.click!;
    expect(surface.finishSource({ revision: 1 }).changed).toBe(true);
    expect(surface.current()!.envelope.frameRevision).toBeGreaterThan(preview.envelope.frameRevision);
    expect(codes(surface.dispatch({ frameRevision: preview.envelope.frameRevision, handler: binding.h, epoch: binding.e }))).toEqual(["STALE_EVENT"]);
    expect(click(surface, "first").changed).toBe(true);
    surface.dispose();
  });

  it("passes bounded event fields and plain arguments to the handler", () => {
    const surface = surfaceOf(prepared);
    surface.setSource({
      revision: 1,
      finished: true,
      source: `export default function A() {\n  const [v, setV] = useState("");\n  const [on, setOn] = useState(false);\n  return <Stack><Input value={v} onChange={(e) => setV(e.target.value)} /><Switch checked={on} onCheckedChange={setOn} /><Text>{v}:{String(on)}</Text></Stack>;\n}\n`,
    });
    const input = () => surface.current()!.tree.flatMap((n) => (typeof n === "string" ? [] : n.c)).find((n) => typeof n !== "string" && n.t === "Input") as Exclude<VNode, string>;
    const toggle = () => surface.current()!.tree.flatMap((n) => (typeof n === "string" ? [] : n.c)).find((n) => typeof n !== "string" && n.t === "Switch") as Exclude<VNode, string>;
    let binding = input().e.change!;
    surface.dispatch({ frameRevision: surface.current()!.envelope.frameRevision, handler: binding.h, epoch: binding.e, event: { value: "héllo", node: { no: 1 } } });
    binding = toggle().e.checkedChange!;
    surface.dispatch({ frameRevision: surface.current()!.envelope.frameRevision, handler: binding.h, epoch: binding.e, args: [true, { not: "passed" }] });
    expect(allText(surface.current()!.tree)).toBe("héllo:true");
    surface.dispose();
  });

  it("a handler that throws is a diagnostic; the tree and its handlers stay", () => {
    const surface = surfaceOf(prepared);
    surface.setSource({ revision: 1, finished: true, source: `export default function A() {\n  const [n, setN] = useState(0);\n  return <Stack><Button onClick={() => { throw new Error("boom"); }}>bad</Button><Button onClick={() => setN(n + 1)}>good {n}</Button></Stack>;\n}\n` });
    const bad = click(surface, "bad");
    expect(bad.changed).toBe(false);
    expect(bad.diagnostics).toMatchObject([{ code: "RUNTIME_ERROR", phase: "event" }]);
    expect(click(surface, "good 0").changed).toBe(true);
    surface.dispose();
  });

  it("a handler that never returns is interrupted; the surface goes on", () => {
    const surface = surfaceOf(prepared, { limits: { callBudgetMs: 20 } });
    surface.setSource({ revision: 1, finished: true, source: `export default function A() {\n  const [n, setN] = useState(0);\n  return <Stack><Button onClick={() => { while (true) {} }}>spin</Button><Button onClick={() => setN(n + 1)}>good {n}</Button></Stack>;\n}\n` });
    expect(click(surface, "spin").diagnostics).toMatchObject([{ code: "INTERRUPTED", phase: "event" }]);
    expect(click(surface, "good 0").changed).toBe(true);
    surface.dispose();
  });
});

describe("dispose", () => {
  it("every later call is a rejected no-op, the guest is gone, and an event is stale", () => {
    const surface = surfaceOf(prepared);
    surface.setSource({ revision: 1, source: HEAD + TAIL, finished: true });
    const frame = surface.current()!;
    const binding = button(frame.tree, "first").e.click!;
    const disposedBefore = counters.disposed;
    surface.dispose();
    surface.dispose();
    expect(counters.disposed - disposedBefore).toBe(1);
    const before = { ...counters };
    const results = [
      surface.setSource({ revision: 2, source: HEAD + TAIL }),
      surface.appendSource({ revision: 1, offset: 0, text: "x" }),
      surface.finishSource({ revision: 1 }),
      surface.tick(5),
      surface.setVisibility({ visible: false }),
      surface.applyState({ type: "snapshot", revision: 3, state: {} }),
      surface.applyResult({ requestId: "r", status: "done" }),
    ];
    for (const result of results) {
      expect(result).toMatchObject({ changed: false, frame: null, effects: [], status: "disposed" });
      expect(codes(result)).toEqual(["SURFACE_DISPOSED"]);
    }
    const event = surface.dispatch({ frameRevision: frame.envelope.frameRevision, handler: binding.h, epoch: binding.e });
    expect(event.status).toBe("disposed");
    expect(codes(event)).toEqual(["SURFACE_DISPOSED", "STALE_EVENT"]);
    expect(counters).toEqual(before);
    expect(surface.status()).toBe("disposed");
    expect(surface.pendingOperations()).toEqual([]);
  });

  it("surfaces do not share a guest: a global, a memory limit and a dispose are each surface's own", () => {
    const a = surfaceOf(prepared, { surfaceId: "a" });
    const b = surfaceOf(prepared, { surfaceId: "b", limits: { memoryBytes: 2 * 1024 * 1024 } });
    const source = (name: string) => `globalThis.who = globalThis.who || "${name}";\nexport default function A() {\n  const [big, setBig] = useState(null);\n  return <Stack><Text>{globalThis.who}</Text><Button onClick={() => setBig(new Array(400000).fill("x").join("y"))}>grow</Button></Stack>;\n}\n`;
    a.setSource({ revision: 1, source: source("a"), finished: true });
    b.setSource({ revision: 1, source: source("b"), finished: true });
    expect(allText(a.current()!.tree)).toBe("agrow");
    expect(allText(b.current()!.tree)).toBe("bgrow");
    expect(prepared.isolated).toBe(true);
    // 800 KB of string: over b's 2 MB runtime with what is there already? Grow until it fails.
    let failed = false;
    for (let i = 0; i < 8 && !failed; i++) failed = click(b, "grow").diagnostics.some((d) => d.code === "RUNTIME_ERROR");
    expect(failed).toBe(true);
    // a has its own 32 MB and is not affected, also after b is gone.
    b.dispose();
    for (let i = 0; i < 8; i++) expect(click(a, "grow").diagnostics).toEqual([]);
    expect(a.memory().used).toBeGreaterThan(0);
    a.dispose();
  });
});
