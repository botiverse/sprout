import { describe, expect, it } from "vitest";
import { StreamCompiler, compileStrict, compileTolerant } from "../src/index";

const SOURCES: Record<string, string> = {
  counter: `export default function Counter() { const [n, setN] = useState(0); return <div className="box"><button onClick={() => setN(n + 1)}>{n}</button></div>; }`,
  poll: `const OPTIONS = ["A", "B"];\nexport default function Poll() { const [v, setV] = useSharedState("v", [1, 2]); return <section>{OPTIONS.map((o, i) => <button key={o} onClick={() => setV(v.map((x, j) => j === i ? x + 1 : x))}>{o}: {v[i]}</button>)}</section>; }`,
  styled: `export default function Card() { const [open, setOpen] = useState(true); return <div><style>{".card { display: grid; gap: 8px; }"}</style>{open ? <p>Hello &amp; welcome</p> : null}</div>; }`,
  typedArrows: `const id = <T,>(v: T): T => v;\nconst double = (n: number): number => n * 2;\nconst fetchVal = async <T,>(v: T): Promise<T> => v;\nexport default function Typed() {\n  const x = ok ? (double(1)) : (id(2));\n  return <Card><Text>{x}</Text>{((v: number): number => v + 1)(x)}</Card>;\n}`,
};

/** The syntax check of a real engine, in the wrapper the sandbox puts around the code. */
const isValidJs = (code: string) => {
  try {
    // oxlint-disable-next-line no-new-func -- Only compiles the text (never called): V8's parser is the judge of "is this JavaScript".
    new Function("exports", "module", "require", "__scope", `with (__scope) {\n${code}\n}`);
    return true;
  } catch {
    return false;
  }
};

describe("compileTolerant: what is completed and what is dropped", () => {
  const cases: [string, string, string][] = [
    ["an opening tag that is not complete is dropped, the open elements are closed in reverse", "<A>\n  <B>\n  <C onCl", "__h(A, null, __h(B, null))\n"],
    ["a tag being typed", "const a = (\n  <Stack>\n    <But", "const a = (\n  __h(Stack, null))\n"],
    ["half a closing tag", "const a = <Stack><Text>hi</Te", 'const a = __h(Stack, null, __h(Text, null, "hi"))\n'],
    ["an attribute without its value", "const a = <Stack><Button onClick=", "const a = __h(Stack, null)\n"],
    ["half an attribute string", 'const a = <Stack><Text>a</Text><Button size="sm" variant="pri', 'const a = __h(Stack, null, __h(Text, null, "a"))\n'],
    ["an open attribute expression", "const a = <Stack><Button onClick={() => setCount(c", "const a = __h(Stack, null)\n"],
    ["a self-closing tag without its >", "const a = <Stack><Divider /", "const a = __h(Stack, null)\n"],
    ["a root element that is not complete is null", 'const a = <Stack gap="md"', "const a =  null\n"],
    ["JSX text as far as it goes", "const a = <Text>Hello wor", 'const a = __h(Text, null, "Hello wor")\n'],
    ["a string child", 'const a = <Text>{"Hello wor', 'const a = __h(Text, null, "Hello wor")\n'],
    ["a child expression that is only a name is dropped", "const a = <Text>{total ", "const a = __h(Text, null)\n"],
    ["so is a member chain", "const a = <Stack>{props?.items ", "const a = __h(Stack, null)\n"],
    ["a complete child expression stays", "const a = <Text>{total} votes", 'const a = __h(Text, null, total, " votes")\n'],
    ["more than a name is drawn as far as it goes", "const a = <Text>{votes[i] ", "const a = __h(Text, null, votes[i])\n"],
    ["a dangling operator gets null", "const a = <Stack>{ok && ", "const a = __h(Stack, null, ok &&  null)\n"],
    ["an open ternary gets : null", "const a = <Stack>{ok ? <Text>a</Text>", 'const a = __h(Stack, null, ok ? __h(Text, null, "a"): null)\n'],
    ["the last word is not trusted until something follows it", "const a = props.ite", "const a = props\n"],
    ["nor a trailing dot", "const a = props.", "const a = props\n"],
    ["nor an = that may become =>", "const f = (a, b) =", "const f = (a, b)\n"],
    ["an arrow without its body", "const f = () =>", "const f = () => null\n"],
    ["a template literal", "const s = `a ${b + 1", "const s = `a ${b + 1}`\n"],
    ["an empty template hole is dropped", "const s = `a ${", "const s = `a `\n"],
    ["a string that ends in a lone backslash", 'const s = "a\\', 'const s = "a"\n'],
    ["half a unicode escape", 'const s = "caf\\u00', 'const s = "caf"\n'],
    ["a block comment that has not ended", "const a = 1; /* half", "const a = 1;\n"],
    ["a line comment does not swallow what is written after it", "const a = foo( // why\n", "const a = foo( // why\n\n)\n"],
    ["a regular expression that has not ended", "const ok = /^[a-z", "const ok =  null\n"],
    ["division is not a regular expression", "const x = a / b / ", "const x = a / b /  null\n"],
    ["less-than is not JSX", "const ok = a < b && c ", "const ok = a < b && c\n"],
    ["a function head", "function Poll(props ", "function Poll(props ){}\n"],
    ["a declaration without its name is dropped", "const a = 1;\nconst ", "const a = 1;\n"],
    ["a const without its value is dropped", "const a = 1;\nconst [b, c] ", "const a = 1;\n"],
    ["a call's arguments", "const o = f({ a: 1, b: ", "const o = f({ a: 1, b:  null})\n"],
    ["an if without its body", "function A() { if (x) ", "function A() { if (x)  null}\n"],
    ["a loop that is not all there is never run", "let i = 0;\nwhile (i < 3) { i += ", "let i = 0;\n"],
    ["export default of a named function", "export default function Po ", "function Po (){}\nexports.default = Po;\n"],
    ["type annotations are left out", 'const [s, setS] = useState<string>("x"); const n = s!.length as number;', 'const [s, setS] = useState("x");\nconst n = s.length;\n'],
    ["lower-case and dashed tags are element names, not variables", 'const a = <div className="x" data-id="1"><my-tag /><svg:rect {...rest} /><Card.Title>t</Card.Title></div>;', 'const a = __h("div", {className: "x", "data-id": "1"}, __h("my-tag", null), __h("svg:rect", {...rest}), __h(Card.Title, null, "t"));\n'],
    ["an import keeps its bindings and reads them from the sandbox's require", 'import { useState } from "react";\nconst a = 1;', 'const { useState } = require("react");\nconst a = 1;\n'],
  ];
  it.each(cases)("%s", (_name, source, expected) => {
    const code = compileTolerant(source);
    expect(code).toBe(expected);
    expect(isValidJs(code), code).toBe(true);
  });

  it("throws for a syntax error that is not at the end", () => {
    expect(() => compileTolerant("const a = ) + 1;\nconst b = <Stack>")).toThrow(SyntaxError);
    expect(() => compileTolerant("const f = <T,>(v: T): T + 1;\nconst c = 2;")).toThrow(SyntaxError);
    expect(() => compileTolerant("const a = ok ? (b) : ) + 1;\nconst c = 2;")).toThrow(SyntaxError);
  });

  it("strict mode completes nothing", () => {
    expect(() => compileStrict("const a = <Stack><Text>hi")).toThrow(SyntaxError);
    expect(compileStrict("export default function A() { return <Text tone=\"muted\">a &amp; b</Text>; }")).toBe(
      'function A() { return __h(Text, {tone: "muted"}, "a & b"); }\nexports.default = A;\n',
    );
  });
});

describe("StreamCompiler: statements that cannot change are read once", () => {
  it("freezes a statement when the next one has begun, and reads only the tail afterwards", () => {
    const compiler = new StreamCompiler();
    const first = compiler.update("const A = [1, 2];\nfunction K() { return <Text>k</Text>; }\nexport default function M() {\n  return <Stack><K />");
    expect(first.appended.map((s) => s.names)).toEqual([["A"], ["K"]]);
    expect(first.tail.map((s) => s.names)).toEqual([["M"]]);
    const second = compiler.update("const A = [1, 2];\nfunction K() { return <Text>k</Text>; }\nexport default function M() {\n  return <Stack><K /><Text>{A.length}</Text>");
    expect(second.appended).toEqual([]);
    expect(second.frozenCount).toBe(2);
    expect(second.parsedChars).toBe("export default function M() {\n  return <Stack><K /><Text>{A.length}</Text>".length);
    expect(second.code).toBe(compileTolerant("const A = [1, 2];\nfunction K() { return <Text>k</Text>; }\nexport default function M() {\n  return <Stack><K /><Text>{A.length}</Text>"));
  });

  it("does not freeze a statement whose follower may still be part of it", () => {
    const compiler = new StreamCompiler();
    // `if (a) {}` is followed by `els`, which may become `else`.
    expect(compiler.update("if (a) {}\nels").frozenCount).toBe(0);
    expect(compiler.update("if (a) {}\nelse { b(); }\nconst c = 1;\nconst ").frozenCount).toBe(2);
  });

  it("starts over for a source that is not a continuation", () => {
    const compiler = new StreamCompiler();
    compiler.update("const A = 1;\nconst B = 2;\nconst C = ");
    const other = compiler.update("const Z = 9;\nexport default function M() { return <Text>");
    expect(other.reset).toBe(true);
    expect(other.code).toBe(compileTolerant("const Z = 9;\nexport default function M() { return <Text>"));
  });
});

describe("every prefix of every source", () => {
  it.each(Object.entries(SOURCES))("%s: compiles to valid JavaScript, incrementally the same as in one go", (_name, source) => {
    const compiler = new StreamCompiler();
    const problems: string[] = [];
    for (let cut = 1; cut <= source.length; cut++) {
      const prefix = source.slice(0, cut);
      let code: string;
      try {
        code = compiler.update(prefix).code;
      } catch (e) {
        problems.push(`@${cut} throws ${(e as Error).message}`);
        continue;
      }
      if (!isValidJs(code)) problems.push(`@${cut} not JavaScript: ...${JSON.stringify(code.slice(-80))}`);
      if (code !== compileTolerant(prefix)) problems.push(`@${cut} incremental output differs`);
    }
    expect(problems.slice(0, 5)).toEqual([]);
  });
});
