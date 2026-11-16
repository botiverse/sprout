import { beforeAll, describe, expect, it } from "vitest";
import { ADVERSARIAL_SOURCES } from "../../../test-fixtures/adversarialSources";
import { CELL_SOURCES } from "../../../test-fixtures/cellSources";
import { longSource } from "../../../test-fixtures/labSources";
import { CORPUS } from "../../../test-fixtures/genuiExamples";
import { HOST_COMPONENT_NAMES, PROTOTYPE_CATALOG, PROTOTYPE_OPEN_CATALOG } from "../../../test-fixtures/prototypeCatalog";
import { compile } from "./helpers/legacyCompile";
import type { Catalog, VNode } from "@genui/protocol";
import { MissingPartError, TreeRefs, shareTree, validateFrame } from "@genui/validator";
import { FinishedStatementError, createBlock, initEngine } from "../src/index";
import type { SandboxBlock } from "../src/index";
import { StreamCompiler, compileStrict } from "@genui/compiler";
import type { CellDefinition, CompiledStatement } from "@genui/compiler";

// The two blocks of the prototype's tests/genuiCells.test.ts that step 1 could not take
// (they need the validator). Changes to the bodies: the tree is a genui.tree/1 frame, read
// by validateFrame with the prototype's registry as a catalog (test-fixtures); a handler
// is `e.click.h` (it was `p.onClick.$fn`); `shape` leaves out `h` and the binding's
// epoch (it left out `$fn`). describe("the emitter") is in packages/compiler/tests;
// describe("FrameGate") waits for the session step.

beforeAll(async () => {
  await initEngine();
});

type ElementNode = Exclude<VNode, string>;

/** A tree as text, handler ids and epochs left out (the event names stay): with cells a
 *  handler inside a kept part keeps its own id and the epoch it was issued in. */
const shape = (tree: VNode[] | null): string => JSON.stringify(tree, (key, value: unknown) => (key === "e" && value && typeof value === "object" ? Object.keys(value) : value));
const countNodes = (list: VNode[]): number => list.reduce<number>((n, x) => n + (typeof x === "string" ? 0 : 1 + countNodes(x.c)), 0);
const find = (list: VNode[], test: (node: ElementNode) => boolean): ElementNode | undefined => {
  for (const node of list) {
    if (typeof node === "string") continue;
    if (test(node)) return node;
    const inside = find(node.c, test);
    if (inside) return inside;
  }
  return undefined;
};
const textOf = (node: VNode): string => (typeof node === "string" ? node : node.c.map(textOf).join(""));
const button = (tree: VNode[], label: string): ElementNode => {
  const node = find(tree, (n) => n.t === "Button" && textOf(n) === label);
  if (!node) throw new Error(`no button "${label}"`);
  return node;
};

/** The pipeline GenUI runs for a streaming block, without React: compile, load, render, validate, share. */
class Streamer {
  readonly block: SandboxBlock;
  readonly logs: string[] = [];
  refs: TreeRefs | null = null;
  tree: VNode[] | null = null;
  runs = 0;
  private compiler: StreamCompiler;
  private pending: CompiledStatement[] = [];
  private pendingCells: CellDefinition[] = [];
  private started = false;
  private whole = false;
  private plain = false;
  private lastCode: string | null = null;

  constructor(private readonly cells: boolean, private readonly open = false, now?: () => number) {
    this.block = createBlock(HOST_COMPONENT_NAMES, { onLog: (_level, message) => this.logs.push(message), onReply() {}, onOpenLink() {} }, { now });
    this.compiler = new StreamCompiler(true, cells ? {} : null);
    if (cells) {
      this.block.setReferences(true);
      this.refs = new TreeRefs();
    }
  }

  private read(raw: unknown): VNode[] {
    const options = { idPrefix: "t-" };
    const catalog: Catalog = this.open ? PROTOTYPE_OPEN_CATALOG : PROTOTYPE_CATALOG;
    const refs = this.refs;
    if (!refs) return validateFrame(raw, catalog, options).tree;
    try {
      const valid = validateFrame(raw, catalog, { ...options, refs });
      if (!refs.unsafe) return valid.tree;
    } catch (e) {
      if (!(e instanceof MissingPartError)) throw e;
      return validateFrame(JSON.parse(this.block.render(true)), catalog, { ...options, refs }).tree;
    }
    this.refs = null;
    this.block.setReferences(false);
    return validateFrame(JSON.parse(this.block.render()), catalog, options).tree;
  }

  private show(raw: unknown): void {
    const fresh = this.read(raw);
    if (fresh.length === 0) throw new Error("Nothing to render yet");
    this.tree = shareTree(this.tree, fresh, this.refs ?? undefined).nodes;
  }

  /** One chunk. False: the tree on screen stays (nothing new for the sandbox, or it failed). */
  feed(prefix: string): boolean {
    let r = this.compiler.update(prefix);
    if (r.reset) {
      this.pending = [];
      this.pendingCells = [];
      this.started = false;
    }
    this.pending.push(...r.appended);
    this.pendingCells.push(...r.cells);
    if (!this.whole && ![...r.appended, ...r.tail].every((s) => s.declaration)) this.whole = true;
    if (r.code === this.lastCode || (this.cells && !r.hasDefault)) return false;
    this.lastCode = r.code;
    try {
      if (!this.whole) {
        try {
          const appended = this.pending;
          const cells = this.pendingCells;
          this.pending = [];
          this.pendingCells = [];
          const reset = !this.started;
          this.started = true;
          this.block.loadParts(reset, appended, r.tail, true, r.staleCells, cells);
        } catch (e) {
          if (!(e instanceof FinishedStatementError)) throw e;
          this.whole = true;
        }
      }
      if (this.whole) {
        if (this.cells && !this.plain) {
          this.plain = true;
          this.compiler = new StreamCompiler(true, null);
          r = this.compiler.update(prefix);
          this.lastCode = r.code;
        }
        this.block.load(r.code, true);
      }
      this.runs++;
      this.show(JSON.parse(this.block.render()));
      return true;
    } catch {
      return false;
    }
  }

  /** The finished block: compiled strictly and loaded whole, as GenUI does. */
  finish(source: string): void {
    this.block.load(compileStrict(source), false);
    this.show(JSON.parse(this.block.render()));
  }

  click(label: string): void {
    const json = this.block.dispatch(button(this.tree!, label).e.click!.h, "[]");
    if (json) this.show(JSON.parse(json));
  }

  tick(now: number): void {
    const result = JSON.parse(this.block.tick(now)) as { t: unknown };
    if (result.t) this.show(result.t);
  }

  stats(): { hits: number; misses: number; refs: number } {
    return JSON.parse(this.block.cellStats()) as { hits: number; misses: number; refs: number };
  }
}

const SOURCES: Record<string, string> = { ...CORPUS, ...ADVERSARIAL_SOURCES, ...CELL_SOURCES, long: longSource(16) };

describe("every prefix: the tree with cells is the tree without", () => {
  // The long source (20 KB) takes every fifth prefix.
  it.each(Object.entries(SOURCES))("%s", (name, source) => {
    const step = name === "long" ? 5 : 1;
    const plain = new Streamer(false);
    const cached = new Streamer(true);
    const problems: string[] = [];
    let last = 0;
    for (let cut = 1; cut <= source.length; cut += step) {
      const prefix = source.slice(0, cut);
      plain.feed(prefix);
      cached.feed(prefix);
      if (shape(plain.tree) !== shape(cached.tree)) problems.push(`@${cut} differs: ...${JSON.stringify(prefix.slice(-50))}`);
      // (A block whose root comes before what it uses shrinks while those arrive, with or
      // without cells: the cell sources are only compared.)
      const n = cached.tree ? countNodes(cached.tree) : 0;
      if (n < last && !(name in CELL_SOURCES)) problems.push(`@${cut} shrinks ${last} -> ${n}`);
      last = n;
      if (problems.length > 4) break;
    }
    plain.feed(source);
    cached.feed(source);
    expect(problems).toEqual([]);
    expect(shape(cached.tree)).toBe(shape(plain.tree));
    // The finished block is compiled strictly and loaded whole; its tree is the reference's.
    cached.finish(source);
    const reference = createBlock(HOST_COMPONENT_NAMES, { onLog() {}, onReply() {}, onOpenLink() {} });
    reference.load(compile(source));
    const expected = validateFrame(JSON.parse(reference.render()), PROTOTYPE_CATALOG, { idPrefix: "t-" }).tree;
    reference.dispose();
    expect(shape(cached.tree)).toBe(shape(expected));
    plain.block.dispose();
    cached.block.dispose();
  });

  it("the cells do skip work: closed parts are neither evaluated nor sent again", () => {
    const source = SOURCES.large!;
    const cached = new Streamer(true);
    for (let cut = 1; cut <= source.length; cut += 3) cached.feed(source.slice(0, cut));
    const stats = cached.stats();
    expect(stats.hits).toBeGreaterThan(stats.misses);
    expect(stats.refs).toBeGreaterThan(1000);
    cached.block.dispose();
  });
});

const COUNTER = `export default function Counter() {
  const [count, setCount] = useState(0);
  return (
    <Stack gap="sm">
      <Row gap="sm">
        <Text>count {count}</Text>
        <Button size="sm" onClick={() => setCount(count + 1)}>up</Button>
      </Row>
      <Row gap="sm">
        <Text>fixed</Text>
        <Badge>b</Badge>
      </Row>
      <Text>tail one</Text>
      <Text>tail two</Text>
    </Stack>
  );
}
`;

describe("cells under state, handlers, effects and timers", () => {
  const upTo = (streamer: Streamer, source: string, end: number, from = 1) => {
    for (let cut = from; cut <= end; cut++) streamer.feed(source.slice(0, cut));
  };

  it("a closed part that reads state is evaluated again when the state changes; one that does not is kept", () => {
    const cached = new Streamer(true);
    const mid = COUNTER.indexOf("<Text>tail one") + 5;
    upTo(cached, COUNTER, mid);
    const fixedBefore = find(cached.tree!, (n) => n.t === "Row" && textOf(n) === "fixedb");
    expect(textOf(cached.tree![0]!)).toContain("count 0");
    cached.click("up");
    expect(textOf(cached.tree![0]!)).toContain("count 1");
    // The handler in the closed part closes over the state: a kept closure would say 1 again.
    cached.click("up");
    expect(textOf(cached.tree![0]!)).toContain("count 2");
    // The stream goes on: state stays, the tree is the uncached one's.
    upTo(cached, COUNTER, COUNTER.length, mid + 1);
    const plain = new Streamer(false);
    upTo(plain, COUNTER, mid);
    plain.click("up");
    plain.click("up");
    upTo(plain, COUNTER, COUNTER.length, mid + 1);
    expect(shape(cached.tree)).toBe(shape(plain.tree));
    expect(textOf(cached.tree![0]!)).toContain("count 2");
    expect(fixedBefore).toBeDefined();
    cached.block.dispose();
    plain.block.dispose();
  });

  it("between chunks a closed part is the same node object: it is not validated, compared or drawn again", () => {
    const cached = new Streamer(true);
    const mid = COUNTER.indexOf("<Text>tail one") + 5;
    upTo(cached, COUNTER, mid);
    const row = (tree: VNode[]) => find(tree, (n) => n.t === "Row" && textOf(n) === "fixedb");
    const before = row(cached.tree!);
    const refsBefore = cached.stats().refs;
    upTo(cached, COUNTER, COUNTER.length - 30, mid + 1);
    expect(row(cached.tree!)).toBe(before);
    expect(cached.stats().refs).toBeGreaterThan(refsBefore);
    cached.block.dispose();
  });

  it("the handler of a kept part still runs by the id it was sent with", () => {
    const cached = new Streamer(true);
    upTo(cached, COUNTER, COUNTER.indexOf("<Text>tail two"));
    const id = button(cached.tree!, "up").e.click!.h;
    expect(id).toBeLessThan(0);
    upTo(cached, COUNTER, COUNTER.length - 20, COUNTER.indexOf("<Text>tail two") + 1);
    expect(button(cached.tree!, "up").e.click!.h).toBe(id);
    cached.click("up");
    expect(textOf(cached.tree![0]!)).toContain("count 1");
    cached.block.dispose();
  });

  it("a part the host does not have is asked for again, whole", () => {
    const cached = new Streamer(true);
    const plain = new Streamer(false);
    const mid = COUNTER.indexOf("<Text>tail one") + 5;
    upTo(cached, COUNTER, mid);
    upTo(plain, COUNTER, COUNTER.length);
    cached.refs!.parts.clear();
    upTo(cached, COUNTER, COUNTER.length, mid + 1);
    expect(shape(cached.tree)).toBe(shape(plain.tree));
    cached.block.dispose();
    plain.block.dispose();
  });

  it("items of a list keep their cells one by one; a changed item is evaluated again, the others are not", () => {
    const source = `export default function List() {
  const [done, setDone] = useState(1);
  const items = ["a", "b", "c", "d"];
  return (
    <Stack gap="sm">
      <Stack gap="xs">
        {items.map((label, i) => (
          <Row key={label} gap="sm">
            <Text tone={i < done ? "muted" : "default"}>{label}</Text>
            <Badge>{i < done ? "done" : "open"}</Badge>
          </Row>
        ))}
      </Stack>
      <Button size="sm" onClick={() => setDone(done + 1)}>next</Button>
      <Text>after the list</Text>
      <Text>and more</Text>
    </Stack>
  );
}
`;
    const cached = new Streamer(true);
    const plain = new Streamer(false);
    const mid = source.indexOf("<Text>after the list") + 3;
    upTo(cached, source, mid);
    upTo(plain, source, mid);
    const before = cached.stats();
    // More text after the list: `items` is a new array on every run, its rows are not.
    upTo(cached, source, mid + 12, mid + 1);
    upTo(plain, source, mid + 12, mid + 1);
    const after = cached.stats();
    expect(after.misses - before.misses).toBeLessThanOrEqual(after.hits - before.hits);
    cached.click("next");
    plain.click("next");
    expect(shape(cached.tree)).toBe(shape(plain.tree));
    expect(textOf(cached.tree![0]!)).toContain("bdone");
    upTo(cached, source, source.length, mid + 13);
    upTo(plain, source, source.length, mid + 13);
    expect(shape(cached.tree)).toBe(shape(plain.tree));
    cached.block.dispose();
    plain.block.dispose();
  });

  it("the component body runs on every chunk (hooks keep their order); a mount effect does not run again per chunk", () => {
    const source = `export default function Mounted() {
  const [ready, setReady] = useState("no");
  const renders = useRef(0);
  renders.current++;
  useEffect(() => {
    console.log("effect");
    setReady("yes");
  }, []);
  return (
    <Stack gap="sm">
      <Row gap="sm">
        <Text>ready {ready}</Text>
        <Badge>one</Badge>
      </Row>
      <Text>a</Text>
      <Text>b</Text>
      <Text>c</Text>
    </Stack>
  );
}
`;
    const cached = new Streamer(true);
    // The effect arrives whole (a prefix without its dependency list would run it per render).
    const mid = source.indexOf("<Row");
    cached.feed(source.slice(0, mid));
    upTo(cached, source, source.length, mid + 1);
    expect(cached.logs.filter((m) => m === "effect")).toHaveLength(1);
    expect(textOf(cached.tree![0]!)).toContain("ready yes");
    expect(cached.runs).toBeGreaterThan(5);
    cached.block.dispose();
  });

  it("a timer still moves a closed part", () => {
    const source = `export default function Clock() {
  const [n, setN] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setN((v) => v + 1), 100);
    return () => clearInterval(id);
  }, []);
  return (
    <Stack gap="sm">
      <Row gap="sm">
        <Text>ticks {n}</Text>
        <Badge>live</Badge>
      </Row>
      <Text>one</Text>
      <Text>two</Text>
    </Stack>
  );
}
`;
    let now = 0;
    const cached = new Streamer(true, false, () => now);
    const mid = source.indexOf("<Text>one") + 4;
    // The effect arrives whole (a prefix without its cleanup would leave intervals behind).
    cached.feed(source.slice(0, source.indexOf("<Row")));
    upTo(cached, source, mid, source.indexOf("<Row") + 1);
    now = 150;
    cached.tick(now);
    expect(textOf(cached.tree![0]!)).toContain("ticks 1");
    upTo(cached, source, source.length, mid + 1);
    now = 260;
    cached.tick(now);
    expect(textOf(cached.tree![0]!)).toContain("ticks 2");
    expect(textOf(cached.tree![0]!)).toContain("two");
    cached.block.dispose();
  });

  it("a block that scopes keyframes gets whole trees (its parts are not validated on their own)", () => {
    const source = `export default function Spin() {
  return (
    <div>
      <style>{"@keyframes turn { to { transform: rotate(360deg) } }"}</style>
      <div><span style={{ animation: "turn 1s linear infinite" }}>o</span><span>x</span></div>
      <p>one</p>
      <p>two</p>
    </div>
  );
}
`;
    const cached = new Streamer(true, true);
    const plain = new Streamer(false, true);
    const problems: number[] = [];
    for (let cut = 1; cut <= source.length; cut++) {
      cached.feed(source.slice(0, cut));
      plain.feed(source.slice(0, cut));
      if (shape(cached.tree) !== shape(plain.tree)) problems.push(cut);
    }
    expect(problems).toEqual([]);
    expect(cached.refs).toBeNull();
    expect(JSON.stringify(cached.tree)).toContain("t-turn");
    cached.block.dispose();
    plain.block.dispose();
  });
});
