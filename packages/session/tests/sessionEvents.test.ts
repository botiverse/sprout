import { beforeAll, describe, expect, it } from "vitest";
import type { VNode } from "@genui/protocol";
import { collectBindings, staleEventReason } from "../src/index";
import type { Prepared } from "../src/index";
import { allText, button, click, codes, eventOf, prepareCounting, surfaceOf } from "./helpers";
import type { Counters } from "./helpers";

let prepared: Prepared;
let counters: Counters;
beforeAll(async () => {
  ({ prepared, counters } = await prepareCounting());
});

describe("staleEventReason: the one rule for whether an event may reach the guest", () => {
  const tree: VNode[] = [
    { i: "a", g: "c", t: "Stack", p: {}, e: {}, c: ["text", { i: "b", g: "c", t: "Button", p: {}, e: { click: { h: 0, e: 7 } }, c: [] }, { i: "c", g: "c", t: "Button", p: {}, e: { click: { h: -3, e: 7 }, focus: { h: 1, e: 7 } }, c: [] }] },
  ];
  const bindings = collectBindings(tree);
  const base = { disposed: false, surfaceId: "s1", runtimeEpoch: 7, frame: { runtimeEpoch: 7, frameRevision: 12 }, tableIsCurrent: true, bindings };
  const live = { surfaceId: "s1", epoch: 7, frameRevision: 12, nodeId: "b", name: "click", handler: 0 };

  it("collects the events of every node that has any, by node id", () => {
    expect([...bindings.keys()]).toEqual(["b", "c"]);
  });
  it("live: the committed tree binds this handler to this event of this node, under the current epoch and frame", () => {
    expect(staleEventReason({ ...base, event: live })).toBeNull();
    // The sign of a handler id means nothing here.
    expect(staleEventReason({ ...base, event: { ...live, nodeId: "c", handler: -3 } })).toBeNull();
    expect(staleEventReason({ ...base, event: { ...live, nodeId: "c", name: "focus", handler: 1 } })).toBeNull();
    // The surface id is checked when it is given.
    expect(staleEventReason({ ...base, event: { ...live, surfaceId: undefined } })).toBeNull();
  });
  it("stale: any one of surface, epoch, frame, node, event name or handler is not the committed one", () => {
    expect(staleEventReason({ ...base, event: { ...live, surfaceId: "other" } })).toMatch(/for surface other/);
    expect(staleEventReason({ ...base, event: { ...live, epoch: 6 } })).toMatch(/epoch 6 is not the current epoch 7/);
    expect(staleEventReason({ ...base, event: { ...live, frameRevision: 11 } })).toMatch(/not the current frame/);
    expect(staleEventReason({ ...base, event: { ...live, nodeId: "a" } })).toMatch(/no such event/);
    expect(staleEventReason({ ...base, event: { ...live, nodeId: "zz" } })).toMatch(/no such event/);
    expect(staleEventReason({ ...base, event: { ...live, name: "focus" } })).toMatch(/no such event/);
    expect(staleEventReason({ ...base, event: { ...live, name: "constructor" } })).toMatch(/no such event/);
    // A handler id that exists, on another node: an integer alone never reaches the guest.
    expect(staleEventReason({ ...base, event: { ...live, handler: -3 } })).toMatch(/not the one/);
    expect(staleEventReason({ ...base, event: { ...live, handler: 0.5 } })).toMatch(/not the one/);
  });
  it("stale: the guest was replaced or its table is not the tree's, there is no frame, the surface is disposed", () => {
    // The tree on screen is of epoch 7, the guest instance is 8 now: its handlers are gone,
    // whatever epoch the event claims.
    expect(staleEventReason({ ...base, runtimeEpoch: 8, event: live })).toMatch(/handlers of the frame on screen are gone/);
    expect(staleEventReason({ ...base, runtimeEpoch: 8, event: { ...live, epoch: 8 } })).toMatch(/handlers of the frame on screen are gone/);
    expect(staleEventReason({ ...base, tableIsCurrent: false, event: live })).toMatch(/handlers of the frame on screen are gone/);
    expect(staleEventReason({ ...base, frame: null, bindings: null, event: live })).toMatch(/no frame/);
    expect(staleEventReason({ ...base, disposed: true, event: live })).toMatch(/disposed/);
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
    const event = eventOf(old, button(old.tree, "first"));
    click(surface, "second");
    const before = counters.dispatch;
    const stale = surface.dispatch(event);
    expect(stale).toMatchObject({ changed: false, frame: null, effects: [] });
    expect(codes(stale)).toEqual(["STALE_EVENT"]);
    expect(counters.dispatch).toBe(before);
    expect(allText(surface.current()!.tree)).toBe("n 0firstm 1second");
    surface.dispose();
  });

  it("refuses an event whose handler, node, name, epoch, frame or surface is not the current frame's", () => {
    const surface = surfaceOf(prepared);
    surface.setSource({ revision: 1, source: HEAD + TAIL, finished: true });
    const frame = surface.current()!;
    const good = eventOf(frame, button(frame.tree, "first"));
    const other = eventOf(frame, button(frame.tree, "second"));
    const before = counters.dispatch;
    for (const event of [
      { ...good, handler: 99 },
      { ...good, handler: -1 },
      // The second button's handler id, sent for the first button.
      { ...good, handler: other.handler },
      { ...good, nodeId: `${good.nodeId}x` },
      { ...good, name: "change" },
      { ...good, epoch: good.epoch + 1 },
      { ...good, frameRevision: good.frameRevision + 1 },
      { ...good, surfaceId: "another" },
    ]) expect(codes(surface.dispatch(event))).toEqual(["STALE_EVENT"]);
    expect(counters.dispatch).toBe(before);
    surface.dispose();
  });

  it("refuses the handlers of a replaced tree: a new source revision is a new guest under a new epoch", () => {
    const surface = surfaceOf(prepared);
    surface.setSource({ revision: 1, source: HEAD + TAIL, finished: true });
    const old = surface.current()!;
    const first = eventOf(old, button(old.tree, "first"));
    const second = eventOf(old, button(old.tree, "second"));
    // Revision 2 has no second card.
    surface.setSource({ revision: 2, source: `${HEAD}    </Stack>\n  );\n}\n`, finished: true });
    const now = surface.current()!;
    expect(allText(now.tree)).toBe("n 0first");
    expect(now.envelope.runtimeEpoch).toBe(old.envelope.runtimeEpoch + 1);
    const before = counters.dispatch;
    // The old epoch is refused, for the button that is still there and for the one that is gone.
    expect(codes(surface.dispatch(first))).toEqual(["STALE_EVENT"]);
    expect(codes(surface.dispatch(second))).toEqual(["STALE_EVENT"]);
    // Relabelled with the new epoch and frame, the removed button is still not in the tree.
    expect(codes(surface.dispatch({ ...second, epoch: now.envelope.runtimeEpoch, frameRevision: now.envelope.frameRevision }))).toEqual(["STALE_EVENT"]);
    expect(counters.dispatch).toBe(before);
    expect(click(surface, "first").changed).toBe(true);
    surface.dispose();
  });

  it("streaming does not change the epoch; a finished source that starts in a new guest does, and the preview's handlers are refused", () => {
    const surface = surfaceOf(prepared);
    surface.appendSource({ revision: 1, offset: 0, text: HEAD });
    const epoch = surface.current()!.envelope.runtimeEpoch;
    surface.appendSource({ revision: 1, offset: HEAD.length, text: TAIL });
    const preview = surface.current()!;
    expect(preview.envelope.runtimeEpoch).toBe(epoch);
    const event = eventOf(preview, button(preview.tree, "first"));
    expect(surface.finishSource({ revision: 1 }).changed).toBe(true);
    expect(surface.current()!.envelope).toMatchObject({ runtimeEpoch: epoch + 1, frameRevision: 1 });
    expect(codes(surface.dispatch(event))).toEqual(["STALE_EVENT"]);
    expect(click(surface, "first").changed).toBe(true);
    surface.dispose();
  });

  it("passes the event's declared arguments to the handler, or nothing at all", () => {
    const surface = surfaceOf(prepared);
    surface.setSource({
      revision: 1,
      finished: true,
      source: `export default function A() {\n  const [v, setV] = useState("");\n  const [on, setOn] = useState(false);\n  return <Stack><Input value={v} onChange={(e) => setV(e.target.value)} /><Switch checked={on} onCheckedChange={setOn} /><Text>{v}:{String(on)}</Text></Stack>;\n}\n`,
    });
    const input = () => surface.current()!.tree.flatMap((n) => (typeof n === "string" ? [] : n.c)).find((n) => typeof n !== "string" && n.t === "Input") as Exclude<VNode, string>;
    const toggle = () => surface.current()!.tree.flatMap((n) => (typeof n === "string" ? [] : n.c)).find((n) => typeof n !== "string" && n.t === "Switch") as Exclude<VNode, string>;
    surface.dispatch({ ...eventOf(surface.current()!, input(), "change"), args: [{ $event: { value: "héllo" } }] });
    surface.dispatch({ ...eventOf(surface.current()!, toggle(), "checkedChange"), args: [true] });
    expect(allText(surface.current()!.tree)).toBe("héllo:true");
    // Step 5 (ruling 10): arguments that do not fit refuse the whole dispatch; nothing is
    // dropped or cut and the guest is not called. (The cases are in session-semantic.json.)
    const extraField = surface.dispatch({ ...eventOf(surface.current()!, input(), "change"), args: [{ $event: { value: "x", node: { no: 1 } } }] });
    const extraArgument = surface.dispatch({ ...eventOf(surface.current()!, toggle(), "checkedChange"), args: [false, { not: "passed" }] });
    expect([codes(extraField), codes(extraArgument)]).toEqual([["INVALID_EVENT"], ["INVALID_EVENT"]]);
    expect(extraField.diagnostics[0]).toMatchObject({ phase: "event", nodeId: input().i });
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
    const live = eventOf(frame, button(frame.tree, "first"));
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
    const event = surface.dispatch(live);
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
