import { beforeAll, describe, expect, it } from "vitest";
import { applyOperations, operationsOfWrite, prepare } from "../src/index";
import type { Effect, Prepared, Surface } from "../src/index";
import { allText, click, codes, find, surfaceOf } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

const TODO = `export default function Todo() {
  const [done, setDone] = useSharedState("done", []);
  const [title, setTitle] = useSharedState("title", "list");
  const toggle = (id) => setDone((d) => (d.includes(id) ? d.filter((x) => x !== id) : [...d, id]));
  return (
    <Stack>
      <Text>{title}:{done.join(",")}</Text>
      <Button onClick={() => toggle("a")}>a</Button>
      <Button onClick={() => toggle("b")}>b</Button>
      <Button onClick={() => { toggle("a"); setTitle("both"); }}>two</Button>
      <Button onClick={() => setTitle(title)}>same</Button>
      <Button onClick={() => raft.reply("hello")}>reply</Button>
      <Button onClick={() => raft.openLink("https://example.com/x")}>link</Button>
      <Button onClick={() => raft.openLink("javascript:alert(1)")}>badlink</Button>
    </Stack>
  );
}
`;
/** The text of the surface's first <Text>. */
const label = (surface: Surface): string => allText([find(surface.current()!.tree, (n) => n.t === "Text")!]);

describe("operationsOfWrite: the guest's whole-object write as per-key set operations", () => {
  it("one operation for the key whose value differs; none when nothing differs", () => {
    const view = { done: ["a"], title: "list" };
    expect(operationsOfWrite(view, '{"done":["a","b"],"title":"list"}')!.operations).toEqual([{ op: "set", key: "done", value: ["a", "b"] }]);
    expect(operationsOfWrite(view, '{"done":["a"],"title":"list","n":null}')!.operations).toEqual([{ op: "set", key: "n", value: null }]);
    expect(operationsOfWrite(view, '{"done":["a"],"title":"list"}')!.operations).toEqual([]);
    // A key that would name the prototype is not a state key.
    const hostile = operationsOfWrite(view, '{"done":["a"],"title":"list","__proto__":{"x":1},"constructor":2}')!;
    expect(hostile.operations).toEqual([]);
    expect(Object.keys(hostile.whole)).toEqual(["done", "title"]);
    expect(operationsOfWrite(view, "[1]")).toBeNull();
    expect(operationsOfWrite(view, "{")).toBeNull();
    expect(applyOperations(view, [{ op: "set", key: "title", value: "x" }])).toEqual({ done: ["a"], title: "x" });
  });
});

describe("effects while the source streams (preview)", () => {
  it("a shared-state write, a reply and a link are not emitted, not queued, and the write is taken back", () => {
    const surface = surfaceOf(prepared);
    surface.appendSource({ revision: 1, offset: 0, text: TODO });
    expect(surface.status()).toBe("preview");
    expect(label(surface)).toBe("list:");
    const write = click(surface, "a");
    expect(write.effects).toEqual([]);
    expect(codes(write)).toEqual(["EFFECT_SUPPRESSED"]);
    // The value the guest showed for a moment is not on screen: nothing pretends to be saved.
    expect(label(surface)).toBe("list:");
    expect(surface.pendingOperations()).toEqual([]);
    const reply = click(surface, "reply");
    expect(reply.effects).toEqual([]);
    expect(codes(reply)).toEqual(["EFFECT_SUPPRESSED"]);
    expect(click(surface, "link").effects).toEqual([]);
    // Finish: nothing that was asked for during the preview comes out now.
    const end = surface.finishSource({ revision: 1 });
    expect(end.status).toBe("ready");
    expect(end.effects.filter((e) => e.type !== "initState")).toEqual([]);
    expect(label(surface)).toBe("list:");
    // The person clicks again: now it leaves.
    expect(click(surface, "a").effects.map((e) => e.type)).toEqual(["proposeState"]);
    surface.dispose();
  });

  it("with references on, a frame the session skipped is answered by one full snapshot, not by an exception", () => {
    // The frame of the click is replaced by the frame after the write was taken back:
    // the next frame the guest sends is based on a frame this host never committed.
    const surface = surfaceOf(prepared, { compiler: { cells: true } });
    surface.appendSource({ revision: 1, offset: 0, text: TODO });
    for (let i = 0; i < 3; i++) {
      const write = click(surface, "a");
      expect(codes(write)).toEqual(["EFFECT_SUPPRESSED"]);
      expect(write.changed).toBe(true);
      expect(label(surface)).toBe("list:");
    }
    expect(surface.finishSource({ revision: 1 }).status).toBe("ready");
    surface.dispose();
  });

  it("local state and timers do run in the preview", () => {
    const surface = surfaceOf(prepared);
    surface.appendSource({ revision: 1, offset: 0, text: `export default function A() {\n  const [n, setN] = useState(0);\n  return <Button onClick={() => setN(n + 1)}>n {n}</Button>;\n}\n` });
    expect(click(surface, "n 0")).toMatchObject({ changed: true, diagnostics: [], effects: [] });
    expect(allText(surface.current()!.tree)).toBe("n 1");
    surface.dispose();
  });
});

describe("effects of a finished surface", () => {
  const ready = (options = {}) => {
    const surface = surfaceOf(prepared, { surfaceGeneration: 4, ...options });
    const first = surface.setSource({ revision: 1, source: TODO, finished: true });
    return { surface, first };
  };

  it("offers the defaults once for a state that does not exist (create-if-absent)", () => {
    const { surface, first } = ready();
    expect(first.effects).toEqual([{ type: "initState", surfaceId: "s1", surfaceGeneration: 4, sourceRevision: 1, operationId: expect.stringMatching(/^[0-9a-f]{32}\.\d+$/), expectedRevision: 0, defaults: { done: [], title: "list" }, schemaVersion: 1 }]);
    // DECISIONS-step5 item 13: the proposal has an operation id of its own: another mount
    // (a second viewer, a reload) and a later source's proposal each have another one,
    // and a write of the same surface never shares it.
    const initId = (first.effects[0] as { operationId: string }).operationId;
    const again = ready();
    const otherId = (again.first.effects[0] as { operationId: string }).operationId;
    expect(otherId).not.toBe(initId);
    const later = again.surface.setSource({ revision: 2, source: TODO.replace('"list"', '"list 2"'), finished: true });
    const laterId = (later.effects.find((e) => e.type === "initState") as { operationId: string }).operationId;
    expect(new Set([initId, otherId, laterId]).size).toBe(3);
    // The answer is a snapshot; one that names the request is taken like any other.
    expect(again.surface.applyState({ type: "snapshot", operationId: laterId, revision: 1, state: { done: ["a"], title: "saved" } }).diagnostics).toEqual([]);
    expect(label(again.surface)).toBe("saved:a");
    again.surface.dispose();
    // Without a unique id the defaults are not proposed (and it is said), rather than sent under an id that could repeat.
    const noIds = surfaceOf(prepared, { host: { now: () => 0, newId: () => "" } });
    const refused = noIds.setSource({ revision: 1, source: TODO, finished: true });
    expect(refused.effects).toEqual([]);
    expect(refused.diagnostics.map((d) => d.code)).toEqual(["UNSUPPORTED_CAPABILITY"]);
    noIds.dispose();
    surface.dispose();
    const known = ready({ initialState: { revision: 3, state: { done: ["b"], title: "saved" } } });
    expect(known.first.effects).toEqual([]);
    expect(label(known.surface)).toBe("saved:b");
    expect(known.first.frame!.envelope.stateRevision).toBe(3);
    known.surface.dispose();
  });

  it("a setter is one set operation on its key, with the confirmed revision as base; the tree shows it at once", () => {
    const { surface } = ready({ initialState: { revision: 3, state: { done: [], title: "list" } } });
    const result = click(surface, "a");
    const operationId = (result.effects[0] as Extract<Effect, { type: "proposeState" }>).operationId;
    // Ruling 5: the default id is <session instance id>.<n>, not <surfaceId>/<n>.
    expect(operationId.startsWith(`${prepared.sessionInstanceId}.`)).toBe(true);
    expect(prepared.sessionInstanceId).toMatch(/^[0-9a-f]{32}$/);
    expect(result.effects).toEqual([
      { type: "proposeState", surfaceId: "s1", surfaceGeneration: 4, sourceRevision: 1, operationId, baseRevision: 3, operations: [{ op: "set", key: "done", value: ["a"] }] },
    ]);
    expect(label(surface)).toBe("list:a");
    // Not confirmed yet: the frame still stands on revision 3.
    expect(result.frame!.envelope.stateRevision).toBe(3);
    expect(surface.pendingOperations()).toHaveLength(1);
    // Two setters in one handler: two operations in call order, ONE pending entry. It is
    // not sent yet (ruling 6: one write is out per surface): it goes out when the first is confirmed.
    const two = click(surface, "two");
    expect(two.effects).toEqual([]);
    expect(surface.pendingOperations().map((p) => [p.sent, p.operations.map((o) => o.key)])).toEqual([[true, ["done"]], [false, ["done", "title"]]]);
    const next = surface.applyState({ type: "accepted", operationId, revision: 4, state: { done: ["a"], title: "list" } });
    expect(next.effects).toMatchObject([{ type: "proposeState", baseRevision: 4, operations: [{ op: "set", key: "done", value: [] }, { op: "set", key: "title", value: "both" }] }]);
    // A setter that stores the value that is there sends nothing.
    expect(click(surface, "same").effects).toEqual([]);
    expect(surface.pendingOperations()).toHaveLength(1);
    surface.dispose();
  });

  // The rules of the overlay (ruling 6) are in vectors/session-semantic.json, hand-derived;
  // these two check details of this implementation's results.
  it("applyState accepted: the confirmed state is drawn synchronously, the next operation goes out with it", () => {
    const { surface } = ready({ initialState: { revision: 3, state: { done: [], title: "list" } } });
    const first = click(surface, "a").effects[0] as Extract<Effect, { type: "proposeState" }>;
    expect(click(surface, "b").effects).toEqual([]);
    expect(label(surface)).toBe("list:a,b");
    const accepted = surface.applyState({ type: "accepted", operationId: first.operationId, revision: 4, state: { done: ["a"], title: "list" } });
    // The tree does not change (a,b was shown already); the revision the frame stands on does.
    expect(accepted.changed).toBe(false);
    expect(surface.current()!.envelope.stateRevision).toBe(4);
    const second = accepted.effects[0] as Extract<Effect, { type: "proposeState" }>;
    expect(second).toMatchObject({ baseRevision: 4, operations: [{ op: "set", key: "done", value: ["a", "b"] }] });
    expect(surface.pendingOperations().map((p) => p.operationId)).toEqual([second.operationId]);
    const done = surface.applyState({ type: "accepted", operationId: second.operationId, revision: 5, state: { done: ["a", "b"], title: "list" } });
    expect(done.changed).toBe(false);
    expect(surface.current()!.envelope.stateRevision).toBe(5);
    expect(surface.pendingOperations()).toEqual([]);
    // The next write is based on revision 5.
    expect((click(surface, "a").effects[0] as Extract<Effect, { type: "proposeState" }>).baseRevision).toBe(5);
    surface.dispose();
  });

  it("applyState conflict: the server's state is shown, the operation and the later ones are handed back", () => {
    const { surface } = ready({ initialState: { revision: 3, state: { done: [], title: "list" } } });
    const first = click(surface, "a").effects[0] as Extract<Effect, { type: "proposeState" }>;
    click(surface, "b");
    const waiting = surface.pendingOperations()[1]!;
    const conflict = surface.applyState({ type: "conflict", operationId: first.operationId, revision: 9, state: { done: ["z"], title: "theirs" } });
    expect(codes(conflict)).toEqual(["STATE_CONFLICT"]);
    expect(conflict.diagnostics[0]!.message).toContain(waiting.operationId);
    expect(conflict.droppedOperations).toEqual([
      { operationId: first.operationId, operations: [{ op: "set", key: "done", value: ["a"] }], reason: "conflict" },
      { operationId: waiting.operationId, operations: [{ op: "set", key: "done", value: ["a", "b"] }], reason: "conflict" },
    ]);
    expect(conflict.effects).toEqual([]);
    expect(label(surface)).toBe("theirs:z");
    expect(conflict.frame!.envelope.stateRevision).toBe(9);
    expect(surface.pendingOperations()).toEqual([]);
    // A receipt for the operation that never went out is unknown.
    expect(codes(surface.applyState({ type: "accepted", operationId: waiting.operationId, revision: 10, state: {} }))).toEqual(["STALE_RECEIPT"]);
    expect(label(surface)).toBe("theirs:z");
    surface.dispose();
  });

  it("applyState denied and snapshot; an older snapshot is stale", () => {
    const { surface } = ready({ initialState: { revision: 3, state: { done: [], title: "list" } } });
    const op = click(surface, "a").effects[0] as Extract<Effect, { type: "proposeState" }>;
    const denied = surface.applyState({ type: "denied", operationId: op.operationId, code: "FORBIDDEN" });
    expect(codes(denied)).toEqual(["STATE_DENIED"]);
    expect(label(surface)).toBe("list:");
    const snapshot = surface.applyState({ type: "snapshot", revision: 6, state: { done: ["b"], title: "list" } });
    expect(snapshot.changed).toBe(true);
    expect(label(surface)).toBe("list:b");
    expect(snapshot.frame!.envelope.stateRevision).toBe(6);
    expect(codes(surface.applyState({ type: "snapshot", revision: 5, state: { done: [], title: "old" } }))).toEqual(["STALE_RECEIPT"]);
    expect(surface.applyState({ type: "snapshot", revision: 6, state: { done: ["b"], title: "list" } })).toMatchObject({ changed: false, diagnostics: [] });
    expect(label(surface)).toBe("list:b");
    surface.dispose();
  });

  it("the queue of unconfirmed operations is bounded: a write over it is refused and taken back", () => {
    const { surface } = ready({ initialState: { revision: 1, state: { done: [], title: "list" } }, limits: { maxPendingOperations: 2 } });
    click(surface, "a");
    click(surface, "b");
    const third = click(surface, "a");
    expect(third.effects).toEqual([]);
    expect(codes(third)).toEqual(["STATE_QUEUE_FULL"]);
    expect(label(surface)).toBe("list:a,b");
    expect(surface.pendingOperations()).toHaveLength(2);
    surface.dispose();
  });

  it("raft.reply is an action with a request id and the confirmed state revision; applyResult closes it", () => {
    const { surface } = ready({ initialState: { revision: 3, state: { done: [], title: "list" } } });
    const reply = click(surface, "reply");
    const requestId = (reply.effects[0] as Extract<Effect, { type: "emitAction" }>).requestId;
    expect(reply.effects).toEqual([{ type: "emitAction", surfaceId: "s1", surfaceGeneration: 4, sourceRevision: 1, action: "reply", requestId, expectedStateRevision: 3, payload: { text: "hello" } }]);
    const result = surface.applyResult({ requestId, status: "delivered", committedStateRevision: 4, state: { done: ["a"], title: "list" } });
    expect(result.changed).toBe(true);
    expect(label(surface)).toBe("list:a");
    expect(codes(surface.applyResult({ requestId, status: "delivered" }))).toEqual(["STALE_RECEIPT"]);
    surface.dispose();
  });

  it("ids: the host's generator is used; an id that repeats, or none at all, makes the write and the action unavailable", () => {
    // Ruling 5: never a silent fallback to an id that could collide.
    const fixed = surfaceOf(prepared, { host: { now: () => 0, newId: () => "same" }, initialState: { revision: 1, state: { done: [], title: "list" } } });
    fixed.setSource({ revision: 1, source: TODO, finished: true });
    expect(click(fixed, "a").effects).toMatchObject([{ type: "proposeState", operationId: "same" }]);
    const again = click(fixed, "reply");
    expect(again.effects).toEqual([]);
    expect(codes(again)).toEqual(["UNSUPPORTED_CAPABILITY"]);
    fixed.dispose();
    const none = surfaceOf(prepared, { host: { now: () => 0, newId: () => "" }, initialState: { revision: 1, state: { done: [], title: "list" } } });
    none.setSource({ revision: 1, source: TODO, finished: true });
    const write = click(none, "a");
    expect(write.effects).toEqual([]);
    expect(codes(write)).toEqual(["UNSUPPORTED_CAPABILITY"]);
    // The write is taken back in the same call: nothing pretends to be saved.
    expect(label(none)).toBe("list:");
    expect(none.pendingOperations()).toEqual([]);
    none.dispose();
  });

  it("raft.openLink: an http(s) URL is a navigate effect, anything else is blocked", () => {
    const { surface } = ready();
    expect(click(surface, "link").effects).toEqual([{ type: "navigate", surfaceId: "s1", url: "https://example.com/x" }]);
    const bad = click(surface, "badlink");
    expect(bad.effects).toEqual([]);
    expect(codes(bad)).toEqual(["LINK_BLOCKED"]);
    surface.dispose();
  });

  it("a render, a module body, an effect and a timer cannot send anything (ruling 4): only an event can", () => {
    const fromRender = surfaceOf(prepared);
    const r = fromRender.setSource({ revision: 1, finished: true, source: `raft.reply("from the module body");\nexport default function A() {\n  const [v, setV] = useSharedState("v", 0);\n  useEffect(() => { setV(1); raft.reply("from an effect"); }, []);\n  return <Text>v {v}</Text>;\n}\n` });
    expect(r.effects.filter((e) => e.type !== "initState")).toEqual([]);
    expect(r.diagnostics.filter((d) => d.code === "EFFECT_SUPPRESSED").map((d) => /\[origin: (\w+)\]/.exec(d.message)?.[1])).toEqual(["module", "effect", "effect"]);
    expect(allText(fromRender.current()!.tree)).toBe("v 0");
    fromRender.dispose();

    let now = 0;
    const timed = surfaceOf(prepared, { host: { now: () => now }, initialState: { revision: 1, state: { v: 0 } } });
    timed.setSource({ revision: 1, finished: true, source: `export default function A() {\n  const [v, setV] = useSharedState("v", 0);\n  const [started, setStarted] = useState(false);\n  return <Stack><Text>v {v}</Text><Button onClick={() => { setStarted(true); setTimeout(() => { setV(5); raft.reply("later"); }, 100); }}>start</Button></Stack>;\n}\n` });
    click(timed, "start");
    now = 200;
    const tick = timed.tick();
    // Step 5: a timer's write is dropped in the guest (it was a proposeState before), named by its origin, and not queued.
    expect(tick.effects).toEqual([]);
    expect(tick.diagnostics.map((d) => [d.code, d.phase, /\[origin: (\w+)\]/.exec(d.message)?.[1]])).toEqual([["EFFECT_SUPPRESSED", "state", "timer"], ["EFFECT_SUPPRESSED", "action", "timer"]]);
    expect(timed.pendingOperations()).toEqual([]);
    expect(allText(timed.current()!.tree)).toBe("v 0start");
    timed.dispose();
  });
});
