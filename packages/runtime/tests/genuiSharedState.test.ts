import { beforeAll, describe, expect, it } from "vitest";
import { compile } from "./helpers/legacyCompile";
import { createBlock, initEngine } from "../src/index";

type Node = string | { i: string; g: string; t: string; p: Record<string, any>; e?: Record<string, { h: number; e: number }>; c: Node[] };
/** The items of a frame (genui.tree/1), from its JSON text. */
const root = (json: string): Node[] => JSON.parse(json).root;
const el = (n: Node) => n as Exclude<Node, string>;
const text = (n: Node): string => (typeof n === "string" ? n : n.c.map(text).join(""));

beforeAll(async () => {
  await initEngine();
});

const TODO = `export default function Todo() {
  const [done, setDone] = useSharedState("done", []);
  const [hover, setHover] = useState(0);
  return <Stack>{["a", "b"].map((id) => <Button key={id} onClick={() => setDone((d) => d.includes(id) ? d.filter((x) => x !== id) : [...d, id])}>{id}:{done.includes(id) ? "x" : "-"}</Button>)}<Text>{hover}</Text></Stack>;
}`;

describe("useSharedState", () => {
  it("hands the block's whole object to the host on every set, and keeps it", () => {
    const writes: string[] = [];
    const b = createBlock(["Stack", "Button", "Text"], { onLog() {}, onReply() {}, onOpenLink() {}, onSharedWrite: (json) => writes.push(json) });
    b.load(compile(TODO));
    let tree: Node[] = root(b.render());
    expect(el(tree[0]).c.map(text)).toEqual(["a:-", "b:-", "0"]);
    tree = root(b.dispatch(el(el(tree[0]).c[1]!).e!.click.h, "[]"));
    expect(el(tree[0]).c.map(text)).toEqual(["a:-", "b:x", "0"]);
    expect(writes).toEqual(['{"done":["b"]}']);
    b.dispose();
  });

  it("draws a saved object that is put in, before or after the code is loaded", () => {
    const b = createBlock(["Stack", "Button", "Text"], { onLog() {}, onReply() {}, onOpenLink() {} });
    expect(b.loadShared('{"done":["a"]}')).toBe("");
    b.load(compile(TODO));
    expect(el(root(b.render())[0]).c.map(text)).toEqual(["a:x", "b:-", "0"]);
    const next: Node[] = root(b.loadShared('{"done":["a","b"]}'));
    expect(el(next[0]).c.map(text)).toEqual(["a:x", "b:x", "0"]);
    // The same object again changes nothing.
    expect(b.loadShared('{"done":["a","b"]}')).toBe("");
    b.dispose();
  });

  it("refuses a value that is not JSON or makes the object too large", () => {
    const writes: string[] = [];
    const b = createBlock(["Stack", "Button"], { onLog() {}, onReply() {}, onOpenLink() {}, onSharedWrite: (json) => writes.push(json) });
    b.load(compile(`export default function A() {
      const [v, setV] = useSharedState("v", 1);
      return <Stack><Button onClick={() => setV(() => () => 1)}>f</Button><Button onClick={() => setV("x".repeat(70000))}>big</Button><Button>{String(v)}</Button></Stack>;
    }`));
    const tree: Node[] = root(b.render());
    const [fn, big] = el(tree[0]).c.map(el);
    expect(() => b.dispatch(fn!.e!.click.h, "[]")).toThrow(/must be JSON/);
    expect(() => b.dispatch(big!.e!.click.h, "[]")).toThrow(/limit is 65536/);
    expect(writes).toEqual([]);
    expect(text(el(root(b.render())[0]).c[2]!)).toBe("1");
    b.dispose();
  });
});
