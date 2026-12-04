import { describe, expect, it } from "vitest";
import {
  StreamCompiler,
  compileSprout,
  compileStrict,
  compileTolerant,
  completeStreamingSource,
  sourcePositionOf,
} from "../src/index.js";

describe("@sprout/compiler V2", () => {
  it("compiles TSX to __h / __F preserving 1:1 line numbers and avoiding h shadowing", () => {
    const source = [
      'export const shared = { count: { kind: "counter", min: 0, max: 5, write: "channelMembers" } };',
      "export default function Demo({ label }: { label: string }) {",
      "  const h = 24;",
      "  return <><Card height={h}>{label}</Card></>;",
      "}",
    ].join("\n");

    const res = compileSprout(source);
    expect(res.ok).toBe(true);
    expect(res.code).toContain("__h(__F, null");
    expect(res.code).toContain("__h(Card, { height: h,}");
    expect(res.code).toContain("exports.default = Demo");
    expect(res.code!.split("\n").length).toBe(source.split("\n").length);
    expect(sourcePositionOf(source, 4, 10)).toEqual({ line: 4, column: 10 });
  });

  it("keeps runtime imports as require() calls while eliding import type", () => {
    const runtimeImport = compileStrict('import { useState } from "react";\nexport default function A() { return <Card />; }');
    expect(runtimeImport).toContain("require('react')");

    const typeImport = compileStrict('import type { Foo } from "react";\nexport default function A() { return <Card />; }');
    expect(typeImport).not.toContain("require(");
  });

  it("reports line/column on strict syntax errors and SHARED_SCHEMA_ERROR on bad declarations", () => {
    const badJsx = compileSprout("export default function A() {\n  return <Card><Button></Card>;\n}");
    expect(badJsx.ok).toBe(false);
    expect(badJsx.error?.code).toBe("COMPILE_ERROR");
    expect(badJsx.error?.line).toBe(2);

    const badDecl = compileSprout("export const shared = { c: { kind: 'counter', max: n, write: 'author' } };\nexport default function A() { return <Card />; }");
    expect(badDecl.ok).toBe(false);
    expect(badDecl.error?.code).toBe("SHARED_SCHEMA_ERROR");
    expect(badDecl.error?.line).toBe(1);
  });

  it("completes partial streaming JSX smoothly without crashing", () => {
    const full = [
      "export default function Poll() {",
      "  const items = ['A', 'B'];",
      "  return (",
      "    <Card title=\"Vote\">",
      "      <Row>",
      "        <Button>Option A</Button>",
      "        <Button>Option B</Button>",
      "      </Row>",
      "    </Card>",
      "  );",
      "}",
    ].join("\n");

    const sc = new StreamCompiler();
    let sawCompiled = false;
    for (let i = 1; i <= full.length; i += 7) {
      const prefix = full.slice(0, i);
      const out = sc.update(prefix);
      if (out.hasDefault && out.code.length > 0) {
        sawCompiled = true;
        expect(out.code).toContain("exports.default = Poll");
      }
    }
    expect(sawCompiled).toBe(true);

    const partial = completeStreamingSource('export default function A() { return <Card><Text>Hello');
    expect(partial.hasDefault).toBe(true);
    expect(partial.completedSource).toContain("</Text></Card>}");
    expect(compileTolerant('export default function A() { return <Card><Text>Hello')).toContain("__h(Card");

    // JSX text with apostrophes, double quotes, backticks, and comment-like tokens MUST NOT
    // be misread as JS string/comment delimiters during streaming completion!
    const apostrophePartial =
      "export default function A() { return <div><p>don't stop</p><ul><li>one</li><li>tw";
    const apostropheOut = completeStreamingSource(apostrophePartial);
    expect(apostropheOut.completedSource).toBe(
      "export default function A() { return <div><p>don't stop</p><ul><li>one</li><li>tw</li></ul></div>}",
    );
    expect(compileStrict(apostropheOut.completedSource)).toContain('"tw"');

    const richJsxText =
      'export default function A() { return <div><p>It\'s "quoted" and `backticked` // not comment /* ok */</p><p>go';
    const richOut = completeStreamingSource(richJsxText);
    expect(richOut.completedSource).toBe(`${richJsxText}</p></div>}`);
    expect(compileStrict(richOut.completedSource)).toContain('"go"');

    // Nested JSX inside attribute expression with apostrophes (`<Popover trigger={<Button>don't</Button>}>Body`):
    const nestedSlotPartial =
      "export default function A() { return <Popover trigger={<Button>don't</Button>}>Body";
    const nestedSlotOut = completeStreamingSource(nestedSlotPartial);
    expect(nestedSlotOut.completedSource).toBe(`${nestedSlotPartial}</Popover>}`);
    expect(compileStrict(nestedSlotOut.completedSource)).toContain('"Body"');

    // JS expression inside JSX children still treats quotes normally:
    const jsxExprPartial =
      `export default function A() { return <div><p>don't {ok ? "it's" : 'fine'}</p><span>hi`;
    const jsxExprOut = completeStreamingSource(jsxExprPartial);
    expect(jsxExprOut.completedSource).toBe(`${jsxExprPartial}</span></div>}`);
    expect(compileStrict(jsxExprOut.completedSource)).toContain('"hi"');

    // `>` inside JSX expression prop must NOT close the JSX tag prematurely, and trimming an
    // incomplete JSX tag containing `{` must NOT emit a stray closing `}`.
    const exprInTag = completeStreamingSource(
      "export default function A() { return <Card><Button disabled={a > b}>Go",
    );
    expect(exprInTag.completedSource).toContain("</Button></Card>}");
    const trimmedTagWithBrace = completeStreamingSource(
      "export default function A() { return <Card><Button onClick={() => {",
    );
    expect(trimmedTagWithBrace.completedSource).toBe(
      "export default function A() { return <Card></Card>}",
    );
    expect(compileTolerant("export default function A() { return <Card><Button onClick={() => {")).toContain(
      "__h(Card",
    );

    // Strictly linear performance on 2,500 `<` tokens (< 50ms).
    const t0 = Date.now();
    completeStreamingSource("export default function A() { return " + "a < b && ".repeat(2_500));
    expect(Date.now() - t0).toBeLessThan(50);

    // Helper component with JSX apostrophe BEFORE `export default function App()` must still detect `hasDefault`.
    const helperWithApostrophe =
      "function helper() { return <p>don't</p>; }\nexport default function App() { return <Card>ok";
    expect(completeStreamingSource(helperWithApostrophe).hasDefault).toBe(true);
  });

  it("stays strictly O(n) on 510 KB adversarial streaming inputs and enforces the 512 KB cap", () => {
    const adversarialCases: ReadonlyArray<[string, string]> = [
      ["repeated function A(", "function A(\n".repeat(42_500)],
      ["repeated const A = (", "const A = (\n".repeat(42_500)],
      ["repeated export default (", "export default (".repeat(31_800)],
      ["repeated export default function(", "export default function(".repeat(21_200)],
      ["many <a> followed by unmatched </b>", "<a>".repeat(70_000) + "</b>".repeat(70_000)],
    ];

    for (const [label, input] of adversarialCases) {
      expect(input.length, label).toBeLessThanOrEqual(512_000);
      expect(input.length, label).toBeGreaterThan(480_000);
      const start = Date.now();
      const res = completeStreamingSource(input);
      const elapsed = Date.now() - start;
      expect(elapsed, `${label} took ${elapsed}ms`).toBeLessThan(250);
      expect(res.hasDefault, label).toBe(false);
    }

    // Inputs exceeding the 512 KB cap are rejected immediately before touching Sucrase.
    const oversized = "export default function App() { return <Card>" + "x".repeat(520_000);
    const overStart = Date.now();
    const overRes = completeStreamingSource(oversized);
    expect(Date.now() - overStart).toBeLessThan(20);
    expect(overRes).toEqual({ completedSource: "", hasDefault: false });
    expect(compileTolerant(oversized)).toBe("");

    const sc = new StreamCompiler();
    const scRes = sc.update(oversized);
    expect(scRes.hasDefault).toBe(false);
    expect(scRes.code).toBe("");

    // Nested JSX attribute expressions `<a b={<a b={...}>}>` stay strictly O(n) (no quadratic slice).
    const nestedAttr = "<a b={".repeat(40_000) + "1}>".repeat(40_000);
    const attrStart = Date.now();
    completeStreamingSource(nestedAttr);
    expect(Date.now() - attrStart).toBeLessThan(250);
  });

  it("blocks exponential and quadratic Sucrase backtracking payloads in < 50ms across strict and streaming paths", () => {
    const attacks: ReadonlyArray<[string, string]> = [
      [
        "Tenny repro N=20 (344 bytes)",
        "export default function A(){ return 1 }\nx = " + "a ? (b) : c => ".repeat(20) + "1",
      ],
      [
        "Tenny repro N=100",
        "export default function A(){ return 1 }\nx = " + "a ? (b) : c => ".repeat(100) + "1",
      ],
      [
        "Tenny repro after JSX apostrophe",
        "export default function A(){ return <p>don't</p> }\nx = " + "a ? (b) : c => ".repeat(24) + "1",
      ],
      [
        "Tenny repro with arrow block + semicolon",
        "export default function A(){ return 1 }\nx = " +
          "a ? (b) : c => { y; return ".repeat(24) +
          "1" +
          " }".repeat(24),
      ],
      [
        "nested async arrow params",
        "export default function A(){ return 1 }\nx = " +
          "async (a = ".repeat(24) +
          "1" +
          ") => 1".repeat(24),
      ],
      [
        "nested parenthesized arrow params",
        "export default function A(){ return 1 }\nx = " +
          "((a = ".repeat(24) +
          "1" +
          ") => 1)".repeat(24),
      ],
      [
        "nested generic arrow <T>(a = ...) => 1",
        "export default function A(){ return 1 }\nx = " +
          "<T>(a = ".repeat(24) +
          "1" +
          ") => 1".repeat(24),
      ],
      [
        "nested generic arrow <T extends U>(a = ...) => 1",
        "export default function A(){ return 1 }\nx = " +
          "<T extends U>(a = ".repeat(24) +
          "1" +
          ") => 1".repeat(24),
      ],
      [
        "nested generic call f<T>(f<T>(...)) with error",
        "export default function A(){ return 1 }\nx = " + "f<T>(".repeat(24) + "@" + ")".repeat(24),
      ],
      [
        "nested generic tagged template f<T>`${...}` with error",
        "export default function A(){ return 1 }\nx = " +
          "f<T>`${".repeat(24) +
          "@" +
          "}`".repeat(24),
      ],
      [
        "tsSkipParameterStart quadratic ({a: ...}) type",
        "type X = " + "({a:".repeat(3_000) + "1" + "})".repeat(3_000) + ";\nexport default function A(){return 1}",
      ],
      [
        "1000 repeated N=8 ternary-arrow blocks",
        "export default function A(){ return 1 }\n" +
          ("x = " + "a ? (b) : c => ".repeat(8) + "1;\n").repeat(1_000),
      ],
      [
        "deep brace stack overflow",
        "export default function A(){ return 1 }\nx = " + "{a:".repeat(2_000) + "1" + "}".repeat(2_000),
      ],
    ];

    for (const [label, src] of attacks) {
      const start = Date.now();
      const strictRes = compileSprout(src);
      const tolerantCode = compileTolerant(src);
      const sc = new StreamCompiler();
      const streamRes = sc.update(src);
      const elapsedMs = Date.now() - start;

      expect(elapsedMs, `${label} took ${elapsedMs}ms`).toBeLessThan(100);
      expect(strictRes.ok, label).toBe(false);
      expect(strictRes.error?.code, label).toBe("COMPILE_ERROR");
      expect(strictRes.error?.message, label).toContain("complexity limit");
      expect(tolerantCode, label).toBe("");
      expect(streamRes.code, label).toBe("");
    }

    // Legitimate complex TSX (13-branch ternary JSX, nested maps, prose parens, separate ternary arrows) still compiles!
    const validComplex = [
      "export default function Complex({ rows, s }: any) {",
      ...Array.from({ length: 12 }, (_, i) => `  const fn${i} = s ? (s) : (x: number) => x + ${i};`),
      "  return (",
      "    <Card>",
      "      <Text>Don't worry (really): a => b</Text>",
      "      <Text>Mood :-(</Text><Text>Mood :-(</Text><Text>Mood :-(</Text>",
      "      {s==='a'?(<span>A</span>):s==='b'?(<span>B</span>):s==='c'?(<span>C</span>):s==='d'?(<span>D</span>):s==='e'?(<span>E</span>):s==='f'?(<span>F</span>):s==='g'?(<span>G</span>):s==='h'?(<span>H</span>):s==='i'?(<span>I</span>):s==='j'?(<span>J</span>):s==='k'?(<span>K</span>):(<span>Z</span>)}",
      "      {rows.map((r: any) => (<div key={r.id}>{r.items.map((x: any) => (<Button onClick={() => fn0(x)}>{x.name}</Button>))}</div>))}",
      "    </Card>",
      "  );",
      "}",
    ].join("\n");
    expect(compileSprout(validComplex).ok).toBe(true);
  });
});
