import { describe, expect, it } from "vitest";
import { StreamCompiler } from "../src/index";

const cells = (source: string, options = {}) => {
  const compiler = new StreamCompiler(true, options);
  return compiler.update(source);
};

describe("the emitter: which elements become cells", () => {
  it("a closed element is a call by its place in the source, its code a function of the names it reads", () => {
    const r = cells('export default function A() {\n  const [n, setN] = useState(1);\n  return <Stack><Row><Text>{n}</Text><Button onClick={() => setN(n + 1)}>up</Button></Row><Row><Text>still');
    expect(r.code).toContain('__h(Stack, null, __c("79-153",[n,setN]), __h(Row, null, __h(Text, null, "still")))');
    expect(r.cells).toEqual([{ id: "79-153", params: ["n", "setN"], code: '__h(Row, null, __h(Text, null, n), __h(Button, {onClick: () => setN(n + 1)}, "up"))' }]);
  });

  it("not hoisted: the code stays in place behind an arrow", () => {
    const r = cells("export default function A() {\n  const n = 1;\n  return <Stack><Row><Text>{n}</Text></Row><Row>", { hoist: false });
    expect(r.code).toContain('__c("61-88",[n],()=>__h(Row, null, __h(Text, null, n)))');
    expect(r.cells).toEqual([]);
  });

  it("an element that is still open is not a cell, nor one below the size", () => {
    const r = cells("export default function A() {\n  return <Stack><Text>one</Text><Row><Text>two</Text><Badge>b");
    expect(r.code).not.toContain("__c(");
  });

  it("names the sandbox provides are not compared; locals, parameters and earlier top-level names are", () => {
    const r = cells("const DATA = [1, 2];\nfunction Line({ label }) {\n  const more = label + DATA.length;\n  return <Row><Text>{more}</Text><Badge>{Math.max(1, 2)}{JSON.stringify(DATA)}</Badge></Row>;\n}\nexport default function A() { return <Line label=\"x\" /> }\n");
    expect(r.cells.map((c) => c.params)).toEqual([["more", "DATA"]]);
  });

  it("a name bound inside the element is not a dependency; the same name read outside the binding is", () => {
    const r = cells("export default function A({ row, rows }) {\n  return <Stack><Stack><Text>{row}</Text>{rows.map((row) => <Text key={row}>{row}</Text>)}</Stack><Row>");
    expect(r.cells[0]!.params).toEqual(["row", "rows"]);
  });

  const noCell: [string, string][] = [
    ["a name declared after it", "export default function A() {\n  const view = () => <Row><Text>{late}</Text></Row>;\n  const late = 1;\n  return view();\n}\n"],
    ["a name assigned to after it", "export default function A() {\n  let n = 1;\n  const view = <Row><Text>{n}</Text></Row>;\n  n = 2;\n  return view;\n}\n"],
    ["a name assigned to anywhere, in a function with a loop", "export default function A() {\n  let n = 1;\n  n = 2;\n  for (const x of [1]) n += x;\n  return <Row><Text>{n}</Text></Row>;\n}\n"],
    ["its own declarator", "export default function A() {\n  const view = <Row><Button onClick={() => use(view)}>x</Button></Row>;\n  return view;\n}\n"],
    ["a clock", "export default function A() {\n  return <Row><Text>{Date.now()}</Text></Row>;\n}\n"],
    ["a random number", "export default function A() {\n  return <Row><Text>{Math.random()}</Text></Row>;\n}\n"],
    ["await", "export default async function A() {\n  return <Row><Text>{await load()}</Text></Row>;\n}\n"],
    ["this (the code moves into another function)", "export default function A() {\n  return <Row><Text>{this.label}</Text></Row>;\n}\n"],
  ];
  it.each(noCell)("no cell around %s", (_name, source) => {
    expect(cells(source).code).not.toContain("__c(");
  });

  it("an assignment before the element is fine when there is no loop", () => {
    const r = cells("export default function A({ on }) {\n  let label = \"a\";\n  if (on) label = \"b\";\n  return <Row><Text>{label}</Text></Row>;\n}\n");
    expect(r.cells.map((c) => c.params)).toEqual([["label"]]);
  });

  it("functions of a component body are tagged with what they close over", () => {
    const r = cells("export default function A() {\n  const [n, setN] = useState(0);\n  function add(k) { setN(n + k); }\n  const reset = () => setN(0);\n  const twice = useCallback(() => setN((c) => c * 2), []);\n  return <Row><Button onClick={reset}>r</Button></Row>;\n}\n");
    expect(r.code).toContain('function add(k) { setN(n + k); };__f("65-97",[setN,n],add);');
    expect(r.code).toContain('const reset = __f("114-127",[setN],() => setN(0),"reset");');
    expect(r.code).toContain('useCallback(__f("157-181",[setN],() => setN((c) => c * 2),""), [])');
  });

  it("a top-level function is not tagged, nor one that reads itself or a later name", () => {
    const r = cells("const helper = () => 1;\nexport default function A() {\n  const loop = () => loop();\n  const early = () => late;\n  const late = 2;\n  return <Row><Text>{helper()}</Text></Row>;\n}\n");
    expect(r.code).not.toContain("__f(");
  });

  it("says when a finished statement reads a name that is declared only now", () => {
    const compiler = new StreamCompiler(true, {});
    const head = "export default function A() {\n  return <Row><Text>{LABEL}</Text></Row>;\n}\n";
    expect(compiler.update(`${head}const OTHER = 1;\ncon`).staleCells).toBe(false);
    expect(compiler.update(`${head}const OTHER = 1;\nconst LABEL = "x`).staleCells).toBe(true);
    // Still true while that statement is being written, and for the update that finishes it.
    expect(compiler.update(`${head}const OTHER = 1;\nconst LABEL = "xy";\nconst`).staleCells).toBe(true);
    expect(compiler.update(`${head}const OTHER = 1;\nconst LABEL = "xy";\nconst LAST = 2;\n`).staleCells).toBe(true);
    expect(compiler.update(`${head}const OTHER = 1;\nconst LABEL = "xy";\nconst LAST = 2;\nconst Z = 3;\n`).staleCells).toBe(false);
  });

  it("knows whether the program has its default export yet", () => {
    const compiler = new StreamCompiler(true, {});
    expect(compiler.update("const A = 1;\nfunction B() { return 1 }\n").hasDefault).toBe(false);
    expect(compiler.update("const A = 1;\nfunction B() { return 1 }\nexport default function C() { return <Row").hasDefault).toBe(true);
  });
});
