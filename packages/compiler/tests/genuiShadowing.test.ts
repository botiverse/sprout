// The names the compiled code calls are not names a program can take. JSX used to become
// calls of a global `h` (and `Fragment`): a program that binds `h` itself, as in
// `habits.map((h) => <Row key={h.id} />)`, then called its own value ("not a function").
// The emitter writes `__h` and `__F`; these programs bind `h` and `Fragment` in every
// place a program can.
import { describe, expect, it } from "vitest";
import { StreamCompiler, compileStrict, compileTolerant } from "../src/index";

const PARAMETER_H = `const items = [{ id: "a", name: "Run" }, { id: "b", name: "Read" }];
export default function List() {
  return <ul>{items.map((h) => <li key={h.id}>{h.name}</li>)}</ul>;
}
`;
const LOCAL_FRAGMENT = `export default function Page() {
  const Fragment = "a local";
  return <><p>{Fragment}</p><></></>;
}
`;
const BOTH = `const h = 3;
function Fragment({ children }) {
  return <section>{children}</section>;
}
export default function Page() {
  const rows = [1, 2].map((h) => <b key={h}>{h}</b>);
  return <><Fragment>{rows}</Fragment><i>{h}</i></>;
}
`;
const SOURCES: Record<string, string> = { "a parameter h": PARAMETER_H, "a local Fragment": LOCAL_FRAGMENT, "a top-level h and a component Fragment": BOTH };

interface Made {
  tag: unknown;
  props: Record<string, unknown> | null;
  children: unknown[];
}
const F = { fragment: true };
/** Run compiled code with the two globals the guest runtime gives it, and nothing named h or Fragment. */
const rootOf = (code: string): (() => Made) => {
  const exports: { default?: () => Made } = {};
  const make = (tag: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Made => ({ tag, props, children });
  // oxlint-disable-next-line no-new-func -- The test's own three programs, compiled: what the guest would run.
  new Function("exports", "__h", "__F", code)(exports, make, F);
  return exports.default!;
};
/** The compiled code without string literals: what is left is code. */
const bare = (code: string) => code.replace(/"(?:[^"\\]|\\.)*"/g, '""');

describe.each(Object.entries(SOURCES))("%s", (_name, source) => {
  it("strict: JSX is a call of __h (a fragment: of __h with __F), never of h or Fragment", () => {
    const code = bare(compileStrict(source));
    expect(code).toContain("__h(");
    expect(code).not.toMatch(/(?<![\w$])h\(\s*["A-Z_]/);
    expect(code).not.toMatch(/__h\(\s*Fragment\s*,\s*null\s*[,)]\s*__h\(\s*"p"/);
  });

  it("streamed: every chunking ends in the strict program's code", () => {
    const strict = compileStrict(source);
    for (const size of [1, 5, 17, source.length]) {
      const compiler = new StreamCompiler(true);
      let code = "";
      for (let end = size; end < source.length + size; end += size) code = compiler.update(source.slice(0, end)).code;
      expect(code.trim()).toBe(strict.trim());
      expect(compileTolerant(source).trim()).toBe(strict.trim());
    }
  });
});

describe("what the compiled programs do", () => {
  it("a parameter h: the callback's elements are made by __h, h is the item", () => {
    for (const code of [compileStrict(PARAMETER_H), compileTolerant(PARAMETER_H)]) {
      const tree = rootOf(code)();
      expect(tree.tag).toBe("ul");
      expect(tree.children).toEqual([
        [
          { tag: "li", props: { key: "a" }, children: ["Run"] },
          { tag: "li", props: { key: "b" }, children: ["Read"] },
        ],
      ]);
    }
  });

  it("a local Fragment: <> is __F, the local keeps its value", () => {
    const tree = rootOf(compileStrict(LOCAL_FRAGMENT))();
    expect(tree.tag).toBe(F);
    expect(tree.children).toEqual([
      { tag: "p", props: null, children: ["a local"] },
      { tag: F, props: null, children: [] },
    ]);
  });

  it("a top-level h and a component named Fragment: <Fragment> is the program's component, <> is not", () => {
    const tree = rootOf(compileStrict(BOTH))();
    expect(tree.tag).toBe(F);
    const [own, last] = tree.children as Made[];
    expect(typeof own!.tag).toBe("function");
    expect((own!.tag as { name: string }).name).toBe("Fragment");
    expect(own!.children).toEqual([
      [
        { tag: "b", props: { key: 1 }, children: [1] },
        { tag: "b", props: { key: 2 }, children: [2] },
      ],
    ]);
    expect(last).toEqual({ tag: "i", props: null, children: [3] });
  });
});
