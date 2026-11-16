import { beforeAll, describe, expect, it } from "vitest";
import { ADVERSARIAL_SOURCES } from "../../../test-fixtures/adversarialSources";
import { CORPUS, HOST_NAMES_FOR_TESTS } from "../../../test-fixtures/genuiExamples";
import { compile } from "./helpers/legacyCompile";
import { FinishedStatementError, createBlock, initEngine } from "../src/index";
import type { SandboxBlock } from "../src/index";
import { StreamCompiler, compileStrict } from "@genui/compiler";

const callbacks = { onLog() {}, onReply() {}, onOpenLink() {} };
const SOURCES: Record<string, string> = { ...CORPUS, ...ADVERSARIAL_SOURCES };
const countNodes = (list: unknown[]): number =>
  list.reduce<number>((n, x) => n + (typeof x === "string" ? 0 : 1 + countNodes((x as { c: unknown[] }).c)), 0);

/** The items of a frame as text. The envelope is left out: two blocks that took different
 *  ways to the same program do not count loads and frames alike. */
const rootOf = (json: string | null): string | null => (json === null ? null : JSON.stringify((JSON.parse(json) as { root: unknown[] }).root));

beforeAll(async () => {
  await initEngine();
});

describe("every prefix of every source", () => {
  // The large source takes every third prefix here; the test above takes all of them.
  it.each(Object.entries(SOURCES))("%s: the tree never shrinks, statements run once give the same tree, and the end is the reference's", (name, source) => {
    const step = name === "large" ? 3 : 1;
    const whole = createBlock(HOST_NAMES_FOR_TESTS, callbacks);
    const parts = createBlock(HOST_NAMES_FOR_TESTS, callbacks);
    const compiler = new StreamCompiler();
    let pending: ReturnType<StreamCompiler["update"]>["appended"] = [];
    let started = false;
    let loadWhole = false;
    let last = 0;
    let rendered = 0;
    const problems: string[] = [];
    const render = (block: SandboxBlock, load: () => void): string | null => {
      try {
        load();
        return rootOf(block.render());
      } catch {
        return null;
      }
    };
    for (let cut = 1; cut <= source.length; cut += step) {
      const r = compiler.update(source.slice(0, cut));
      const a = render(whole, () => whole.load(r.code, true));
      pending.push(...r.appended);
      if (![...r.appended, ...r.tail].every((s) => s.declaration)) loadWhole = true;
      const b = render(parts, () => {
        if (!loadWhole) {
          try {
            const appended = pending;
            pending = [];
            const reset = !started;
            started = true;
            parts.loadParts(reset, appended, r.tail, true);
          } catch (e) {
            if (!(e instanceof FinishedStatementError)) throw e;
            loadWhole = true;
          }
        }
        if (loadWhole) parts.load(r.code, true);
      });
      if (a !== b) problems.push(`@${cut} statements run once give another tree`);
      if (a === null) continue;
      const tree = JSON.parse(a) as unknown[];
      if (tree.length === 0) continue;
      const n = countNodes(tree);
      if (n < last) problems.push(`@${cut} shrinks ${last} -> ${n}`);
      last = n;
      rendered++;
    }
    whole.dispose();
    parts.dispose();
    const reference = createBlock(HOST_NAMES_FOR_TESTS, callbacks);
    reference.load(compile(source));
    const expected = rootOf(reference.render())!;
    reference.dispose();
    const final = createBlock(HOST_NAMES_FOR_TESTS, callbacks);
    final.load(compileStrict(source));
    const got = rootOf(final.render())!;
    final.dispose();
    expect(problems.slice(0, 5)).toEqual([]);
    expect(rendered).toBeGreaterThan(0);
    expect(got).toBe(expected);
    expect(countNodes(JSON.parse(got) as unknown[])).toBe(last);
  });
});
