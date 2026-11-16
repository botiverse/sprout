// Where a program threw. The guest's stack names a place in the function `__load` made
// of the code; minus the wrapper's lines it is a place in the compiled code
// (SandboxError.at). The compiled code does not keep the source's lines (an element over
// several lines is one call on one line), so the compiler's sourcePositionOf is the way
// back to the source: both halves are tested here, together.
import { beforeAll, describe, expect, it } from "vitest";
import { StreamCompiler, compileStrict, sourcePositionOf } from "@genui/compiler";
import { createBlock, initEngine, programPositionOf, SandboxError } from "../src/index";
import type { SandboxBlock } from "../src/index";

const HOSTS = ["Stack", "Button", "Text"];
const mount = (logs: string[] = []): SandboxBlock => createBlock(HOSTS, { onLog: (level, msg) => logs.push(`${level}:${msg}`), onReply: () => {}, onOpenLink: () => {} });
const thrownBy = (body: () => unknown): SandboxError => {
  try {
    body();
  } catch (e) {
    if (e instanceof SandboxError) return e;
    throw e;
  }
  throw new Error("nothing was thrown");
};
/** The 1-based line of the source that holds `needle`. */
const lineOf = (source: string, needle: string): number => {
  const at = source.indexOf(needle);
  if (at < 0) throw new Error(`no ${needle}`);
  return source.slice(0, at).split("\n").length;
};
/** The line of the source the error names, through the compiler's map. */
const sourceLine = (source: string, error: SandboxError): number | undefined => (error.at ? sourcePositionOf(source, error.at.line, error.at.column)?.line : undefined);

beforeAll(async () => {
  await initEngine();
});

describe("SandboxError.at: a program loaded whole", () => {
  it("a render error: the line of the source, after JSX that spans lines", () => {
    const source = `function Title({ label }) {
  return (
    <Stack
      gap="md"
    >
      <Text>{label}</Text>
    </Stack>
  );
}

export default function A() {
  const rows = missing.rows;
  return <Title label={rows.length} />;
}
`;
    const b = mount();
    b.load(compileStrict(source));
    const error = thrownBy(() => b.render());
    expect(error.message).toContain("missing");
    expect(error.interrupted).toBe(false);
    // In the code the element of lines 3 to 7 is shorter and the blank line is gone: the code's line is not the source's.
    expect(error.at).toEqual({ line: 7, column: 16 });
    expect(sourceLine(source, error)).toBe(lineOf(source, "missing.rows"));
    expect(sourceLine(source, error)).toBe(12);
    b.dispose();
  });

  it("the first line and the last line of a program", () => {
    const b = mount();
    const first = `undefinedCall(); export default function A() { return <Text>x</Text>; }`;
    expect(sourceLine(first, thrownBy(() => b.load(compileStrict(first))))).toBe(1);
    const last = `export default function A() {\n  return <Text>x</Text>;\n}\n\n\nnull.x;`;
    expect(sourceLine(last, thrownBy(() => b.load(compileStrict(last))))).toBe(6);
    b.dispose();
  });

  it("the shadowing bug's shape, the innermost program frame: a callback inside a component inside the root", () => {
    const source = `const habits = [{ id: 1, name: "Run" }];
function Row({ habit }) {
  return <Text>{habit.name}</Text>;
}
function List() {
  return (
    <Stack>
      {habits.map((habit) => (
        <Row
          key={habit.id}
          habit={habit.streak.days}
        />
      ))}
    </Stack>
  );
}
export default function A() {
  return <List />;
}
`;
    const b = mount();
    b.load(compileStrict(source));
    const error = thrownBy(() => b.render());
    expect(sourceLine(source, error)).toBe(lineOf(source, "habit.streak.days"));
    expect(sourceLine(source, error)).toBe(11);
    b.dispose();
  });

  it("an error a program throws itself, and one in an event handler", () => {
    const source = `export default function A() {
  const [n, setN] = useState(0);
  if (n > 0) {
    throw new Error("too many");
  }
  return (
    <Button
      onClick={() => {
        setN(n + 1);
        broken();
      }}
    >
      go
    </Button>
  );
}
`;
    const b = mount();
    b.load(compileStrict(source));
    const tree = JSON.parse(b.render()).root;
    const handler = tree[0].e.click.h as number;
    const inHandler = thrownBy(() => b.dispatch(handler, "[]"));
    expect(inHandler.message).toContain("broken");
    expect(sourceLine(source, inHandler)).toBe(lineOf(source, "broken()"));
    const own = thrownBy(() => b.render());
    expect(own.message).toBe("Error: too many");
    expect(sourceLine(source, own)).toBe(lineOf(source, "throw new Error"));
    b.dispose();
  });

  it("a load that fails without a program frame has no line (no root component)", () => {
    const b = mount();
    const error = thrownBy(() => b.load(compileStrict(`const a = 1;\nconst b = 2;\n`)));
    expect(error.message).toContain("No root component");
    expect(error.at).toBeUndefined();
    b.dispose();
  });

  it("a value that is not an error has none; a stack the program wrote is taken as numbers or not at all", () => {
    const b = mount();
    expect(thrownBy(() => b.load(compileStrict(`\nthrow "text";\n`))).at).toBeUndefined();
    expect(thrownBy(() => b.load(compileStrict(`throw { name: "X", message: "m", stack: "    at f (<input>:45:7)\\n" };`))).at).toEqual({ line: 42, column: 7 });
    expect(thrownBy(() => b.load(compileStrict(`throw { name: "X", message: "m", stack: "at <input>:1e9:1\\n<input>:-4\\n<script>alert(1)</script>" };`))).at).toBeUndefined();
    expect(thrownBy(() => b.load(compileStrict(`throw { name: "X", message: "m", stack: 12 };`))).at).toBeUndefined();
    b.dispose();
  });

  it("the time budget: interrupted, no line", () => {
    const b = mount();
    const error = thrownBy(() => b.load(compileStrict(`\n\nwhile (true) {}\n`)));
    expect(error.interrupted).toBe(true);
    expect(error.at).toBeUndefined();
    b.dispose();
  });
});

describe("SandboxError.at: statements loaded one by one", () => {
  it("has no place (a statement is a function of its own), and a whole load afterwards has one again", () => {
    const source = `const one = 1;\n\nexport default function A() {\n  return <Text>{missing.name}</Text>;\n}\n`;
    const b = mount();
    const r = new StreamCompiler(true).update(source);
    b.loadParts(true, r.appended, r.tail);
    const parts = thrownBy(() => b.render());
    expect(parts.message).toContain("missing");
    expect(parts.at).toBeUndefined();
    b.load(compileStrict(source));
    expect(sourceLine(source, thrownBy(() => b.render()))).toBe(4);
    b.dispose();
  });
});

describe("programPositionOf", () => {
  it("reads the first program frame, whatever is around it", () => {
    expect(programPositionOf("    at Row (<input>:9:14)\n    at renderTree (genui-runtime.js:1:1)\n    at List (<input>:20:3)\n")).toEqual({ line: 6, column: 14 });
    expect(programPositionOf("    at h (genui-runtime.js:400:12)\n    at <anonymous> (<input>:4)\n")).toEqual({ line: 1 });
    expect(programPositionOf("    at <input>:7:2\n")).toEqual({ line: 4, column: 2 });
  });
  it("is nothing for no stack, no program frame, or a line inside the wrapper", () => {
    expect(programPositionOf(undefined)).toBeUndefined();
    expect(programPositionOf("")).toBeUndefined();
    expect(programPositionOf("    at renderTree (genui-runtime.js:12:3)\n")).toBeUndefined();
    expect(programPositionOf("    at anonymous (<input>:3:1)\n")).toBeUndefined();
    expect(programPositionOf("    at anonymous (<input>:0:1)\n")).toBeUndefined();
  });
});
