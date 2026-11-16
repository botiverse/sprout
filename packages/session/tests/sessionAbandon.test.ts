// Ruling 15(2), the session's part: a source whose stream was cancelled or failed has a
// terminal state of its own. It is read-only, it is never "preview" for ever, it is never
// reported as the finished interface, and nothing that arrives late can finish it.
import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "../src/index";
import type { Prepared } from "../src/index";
import { allText, button, click, codes, eventOf, fakeHost, feed, surfaceOf } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

const SOURCE = `export default function A() {
  const [n, setN] = useState(0);
  useEffect(() => { const id = setInterval(() => setN((v) => v + 1), 100); return () => clearInterval(id); }, []);
  return <Stack><Button onClick={() => setN(n + 10)}>add</Button><Text>n {n}</Text></Stack>;
}
`;
const CUT = SOURCE.indexOf("<Text>");

describe("abandonSource", () => {
  it("cancelled: terminal, read-only, no timer runs; a late segment and a late completion change nothing and never finish it; a new revision starts normally", () => {
    const host = fakeHost();
    const surface = surfaceOf(prepared, { host: { now: host.now } });
    feed(surface, SOURCE.slice(0, CUT), 40);
    expect(surface.status()).toBe("preview");
    expect(allText(surface.current()!.tree)).toBe("add");
    const picture = surface.current()!;

    const end = surface.abandonSource({ revision: 1, state: "cancelled", message: "stopped by the reader" });
    expect(end).toMatchObject({ status: "cancelled", inert: true, inertReason: "source-cancelled", changed: false, effects: [] });
    expect(end.diagnostics).toMatchObject([{ code: "SOURCE_ABANDONED", phase: "source" }]);
    expect(end.diagnostics[0]!.message).toContain("stopped by the reader");
    expect(end.diagnostics[0]!.message).toContain("not the finished interface");
    expect(surface.current()).toBe(picture);

    // Read-only, and nothing ticks.
    expect(codes(surface.dispatch(eventOf(picture, button(picture.tree, "add"))))).toEqual(["STALE_EVENT"]);
    host.advance(500);
    expect(surface.tick()).toMatchObject({ changed: false, status: "cancelled" });

    // The old stream's late events: the rest of the text, the completion, the whole text as finished.
    const late = surface.appendSource({ revision: 1, offset: CUT, text: SOURCE.slice(CUT) });
    expect([codes(late), late.status, late.changed]).toEqual([["SOURCE_ABANDONED"], "cancelled", false]);
    const done = surface.finishSource({ revision: 1, length: SOURCE.length });
    expect([codes(done), done.status, done.inertReason]).toEqual([["SOURCE_ABANDONED"], "cancelled", "source-cancelled"]);
    const whole = surface.setSource({ revision: 1, source: SOURCE, finished: true });
    expect([codes(whole), whole.status]).toEqual([["SOURCE_ABANDONED"], "cancelled"]);
    expect(surface.current()).toBe(picture);
    // Again: nothing, not even a diagnostic.
    expect(surface.abandonSource({ revision: 1, state: "error" })).toMatchObject({ status: "cancelled", diagnostics: [] });

    // A new revision is a new source.
    expect(surface.setSource({ revision: 2, source: SOURCE, finished: true })).toMatchObject({ status: "ready", inert: false });
    expect(codes(click(surface, "add"))).toEqual([]);
    expect(allText(surface.current()!.tree)).toBe("addn 10");
    surface.dispose();
  });

  it("error: the same with its own status and reason; before anything was drawn the status is still terminal", () => {
    const surface = surfaceOf(prepared);
    surface.appendSource({ revision: 1, offset: 0, text: "export default func" });
    // Still arriving, nothing to draw yet.
    expect([surface.status(), surface.current()]).toEqual(["preview", null]);
    const end = surface.abandonSource({ revision: 1, state: "error", message: "the stream ended before it was complete" });
    expect(end).toMatchObject({ status: "error", inert: true, inertReason: "source-error", frame: null });
    expect(end.diagnostics[0]!.message).toBe("the source's stream failed before it was complete: the stream ended before it was complete; what is drawn is an unfinished preview, not the finished interface");
    expect(surface.current()).toBe(null);
    expect(codes(surface.finishSource({ revision: 1 }))).toEqual(["SOURCE_ABANDONED"]);
    expect(surface.status()).toBe("error");
    surface.dispose();
  });

  it("what cannot be abandoned: a finished revision, a revision that is not the current one, an unknown state", () => {
    const surface = surfaceOf(prepared);
    expect(codes(surface.abandonSource({ revision: 1, state: "cancelled" }))).toEqual(["SOURCE_STALE"]);
    surface.setSource({ revision: 1, source: SOURCE, finished: true });
    const finished = surface.abandonSource({ revision: 1, state: "cancelled" });
    expect([codes(finished), finished.status, finished.inert]).toEqual([["SOURCE_STALE"], "ready", false]);
    feed(surface, SOURCE.slice(0, CUT), 40, 2);
    // A late cancel of the OLD stream does not end the new one.
    expect([codes(surface.abandonSource({ revision: 1, state: "cancelled" })), surface.status()]).toEqual([["SOURCE_STALE"], "preview"]);
    expect(codes(surface.abandonSource({ revision: 2, state: "done" as "error" }))).toEqual(["SOURCE_CONFLICT"]);
    expect(surface.status()).toBe("preview");
    // And the new one still finishes.
    surface.appendSource({ revision: 2, offset: CUT, text: SOURCE.slice(CUT) });
    expect(surface.finishSource({ revision: 2 })).toMatchObject({ status: "ready" });
    surface.dispose();
  });
});
