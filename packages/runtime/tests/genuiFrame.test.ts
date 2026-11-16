import { beforeAll, describe, expect, it } from "vitest";
import { GUEST_MAX_DEPTH, GUEST_MAX_NODES, MAX_GUEST_DIAGNOSTICS, MAX_LOG_CHARS, MAX_RENDER_PASSES, MAX_SHARED_STATE_CHARS, MAX_TIMERS, MIN_TIMER_DELAY_MS, PRIMITIVE_TAGS, PROTOCOL } from "@genui/protocol";
import type { GuestFrame, WireNode } from "@genui/protocol";
import { compile } from "./helpers/legacyCompile";
import semantic from "../../protocol/vectors/semantic.json";
import { SANDBOX_RUNTIME, createBlock, initEngine } from "../src/index";
import type { SandboxBlock, TickResult } from "../src/index";

// The frame the guest emits (genui.tree/1): new with the protocol step.
const mount = (now?: () => number): SandboxBlock => createBlock(["Stack", "Button", "Text"], { onLog() {}, onReply() {}, onOpenLink() {} }, { now });
const frame = (json: string): GuestFrame => JSON.parse(json) as GuestFrame;
const el = (n: unknown) => n as WireNode;

beforeAll(async () => {
  await initEngine();
});

describe("the frame the guest emits", () => {
  it("has the protocol, the runtime epoch its host gave the guest (a load does not change it) and the frame revision (frames that came out)", () => {
    const b = mount();
    const source = (label: string) => `export default function A() { const [n, setN] = useState(0); return <Button onClick={() => setN(n + 1)}>${label}{n}</Button>; }`;
    b.load(compile(source("a")));
    const first = frame(b.render());
    expect(Object.keys(first)).toEqual(["protocol", "runtimeEpoch", "frameRevision", "root"]);
    expect(first).toMatchObject({ protocol: PROTOCOL, runtimeEpoch: 1, frameRevision: 1 });
    const second = frame(b.dispatch(el(first.root[0]).e!.click!.h, "[]"));
    expect(second).toMatchObject({ runtimeEpoch: 1, frameRevision: 2 });
    b.load(compile(source("b")));
    const third = frame(b.render());
    expect(third).toMatchObject({ runtimeEpoch: 1, frameRevision: 3 });
    // A binding names the runtime epoch of the guest instance.
    expect(el(third.root[0]).e).toEqual({ click: { h: 0, e: 1 } });
    b.dispose();
    // The epoch is whatever the creator of the instance says.
    const later = createBlock(["Button"], { onLog() {}, onReply() {}, onOpenLink() {} }, { epoch: 7 });
    later.load(compile(source("c")));
    const frame7 = frame(later.render());
    expect(frame7).toMatchObject({ runtimeEpoch: 7, frameRevision: 1 });
    expect(el(frame7.root[0]).e).toEqual({ click: { h: 0, e: 7 } });
    later.dispose();
  });

  it("node ids: n:<index> without a key, k:<key> with one, the key escaped like a JSON Pointer", () => {
    const b = mount();
    b.load(compile(`export default function A() { return <Stack>{["a/b", "a~1b", "~", "n:0", "plain"].map((k) => <Text key={k}>{k}</Text>)}<Text>last</Text></Stack>; }`));
    const ids = el(frame(b.render()).root[0]).c!.map((c) => el(c).i);
    // "a/b" and "a~1b" are different keys and stay different ids; no key can look like a
    // position or add a level.
    expect(ids).toEqual(["/n:0/r/n:0/k:a~1b", "/n:0/r/n:0/k:a~01b", "/n:0/r/n:0/k:~0", "/n:0/r/n:0/k:n:0", "/n:0/r/n:0/k:plain", "/n:0/r/n:1"]);
    expect(new Set(ids).size).toBe(ids.length);
    b.dispose();
  });

  it("vectors/semantic.json, ids: the hand-derived ids of keyed children", () => {
    const b = mount();
    b.load(compile(`export default function A() { return <Stack>{${JSON.stringify(semantic.ids.keys)}.map((k) => <Text key={k}>x</Text>)}<Text>no key</Text></Stack>; }`));
    const f = frame(b.render());
    expect(el(f.root[0]).i).toBe("/n:0/r");
    expect(el(f.root[0]).c!.map((c) => el(c).i)).toEqual(semantic.ids.expectIds);
    expect(f.diagnostics!.map((d) => d.code)).toEqual(semantic.ids.expectGuestCodes);
    b.dispose();
  });

  it.each(semantic.idCases.cases.map((c) => [c.name, c] as const))("vectors/semantic.json, idCases (hand-derived): %s", (_name, c) => {
    const b = mount();
    b.load(compile(c.source));
    const ids: string[] = [];
    const walk = (items: unknown[]): void => {
      for (const item of items) {
        if (typeof item === "string") continue;
        ids.push(el(item).i);
        walk(el(item).c ?? []);
      }
    };
    walk(frame(b.render()).root);
    expect(ids).toEqual(c.expectIds);
    b.dispose();
  });

  it("a render that fails takes no frame revision", () => {
    const b = mount();
    b.load(compile(`export default function A() { return <Text>ok</Text>; }`));
    expect(frame(b.render()).frameRevision).toBe(1);
    b.load(compile(`export default function A() { throw new Error("no"); }`));
    expect(() => b.render()).toThrow();
    b.load(compile(`export default function A() { return <Text>again</Text>; }`));
    expect(frame(b.render())).toMatchObject({ runtimeEpoch: 1, frameRevision: 2 });
    b.dispose();
  });

  it("a node is { i, g, t, p, e?, c }: the id is the path from the root, events are not props", () => {
    const b = mount();
    b.load(compile(`function Item({ label }) { return <Text>{label}</Text>; }
export default function A() { return <Stack><Item key="a" label="x" /><Button disabled onClick={() => 1} onValueChange={() => 2}>go</Button><svg><ellipse /></svg></Stack>; }`));
    const [stack] = frame(b.render()).root.map(el);
    expect(stack).toEqual({
      i: "/n:0/r", g: "c", t: "Stack", p: {},
      c: [
        { i: "/n:0/r/k:a/r", g: "c", t: "Text", p: {}, c: ["x"] },
        { i: "/n:0/r/n:1", g: "c", t: "Button", p: { disabled: true }, e: { click: { h: 0, e: 1 }, valueChange: { h: 1, e: 1 } }, c: ["go"] },
        { i: "/n:0/r/n:2", g: "p", t: "svg", p: {}, c: [{ i: "/n:0/r/n:2/n:0", g: "h", t: "ellipse", p: {}, c: [] }] },
      ],
    });
    // Key order on the wire: i, g, t, p, e, c.
    expect(Object.keys(stack!.c![1] as object)).toEqual(["i", "g", "t", "p", "e", "c"]);
    b.dispose();
  });

  it("reports a function prop that is not an event, and a key two siblings share", () => {
    const b = mount();
    b.load(compile(`export default function A() { return <Stack render={() => 1} onclick={() => 2}><Text key="a">1</Text><Text key="a">2</Text></Stack>; }`));
    const f = frame(b.render());
    expect(el(f.root[0]).p).toEqual({});
    expect(el(f.root[0]).e).toBeUndefined();
    expect(f.diagnostics!.map((d) => [d.code, d.phase, d.nodeId])).toEqual([
      ["DUPLICATE_KEY", "render", undefined],
      ["PROP_DROPPED", "render", "/n:0/r"],
      ["PROP_DROPPED", "render", "/n:0/r"],
    ]);
    expect(el(f.root[0]).c!.map((c) => el(c).i)).toEqual(["/n:0/r/k:a", "/n:0/r/n:1"]);
    // At most MAX_GUEST_DIAGNOSTICS per frame; none on a frame without a problem.
    b.load(compile(`export default function A() { return <Stack>{Array.from({ length: 30 }, (_, i) => <Text key="k">{i}</Text>)}</Stack>; }`));
    expect(frame(b.render()).diagnostics).toHaveLength(MAX_GUEST_DIAGNOSTICS);
    b.load(compile(`export default function A() { return <Text>fine</Text>; }`));
    expect(frame(b.render()).diagnostics).toBeUndefined();
    b.dispose();
  });

  it("a tick returns the frame, or null", () => {
    let now = 0;
    const b = mount(() => now);
    b.load(compile(`export default function A() { const [n, setN] = useState(0); useEffect(() => { const id = setInterval(() => setN((v) => v + 1), 100); return () => clearInterval(id); }, []); return <Text>{n}</Text>; }`));
    b.render();
    expect((JSON.parse(b.tick(50)) as TickResult).t).toBeNull();
    now = 100;
    const tick = JSON.parse(b.tick(now)) as TickResult;
    expect(tick.t).toMatchObject({ protocol: PROTOCOL, runtimeEpoch: 1, frameRevision: 2, root: [{ t: "Text", c: ["1"] }] });
    b.dispose();
  });

  it("reference mode is named by the envelope: references.epoch, parts by d, references by r", () => {
    const b = mount();
    b.setReferences(true);
    // A cell by hand: what the stream compiler emits for a closed element.
    const code = (tail: string) => `exports.default = function A() { return h(Stack, null, __c("1-2", [], () => h(Stack, null, h(Text, null, "kept"))), h(Text, null, ${JSON.stringify(tail)})); };`;
    b.loadParts(true, [], [{ code: code("a"), names: [] }], true);
    const first = frame(b.render());
    // The first frame of a reference epoch is a full rebuild: base 0.
    expect(first.references).toEqual({ epoch: expect.any(Number), baseFrameRevision: 0 });
    const part = el(el(first.root[0]).c![0]);
    expect(part).toMatchObject({ t: "Stack", d: 1 });
    b.loadParts(false, [], [{ code: code("ab"), names: [] }], true);
    const second = frame(b.render());
    // The next one is based on it.
    expect(second.references).toEqual({ epoch: first.references!.epoch, baseFrameRevision: first.frameRevision });
    expect(el(second.root[0]).c).toEqual([{ r: 1 }, { i: "/n:0/r/n:1", g: "c", t: "Text", p: {}, c: ["ab"] }]);
    // A full render starts a new epoch and sends every node again.
    const full = frame(b.render(true));
    expect(full.references!.epoch).toBeGreaterThan(first.references!.epoch);
    expect(full.references!.baseFrameRevision).toBe(0);
    expect(el(el(full.root[0]).c![0]).t).toBe("Stack");
    b.setReferences(false);
    expect(frame(b.render()).references).toBeUndefined();
    b.dispose();
  });
});

describe("the guest's literals are the protocol's constants", () => {
  const has = (text: string) => expect(SANDBOX_RUNTIME).toContain(text);
  it("protocol id, primitive tags and limits", () => {
    has(`var PROTOCOL = "${PROTOCOL}";`);
    has(`var PRIMITIVES = { ${PRIMITIVE_TAGS.map((t) => `${t}: 1`).join(", ")} };`);
    has(`var MAX_NOTES = ${MAX_GUEST_DIAGNOSTICS};`);
    has(`var MAX_NODES = ${GUEST_MAX_NODES};`);
    has(`var MAX_DEPTH = ${GUEST_MAX_DEPTH};`);
    has(`var MIN_DELAY = ${MIN_TIMER_DELAY_MS}, MAX_TIMERS = ${MAX_TIMERS};`);
    has(`var SHARED_MAX = ${MAX_SHARED_STATE_CHARS};`);
    has(`++loops < ${MAX_RENDER_PASSES}`);
    has(`.slice(0, ${MAX_LOG_CHARS})`);
  });
});
