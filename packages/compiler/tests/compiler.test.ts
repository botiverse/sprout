import { describe, expect, it } from "vitest";
import {
  StreamCompiler,
  compileSprout,
  compileStrict,
  compileTolerant,
  extractSproutDeclaration,
  isCompileBudgetError,
  sourcePositionOf,
  streamDisplayText,
} from "../src/index.js";

const isValidJs = (code: string): boolean => {
  try {
    // oxlint-disable-next-line no-new-func -- Syntax validation only, never called.
    new Function("exports", "module", "require", "__h", "__F", code);
    return true;
  } catch {
    return false;
  }
};

describe("@sprout-build/compiler V2", () => {
  it("compiles TSX to __h / __F avoiding h shadowing and maps error positions back to source", () => {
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
    expect(res.code).toContain("__h(Card, {height: h}, label)");
    expect(res.code).toContain("exports.default = Demo");
    const lines = res.code!.split("\n");
    const cardLine = lines.findIndex((l) => l.includes("__h(Card")) + 1;
    const cardCol = lines[cardLine - 1]!.indexOf("__h(Card") + 1;
    expect(sourcePositionOf(source, cardLine, cardCol)).toEqual({ line: 4, column: 12 });
  });

  it("keeps runtime imports as require() calls while eliding import type", () => {
    const runtimeImport = compileStrict(
      'import { useState } from "react";\nexport default function A() { return <Card />; }',
    );
    expect(runtimeImport).toContain('require("react")');

    const typeImport = compileStrict(
      'import type { Foo } from "react";\nexport default function A() { return <Card />; }',
    );
    expect(typeImport).not.toContain("require(");
  });

  it("strips TypeScript class modifiers and emits constructor parameter property assignments", () => {
    const src = [
      "abstract class Base { protected readonly base = 1; abstract label(): string; }",
      "class Price extends Base {",
      "  public tag = 'usd';",
      "  private secret: number = 2;",
      "  constructor(public c: number, private readonly d: number = 3) { super(); }",
      "  override label() { return `${this.tag}:${this.base}:${this.c}:${this.d}:${this.secret}`; }",
      "}",
      "export default function Demo() { return new Price(9).label(); }",
    ].join("\n");
    const code = compileStrict(src);
    expect(isValidJs(code)).toBe(true);
    const exportsObj: { default?: () => string } = {};
    // oxlint-disable-next-line no-new-func -- Executes compiled class test fixture.
    new Function("exports", code)(exportsObj);
    expect(exportsObj.default!()).toBe("usd:1:9:3:2");
  });

  it("reports line/column on strict syntax errors and SHARED_SCHEMA_ERROR on bad declarations", () => {
    const badJsx = compileSprout("export default function A() {\n  return <Card><Button></Card>;\n}");
    expect(badJsx.ok).toBe(false);
    expect(badJsx.error?.code).toBe("COMPILE_ERROR");
    expect(badJsx.error?.line).toBe(2);

    const badDecl = compileSprout(
      "export const shared = { c: { kind: 'counter', max: n, write: 'author' } };\nexport default function A() { return <Card />; }",
    );
    expect(badDecl.ok).toBe(false);
    expect(badDecl.error?.code).toBe("SHARED_SCHEMA_ERROR");
    expect(badDecl.error?.line).toBe(1);
  });

  it("completes partial streaming TSX smoothly without invalid JS across tricky syntax", () => {
    const full = [
      'export const shared = { vote: { kind: "perUser", value: { enum: ["A", "B"] }, write: "channelMembers" } };',
      "export default function Poll() {",
      "  const items = ['A', 'B'];",
      "  const ratio = items.length / 2 / 1;",
      "  const re = /^[A-Z]+$/;",
      "  return (",
      '    <Card title="Vote">',
      "      <Row>",
      "        <Button disabled={ratio > 0}>Option A</Button>",
      "        <Button>Don't miss {re.test('B') ? 'Option B' : 'Other'}</Button>",
      "      </Row>",
      "    </Card>",
      "  );",
      "}",
    ].join("\n");

    const sc = new StreamCompiler();
    let sawDefaultExport = false;
    let sawPollExport = false;
    for (let cut = 1; cut <= full.length; cut++) {
      const prefix = full.slice(0, cut);
      const out = sc.update(prefix);
      expect(isValidJs(out.code), `@${cut}: ${out.code}`).toBe(true);
      expect(out.code, `@${cut}`).toBe(compileTolerant(prefix));
      if (out.hasDefault && out.code.length > 0) {
        sawDefaultExport = true;
        expect(out.code).toContain("exports.default = ");
        if (prefix.includes("function Poll(")) {
          sawPollExport = true;
          expect(out.code).toContain("exports.default = Poll");
        }
      }
    }
    expect(sawDefaultExport).toBe(true);
    expect(sawPollExport).toBe(true);
    expect(sc.update(full).code).toBe(compileStrict(full));

    // Partial JSX text with apostrophes, double quotes, backticks, and comment-like tokens
    const helloPartial = "export default function A() { return <Card><Text>Hello";
    const helloOut = new StreamCompiler().update(helloPartial);
    expect(helloOut.hasDefault).toBe(true);
    expect(helloOut.code).toContain('__h(Card, null, __h(Text, null, "Hello"))');
    expect(isValidJs(helloOut.code)).toBe(true);

    const apostrophePartial =
      "export default function A() { return <div><p>don't stop</p><ul><li>one</li><li>tw";
    const apostropheCode = compileTolerant(apostrophePartial);
    expect(apostropheCode).toContain('"don\'t stop"');
    expect(apostropheCode).toContain('"tw"');
    expect(isValidJs(apostropheCode)).toBe(true);

    const richJsxText =
      'export default function A() { return <div><p>It\'s "quoted" and `backticked` // not comment /* ok */</p><p>go';
    const richCode = compileTolerant(richJsxText);
    expect(richCode).toContain('"go"');
    expect(isValidJs(richCode)).toBe(true);

    // Nested JSX inside attribute expression with apostrophes
    const nestedSlotPartial =
      "export default function A() { return <Popover trigger={<Button>don't</Button>}>Body";
    const nestedSlotCode = compileTolerant(nestedSlotPartial);
    expect(nestedSlotCode).toContain('"Body"');
    expect(isValidJs(nestedSlotCode)).toBe(true);

    // JS expression inside JSX children still treats quotes normally
    const jsxExprPartial = `export default function A() { return <div><p>don't {ok ? "it's" : 'fine'}</p><span>hi`;
    const jsxExprCode = compileTolerant(jsxExprPartial);
    expect(jsxExprCode).toContain('"hi"');
    expect(isValidJs(jsxExprCode)).toBe(true);

    // `>` inside JSX expression prop must NOT close the JSX tag prematurely, and trimming an
    // incomplete JSX tag containing `{` must NOT emit a stray closing `}`.
    const exprInTagCode = compileTolerant(
      "export default function A() { return <Card><Button disabled={a > b}>Go",
    );
    expect(exprInTagCode).toContain('__h(Button, {disabled: a > b}, "Go")');
    expect(isValidJs(exprInTagCode)).toBe(true);

    const trimmedTagCode = compileTolerant(
      "export default function A() { return <Card><Button onClick={() => {",
    );
    expect(trimmedTagCode).toContain("__h(Card, null)");
    expect(isValidJs(trimmedTagCode)).toBe(true);

    // Helper component with JSX apostrophe BEFORE `export default function App()` must still detect `hasDefault`.
    const helperWithApostrophe =
      "function helper() { return <p>don't</p>; }\nexport default function App() { return <Card>ok";
    const helperOut = new StreamCompiler().update(helperWithApostrophe);
    expect(helperOut.hasDefault).toBe(true);
    expect(isValidJs(helperOut.code)).toBe(true);

    // Identical consecutive updates report `changed: false`.
    const dedup = new StreamCompiler();
    const first = dedup.update("export default function A() { return <Card><Text>hi</Text>");
    expect(first.changed).toBe(true);
    const second = dedup.update("export default function A() { return <Card><Text>hi</Text>");
    expect(second.changed).toBe(false);

    // Non-append in-place edit inside the unfrozen tail invalidates ElementMemo / CellMemo
    // cleanly so stale closed JSX elements at the same character offset are never reused.
    for (const cellsOpt of [null, {}] as const) {
      const editor = new StreamCompiler(true, cellsOpt);
      const a = editor.update(
        'const H = 1;\nexport default function A() { return <Stack><Row><Text>Alpha</Text><Badge>1</Badge></Row><Row>',
      );
      expect(a.code + a.cells.map((c) => c.code).join("")).toContain('"Alpha"');
      const b = editor.update(
        'const H = 1;\nexport default function A() { return <Stack><Row><Text>Omega</Text><Badge>2</Badge></Row><Row>',
      );
      expect(b.code + b.cells.map((c) => c.code).join("")).toContain('"Omega"');
      expect(b.code + b.cells.map((c) => c.code).join("")).not.toContain('"Alpha"');
    }

    // Recovery after a failed update: S1 valid -> S2 non-append edit with closed JSX + mid-file
    // SyntaxError -> S3 = S1 + valid append must NOT stay wedged on stale ElementMemo/state.
    for (const cellsOpt of [null, {}] as const) {
      const scRecover = new StreamCompiler(true, cellsOpt);
      const s1 =
        'export default function A() { return <Stack><Row><Text>one</Text><Badge>1</Badge></Row><Row>';
      const r1 = scRecover.update(s1);
      expect(r1.hasDefault).toBe(true);
      expect(isValidJs(r1.code)).toBe(true);

      const s2Bad =
        'export default function A() { const x = <Row><Text>two</Text><Badge>2</Badge></Row>; const broken = ) + 1; return x; }';
      expect(() => scRecover.update(s2Bad)).toThrow(SyntaxError);

      const s3 = `${s1}<Text>three</Text><Badge>3</Badge></Row></Stack>; }`;
      const r3 = scRecover.update(s3);
      const freshR3 = new StreamCompiler(true, cellsOpt).update(s3);
      expect(r3.code).toBe(freshR3.code);
      expect(r3.hasDefault).toBe(true);
      expect(isValidJs(r3.code)).toBe(true);
    }
  });

  it("stays bounded on 510 KB adversarial streaming inputs and enforces the 512 KB cap", () => {
    const adversarialCases: ReadonlyArray<[string, string]> = [
      ["repeated function A(", "function A(\n".repeat(42_500)],
      ["repeated const A = (", "const A = (\n".repeat(42_500)],
      ["repeated export default (", "export default (".repeat(31_800)],
      ["repeated export default function(", "export default function(".repeat(21_200)],
      ["many <a> followed by unmatched </b>", "<a>".repeat(70_000) + "</b>".repeat(70_000)],
      ["nested JSX attribute expressions", "<a b={".repeat(55_000) + "1}>".repeat(55_000)],
    ];

    for (const [label, input] of adversarialCases) {
      expect(input.length, label).toBeLessThanOrEqual(512_000);
      expect(input.length, label).toBeGreaterThan(450_000);
      let threwSyntax = false;
      try {
        const res = new StreamCompiler().update(input);
        expect(res.code.length, label).toBeLessThanOrEqual(2_097_152);
      } catch (err) {
        threwSyntax = err instanceof SyntaxError;
        expect(threwSyntax, `${label}: unexpected error ${String(err)}`).toBe(true);
      }
    }

    // 512 KB single-line type union (`skipToken` must stay strictly O(n), never scanning to EOF
    // on every skipped type token): must complete linearly in bounded output or hit compile budget.
    const singleLineUnion = `let b: ${"A|".repeat(255_950)}A = 1; export default function F() { return <Text>{b}</Text>; }\n`;
    expect(singleLineUnion.length).toBeGreaterThan(500_000);
    expect(singleLineUnion.length).toBeLessThanOrEqual(512_000);
    try {
      const strictOut = compileStrict(singleLineUnion);
      expect(strictOut).toContain("let b = 1;");
      expect(strictOut).toContain("exports.default = F;");
    } catch (err) {
      expect(isCompileBudgetError(err)).toBe(true);
    }
    const streamUnion = new StreamCompiler().update(singleLineUnion);
    expect(streamUnion.code.length).toBeLessThanOrEqual(64_000);
    if (streamUnion.code.length > 0) {
      expect(streamUnion.code).toContain("let b = 1;");
    }

    // Inputs exceeding the 512 KB cap are rejected immediately before touching the parser.
    const oversized = "export default function App() { return <Card>" + "x".repeat(520_000);
    expect(() => compileStrict(oversized)).toThrow(RangeError);
    expect(compileTolerant(oversized)).toBe("");

    const sc = new StreamCompiler();
    const scRes = sc.update(oversized);
    expect(scRes.hasDefault).toBe(false);
    expect(scRes.code).toBe("");
    expect(sourcePositionOf(oversized, 1, 1)).toBe(null);
  });

  it("enforces deterministic counting-only parser and emitter budgets with zero false positives", () => {
    const H = "export default function A(){ return 1 }\n";
    const parserAttacks: ReadonlyArray<[string, string, "budget" | "stack"]> = [
      ["Tenny repro N=20 (347 bytes)", H + "x = " + "a ? (b) : c => ".repeat(20) + "1;\n", "budget"],
      ["Tenny repro N=100", H + "x = " + "a ? (b) : c => ".repeat(100) + "1;\n", "budget"],
      ["contextual keyword type ? bypass N=20", H + "x = " + "\ntype ? (b) : c => ".repeat(20) + "1;\n", "budget"],
      [
        "if (x) (a = b => { ... }) => 1 valid program bypass N=20",
        H + "function g(){ " + "if (x) (a = b => { ".repeat(20) + "1;" + " }) => 1;".repeat(20) + " }\n",
        "budget",
      ],
      ["NBSP between ) and : N=20", H + "x = " + "a ? (b)\u00a0: c => ".repeat(20) + "1;\n", "budget"],
      ["form-feed between ) and : N=20", H + "x = " + "a ? (b)\f: c => ".repeat(20) + "1;\n", "budget"],
      ["nested async arrow params N=24", H + "x = " + "async (a = ".repeat(24) + "1" + ") => 1".repeat(24), "budget"],
      ["nested parenthesized arrow params N=24", H + "x = " + "((a = ".repeat(24) + "1" + ") => 1)".repeat(24), "budget"],
      ["nested generic arrow <T>(a = ...) => 1 N=24", H + "x = " + "<T>(a = ".repeat(24) + "1" + ") => 1".repeat(24), "budget"],
      [
        "nested generic arrow <T extends U>(a = ...) => 1 N=24",
        H + "x = " + "<T extends U>(a = ".repeat(24) + "1" + ") => 1".repeat(24),
        "budget",
      ],
      ["nested generic call f<T>(f<T>(...)) with error N=24", H + "x = " + "f<T>(".repeat(24) + "@" + ")".repeat(24), "budget"],
      [
        "nested generic tagged template f<T>`${...}` with error N=24",
        H + "x = " + "f<T>`${".repeat(24) + "@" + "}`".repeat(24),
        "budget",
      ],
      [
        "flat quadratic ltLong 480 KB",
        H + "x = " + ("a<" + "b|".repeat(1_200)).repeat(200) + "a;\n",
        "budget",
      ],
      [
        "tsSkipParameterStart quadratic ({a: ...}) type N=3000",
        "type X = " + "({a:".repeat(3_000) + "1" + "})".repeat(3_000) + ";\nexport default function A(){return 1}",
        "budget",
      ],
      ["deep arrow chain stack overflow N=20000", H + "x = " + "a => ".repeat(20_000) + "1;\n", "stack"],
      ["deep brace stack overflow N=2000", H + "x = " + "{a:".repeat(2_000) + "1" + "}".repeat(2_000), "stack"],
    ];

    for (const [label, src, kind] of parserAttacks) {
      let caught: unknown = null;
      try {
        compileStrict(src);
      } catch (err) {
        caught = err;
      }
      if (kind === "budget") {
        expect(isCompileBudgetError(caught), `${label}: expected COMPILE_BUDGET_EXCEEDED`).toBe(true);
      } else {
        expect(caught instanceof RangeError, `${label}: expected RangeError`).toBe(true);
      }

      const strictRes = compileSprout(src);
      const tolerantCode = compileTolerant(src);
      const sc = new StreamCompiler();
      const streamRes = sc.update(src);

      expect(strictRes.ok, label).toBe(false);
      expect(strictRes.error?.code, label).toBe("COMPILE_ERROR");
      // Tolerant streaming either hits the same deterministic budget/stack cap (returning "")
      // or completes `<T>` linearly as JSX without backtracking at all (bounded valid JS).
      expect(streamRes.code, label).toBe(tolerantCode);
      if (tolerantCode.length > 0) {
        expect(tolerantCode.length, label).toBeLessThanOrEqual(64_000);
        expect(isValidJs(tolerantCode), label).toBe(true);
      }
    }

    // Inputs that caused quadratic/exponential transform or output blowups in upstream Sucrase's
    // CJS/ClassField/ReactDisplayName transformers are eliminated structurally by our direct emitter:
    // they either compile linearly with zero output amplification or hit a deterministic budget.
    const formerTransformAttacks: ReadonlyArray<[string, string]> = [
      [
        "nested class field initializers N=16",
        H + "class C{ x = ".repeat(16) + "1" + " }".repeat(16) + "\n",
      ],
      [
        "nested class rescan N=200",
        H +
          "class C0 { m() {" +
          Array.from({ length: 200 }, (_, i) => `class C${i + 1} { x = 1; m() {`).join("") +
          "a;b;c;".repeat(50_000) +
          "}}".repeat(201) +
          "\n",
      ],
      [
        "shadowed-global rescan N=1500",
        'import {a} from "x";\n' + H + "function g(){" + "var a = 1;".repeat(1_500) + "b;".repeat(20_000) + "}\n",
      ],
      [
        "createReactClass nesting N=500",
        H + "const x = " + "createReactClass({ a: ".repeat(500) + "1" + " })".repeat(500) + ";\n",
      ],
      [
        "export alias output amplification (26 KB)",
        H +
          "let a = 0;\nexport {" +
          Array.from({ length: 1_000 }, (_, i) => `a as b${i}`).join(",") +
          "};\n" +
          "a=1;".repeat(4_000) +
          "\n",
      ],
      [
        "long imported name aliased to short ident",
        `import {${"A".repeat(1_000)} as x} from "m";\n` + H + "x;".repeat(4_000) + "\n",
      ],
      [
        "long import path",
        `import x from "./${"p".repeat(1_000)}";\n` + H + "x;".repeat(4_000) + "\n",
      ],
    ];

    for (const [label, src] of formerTransformAttacks) {
      try {
        const out = compileStrict(src);
        expect(out.length, label).toBeLessThanOrEqual(Math.max(64_000, src.length * 2));
      } catch (err) {
        expect(isCompileBudgetError(err), `${label}: unexpected error ${String(err)}`).toBe(true);
      }
    }

    // Explicit emitter step & output budgets trigger COMPILE_BUDGET_EXCEEDED deterministically
    // and leave emitter module state clean for subsequent compiles.
    const jsxCard =
      "export default function A() { return <Stack>" + "<Row><Text>x</Text></Row>".repeat(50) + "</Stack>; }";
    let stepErr: unknown = null;
    try {
      compileStrict(jsxCard, { maxTransformSteps: 20 });
    } catch (err) {
      stepErr = err;
    }
    expect(isCompileBudgetError(stepErr)).toBe(true);

    let outErr: unknown = null;
    try {
      compileStrict(jsxCard, { maxOutputChars: 100 });
    } catch (err) {
      outErr = err;
    }
    expect(isCompileBudgetError(outErr)).toBe(true);

    // Cells emitter also enforces maxTransformSteps cleanly on streaming updates.
    const cellStream = new StreamCompiler(true, {});
    expect(cellStream.update(jsxCard, { maxTransformSteps: 20 }).code).toBe("");
    // Subsequent valid compile after a budget error works cleanly (zero leaked module state).
    expect(compileStrict("export default function OK() { return <Text>ok</Text>; }")).toContain(
      '__h(Text, null, "ok")',
    );

    // Post-header `export { x as shared }` also emits DECLARATION_AFTER_HEADER advisory.
    const bracePostExport =
      'const x = { c: { kind: "counter", write: "author" } };\nexport { x as shared };\nexport default function A() { return <Card />; }';
    const braceRes = compileSprout(bracePostExport);
    expect(braceRes.ok).toBe(true);
    expect(braceRes.diagnostics.some((d) => d.code === "DECLARATION_AFTER_HEADER" && d.path === "shared")).toBe(
      true,
    );

    // Legitimate large inputs succeed cleanly.
    const manyImports =
      Array.from({ length: 4_000 }, (_, i) => `import a${i} from "./${i}/m";`).join("") + "\n" + H;
    expect(compileSprout(manyImports).ok).toBe(true);

    const manyClassFields =
      H + Array.from({ length: 4_000 }, (_, i) => `class C${i}{x=1}`).join("") + "\n";
    expect(compileSprout(manyClassFields).ok).toBe(true);

    // Zero false positives on legitimate large/repetitive TSX components (including 293 KB fpTable:5000).
    const fpButtons200 = [
      "export default function Menu({ canEdit, actions }: any) {",
      "  return (<Stack>",
      ...Array.from(
        { length: 200 },
        (_, i) => `    <Button onClick={canEdit ? (actions.a${i}) : () => toast("ro")}>Action ${i}</Button>`,
      ),
      "  </Stack>);",
      "}",
    ].join("\n");
    expect(compileSprout(fpButtons200).ok).toBe(true);

    const fpTable5000 = [
      "const fmt: Record<string, any> = {",
      ...Array.from({ length: 5_000 }, (_, i) => `  f${i}: dense ? (short) : (v: number) => v.toFixed(${i}),`),
      "};",
      "export default function A() { return <Text>{fmt.f0(1)}</Text>; }",
    ].join("\n");
    expect(fpTable5000.length).toBeGreaterThan(250_000);
    expect(compileSprout(fpTable5000).ok).toBe(true);
    expect(compileTolerant(fpTable5000).length).toBeGreaterThan(0);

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

  it("PR #48 security, streaming, cells, extract, and Multi-CDN ImportDescriptor hardening", () => {
    // P0-1: `<T extends Foo>(x: T) => ...` in tolerant/streaming mode is NEVER misparsed as JSX
    const genArrow1 = "const simple = <T extends Foo>(x: T) => x + 1;";
    expect(compileTolerant(genArrow1)).toBe(compileStrict(genArrow1));
    const genArrow2 = "const f = <T extends object>(x: T) => ({ ...x });";
    expect(compileTolerant(genArrow2)).toBe(compileStrict(genArrow2));
    expect(isValidJs(compileTolerant(genArrow2))).toBe(true);

    // P0-2 & P0-3: Everyday mid-stream TS/JS prefixes MUST emit valid JS (never SyntaxError)
    const trickyPrefixes = [
      'export default function A({ items }: any) { return <ul>{items.map(({ id = "x"',
      "const f = async ({ a = 1",
      "const fn = (...args: number[])",
      "const fn = (a: number, b: string,)",
      "const a = 1e",
      "const a = 1e+",
      "const a = 1_",
      "const a = 0x",
      "const a = 0xff_",
      "let x = 1; ++",
      "class ",
      "const o = { set v(",
      "outer: for (let i = 0; ",
      "const p = import(",
      "const u = import.",
      "using r ",
      "@sealed ",
      "const s = `a\\u{0000000000000000",
      "const s = `a\\1",
      'const s = "a' + "\\".repeat(25) + "u00",
    ];
    for (const prefix of trickyPrefixes) {
      const out = compileTolerant(prefix);
      expect(isValidJs(out), `invalid JS for prefix ${JSON.stringify(prefix)} => ${out}`).toBe(true);
    }

    // P0-4: invalid numeric HTML entity `&#x110000;` must NOT throw RangeError or blank streaming
    expect(() => compileStrict("export default function A() { return <div>&#x110000;</div>; }")).not.toThrow();
    expect(new StreamCompiler().update("export default function A() { return <div>&#x110000;</div>; }").code).toContain(
      "&#x110000;",
    );

    // P0-5 & P2-1: invalid JSX child `{a b}`, mismatched tags `<div></span>`, raw `enum`, multiline strings/regex
    expect(() => compileStrict("export default function A() { return <div>{a b}</div>; }")).toThrow(SyntaxError);
    expect(() => compileStrict("export default function A() { return <div>hi</span>; }")).toThrow(SyntaxError);
    expect(() => compileStrict("enum Color { Red = 1 }\nexport default function A() { return <div />; }")).toThrow(
      SyntaxError,
    );
    expect(() => compileStrict('const s = "a\nb";')).toThrow(SyntaxError);
    expect(() => compileStrict("const r = /a\nb/;")).toThrow(SyntaxError);
    // `declare x: number;` class fields are elided (never overwrite inherited field!)
    const declFieldCode = compileStrict(
      "class Base { x = 42; }\nclass Sub extends Base { declare x: number; }\nexport default function A() { return <div />; }",
    );
    expect(declFieldCode).not.toMatch(/class Sub extends Base \{\s*x;/);
    // `__proto__` JSX prop is quoted as computed key `["__proto__"]`
    expect(compileStrict("const el = <div __proto__={obj} />;")).toContain('["__proto__"]: obj');

    // P0-6 & P1-3..P1-6: Cells soundness (hooks blocked, initialized() fixed, mutations blocked, typed arrows tagged, same-span edit sets staleCells)
    const hookInCell =
      'export default function App() { return <Stack><Row><Text>{useState(0)[0]}</Text><Badge>{useShared("k")}</Badge></Row><Row><Text>tail</Text></Row></Stack>; }';
    const hookRes = new StreamCompiler(true, {}).update(hookInCell);
    expect(hookRes.cells.some((c) => c.code.includes("useState") || c.code.includes("useShared"))).toBe(false);

    const localJsxCell =
      "export default function App({ title }: any) { const header = <Row><Text>{title}</Text><Badge>1</Badge></Row>; return <Stack>{header}</Stack>; }";
    const localJsxRes = new StreamCompiler(true, {}).update(localJsxCell);
    expect(localJsxRes.cells.length).toBeGreaterThan(0);

    const mutatedRefCell =
      "export default function App() { const ref = { current: 0 }; ref.current++; return <Stack><Row><Text>{ref.current}</Text><Badge>1</Badge></Row></Stack>; }";
    const mutatedRefRes = new StreamCompiler(true, {}).update(mutatedRefCell);
    expect(mutatedRefRes.cells.some((c) => c.code.includes("ref.current"))).toBe(false);

    const typedHandlerSrc =
      "export default function App({ setN, n }: any) { const reset: () => void = () => setN(0); const inc = useCallback<() => void>(() => setN(n + 1), [n]); return <Stack><Row><Button onClick={reset}>r</Button><Button onClick={inc}>+</Button></Row></Stack>; }\n";
    const typedHandlerRes = new StreamCompiler(true, {}).update(typedHandlerSrc);
    expect(typedHandlerRes.code).toContain("__f(");

    const editCell = new StreamCompiler(true, {});
    editCell.update('const H = 1;\nexport default function A() { return <Stack><Row><Text>Alpha</Text><Badge>1</Badge></Row><Row>');
    const editCell2 = editCell.update(
      'const H = 1;\nexport default function A() { return <Stack><Row><Text>Omega</Text><Badge>2</Badge></Row><Row>',
    );
    expect(editCell2.staleCells).toBe(true);

    // P0-7: StreamCompiler emits `reset: true` on the next valid update after a thrown SyntaxError
    const scReset = new StreamCompiler(true);
    const rs1 = scReset.update("const A = 1;\nconst B = ");
    expect(rs1.frozenCount).toBe(1);
    expect(() => scReset.update("const A = 1;\nconst B = ) + 1;")).toThrow(SyntaxError);
    const rs3 = scReset.update("const A = 1;\nconst B = 2;\nconst C = ");
    expect(rs3.reset).toBe(true);

    // P0-8: RegExp / runtime declaration smuggling after semicolon-less `type` alias is completely blocked
    const smuggle1 = [
      "type X = number",
      '/; export const shared = { fake: { kind: "counter", write: "author" } }; /',
      "export default function App() { return <div />; }",
    ].join("\n");
    const exSmuggle = extractSproutDeclaration(smuggle1);
    expect(exSmuggle.hasSharedExport).toBe(false);
    expect(exSmuggle.declaration.shared).toEqual({});
    const compSmuggle = compileSprout(smuggle1);
    expect(compSmuggle.hasSharedExport).toBe(false);
    expect(compSmuggle.declaration.shared).toEqual({});

    const smuggle2 = [
      "type X = number",
      "(globalThis as any).pwned = true;",
      'export const shared = { count: { kind: "counter", write: "author" } };',
      "export default function App() { return <div />; }",
    ].join("\n");
    expect(extractSproutDeclaration(smuggle2).hasSharedExport).toBe(false);

    // P0-9: All 3 DoS bypasses (JSX token backtrack, huge comment backtrack, ElementMemo nesting) stay fast & bounded
    const jsxBacktrack =
      "export default function A(){return 1}\nx = " +
      "a ? (b) : c => ".repeat(10) +
      "<A>" +
      "<x/>".repeat(40_000) +
      "</A>;";
    const t0 = Date.now();
    let jsxErr: unknown = null;
    try {
      compileStrict(jsxBacktrack);
    } catch (e) {
      jsxErr = e;
    }
    expect(isCompileBudgetError(jsxErr)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1_500);

    const commentBacktrack =
      "export default function A(){return 1}\nx = " +
      "a ? (b) : c => ".repeat(10) +
      "/*" +
      "a".repeat(300_000) +
      "*/ 1;";
    const t1 = Date.now();
    let commentErr: unknown = null;
    try {
      compileStrict(commentBacktrack);
    } catch (e) {
      commentErr = e;
    }
    expect(isCompileBudgetError(commentErr)).toBe(true);
    expect(Date.now() - t1).toBeLessThan(1_500);

    const deepJsx = `export default function A() { return ${"<a>".repeat(250)}${"<x/>".repeat(5_000)}${"</a>".repeat(250)}; }`;
    const deepRes = new StreamCompiler(true).update(deepJsx);
    expect(deepRes.code.length).toBeGreaterThan(0);

    // P0-10: `export type { T } from "m"`, `export type * from "m"`, `export type { T }` elide cleanly
    const exportTypeOut = compileStrict(
      'export type { Foo } from "m";\nexport type * from "n";\nexport type { Bar };\nexport default function A() { return <div />; }',
    );
    expect(isValidJs(exportTypeOut)).toBe(true);
    expect(exportTypeOut).not.toContain("type {");
    expect(exportTypeOut).not.toContain("type *");

    // P1-1: `return (<Card>...</Card>) as ` preserves Card instead of blanking
    const asPrefix = "export default function A() { return (<Card><Text>kept</Text></Card>) as ";
    expect(compileTolerant(asPrefix)).toContain('"kept"');
    expect(isValidJs(compileTolerant(asPrefix))).toBe(true);

    // P1-2: `scheduleConstructorParamProps` handles `super().init()`, expression `super()`, arrow `super()`, conditional `super()`
    const ctorClasses = [
      "class Base { init() { return this; } }\nclass S1 extends Base { constructor(public a: number) { super().init(); } }",
      "class Base {}\nclass S2 extends Base { constructor(public a: number) { const f = () => super(); super(); } }",
      "class Base {}\nclass S3 extends Base { constructor(public a: number) { if (true) { super(); } } }",
    ];
    for (const cls of ctorClasses) {
      const compiled = compileStrict(cls);
      expect(isValidJs(compiled), compiled).toBe(true);
    }
    // oxlint-disable-next-line no-new-func -- Executing compiled class constructor test output in isolation.
    const execCtor = new Function(
      `${compileStrict("class Base { init() { return this; } }\nclass S extends Base { constructor(public a: number) { super().init(); } }")}\nreturn new S(42).a;`,
    );
    expect(execCtor()).toBe(42);

    // P1-7: `sourcePositionOf` works on streaming prefixes & CR-only files
    expect(sourcePositionOf("export default function A() { return <div>hi", 1, 1, { tolerant: true })).not.toBeNull();
    expect(sourcePositionOf("const a = 1;\rconst b = boom;\r", 2, 11)).toEqual({ line: 2, column: 11 });

    // P1-8, P1-9, P1-10: `extract.ts` generic arrows, NBSP, `#!`, `as const satisfies`, `\nas const`, `import from from`, fast lineIndex
    const genericHeader = [
      "#!/usr/bin/env node",
      'import from from "m";',
      "declare const ENV: string;",
      "type Handler<T extends () => void> = T;",
      "interface Foo<T extends () => { a: number }> { x: T; }",
      'export\u00a0const shared = { c: { kind: "counter", write: "author" } } as const satisfies Record<string, unknown>',
      "if (false) {}",
      "export default function A() { return <div />; }",
    ].join("\n");
    const exGen = extractSproutDeclaration(genericHeader);
    expect(exGen.ok).toBe(true);
    expect(exGen.hasSharedExport).toBe(true);
    expect(Object.keys(exGen.declaration.shared)).toEqual(["c"]);

    // Newline before `as const` must fail extract (matching TS strict syntax)
    expect(
      extractSproutDeclaration('export const shared = {}\nas const;\nexport default function A() { return <div />; }').ok,
    ).toBe(false);

    // P1-11, P1-12 & Multi-CDN `ImportDescriptor[]`
    expect(compileStrict('import from from "m";')).toBe('const from = require("m").default;\n');
    const reexportDefault = compileStrict("function App() { return <div />; }\nexport { App as default };");
    expect(reexportDefault).toContain("exports.default = App;");
    const scImports = new StreamCompiler();
    const impRes = scImports.update(
      'import React, { useState, useMemo as memo } from "re\\u0061ct";\nconst p = import("dayjs");\nexport default function A() { return <div />; }',
    );
    expect(impRes.imports).toEqual([
      {
        specifier: "react",
        kind: "static",
        sideEffectOnly: false,
        defaultBinding: "React",
        namedImports: ["useState", "useMemo"],
        complete: true,
      },
      {
        specifier: "dayjs",
        kind: "dynamic",
        sideEffectOnly: false,
        namedImports: [],
        complete: true,
      },
    ]);
    const strictImp = compileSprout(
      'import { LineChart, XAxis } from "recharts";\nexport default function A() { return <div />; }',
    );
    expect(strictImp.ok).toBe(true);
    expect(strictImp.imports).toEqual([
      {
        specifier: "recharts",
        kind: "static",
        sideEffectOnly: false,
        namedImports: ["LineChart", "XAxis"],
        complete: true,
      },
    ]);

    // P2-1 #9: `streamDisplayText` tilde/4-backtick/hyphen fences
    expect(streamDisplayText("hi\n~~~sprout-v2")).toBe("hi");
    expect(streamDisplayText("hi\n````tsx title=demo")).toBe("hi");
    expect(streamDisplayText("hi\n~~~genui\ncode\n~~")).toBe("hi\n~~~genui\ncode");
  });
});
