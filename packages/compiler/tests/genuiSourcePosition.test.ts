// sourcePositionOf: from a place in compileStrict's code back to the source. The code
// does not keep the source's lines, so an engine's line for the code needs this.
import { describe, expect, it } from "vitest";
import { compileStrict, sourcePositionOf } from "../src/index";

const CORPUS: Record<string, string> = {
  counter: `export default function Counter() {\n  const [n, setN] = useState(0);\n  return <button onClick={() => setN(n + 1)}>{n}</button>;\n}\n`,
  nested: `const ITEMS = ["a", "b"];\nexport default function List() {\n  return <ul>{ITEMS.map((x) => <li key={x}>{x.toUpperCase()}</li>)}</ul>;\n}\n`,
};

const SOURCE = `import { useState } from "react";

const habits = [{ id: 1, name: "Run" }];

function Row({ habit }) {
  return <Text>{habit.name}</Text>;
}

export default function List() {
  return (
    <Stack
      gap="md"
    >
      {habits.map((habit) => (
        <Row
          key={habit.id}
          habit={habit.streak.days}
        />
      ))}
      <Text>
        total {habits.length}
      </Text>
    </Stack>
  );
}
`;
/** Line and column (from 1) of the first `needle` in `text`. */
const find = (text: string, needle: string, from = 0) => {
  const at = text.indexOf(needle, from);
  if (at < 0) throw new Error(`no ${needle}`);
  const before = text.slice(0, at).split("\n");
  return { line: before.length, column: before[before.length - 1]!.length + 1 };
};

describe("sourcePositionOf", () => {
  const code = compileStrict(SOURCE);

  it("the code's lines are not the source's (why this exists)", () => {
    expect(code.split("\n").length).toBeLessThan(SOURCE.split("\n").length);
    expect(find(code, "habit.streak.days").line).not.toBe(find(SOURCE, "habit.streak.days").line);
  });

  it.each(["habits = [", "habit.name", "habits.map", "habit.id", "habit.streak.days", ".days", "habits.length", "return (", "function Row"])("what the program wrote, exactly: %s", (needle) => {
    const inCode = find(code, needle);
    expect(sourcePositionOf(SOURCE, inCode.line, inCode.column)).toEqual(find(SOURCE, needle));
  });

  it("generated text is where its element or its prop is in the source", () => {
    const row = find(code, "__h(Row");
    expect(sourcePositionOf(SOURCE, row.line, row.column)).toEqual(find(SOURCE, "<Row"));
    const stack = find(code, "__h(Stack");
    expect(sourcePositionOf(SOURCE, stack.line, stack.column + 5)).toEqual(find(SOURCE, "<Stack"));
    const prop = find(code, "habit: habit.streak");
    expect(sourcePositionOf(SOURCE, prop.line, prop.column)).toEqual(find(SOURCE, "habit={habit.streak"));
    const text = find(code, "__h(Text, null, \"total");
    expect(sourcePositionOf(SOURCE, text.line, text.column)!.line).toBe(find(SOURCE, "<Text>\n").line);
    const exported = find(code, "exports.default = List");
    expect(sourcePositionOf(SOURCE, exported.line, exported.column)!.line).toBeGreaterThanOrEqual(find(SOURCE, "export default").line);
  });

  it("an import (nothing of it is copied) is at its statement", () => {
    const required = find(code, "require(");
    expect(sourcePositionOf(SOURCE, required.line, required.column)).toEqual({ line: 1, column: 1 });
  });

  it("without a column: the first thing on the line", () => {
    const line = find(code, "habit.streak.days").line;
    expect(sourcePositionOf(SOURCE, line)).toEqual(find(SOURCE, "<Row"));
    expect(sourcePositionOf(SOURCE, find(code, "const habits").line)).toEqual(find(SOURCE, "const habits"));
  });

  it("a column past the end of the line is the end of the line", () => {
    const line = find(code, "const habits").line;
    expect(sourcePositionOf(SOURCE, line, 5000)!.line).toBe(find(SOURCE, "const habits").line);
  });

  it("null for a line the code does not have, numbers that are not places, and a source that does not compile", () => {
    const lines = code.split("\n").length;
    expect(sourcePositionOf(SOURCE, lines)).toBe(null);
    expect(sourcePositionOf(SOURCE, lines + 100, 1)).toBe(null);
    expect(sourcePositionOf(SOURCE, 0)).toBe(null);
    expect(sourcePositionOf(SOURCE, -1, 1)).toBe(null);
    expect(sourcePositionOf(SOURCE, 1.5, 1)).toBe(null);
    expect(sourcePositionOf(SOURCE, 1, 0)).toBe(null);
    expect(sourcePositionOf(SOURCE, Number.NaN)).toBe(null);
    expect(sourcePositionOf("const a = <Stack", 1, 1)).toBe(null);
    expect(sourcePositionOf("", 1, 1)).toBe(null);
  });

  it("the map changes nothing of the code; every place of every example's code is a place of its source, never going backwards", () => {
    for (const [name, source] of Object.entries(CORPUS)) {
      let strict: string;
      try {
        strict = compileStrict(source);
      } catch {
        continue;
      }
      const again = compileStrict(source);
      expect(again, name).toBe(strict);
      const sourceLines = source.split("\n");
      const codeLines = strict.split("\n");
      let previous = { line: 1, column: 1 };
      for (let line = 1; line < codeLines.length; line++) {
        for (let column = 1; column <= codeLines[line - 1]!.length + 1; column += 3) {
          const at = sourcePositionOf(source, line, column);
          expect(at, `${name} ${line}:${column}`).not.toBe(null);
          expect(at!.line).toBeGreaterThanOrEqual(1);
          expect(at!.line).toBeLessThanOrEqual(sourceLines.length);
          expect(at!.line > previous.line || (at!.line === previous.line && at!.column >= previous.column), `${name} ${line}:${column} goes back`).toBe(true);
          previous = at!;
        }
      }
    }
  });
});
