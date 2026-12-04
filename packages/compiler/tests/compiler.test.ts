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
  });
});
