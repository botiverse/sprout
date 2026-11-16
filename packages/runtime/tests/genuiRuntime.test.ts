import { beforeAll, describe, expect, it } from "vitest";
import { compile } from "./helpers/legacyCompile";
import { createBlock, initEngine, SandboxError } from "../src/index";
import type { SandboxBlock } from "../src/index";

type Node = string | { i: string; g: string; t: string; p: Record<string, any>; e?: Record<string, { h: number; e: number }>; c: Node[] };
/** The items of a frame (genui.tree/1), from its JSON text. */
const root = (json: string): Node[] => JSON.parse(json).root;
const HOSTS = ["Stack", "Button", "Text", "Input"];

function mount(logs: string[] = [], replies: string[] = []): SandboxBlock {
  return createBlock(HOSTS, {
    onLog: (level, msg) => logs.push(`${level}:${msg}`),
    onReply: (t) => replies.push(t),
    onOpenLink: (u) => logs.push(`open:${u}`),
  });
}
const run = (b: SandboxBlock, src: string): Node[] => {
  b.load(compile(src));
  return root(b.render());
};
const el = (n: Node) => n as Exclude<Node, string>;
const text = (n: Node): string => (typeof n === "string" ? n : n.c.map(text).join(""));

beforeAll(async () => {
  const info = await initEngine();
  expect(info.kind).toBe("wasm");
});

describe("sandbox runtime", () => {
  it("renders host components, text and drops null/boolean", () => {
    const b = mount();
    const tree = run(b, `export default function A() { return <Stack gap="md">{null}{false}hi {3}<Text>x</Text></Stack>; }`);
    expect(tree).toEqual([{ i: "/n:0/r", g: "c", t: "Stack", p: { gap: "md" }, c: ["hi ", "3", { i: "/n:0/r/n:4", g: "c", t: "Text", p: {}, c: ["x"] }] }]);
    b.dispose();
  });

  it("keeps hook state per instance path, across renders", () => {
    const b = mount();
    const tree = run(
      b,
      `function Counter({ label }) { const [n, setN] = useState(0); return <Button onClick={() => setN(n + 1)}>{label}:{n}</Button>; }
       export default function A() { return <Stack><Counter label="a" /><Counter label="b" /></Stack>; }`,
    );
    const [a, bBtn] = el(tree[0]).c.map(el);
    expect(text(a)).toBe("a:0");
    // dispatch the second counter twice: only its own state changes
    let next: Node[] = root(b.dispatch(bBtn.e!.click.h, "[]"));
    next = root(b.dispatch(el(el(next[0]).c[1]).e!.click.h, "[]"));
    expect(el(next[0]).c.map(text)).toEqual(["a:0", "b:2"]);
    b.dispose();
  });

  it("dispatch passes arguments and returns '' when no state changed", () => {
    const logs: string[] = [];
    const b = mount(logs);
    const tree = run(
      b,
      `export default function A() { const [v, setV] = useState("x");
         return <Stack><Button onClick={(s) => setV(s)}>{v}</Button><Button onClick={() => console.log("noop", { a: 1 })}>n</Button></Stack>; }`,
    );
    const [set, noop] = el(tree[0]).c.map(el);
    expect(b.dispatch(noop.e!.click.h, "[]")).toBe("");
    expect(logs).toEqual(['log:noop {"a":1}']);
    expect(b.dispatch(set.e!.click.h, '["x"]')).toBe(""); // same value: no re-render
    const next: Node[] = root(b.dispatch(set.e!.click.h, '["hello"]'));
    expect(text(el(next[0]).c[0])).toBe("hello");
    b.dispose();
  });

  it("an input change arrives as an event-like object: e.target.value, e.value and string coercion all work", () => {
    const b = mount();
    const tree = run(
      b,
      `export default function A() { const [a, setA] = useState(""); const [c, setC] = useState(""); const [d, setD] = useState(""); const [raw, setRaw] = useState("");
         return <Stack>
           <Input value={a} onChange={(e) => setA(e.target.value)} />
           <Input value={c} onChange={(e) => setC(e.value)} />
           <Input value={d} onChange={(e) => { e.preventDefault(); setD("" + e + "|" + e.target.checked + "|" + (e.currentTarget === e.target)); }} />
           <Input value={raw} onChange={setRaw} />
           <Text>{a}/{c}/{d}/{raw}</Text></Stack>; }`,
    );
    const inputs = el(tree[0]).c.map(el);
    const event = (value: string) => JSON.stringify([{ $event: { value } }]);
    b.dispatch(inputs[0].e!.change.h, event("one"));
    const handler = (i: number) => el(el(root(b.render())[0]).c[i]).e!.change.h;
    b.dispatch(handler(1), event("two"));
    b.dispatch(handler(2), event("three"));
    // a setter passed directly stores the event object; it still renders as its value
    const next: Node[] = root(b.dispatch(handler(3), event("four")));
    const [, , , rawInput, out] = el(next[0]).c.map(el);
    expect(text(out)).toBe("one/two/three|undefined|true/four");
    expect(rawInput.p.value).toBe("four");
    // a checkbox-like change carries `checked`
    const check = run(b, `export default function B() { const [on, setOn] = useState(false); return <Stack><Input onChange={(e) => setOn(e.target.checked)} /><Text>{String(on)}</Text></Stack>; }`);
    const after: Node[] = root(b.dispatch(el(el(check[0]).c[0]).e!.change.h, JSON.stringify([{ $event: { checked: true } }])));
    expect(text(el(after[0]).c[1])).toBe("true");
    b.dispose();
  });

  it("runs effects after render, with cleanup on change and on unmount", () => {
    const logs: string[] = [];
    const b = mount(logs);
    const tree = run(
      b,
      `function Child({ id }) { useEffect(() => { console.log("mount " + id); return () => console.log("cleanup " + id); }, [id]); return <Text>{id}</Text>; }
       export default function A() { const [n, setN] = useState(0);
         return <Stack><Button onClick={() => setN(n + 1)}>go</Button>{n < 2 ? <Child id={n} /> : null}</Stack>; }`,
    );
    expect(logs).toEqual(["log:mount 0"]);
    const btn = () => el(el(root(b.render())[0]).c[0]).e!.click.h;
    b.dispatch(el(el(tree[0]).c[0]).e!.click.h, "[]"); // id 0 -> 1
    expect(logs).toEqual(["log:mount 0", "log:cleanup 0", "log:mount 1"]);
    b.dispatch(btn(), "[]"); // child unmounts
    expect(logs).toEqual(["log:mount 0", "log:cleanup 0", "log:mount 1", "log:cleanup 1"]);
    b.dispose();
  });

  it("re-renders when an effect sets state, and caps runaway loops", () => {
    const b = mount();
    const tree = run(b, `export default function A() { const [n, setN] = useState(0); useEffect(() => { if (n < 3) setN(n + 1); }, [n]); return <Text>{n}</Text>; }`);
    expect(text(tree[0])).toBe("3");
    const loop = run(b, `export default function B() { const [n, setN] = useState(0); useEffect(() => { setN(n + 1); }); return <Text>{n}</Text>; }`);
    expect(Number(text(loop[0]))).toBeLessThanOrEqual(10);
    b.dispose();
  });

  it("state survives a re-load with changed code (streaming)", () => {
    const b = mount();
    const v1 = `export default function Poll() { const [n, setN] = useState(0); return <Stack><Button onClick={() => setN(n + 1)}>votes {n}</Button></Stack>; }`;
    const tree = run(b, v1);
    b.dispatch(el(el(tree[0]).c[0]).e!.click.h, "[]");
    b.dispatch(el(el(root(b.render())[0]).c[0]).e!.click.h, "[]");
    // more code arrives: a new hook and new children, the first hook keeps its value
    const v2 = `export default function Poll() { const [n, setN] = useState(0); const [open, setOpen] = useState(true);
      return <Stack><Button onClick={() => setN(n + 1)}>votes {n}</Button><Text>{open ? "open" : "closed"} and more</Text></Stack>; }`;
    const next = run(b, v2);
    expect(el(next[0]).c.map(text)).toEqual(["votes 2", "open and more"]);
    b.dispose();
  });

  it("streaming re-load: untouched state follows a changed initial value, memo is recomputed, effects are not re-run", () => {
    const logs: string[] = [];
    const b = mount(logs);
    const src = (votes: string, items: string) => `const ITEMS = ${items};
      export default function Poll() { const [votes, setVotes] = useState(${votes}); const [mine, setMine] = useState(-1);
        const n = useMemo(() => ITEMS.length, []);
        useEffect(() => { console.log("mounted"); }, []);
        return <Stack><Text>{votes.join(",")}|{n}|{mine}</Text><Button onClick={() => setMine(1)}>pick</Button><Button onClick={() => setVotes(votes.map((v) => v + 1))}>bump</Button></Stack>; }`;
    // the prefix stopped inside both literals
    expect(text(el(run(b, src("[3, 5]", "[1]"))[0]).c[0])).toBe("3,5|1|-1");
    let tree = run(b, src("[3, 5, 1]", "[1, 2, 3]"));
    expect(text(el(tree[0]).c[0])).toBe("3,5,1|3|-1");
    // once the user has set a state, a later change of its initializer does not reset it
    b.dispatch(el(el(tree[0]).c[1]).e!.click.h, "[]");
    tree = root(b.dispatch(el(el(root(b.render())[0]).c[2]).e!.click.h, "[]"));
    expect(text(el(tree[0]).c[0])).toBe("4,6,2|3|1");
    expect(text(el(run(b, src("[9, 9, 9]", "[1, 2, 3, 4]"))[0]).c[0])).toBe("4,6,2|4|1");
    expect(logs).toEqual(["log:mounted"]);
    expect(() => b.load(compile(`function Helper() { return <Text>h</Text>; }`), true)).toThrow(/default export/);
    b.dispose();
  });

  it("uses the last capitalized function as root when there is no default export", () => {
    const b = mount();
    expect(text(run(b, `function First() { return <Text>1</Text>; }\nconst Second = () => <Text>2</Text>;`)[0])).toBe("2");
    b.dispose();
  });

  it("rejects imports with a clear error, and keeps the previous program on a failed render", () => {
    const b = mount();
    const ok = run(b, `export default function A() { const [n, setN] = useState(1); return <Button onClick={() => setN(n + 1)}>{n}</Button>; }`);
    expect(() => run(b, `import { useState } from "react";\nexport default function A() { return null; }`)).toThrow(/import is not supported/);
    expect(() => run(b, `export default function A() { return <Text>{missing.value}</Text>; }`)).toThrow(/missing/);
    // the handler of the tree still on screen keeps working against the last good root
    const next: Node[] = root(b.dispatch(el(ok[0]).e!.click.h, "[]"));
    expect(text(next[0])).toBe("2");
    b.dispose();
  });

  it("unknown capitalized names become host markers; function props never leave the sandbox", () => {
    const b = mount();
    const tree = run(b, `export default function A() { return <Iframe src="x" onLoad={() => 1} style={{ color: "red" }} />; }`);
    expect(tree).toEqual([{ i: "/n:0/r", g: "c", t: "Iframe", p: { src: "x", style: { color: "red" } }, e: { load: { h: 0, e: 1 } }, c: [] }]);
    b.dispose();
  });

  it("has no host globals, exposes raft.reply, and interrupts an infinite loop", () => {
    const replies: string[] = [];
    const b = mount([], replies);
    const tree = run(
      b,
      `export default function A() {
         return <Stack><Text>{[typeof window, typeof document, typeof fetch, typeof process, typeof XMLHttpRequest].join(",")}</Text>
           <Button onClick={() => raft.reply("hi " + 1)}>r</Button><Button onClick={() => { while (true) {} }}>loop</Button></Stack>; }`,
    );
    const [probe, reply, loop] = el(tree[0]).c.map(el);
    expect(text(probe)).toBe("undefined,undefined,undefined,undefined,undefined");
    b.dispatch(reply.e!.click.h, "[]");
    expect(replies).toEqual(["hi 1"]);
    const t0 = performance.now();
    let err: unknown;
    try {
      b.dispatch(loop.e!.click.h, "[]");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SandboxError);
    expect((err as SandboxError).interrupted).toBe(true);
    expect(performance.now() - t0).toBeLessThan(500);
    // the context is still usable afterwards
    expect(root(b.render())).toHaveLength(1);
    b.dispose();
  });
});
