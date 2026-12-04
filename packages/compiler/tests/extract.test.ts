import { describe, expect, it } from "vitest";
import { extractSproutDeclaration } from "../src/extract.js";

describe("extractSproutDeclaration (zero-exec static extractor)", () => {
  it("extracts valid shared, wake, fallbackTemplate, and catalogVersion literals", () => {
    const src = `
      // Comment before declaration
      export const catalogVersion = "raft-ui@1";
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

      export const fallbackTemplate = "Poll ({{phase}}): {{vote}}";

      export default function Poll() {
        const shared = { notTopLevel: true };
        return <Card>{String(shared.notTopLevel)}</Card>;
      }
    `;

    const res = extractSproutDeclaration(src);
    expect(res.ok).toBe(true);
    expect(res.hasSharedExport).toBe(true);
    expect(res.declaration.catalogVersion).toBe("raft-ui@1");
    expect(res.declaration.fallbackTemplate).toBe("Poll ({{phase}}): {{vote}}");
    expect(res.declaration.wake).toEqual([{ on: "advance", state: "phase", to: "closed" }]);
    expect(Object.keys(res.declaration.shared)).toEqual(["vote", "phase"]);
  });

  it("handles nested template literals, regex literals, satisfies TypeRef, and valid Unicode escapes", () => {
    const src = `
      const re = /"export const shared = evil()"/g;
      const nested = \`outer \${\`inner }\`} end\`;
      export const catalogVersion = "raft-ui@1" satisfies string;
      export const fallbackTemplate = \`Line1\r\nLine2 \\u{1F680}\`;
      export const shared = {
        note: { kind: "field", value: "string<=40", initial: "Hi \\u0041\\u{1F680}", write: "author" },
      } satisfies Record<string, unknown>;
      export default function A() { return <Card>{String(re)}{nested}</Card>; }
    `;
    const res = extractSproutDeclaration(src);
    expect(res.ok).toBe(true);
    expect(res.declaration.fallbackTemplate).toBe("Line1\nLine2 🚀");
    expect((res.declaration.shared.note as { initial: string }).initial).toBe("Hi A🚀");
  });

  it("rejects non-literal expressions, variables, spreads, computed keys, and trailing operators", () => {
    const cases: Array<[string, string]> = [
      ["variable reference", 'const MAX = 10;\nexport const shared = { c: { kind: "counter", max: MAX, write: "author" } };'],
      ["function call", 'export const shared = { c: { kind: "counter", max: getMax(), write: "author" } };'],
      ["spread", "export const shared = { ...base };"],
      ["computed key", 'export const shared = { [key]: { kind: "counter", write: "author" } };'],
      ["template interpolation", "export const fallbackTemplate = `hi ${name}`;"],
      ["trailing operator", 'export const fallbackTemplate = "a" + "b";'],
      ["multiline continuation operator", 'export const fallbackTemplate = "a"\n+ evil();'],
      ["satisfies trailing expression", 'export const shared = {} satisfies Record<string, unknown> && evil();'],
      ["duplicate object key", 'export const shared = { c: { kind: "counter", read: "own", read: "all", write: "author" } };'],
      ["forbidden prototype key", 'export const shared = { __proto__: { kind: "counter", write: "author" } };'],
      ["excessive nesting depth", `export const shared = ${"[".repeat(20)}${"]".repeat(20)};`],
      ["hex numeric literal", 'export const shared = { c: { kind: "counter", max: 0x10, write: "author" } };'],
      ["numeric separator", 'export const shared = { c: { kind: "counter", max: 1_000, write: "author" } };'],
      ["bigint literal", 'export const shared = { c: { kind: "counter", max: 10n, write: "author" } };'],
    ];

    for (const [label, src] of cases) {
      const res = extractSproutDeclaration(src);
      expect(res.ok, label).toBe(false);
      expect(res.diagnostics.length, label).toBeGreaterThan(0);
      expect(res.diagnostics[0]?.line, label).toBeGreaterThanOrEqual(1);
    }
  });

  it("blocks ALL export-bypass forms (let/var/function/class/re-export/alias/multi-declarator/destructure/star)", () => {
    const bypasses: Array<[string, string]> = [
      ["export let shared", 'export let shared = { c: { kind: "counter", write: "author" } };'],
      ["export var shared", 'export var shared = { c: { kind: "counter", write: "author" } };'],
      ["export function shared", "export function shared() { return {}; }"],
      ["export class shared", "export class shared {}"],
      ["export { s as shared }", "const s = {}; export { s as shared };"],
      ['export { s as "shared" }', 'const s = {}; export { s as "shared" };'],
      ["export { wake }", "const wake = []; export { wake };"],
      ["multi-declarator export const", 'export const ok = 1, shared = { c: { kind: "counter", write: "author" } };'],
      ["destructured object export", "export const { shared } = getObj();"],
      ["destructured array export", "export const [shared] = getArr();"],
      ["wildcard export *", 'export * from "./evil";'],
      ["template nested brace trick before export", 'const t = `${`}`}`; export let shared = evil();'],
      ["unicode-escaped identifier export const sh\\u0061red", "export const sh\\u0061red = evil();"],
      ["unicode-escaped string alias export { s as \"sh\\u0061red\" }", 'const s = {}; export { s as "sh\\u0061red" };'],
      ["multi-declarator with nested template before shared", 'export const a = `${`}`}`, shared = evil();'],
    ];

    for (const [label, src] of bypasses) {
      const res = extractSproutDeclaration(src);
      expect(res.ok, `should reject bypass: ${label}`).toBe(false);
      expect(res.diagnostics.some((d) => d.code === "SHARED_SCHEMA_NON_LITERAL"), label).toBe(true);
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
});
