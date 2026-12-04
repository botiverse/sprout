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

  it("rejects non-literal expressions, variables, spreads, computed keys, and trailing operators", () => {
    const cases: Array<[string, string]> = [
      ["variable reference", 'const MAX = 10;\nexport const shared = { c: { kind: "counter", max: MAX, write: "author" } };'],
      ["function call", 'export const shared = { c: { kind: "counter", max: getMax(), write: "author" } };'],
      ["spread", 'export const shared = { ...base };'],
      ["computed key", 'export const shared = { [key]: { kind: "counter", write: "author" } };'],
      ["template interpolation", 'export const fallbackTemplate = `hi ${name}`;'],
      ["trailing operator", 'export const fallbackTemplate = "a" + "b";'],
      ["multiline continuation operator", 'export const fallbackTemplate = "a"\n+ evil();'],
      ["duplicate object key", 'export const shared = { c: { kind: "counter", read: "own", read: "all", write: "author" } };'],
      ["forbidden prototype key", 'export const shared = { __proto__: { kind: "counter", write: "author" } };'],
      ["excessive nesting depth", `export const shared = ${"[".repeat(20)}${"]".repeat(20)};`],
    ];

    for (const [label, src] of cases) {
      const res = extractSproutDeclaration(src);
      expect(res.ok, label).toBe(false);
      expect(res.diagnostics.length, label).toBeGreaterThan(0);
      expect(res.diagnostics[0]?.line, label).toBeGreaterThanOrEqual(1);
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

  it("handles Sprouts without any shared export cleanly", () => {
    const res = extractSproutDeclaration("export default function Calc() { return <Card>42</Card>; }");
    expect(res.ok).toBe(true);
    expect(res.hasSharedExport).toBe(false);
    expect(res.declaration.shared).toEqual({});
  });
});
