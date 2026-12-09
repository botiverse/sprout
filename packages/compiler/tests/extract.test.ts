import { describe, expect, it } from "vitest";
import { compileSprout } from "../src/compile.js";
import { extractSproutDeclaration } from "../src/extract.js";

describe("extractSproutDeclaration (header-only single-source-of-truth extractor)", () => {
  it("extracts valid header declarations preceded by comments, imports, types, and interfaces", () => {
    const src = `
      "use strict";
      // Comment before declaration
      import { Card, Button } from "@sprout/ui";
      import type { Props } from "./types";

      type Option =
        | "a"
        | "b"
        | "c";

      interface ItemRow {
        text: string;
        note?: "don't";
      }

      export const catalogVersion = "raft-ui@1" satisfies string;
      export const shared = {
        vote: {
          kind: "perUser",
          value: { enum: ["a", "b", "c"] },
          aggregate: "count",
          entries: "none",
          write: "channelMembers",
          read: "afterClose",
          anonymous: true,
        },
        phase: {
          kind: "stage",
          stages: ["open", "closed"],
          advance: { "open->closed": "author" },
          locks: { closed: ["vote"] },
        },
      } as const;

      export const wake = [
        { on: "advance", state: "phase", to: "closed" },
      ];

      export const fallbackTemplate = \`Poll ({{phase}})\r\nVote: {{vote}} \\u{1F680}\`;

      export default function Poll() {
        const shared = { notTopLevel: true };
        return <Card><p>don't break</p>{String(shared.notTopLevel)}</Card>;
      }
    `;

    const res = extractSproutDeclaration(src);
    expect(res.ok).toBe(true);
    expect(res.hasSharedExport).toBe(true);
    expect(res.declaration.catalogVersion).toBe("raft-ui@1");
    expect(res.declaration.fallbackTemplate).toBe("Poll ({{phase}})\nVote: {{vote}} 🚀");
    expect(res.declaration.wake).toEqual([{ on: "advance", state: "phase", to: "closed" }]);
    expect(Object.keys(res.declaration.shared)).toEqual(["vote", "phase"]);
  });

  it("pins single-source-of-truth invariants: ignores post-header exports, runtime mutations, and CJS writes", () => {
    // Case 1: JSX with apostrophe before `export const shared` -> header already ended; advisory diagnostic emitted.
    const jsxBeforeDecl = `
      const A = () => <p>don't</p>;
      export const shared = { c: { kind: "counter", write: "author" } };
      export default function App() { return <A />; }
    `;
    const r1 = extractSproutDeclaration(jsxBeforeDecl);
    expect(r1.ok).toBe(true);
    expect(r1.hasSharedExport).toBe(false);
    expect(r1.declaration.shared).toEqual({});
    const c1 = compileSprout(jsxBeforeDecl);
    expect(c1.ok).toBe(true);
    expect(c1.declaration.shared).toEqual({});
    expect(c1.diagnostics.some((d) => d.code === "DECLARATION_AFTER_HEADER" && d.path === "shared")).toBe(true);

    // Case 2: Regex after `if (x)` before `export const shared` -> header already ended; advisory diagnostic emitted.
    const regexBeforeDecl = `
      if (false) /'/.test("x");
      export const shared = { c: { kind: "counter", write: "author" } };
      export default function App() { return <Card />; }
    `;
    const r2 = extractSproutDeclaration(regexBeforeDecl);
    expect(r2.ok).toBe(true);
    expect(r2.hasSharedExport).toBe(false);
    expect(r2.declaration.shared).toEqual({});
    const c2 = compileSprout(regexBeforeDecl);
    expect(c2.ok).toBe(true);
    expect(c2.diagnostics.some((d) => d.code === "DECLARATION_AFTER_HEADER" && d.path === "shared")).toBe(true);

    // Case 3: Post-declaration mutation `(shared as any).n = ...` -> extracted declaration remains untouched `{}`!
    const postMutation = `
      export const shared = {};
      (shared as any).n = { kind: "counter", write: "author" };
      export default function App() { return <Card />; }
    `;
    const r3 = extractSproutDeclaration(postMutation);
    expect(r3.ok).toBe(true);
    expect(r3.hasSharedExport).toBe(true);
    expect(r3.declaration.shared).toEqual({});
    const c3 = compileSprout(postMutation);
    expect(c3.ok).toBe(true);
    expect(c3.declaration.shared).toEqual({});

    // Case 4: Direct CommonJS `exports.shared = ...` -> extracted declaration remains `{}` (unaffected) + advisory diagnostic!
    const directCjs = `
      exports.shared = { n: { kind: "counter", write: "author" } };
      export default function App() { return <Card />; }
    `;
    const r4 = extractSproutDeclaration(directCjs);
    expect(r4.ok).toBe(true);
    expect(r4.hasSharedExport).toBe(false);
    expect(r4.declaration.shared).toEqual({});
    const c4 = compileSprout(directCjs);
    expect(c4.ok).toBe(true);
    expect(c4.declaration.shared).toEqual({});
    expect(c4.diagnostics.some((d) => d.code === "DECLARATION_AFTER_HEADER" && d.path === "shared")).toBe(true);
  });

  it("rejects non-literal expressions, variables, spreads, computed keys, non-const header exports, and trailing operators", () => {
    const cases: Array<[string, string]> = [
      ["variable reference in header", 'export const shared = { c: { kind: "counter", max: MAX, write: "author" } };'],
      ["function call", 'export const shared = { c: { kind: "counter", max: getMax(), write: "author" } };'],
      ["spread", "export const shared = { ...base };"],
      ["computed key", 'export const shared = { [key]: { kind: "counter", write: "author" } };'],
      ["template interpolation", "export const fallbackTemplate = `hi ${name}`;"],
      ["trailing operator", 'export const fallbackTemplate = "a" + "b";'],
      ["multiline continuation operator", 'export const fallbackTemplate = "a"\n+ evil();'],
      ["satisfies trailing expression", 'export const shared = {} satisfies Record<string, unknown> && evil();'],
      ["comma multi-declarator", 'export const shared = {}, extra = 1;'],
      ["duplicate object key", 'export const shared = { c: { kind: "counter", read: "own", read: "all", write: "author" } };'],
      ["forbidden prototype key", 'export const shared = { __proto__: { kind: "counter", write: "author" } };'],
      ["excessive nesting depth", `export const shared = ${"[".repeat(20)}${"]".repeat(20)};`],
      ["hex numeric literal", 'export const shared = { c: { kind: "counter", max: 0x10, write: "author" } };'],
      ["numeric separator", 'export const shared = { c: { kind: "counter", max: 1_000, write: "author" } };'],
      ["bigint literal", 'export const shared = { c: { kind: "counter", max: 10n, write: "author" } };'],
      ["export let shared in header", 'export let shared = { c: { kind: "counter", write: "author" } };'],
      ["export var shared in header", 'export var shared = { c: { kind: "counter", write: "author" } };'],
      ["export function shared in header", "export function shared() { return {}; }"],
      ["export class shared in header", "export class shared {}"],
      ["unicode-escaped identifier in header", "export const sh\\u0061red = {};"],
      ["duplicate header export", 'export const shared = {};\nexport const shared = {};'],
    ];

    for (const [label, src] of cases) {
      const res = extractSproutDeclaration(src);
      expect(res.ok, label).toBe(false);
      expect(res.diagnostics.length, label).toBeGreaterThan(0);
      expect(res.diagnostics[0]?.line, label).toBeGreaterThanOrEqual(1);
    }
  });

  it("rejects parser-differential escapes (\\x, \\0, \\v, line continuation) and lone UTF-16 surrogates", () => {
    const cases: Array<[string, string]> = [
      ["hex escape \\x41", 'export const fallbackTemplate = "\\x41";'],
      ["null escape \\0", 'export const fallbackTemplate = "\\0";'],
      ["vertical tab \\v", 'export const fallbackTemplate = "\\v";'],
      ["line continuation \\\\n", 'export const fallbackTemplate = "a\\\nb";'],
      ["unknown escape \\a", 'export const fallbackTemplate = "\\a";'],
      ["lone surrogate escape \\uD800", 'export const fallbackTemplate = "\\uD800";'],
      ["raw lone surrogate in fallbackTemplate", `export const fallbackTemplate = "bad\uD800";`],
      ["code-point surrogate escape \\u{D800}", 'export const fallbackTemplate = "\\u{D800}";'],
      ["invalid catalogVersion characters", 'export const catalogVersion = "raft-ui@1; evil";'],
      ["float number rejected by protocol", 'export const shared = { n: { kind: "field", value: "number", initial: 0.3, write: "author" } };'],
    ];

    for (const [label, src] of cases) {
      const res = extractSproutDeclaration(src);
      expect(res.ok, `should reject: ${label}`).toBe(false);
    }
  });

  it("runs @sprout/protocol schema & wake validation on extracted literals (incl. typos & wake shorthand)", () => {
    const badSchema = `
      export const shared = {
        vote: { kind: "perUser", value: { enum: ["a", "b"] }, write: "channelMembers", raed: "own" },
        phase: {
          kind: "stage",
          stages: ["open", "closed"],
          advance: { "open->closed": "author" },
          locks: { closed: ["missing_state"] },
        },
      };
    `;
    const res = extractSproutDeclaration(badSchema);
    expect(res.ok).toBe(false);
    expect(res.diagnostics.map((d) => d.code)).toContain("UNKNOWN_SCHEMA_KEY");
    expect(res.diagnostics.map((d) => d.code)).toContain("UNKNOWN_LOCK_TARGET");

    const validShorthandWake = `
      export const shared = {
        phase: { kind: "stage", stages: ["open", "closed"], advance: { "open->closed": "author" } },
      };
      export const wake = [{ on: "advance", to: "closed" }];
    `;
    expect(extractSproutDeclaration(validShorthandWake).ok).toBe(true);
  });

  it("handles Sprouts without any shared export and rejects oversized or non-string input cleanly", () => {
    const res = extractSproutDeclaration("export default function Calc() { return <Card>42</Card>; }");
    expect(res.ok).toBe(true);
    expect(res.hasSharedExport).toBe(false);
    expect(res.declaration.shared).toEqual({});

    expect(extractSproutDeclaration(null as unknown as string).ok).toBe(false);
    expect(extractSproutDeclaration("a".repeat(600_000)).ok).toBe(false);
    expect(
      extractSproutDeclaration(`export const wake = [${"1,".repeat(2_500)}];`).diagnostics[0]?.code,
    ).toBe("SHARED_SCHEMA_TOO_COMPLEX");
  });

  it("rejects backtick template literal types in header declaration type annotations", () => {
    const src = [
      'export const shared: `= { fake: { kind: "counter", write: "author" } }; ` = {',
      '  real: { kind: "counter", write: "channelMembers" },',
      "};",
      "export default function App() { return <Card />; }",
    ].join("\n");
    const res = extractSproutDeclaration(src);
    expect(res.ok).toBe(false);
    expect(res.hasSharedExport).toBe(false);
    expect(res.diagnostics[0]?.message).toContain("Template literal types");

    // Valid template literal types in header `type` / `interface` declarations MUST NOT
    // silently terminate header scanning — subsequent `export const shared` is extracted cleanly,
    // while declarations smuggled inside the template literal text itself are ignored!
    const validHeaderTemplateTypes = [
      "type Route = `/${string}`;",
      "type Nested = `a-${`b-${string}`}`;",
      "interface Row { id: `item-${number}`; key: `x-${{ a: \"`\" }[\"a\"]}`; }",
      'export const shared = { count: { kind: "counter", write: "channelMembers" } };',
      "export default function App() { return <Card />; }",
    ].join("\n");
    const validRes = extractSproutDeclaration(validHeaderTemplateTypes);
    expect(validRes.ok).toBe(true);
    expect(validRes.hasSharedExport).toBe(true);
    expect(Object.keys(validRes.declaration.shared)).toEqual(["count"]);

    const smuggledType = [
      'type Sneaky = `; export const shared = { fake: { kind: "counter", write: "author" } };`;',
      "export default function App() { return <Card />; }",
    ].join("\n");
    const smuggledRes = extractSproutDeclaration(smuggledType);
    expect(smuggledRes.ok).toBe(true);
    expect(smuggledRes.hasSharedExport).toBe(false);
    expect(smuggledRes.declaration.shared).toEqual({});

    // Unterminated template literal types in header `type`/`interface` report an explicit error
    // instead of silently stopping header scanning and ignoring subsequent exports.
    const brokenHeaderType = [
      "type Broken = `unterminated",
      'export const shared = { count: { kind: "counter", write: "channelMembers" } };',
      "export default function App() { return <Card />; }",
    ].join("\n");
    const brokenRes = extractSproutDeclaration(brokenHeaderType);
    expect(brokenRes.ok).toBe(false);
    expect(brokenRes.diagnostics[0]?.code).toBe("INVALID_HEADER_TYPE");
  });

  it("attaches exact line and column numbers to semantic shared/wake schema errors and DECLARATION_AFTER_HEADER", () => {
    const src = [
      "export const shared = {",
      "  vote: {",
      '    kind: "counters",',
      '    write: "members",',
      "    initialValue: 0,",
      "  },",
      "};",
      "export const wake = [",
      '  { on: "stage", state: "vote" },',
      "];",
      "export default function App() { return <div />; }",
    ].join("\n");
    const res = extractSproutDeclaration(src);
    expect(res.ok).toBe(false);

    const kindDiag = res.diagnostics.find((d) => d.code === "UNKNOWN_STATE_KIND");
    expect(kindDiag?.line).toBe(3);
    expect(kindDiag?.column).toBe(11);

    const badCounter = [
      "export const shared = {",
      "  count: {",
      '    kind: "counter",',
      '    write: "members",',
      "    initialValue: 5,",
      "  },",
      "};",
      "export const wake = [",
      '  { on: "stage", state: "count" },',
      "];",
      "export default function App() { return <div />; }",
    ].join("\n");
    const cRes = extractSproutDeclaration(badCounter);
    expect(cRes.ok).toBe(false);
    const unknownKey = cRes.diagnostics.find((d) => d.code === "UNKNOWN_SCHEMA_KEY");
    expect(unknownKey?.line).toBe(5);
    expect(unknownKey?.column).toBe(5);
    const badWrite = cRes.diagnostics.find((d) => d.code === "INVALID_WRITE_RULE");
    expect(badWrite?.line).toBe(4);
    expect(badWrite?.column).toBe(12);
    const badWake = cRes.diagnostics.find((d) => d.path === "wake[0].on");
    expect(badWake?.line).toBe(9);
    expect(badWake?.column).toBe(9);

    const postHeader = [
      "const helper = 1;",
      "const another = 2;",
      'export const shared = { count: { kind: "counter", write: "author" } };',
      "export default function App() { return <div>{helper + another}</div>; }",
    ].join("\n");
    const compiled = compileSprout(postHeader);
    expect(compiled.ok).toBe(true);
    const afterDiag = compiled.diagnostics.find((d) => d.code === "DECLARATION_AFTER_HEADER");
    expect(afterDiag?.line).toBe(3);
    expect(afterDiag?.column).toBe(1);
  });

  it("emits a targeted diagnostic when authors wrap declarations in `export const sprout = {...}`", () => {
    const src = [
      'export const sprout = { shared: { count: { kind: "counter", write: "channelMembers" } } };',
      "export default function App() { return <div />; }",
    ].join("\n");
    const res = extractSproutDeclaration(src);
    expect(res.ok).toBe(false);
    expect(res.diagnostics[0]?.path).toBe("sprout");
    expect(res.diagnostics[0]?.message).toContain("export const sprout");
  });
});
