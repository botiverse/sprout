// What a streaming preview reports (rulings 7 and 15(9)): the diagnostics of the
// compiler's completion of an unfinished text are marked `incomplete`; the program's
// own errors, and everything after the finish, are not.
import { beforeAll, describe, expect, it } from "vitest";
import { COUNTER_SOURCE, TODO_SOURCE } from "../../../demo-server/src/cannedSources";
import { prepare } from "../src/index";
import type { Prepared, SessionDiagnostic } from "../src/index";
import { allText, surfaceOf } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

describe("a canned source appended in chunks", () => {
  it.each([["the to-do list", TODO_SOURCE, 1], ["the to-do list", TODO_SOURCE, 7], ["the counter", COUNTER_SOURCE, 1], ["the counter", COUNTER_SOURCE, 5]] as const)("%s, %i character(s) at a time: every preview diagnostic is an expected incomplete-source one; the finish is clean", (_name, source, size) => {
    const surface = surfaceOf(prepared);
    const seen: SessionDiagnostic[] = [];
    for (let offset = 0; offset < source.length; offset += size) {
      const result = surface.appendSource({ revision: 1, offset, text: source.slice(offset, offset + size) });
      expect(result.status).toBe("preview");
      seen.push(...result.diagnostics);
    }
    // The diagnostics of the report: they do occur ...
    const codes = new Set(seen.map((d) => d.code));
    expect(codes.has("NO_ROOT_COMPONENT")).toBe(true);
    expect(codes.has("EMPTY_TREE")).toBe(true);
    if (size === 1) {
      expect(codes.has("RUNTIME_ERROR")).toBe(true);
      // ... and this is the one that was seen in the browser: `const [n, setN] = ` is
      // completed with null, and destructuring null throws.
      expect(seen.some((d) => d.code === "RUNTIME_ERROR" && d.message.includes("cannot read property 'Symbol.iterator' of null"))).toBe(true);
    }
    // ... and each is marked as the completion's, none as the program's.
    expect(seen.filter((d) => d.incomplete !== true)).toEqual([]);
    const end = surface.finishSource({ revision: 1 });
    expect(end).toMatchObject({ status: "ready", inert: false, diagnostics: [] });
    surface.dispose();
  });

  it("the cause: the prefix that ends after `= ` throws in the completion; one character later it does not", () => {
    const surface = surfaceOf(prepared);
    const cut = COUNTER_SOURCE.indexOf("useSharedState");
    const first = surface.appendSource({ revision: 1, offset: 0, text: COUNTER_SOURCE.slice(0, cut) });
    expect(first.diagnostics).toMatchObject([{ code: "RUNTIME_ERROR", phase: "render", incomplete: true }]);
    expect(first.diagnostics[0]!.message).toContain("Symbol.iterator");
    expect(first.frame).toBe(null);
    surface.dispose();
  });
});

describe("what is NOT marked", () => {
  const BROKEN = `export default function A() {\n  const rows = missing.rows;\n  return <Text>x</Text>;\n}\n`;
  it("a runtime error of a text that is a complete program as it stands is the program's, also in a preview", () => {
    const surface = surfaceOf(prepared);
    const result = surface.appendSource({ revision: 1, offset: 0, text: BROKEN });
    expect(result.status).toBe("preview");
    expect(result.diagnostics).toMatchObject([{ code: "RUNTIME_ERROR", phase: "render" }]);
    expect(result.diagnostics[0]!.incomplete).toBeUndefined();
    surface.dispose();
  });

  it("final-invalid: the finish of a source that stops half way, or that throws, reports unmarked diagnostics", () => {
    const half = surfaceOf(prepared);
    const cut = COUNTER_SOURCE.indexOf("useSharedState");
    expect(half.appendSource({ revision: 1, offset: 0, text: COUNTER_SOURCE.slice(0, cut) }).diagnostics.every((d) => d.incomplete === true)).toBe(true);
    const end = half.finishSource({ revision: 1 });
    expect(end.status).toBe("final-invalid");
    expect(end.diagnostics.length).toBeGreaterThan(0);
    expect(end.diagnostics.filter((d) => d.incomplete !== undefined)).toEqual([]);
    half.dispose();

    const thrown = surfaceOf(prepared);
    const whole = thrown.setSource({ revision: 1, finished: true, source: BROKEN });
    expect(whole.status).toBe("final-invalid");
    expect(whole.diagnostics).toMatchObject([{ code: "RUNTIME_ERROR" }]);
    expect(whole.diagnostics[0]!.incomplete).toBeUndefined();
    thrown.dispose();
  });

  it("the picture of the last good prefix stays while a completion fails", () => {
    const source = `export default function A() {\n  const [n, setN] = useState(1);\n  return <Stack><Text>n {n}</Text>{[1, 2].map((x) => <Text key={x}>{x}</Text>)}</Stack>;\n}\n`;
    const surface = surfaceOf(prepared);
    const cut = source.indexOf("{[1, 2]");
    surface.appendSource({ revision: 1, offset: 0, text: source.slice(0, cut) });
    expect(allText(surface.current()!.tree)).toBe("n 1");
    // "{[1, 2].map(" is completed to a call without a function: it throws.
    const next = surface.appendSource({ revision: 1, offset: cut, text: "{[1, 2].map(" });
    expect(next.diagnostics.every((d) => d.incomplete === true)).toBe(true);
    expect(allText(surface.current()!.tree)).toBe("n 1");
    surface.dispose();
  });
});
