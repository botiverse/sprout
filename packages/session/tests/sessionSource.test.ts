import { beforeAll, describe, expect, it } from "vitest";
import { COUNTER_SOURCE, POLL_SOURCE } from "../../../test-fixtures/genuiExamples";
import type { Prepared } from "../src/index";
import { PROTOTYPE_CATALOG, allText, button, click, codes, eventOf, feed, prepareCounting, shape, surfaceOf } from "./helpers";
import type { Counters } from "./helpers";

let prepared: Prepared;
let counters: Counters;
beforeAll(async () => {
  ({ prepared, counters } = await prepareCounting());
});

const HELLO = `export default function A() {
  return <Stack><Text>one</Text><Text>two</Text></Stack>;
}
`;

describe("appendSource: offsets", () => {
  it("a duplicate segment is a no-op: no frame, no diagnostic, no guest call", () => {
    const surface = surfaceOf(prepared);
    surface.appendSource({ revision: 1, offset: 0, text: HELLO.slice(0, 60) });
    const before = { ...counters };
    const frame = surface.current();
    for (const [offset, text] of [[0, HELLO.slice(0, 60)], [10, HELLO.slice(10, 30)], [60, ""]] as const) {
      const again = surface.appendSource({ revision: 1, offset, text });
      expect(again).toMatchObject({ changed: false, frame: null, diagnostics: [], effects: [], status: "preview" });
    }
    expect(counters).toEqual(before);
    expect(surface.current()).toBe(frame);
    // A segment that overlaps what is there and goes on: only the new part is taken.
    surface.appendSource({ revision: 1, offset: 50, text: HELLO.slice(50) });
    expect(surface.finishSource({ revision: 1, length: HELLO.length }).status).toBe("ready");
    expect(allText(surface.current()!.tree)).toBe("onetwo");
    surface.dispose();
  });

  it("a gap is a diagnostic and no frame; the text is not skipped over", () => {
    const surface = surfaceOf(prepared);
    surface.appendSource({ revision: 1, offset: 0, text: HELLO.slice(0, 40) });
    const before = { ...counters };
    const gap = surface.appendSource({ revision: 1, offset: 45, text: HELLO.slice(45) });
    expect(gap.changed).toBe(false);
    expect(codes(gap)).toEqual(["SOURCE_GAP"]);
    expect(gap.diagnostics[0]!.message).toContain("5 are missing");
    expect(counters).toEqual(before);
    // The missing segment arrives, then the rest again: the source is whole.
    surface.appendSource({ revision: 1, offset: 40, text: HELLO.slice(40, 45) });
    surface.appendSource({ revision: 1, offset: 45, text: HELLO.slice(45) });
    expect(surface.finishSource({ revision: 1, length: HELLO.length }).status).toBe("ready");
    expect(allText(surface.current()!.tree)).toBe("onetwo");
    // A new revision that does not start at 0 is a gap too.
    expect(codes(surface.appendSource({ revision: 2, offset: 3, text: "x" }))).toEqual(["SOURCE_GAP"]);
    surface.dispose();
  });

  it("text that differs from what was received needs a new revision", () => {
    const surface = surfaceOf(prepared);
    surface.appendSource({ revision: 1, offset: 0, text: HELLO });
    const tree = surface.current()!.tree;
    const edit = surface.appendSource({ revision: 1, offset: 10, text: "CHANGED" });
    expect(codes(edit)).toEqual(["SOURCE_CONFLICT"]);
    expect(edit.changed).toBe(false);
    expect(codes(surface.setSource({ revision: 1, source: HELLO.replace("one", "uno") }))).toEqual(["SOURCE_CONFLICT"]);
    expect(surface.current()!.tree).toBe(tree);
    // The same revision with a longer text that continues it is a snapshot: taken.
    const more = surface.setSource({ revision: 1, source: `${HELLO}// more\n` });
    expect(more.diagnostics).toEqual([]);
    // The edit as revision 2 is drawn, and its frames carry the new revision.
    const next = surface.setSource({ revision: 2, source: HELLO.replace("one", "uno") });
    expect(next.changed).toBe(true);
    expect(next.frame!.envelope.sourceRevision).toBe(2);
    expect(allText(next.frame!.tree)).toBe("unotwo");
    // Revision 1 is over.
    expect(codes(surface.appendSource({ revision: 1, offset: HELLO.length, text: "x" }))).toEqual(["SOURCE_STALE"]);
    expect(codes(surface.finishSource({ revision: 1 }))).toEqual(["SOURCE_STALE"]);
    surface.dispose();
  });

  it("more text for a finished revision is refused; the same text again is a duplicate", () => {
    const surface = surfaceOf(prepared);
    surface.setSource({ revision: 1, source: HELLO, finished: true });
    expect(codes(surface.appendSource({ revision: 1, offset: HELLO.length, text: "more" }))).toEqual(["SOURCE_CONFLICT"]);
    expect(codes(surface.setSource({ revision: 1, source: HELLO.replace("one", "uno"), finished: true }))).toEqual(["SOURCE_CONFLICT"]);
    expect(allText(surface.current()!.tree)).toBe("onetwo");
    expect(surface.appendSource({ revision: 1, offset: 0, text: HELLO }).diagnostics).toEqual([]);
    expect(surface.setSource({ revision: 1, source: HELLO }).diagnostics).toEqual([]);
    expect(surface.finishSource({ revision: 1 })).toMatchObject({ changed: false, status: "ready", diagnostics: [] });
    surface.dispose();
  });

  it("a repeated finish of the same revision is idempotent after the person used the surface (DECISIONS-step5 item 6)", () => {
    for (const how of ["stream", "whole"] as const) {
      const surface = surfaceOf(prepared, { host: { now: () => 0, digest: (text) => `len:${text.length}` } });
      if (how === "stream") {
        feed(surface, COUNTER_SOURCE, 64);
        surface.finishSource({ revision: 1, length: COUNTER_SOURCE.length });
      } else surface.setSource({ revision: 1, source: COUNTER_SOURCE, finished: true });
      click(surface, "Clicked 0 times");
      click(surface, "Clicked 1 times");
      const before = surface.current()!;
      expect(allText(before.tree)).toBe("Clicked 2 times");
      const calls = { ...counters };

      // The same completion again, in every form a transport may repeat it.
      for (const again of [
        () => surface.finishSource({ revision: 1 }),
        () => surface.finishSource({ revision: 1, length: COUNTER_SOURCE.length, digest: `len:${COUNTER_SOURCE.length}` }),
        () => surface.setSource({ revision: 1, source: COUNTER_SOURCE, finished: true }),
        () => surface.appendSource({ revision: 1, offset: 0, text: COUNTER_SOURCE }),
      ]) {
        expect(again(), how).toMatchObject({ changed: false, status: "ready", inert: false, diagnostics: [], effects: [] });
      }
      // Nothing ran: the same instance, the same frame, the count the person reached.
      expect(counters, how).toEqual(calls);
      expect(surface.current()).toBe(before);
      expect(allText(surface.current()!.tree)).toBe("Clicked 2 times");
      expect(click(surface, "Clicked 2 times").changed).toBe(true);
      expect(allText(surface.current()!.tree)).toBe("Clicked 3 times");

      // A completion that describes another text is a conflict; the surface stays as it is.
      for (const other of [
        () => surface.finishSource({ revision: 1, length: COUNTER_SOURCE.length + 1 }),
        () => surface.finishSource({ revision: 1, digest: "len:1" }),
        () => surface.setSource({ revision: 1, source: `${COUNTER_SOURCE}\n// edited`, finished: true }),
      ]) {
        const result = other();
        expect(codes(result), how).toEqual(["SOURCE_CONFLICT"]);
        expect(result).toMatchObject({ changed: false, status: "ready", inert: false, effects: [] });
      }
      expect(allText(surface.current()!.tree)).toBe("Clicked 3 times");
      surface.dispose();
    }
  });

  it("a source over the limit is refused", () => {
    const surface = surfaceOf(prepared, { limits: { maxSourceChars: 50 } });
    surface.appendSource({ revision: 1, offset: 0, text: HELLO.slice(0, 40) });
    expect(codes(surface.appendSource({ revision: 1, offset: 40, text: HELLO.slice(40) }))).toEqual(["LIMIT_EXCEEDED"]);
    surface.dispose();
  });
});

describe("the frame boundary", () => {
  it("a frame over the byte quota is refused before it is parsed; the committed frame stays", () => {
    const surface = surfaceOf(prepared, { limits: { maxFrameBytes: 600 } });
    const source = `export default function A() {\n  const [n, setN] = useState(1);\n  return <Stack><Button onClick={() => setN(n * 40)}>grow</Button>{Array.from({ length: n }, (_, i) => <Text key={i}>row {i}</Text>)}</Stack>;\n}\n`;
    expect(surface.setSource({ revision: 1, source, finished: true }).status).toBe("ready");
    const small = surface.current()!;
    const big = click(surface, "grow");
    expect(big.changed).toBe(false);
    expect(big.diagnostics).toMatchObject([{ code: "LIMIT_EXCEEDED", phase: "validate", origin: "host" }]);
    expect(surface.current()).toBe(small);
    // The guest's handler table is not the committed tree's any more: its events are refused.
    expect(codes(click(surface, "grow"))).toEqual(["STALE_EVENT"]);
    surface.dispose();
  });

  it("the envelope names the catalog and the profile the surface was created with", () => {
    const surface = surfaceOf(prepared, { catalog: { ...PROTOTYPE_CATALOG, id: "proto", version: "64956a" }, profile: "web-open/1", surfaceGeneration: 2 });
    const frame = surface.setSource({ revision: 1, source: `export default function A() {\n  return <section className="x"><Text>t</Text></section>;\n}\n`, finished: true }).frame!;
    expect(frame.envelope).toEqual({ protocol: "genui.tree/1", surfaceId: "s1", surfaceGeneration: 2, catalogId: "proto", catalogVersion: "64956a", profile: "web-open/1", sourceRevision: 1, stateRevision: 0, runtimeEpoch: 1, frameRevision: 1 });
    expect(frame.tree[0]).toMatchObject({ g: "h", t: "section", p: { className: "gu-c-x" } });
    surface.dispose();
    // The same source on a portable surface: section is not a portable primitive.
    const portable = surfaceOf(prepared);
    const refused = portable.setSource({ revision: 1, source: `export default function A() {\n  return <section className="x"><Text>t</Text></section>;\n}\n`, finished: true });
    expect(refused.frame!.envelope.profile).toBe("portable/1");
    expect(codes(refused)).toEqual(["UNSUPPORTED_CAPABILITY"]);
    portable.dispose();
  });
});

describe("finishSource", () => {
  // A program with a top-level statement is loaded whole while it streams.
  const WHOLE = `globalThis.loads = (globalThis.loads || 0) + 1;
export default function A() {
  const [n, setN] = useState(0);
  return <Stack><Text>loads {globalThis.loads} n {n}</Text><Button onClick={() => setN(n + 1)}>add</Button></Stack>;
}
`;

  it("reuses the instance only when all it ever ran is the strict program, loaded whole and untouched: nothing runs again", () => {
    const surface = surfaceOf(prepared);
    surface.appendSource({ revision: 1, offset: 0, text: WHOLE });
    const preview = surface.current()!;
    expect(allText(preview.tree)).toBe("loads 1 n 0add");
    const before = { ...counters };
    const end = surface.finishSource({ revision: 1 });
    expect(end).toMatchObject({ changed: false, frame: null, status: "ready", diagnostics: [] });
    expect(counters).toEqual(before);
    expect(surface.current()).toBe(preview);
    expect(surface.current()!.envelope.runtimeEpoch).toBe(1);
    // The handlers of the tree on screen are the ones of the loaded program: still live.
    expect(allText(click(surface, "add").frame!.tree)).toBe("loads 1 n 1add");
    surface.dispose();

    // Step 5 (the stricter reading of ruling 1, "the initial baseline is compatible"): an
    // instance a person's event or a tick has reached is not at its baseline. It is not
    // kept: the strict program starts in a new one and the preview's local state resets.
    const touched = surfaceOf(prepared);
    touched.appendSource({ revision: 1, offset: 0, text: WHOLE });
    expect(allText(click(touched, "add").frame!.tree)).toBe("loads 1 n 1add");
    const switched = touched.finishSource({ revision: 1 });
    expect(switched).toMatchObject({ changed: true, status: "ready", inert: false });
    expect(switched.frame!.envelope.runtimeEpoch).toBe(2);
    expect(allText(switched.frame!.tree)).toBe("loads 1 n 0add");
    touched.dispose();
  });

  it("reloads once when the bytes differ (here: the program was loaded by statements)", () => {
    const surface = surfaceOf(prepared);
    feed(surface, POLL_SOURCE, 64);
    const before = { ...counters };
    const end = surface.finishSource({ revision: 1 });
    expect(end.status).toBe("ready");
    expect(end.changed).toBe(true);
    expect(counters.load - before.load).toBe(1);
    expect(counters.render - before.render).toBe(1);
    // A second finish does nothing.
    const again = { ...counters };
    expect(surface.finishSource({ revision: 1 })).toMatchObject({ changed: false, status: "ready" });
    expect(counters).toEqual(again);
    surface.dispose();
  });

  it("the finished program runs in a new guest instance, also when a person used the preview", () => {
    const untouched = surfaceOf(prepared);
    feed(untouched, COUNTER_SOURCE, 64);
    let created = counters.created;
    let disposed = counters.disposed;
    const epoch = untouched.current()!.envelope.runtimeEpoch;
    const done = untouched.finishSource({ revision: 1 });
    expect(counters.created - created).toBe(1);
    expect(counters.disposed - disposed).toBe(1);
    // The switch has a new runtime epoch, and frames count from 1 again.
    expect(done.frame!.envelope).toMatchObject({ runtimeEpoch: epoch + 1, frameRevision: 1 });
    expect(done.inert).toBe(false);
    untouched.dispose();

    const used = surfaceOf(prepared);
    feed(used, COUNTER_SOURCE, 64);
    const label = allText(used.current()!.tree);
    expect(label).toBe("Clicked 0 times");
    const stale = { ...eventOf(used.current()!, button(used.current()!.tree, label)) };
    expect(click(used, label).changed).toBe(true);
    expect(allText(used.current()!.tree)).toBe("Clicked 1 times");
    created = counters.created;
    disposed = counters.disposed;
    const end = used.finishSource({ revision: 1 });
    expect(end.status).toBe("ready");
    expect(counters.created - created).toBe(1);
    expect(counters.disposed - disposed).toBe(1);
    // Preview-local state is not carried over: the product is what a one-shot source gives.
    expect(allText(used.current()!.tree)).toBe("Clicked 0 times");
    expect(used.current()!.envelope.runtimeEpoch).toBe(epoch + 1);
    // An event of the preview's tree is of the old epoch.
    expect(codes(used.dispatch(stale))).toEqual(["STALE_EVENT"]);
    expect(allText(click(used, "Clicked 0 times").frame!.tree)).toBe("Clicked 1 times");
    used.dispose();
  });

  it("a program loaded whole is not kept when the instance ran another text before it", () => {
    const surface = surfaceOf(prepared);
    // Top-level statement: loaded whole on every update, so two different texts ran.
    const cut = WHOLE.indexOf("<Button");
    surface.appendSource({ revision: 1, offset: 0, text: WHOLE.slice(0, cut) });
    surface.appendSource({ revision: 1, offset: cut, text: WHOLE.slice(cut) });
    const created = counters.created;
    const end = surface.finishSource({ revision: 1 });
    expect(end.status).toBe("ready");
    expect(counters.created - created).toBe(1);
    expect(allText(surface.current()!.tree)).toBe("loads 1 n 0add");
    surface.dispose();
  });

  it("the confirmed shared state is in the new instance", () => {
    const source = `export default function A() {\n  const [n, setN] = useSharedState("n", 0);\n  return <Button onClick={() => setN(n + 1)}>n {n}</Button>;\n}\n`;
    const surface = surfaceOf(prepared, { initialState: { revision: 4, state: { n: 7 } } });
    feed(surface, source, 32);
    expect(allText(surface.current()!.tree)).toBe("n 7");
    surface.applyState({ type: "snapshot", revision: 5, state: { n: 9 } });
    const end = surface.finishSource({ revision: 1 });
    expect(end.status).toBe("ready");
    expect(allText(end.frame!.tree)).toBe("n 9");
    expect(end.frame!.envelope.stateRevision).toBe(5);
    surface.dispose();
  });

  it("final-invalid: the complete source does not compile; the last valid tree stays and nothing leaves", () => {
    const surface = surfaceOf(prepared);
    const broken = HELLO.replace("</Stack>;", "</Stack>;\n  return <Oops");
    surface.appendSource({ revision: 1, offset: 0, text: broken });
    const preview = surface.current()!;
    expect(allText(preview.tree)).toBe("onetwo");
    const end = surface.finishSource({ revision: 1 });
    expect(end.status).toBe("final-invalid");
    expect(end.changed).toBe(false);
    expect(codes(end)).toEqual(["COMPILE_ERROR"]);
    expect(end.diagnostics[0]!.phase).toBe("compile");
    expect(end.diagnostics[0]!.line).toBeGreaterThan(1);
    expect(surface.current()).toBe(preview);
    expect(surface.status()).toBe("final-invalid");
    expect(end.inert).toBe(true);
    expect(surface.inert()).toBe(true);
    // The revision is over; a corrected source is a new revision.
    expect(codes(surface.appendSource({ revision: 1, offset: broken.length, text: " />" }))).toEqual(["SOURCE_CONFLICT"]);
    const fixed = surface.setSource({ revision: 2, source: HELLO, finished: true });
    expect(fixed.status).toBe("ready");
    expect(fixed.inert).toBe(false);
    surface.dispose();
  });

  it("final-invalid when the length or the digest is not that of the text received", () => {
    const short = surfaceOf(prepared);
    short.appendSource({ revision: 1, offset: 0, text: HELLO });
    const end = short.finishSource({ revision: 1, length: HELLO.length + 4 });
    expect(end.status).toBe("final-invalid");
    expect(codes(end)).toEqual(["SOURCE_DIGEST_MISMATCH"]);
    short.dispose();

    const digest = (source: string) => `len:${source.length}`;
    const checked = surfaceOf(prepared, { host: { now: () => 0, digest } });
    checked.appendSource({ revision: 1, offset: 0, text: HELLO });
    expect(checked.finishSource({ revision: 1, digest: "len:1" }).status).toBe("final-invalid");
    checked.dispose();
    const good = surfaceOf(prepared, { host: { now: () => 0, digest } });
    good.appendSource({ revision: 1, offset: 0, text: HELLO });
    expect(good.finishSource({ revision: 1, digest: digest(HELLO) })).toMatchObject({ status: "ready", diagnostics: [] });
    good.dispose();
    // No digest function: said, not silently passed.
    const unchecked = surfaceOf(prepared);
    unchecked.appendSource({ revision: 1, offset: 0, text: HELLO });
    const result = unchecked.finishSource({ revision: 1, digest: "abc" });
    expect(result.status).toBe("ready");
    expect(codes(result)).toEqual(["SOURCE_DIGEST_UNCHECKED"]);
    unchecked.dispose();
  });

  it("a finished program that cannot render: the switch does not happen, the old picture stays and is inert", () => {
    const surface = surfaceOf(prepared);
    const source = `export default function A() {\n  const [n, setN] = useState(0);\n  return <Stack><Button onClick={() => setN(n + 1)}>ok {n}</Button>{missing.value}</Stack>;\n}\n`;
    const cut = source.indexOf("{missing");
    surface.appendSource({ revision: 1, offset: 0, text: source.slice(0, cut) });
    expect(allText(surface.current()!.tree)).toBe("ok 0");
    expect(allText(click(surface, "ok 0").frame!.tree)).toBe("ok 1");
    const picture = surface.current()!;
    const event = eventOf(picture, button(picture.tree, "ok 1"));
    surface.appendSource({ revision: 1, offset: cut, text: source.slice(cut) });
    expect(surface.current()).toBe(picture);
    const created = counters.created;
    const disposed = counters.disposed;
    const end = surface.finishSource({ revision: 1 });
    expect(end.status).toBe("final-invalid");
    expect(end.inert).toBe(true);
    expect(end.changed).toBe(false);
    expect(codes(end)).toContain("RUNTIME_ERROR");
    // A candidate instance was made and thrown away; the old one is still the surface's.
    expect(counters.created - created).toBe(1);
    expect(counters.disposed - disposed).toBe(1);
    expect(surface.current()).toBe(picture);
    expect(surface.current()!.envelope.runtimeEpoch).toBe(picture.envelope.runtimeEpoch);
    // Nothing of the picture is live: not its events, not its timers, not a receipt.
    const before = { ...counters };
    const refused = surface.dispatch(event);
    expect(codes(refused)).toEqual(["STALE_EVENT"]);
    expect(refused.diagnostics[0]!.message).toContain("inert");
    expect(refused).toMatchObject({ changed: false, inert: true });
    expect(surface.tick()).toMatchObject({ changed: false, inert: true, diagnostics: [] });
    expect(surface.applyState({ type: "snapshot", revision: 3, state: { a: 1 } })).toMatchObject({ changed: false, inert: true });
    expect(counters).toEqual(before);
    expect(surface.current()).toBe(picture);
    // A new revision ends it, in a new instance under the next epoch.
    const fixed = surface.setSource({ revision: 2, source: source.replace("{missing.value}", ""), finished: true });
    expect(fixed).toMatchObject({ status: "ready", inert: false, changed: true });
    expect(fixed.frame!.envelope.runtimeEpoch).toBe(picture.envelope.runtimeEpoch + 1);
    expect(allText(click(surface, "ok 0").frame!.tree)).toBe("ok 1");
    surface.dispose();
  });

  it("a one-shot source that fails is final-invalid and inert, with nothing on screen", () => {
    const surface = surfaceOf(prepared);
    const end = surface.setSource({ revision: 1, source: "export default function A() { return <Text>{missing.value}</Text>; }", finished: true });
    expect(end).toMatchObject({ status: "final-invalid", inert: true, changed: false, frame: null });
    expect(codes(end)).toContain("RUNTIME_ERROR");
    expect(surface.current()).toBeNull();
    surface.dispose();
    expect(surface.inert()).toBe(true);
  });

  it("the streamed and the one-shot source give the same tree for a prefix-fragile program", () => {
    // `seen.current = seen` is what a prefix of the last statement compiles to.
    const source = `export default function A() {\n  const seen = useRef(0);\n  seen.current = seen.current || 1;\n  return <Text>seen {seen.current}</Text>;\n}\n`;
    const whole = surfaceOf(prepared);
    const expected = shape(whole.setSource({ revision: 1, source, finished: true }).frame!.tree);
    whole.dispose();
    const surface = surfaceOf(prepared);
    feed(surface, source, 1);
    expect(surface.finishSource({ revision: 1 }).status).toBe("ready");
    expect(shape(surface.current()!.tree)).toBe(expected);
    surface.dispose();
  });
});
