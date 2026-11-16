// A RUNTIME_ERROR of a finished program says which line of the SOURCE threw: the
// guest's stack names a place in the compiled code, the compiler maps it back
// (sourcePositionOf). Before: "TypeError: not a function" and nothing else.
import { beforeAll, describe, expect, it } from "vitest";
import { StreamCompiler, compileStrict } from "@genui/compiler";
import { prepare } from "../src/index";
import type { Prepared } from "../src/index";
import { allText, click, feed, surfaceOf } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

/** The 1-based line of the source that holds `needle`. */
const lineOf = (source: string, needle: string): number => source.slice(0, source.indexOf(needle)).split("\n").length;

// The element over lines 9 to 12 is one line of the compiled code, and the blank lines
// are gone from it: the code's line of `habit.streak.days` is not 11.
const RENDER = `const habits = [{ id: 1, name: "Run" }];

function Row({ days }) {
  return <Text>{days}</Text>;
}

export default function A() {
  return (
    <Stack
      gap="md"
    >
      {habits.map((habit) => (
        <Row
          key={habit.id}
          days={habit.streak.days}
        />
      ))}
    </Stack>
  );
}
`;
const HANDLER = `export default function A() {
  const [n, setN] = useState(0);
  return (
    <Stack>
      <Text>n {n}</Text>
      <Button
        onClick={() => {
          setN(n + 1);
          notDefined.call();
        }}
      >
        go
      </Button>
    </Stack>
  );
}
`;

describe("the line of a runtime error", () => {
  it("one-shot: final-invalid, RUNTIME_ERROR in render with the source's line", () => {
    const surface = surfaceOf(prepared);
    const result = surface.setSource({ revision: 1, finished: true, source: RENDER });
    expect(result.status).toBe("final-invalid");
    expect(result.diagnostics).toEqual([{ code: "RUNTIME_ERROR", phase: "render", message: "TypeError: cannot read property 'days' of undefined", line: 15 }]);
    expect(lineOf(RENDER, "habit.streak.days")).toBe(15);
    surface.dispose();
  });

  it.each([1, 9, 64, 4096])("streamed, %i character(s) at a time: the finish reports the same line", (size) => {
    const surface = surfaceOf(prepared);
    feed(surface, RENDER, size);
    const end = surface.finishSource({ revision: 1, length: RENDER.length });
    expect(end.status).toBe("final-invalid");
    expect(end.diagnostics).toMatchObject([{ code: "RUNTIME_ERROR", phase: "render", line: 15 }]);
    surface.dispose();
  });

  it("a statement at the top level that throws: phase load, its line (blank lines before it counted)", () => {
    const source = `export default function A() {\n  return <Text>x</Text>;\n}\n\n\n\nconst rows = undefinedThing.rows;\n`;
    const surface = surfaceOf(prepared);
    const result = surface.setSource({ revision: 1, finished: true, source });
    expect(result.diagnostics).toMatchObject([{ code: "RUNTIME_ERROR", phase: "load", line: 7 }]);
    surface.dispose();
  });

  it("an event handler that throws in a ready surface: phase event, its line; the surface stays ready", () => {
    const surface = surfaceOf(prepared);
    expect(surface.setSource({ revision: 1, finished: true, source: HANDLER })).toMatchObject({ status: "ready", diagnostics: [] });
    const result = click(surface, "go");
    expect(result.diagnostics).toMatchObject([{ code: "RUNTIME_ERROR", phase: "event", line: lineOf(HANDLER, "notDefined.call()") }]);
    expect(result.diagnostics[0]!.line).toBe(9);
    expect(result.status).toBe("ready");
    expect(allText(surface.current()!.tree)).toContain("n ");
    surface.dispose();
  });

  it("a preview has no line (its code is the completion's, statement by statement); the message is as before", () => {
    const surface = surfaceOf(prepared);
    const result = surface.appendSource({ revision: 1, offset: 0, text: RENDER });
    expect(result.status).toBe("preview");
    expect(result.diagnostics).toMatchObject([{ code: "RUNTIME_ERROR", phase: "render" }]);
    expect(result.diagnostics[0]!.line).toBeUndefined();
    surface.dispose();
  });

  it("errors that are not thrown inside the program have no line", () => {
    const surface = surfaceOf(prepared);
    const result = surface.setSource({ revision: 1, finished: true, source: `const a = 1;\nconst b = 2;\n` });
    expect(result.diagnostics).toMatchObject([{ code: "NO_ROOT_COMPONENT" }]);
    expect(result.diagnostics[0]!.line).toBeUndefined();
    surface.dispose();
  });

  it("the place is the guest's word: a stack the program wrote gives a line the source has, or none", () => {
    const forged = (stack: string) => `export default function A() {\n  throw { name: "X", message: "m", stack: ${JSON.stringify(stack)} };\n}\n`;
    for (const [stack, line] of [["    at f (<input>:999999:1)\n", undefined], ["    at f (<input>:4:1)\n", 1], ["<input>:2:1", undefined], ["nothing", undefined]] as const) {
      const surface = surfaceOf(prepared);
      const result = surface.setSource({ revision: 1, finished: true, source: forged(stack) });
      expect(result.diagnostics).toMatchObject([{ code: "RUNTIME_ERROR", message: "X: m" }]);
      expect(result.diagnostics[0]!.line).toBe(line);
      surface.dispose();
    }
  });

  it("a compiler without sourcePositionOf: the diagnostic as before, no line", async () => {
    const plain = await prepare({ compiler: { StreamCompiler, compileStrict } });
    const surface = surfaceOf(plain);
    const result = surface.setSource({ revision: 1, finished: true, source: RENDER });
    expect(result.diagnostics).toEqual([{ code: "RUNTIME_ERROR", phase: "render", message: "TypeError: cannot read property 'days' of undefined" }]);
    surface.dispose();
  });
});
