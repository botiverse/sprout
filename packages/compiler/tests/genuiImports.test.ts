import { describe, expect, it } from "vitest";
import { StreamCompiler, compileStrict, compileTolerant } from "../src/index";

// import -> CommonJS that keeps the bindings (emit.ts, importStatement).
const FORMS: [string, string, string][] = [
  ["side effect", 'import "m";', 'require("m");'],
  ["default", 'import X from "m";', 'const X = require("m").default;'],
  ["named", 'import { a, b as c } from "m";', 'const { a, b: c } = require("m");'],
  ["namespace", 'import * as N from "m";', 'const N = require("m");'],
  ["default and named", 'import X, { a, b as c } from "m";', 'const X = require("m").default, { a, b: c } = require("m");'],
  ["default and namespace", 'import X, * as N from "m";', 'const X = require("m").default, N = require("m");'],
  ["default by its name", 'import { default as D, a } from "m";', 'const { default: D, a } = require("m");'],
  ["a string name", 'import { "a-b" as ab } from "m";', 'const { "a-b": ab } = require("m");'],
  ["single quotes and no semicolon", "import X from 'm'", "const X = require('m').default;"],
  ["over several lines: still one line", 'import {\n  a,\n  b as c,\n} from "m";', 'const { a, b: c } = require("m");'],
  ["a type among the names is left out", 'import { type T, a } from "m";', 'const { a } = require("m");'],
  ["only types: the module is still asked for", 'import { type T } from "m";', 'require("m");'],
  ["no names", 'import {} from "m";', 'require("m");'],
  ["a scoped package with a path", 'import { f } from "@scope/pkg/sub.js";', 'const { f } = require("@scope/pkg/sub.js");'],
];

/** Runs compiled code with a module table and returns what `probe` (an expression) is. */
const run = (code: string, probe: string, modules: Record<string, unknown>): unknown => {
  const asked: string[] = [];
  // oxlint-disable-next-line no-new-func -- The compiled text is run here on purpose, with a fake require.
  const fn = new Function("require", "exports", `${code}\n;return (${probe});`);
  return fn((name: string) => {
    asked.push(name);
    if (!Object.hasOwn(modules, name)) throw new Error(`no module ${name}`);
    return modules[name];
  }, {});
};

describe("import: the bindings are kept", () => {
  it.each(FORMS)("%s (one-shot, strict and tolerant)", (_name, source, expected) => {
    expect(compileStrict(source)).toBe(`${expected}\n`);
    expect(compileTolerant(source)).toBe(`${expected}\n`);
  });

  it("the bindings have the module's values", () => {
    const m = { default: "D", a: 1, b: 2 };
    expect(run(compileStrict('import X from "m";'), "X", { m })).toBe("D");
    expect(run(compileStrict('import { a, b as c } from "m";'), "[a, c]", { m })).toEqual([1, 2]);
    expect(run(compileStrict('import * as N from "m";'), "N", { m })).toBe(m);
    expect(run(compileStrict('import X, { a, b as c } from "m";'), "[X, a, c]", { m })).toEqual(["D", 1, 2]);
    expect(run(compileStrict('import X, * as N from "m";'), "[X, N === require('m')]", { m })).toEqual(["D", true]);
    expect(run(compileStrict('import "m";\nconst ok = 1;'), "ok", { m })).toBe(1);
    expect(() => run(compileStrict('import "missing";'), "1", { m })).toThrow("no module missing");
  });

  it("an import type statement emits nothing", () => {
    for (const source of ['import type { T } from "m";', 'import type * as N from "m";', 'import type T from "m";']) expect(compileStrict(`${source}\nconst a = 1;`), source).toBe("const a = 1;\n");
    expect(compileStrict('import type from "m";')).toBe('const type = require("m").default;\n');
  });

  it("the line of the statements after an import does not depend on its form", () => {
    const rest = "const a = 1;\nexport default function M() { return <Text>{a}</Text>; }";
    const lineOfA = (code: string) => code.split("\n").findIndex((l) => l.startsWith("const a"));
    for (const [, source] of FORMS) expect(lineOfA(compileStrict(`${source}\n${rest}`)), source).toBe(1);
  });

  it("names: the statement declares its local bindings (the statement loader copies them)", () => {
    const compiler = new StreamCompiler();
    const r = compiler.update('import X, { a, b as c } from "m";\nimport * as N from "n";\nconst z = 1;\nconst ');
    expect(r.appended.map((s) => s.names)).toEqual([["X", "a", "c"], ["N"], ["z"]]);
    expect(r.appended.every((s) => s.declaration)).toBe(true);
  });

  it("dynamic import and import.meta are not statements of this kind", () => {
    expect(compileStrict('const p = import("m");')).toBe('const p = import("m");\n');
  });

  it("export ... from still only asks for the module", () => {
    expect(compileStrict('export { a } from "m";\nexport * from "n";')).toBe('require("m");\nrequire("n");\n');
  });
});

describe("import: streaming, at every prefix", () => {
  const REST = '\nconst zz = 1;\nexport default function M() { return <Text>{zz}</Text>; }\n';
  it.each(FORMS)("%s", (_name, source, expected) => {
    const whole = source + REST;
    for (const options of [undefined, {}, { hoist: false }] as const) {
      const compiler = options === undefined ? new StreamCompiler() : new StreamCompiler(true, options);
      const importEnd = source.replace(/;$/, "").length;
      for (let cut = 1; cut <= whole.length; cut++) {
        const prefix = whole.slice(0, cut);
        const at = `@${cut} ${JSON.stringify(prefix.slice(-20))}`;
        // Never throws.
        const result = compiler.update(prefix);
        // An import that is not complete emits nothing; once its module string is closed
        // it is the final line, and it does not change again.
        if (cut < importEnd) expect(result.code, at).toBe("");
        else expect(result.code.split("\n")[0], at).toBe(expected);
        expect(result.code, at).toBe(compileTolerant(prefix));
        // oxlint-disable-next-line no-new-func -- Syntax check only, never called.
        expect(() => new Function("exports", "require", result.code), at).not.toThrow();
      }
      expect(compiler.update(whole).code).toBe(compileStrict(whole));
    }
  });

  it("a half-written module name is never asked for", () => {
    const compiler = new StreamCompiler();
    for (const prefix of ['import X from "re', 'import X from "react', "import X from 'react", 'import { a, b } fr', 'import { a, b } from', "import * as", 'import "re', 'export * from "re']) {
      expect(compiler.update(prefix).code, prefix).toBe("");
    }
    expect(compiler.update('import X from "react"').code).toBe('const X = require("react").default;\n');
  });

  it("sources without an import compile as before", () => {
    const source = 'const A = [1, 2];\nexport default function M() { return <Stack><Text>{A.length}</Text></Stack>; }\n';
    expect(compileStrict(source)).toBe('const A = [1, 2];\nfunction M() { return __h(Stack, null, __h(Text, null, A.length)); }\nexports.default = M;\n');
  });
});
