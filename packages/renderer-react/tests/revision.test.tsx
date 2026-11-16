// Source revisions are the host's (the header of src/SproutSurface.tsx and of
// src/sourceStream.ts): a number given with a source goes into the session unchanged and
// comes out on frames, effects and results; the surface never counts for the host. With
// the real session.
import { beforeAll, describe, expect, it } from "vitest";
import type { Diagnostic } from "@genui/protocol";
import { prepare } from "@genui/session";
import type { FrameResult, Prepared } from "@genui/session";
import { SproutSurface, createEphemeralState, createSourceStream } from "../src/index";
import type { EmitActionEffect, InitStateEffect, ProposeStateEffect, SourceStream, SourceStreamEvent, SproutCallKind, SproutHostAdapters, SproutResultInfo } from "../src/index";
import { TEST_CATALOG, TEST_COMPONENTS, frame, mount, recordingEngine, text } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

const program = (word: string) => `export default function A() {
  const [n, setN] = useSharedState("n", 0);
  const [k, setK] = useState(0);
  return <Stack><Text>${word} </Text><Button onClick={() => setN(n + 1)}>n {n}</Button><Button onClick={() => setK(k + 1)}>k {k}</Button><Button onClick={() => raft.reply("hello")}>say</Button><Button onClick={() => raft.openLink("https://example.com/")}>go</Button></Stack>;
}
`;
const ONE = program("one");
const TWO = program("two");

/** A host with a state store, actions and links, recording everything that reaches it. */
function recordingHost() {
  const store = createEphemeralState();
  const state: (ProposeStateEffect | InitStateEffect)[] = [];
  const actions: EmitActionEffect[] = [];
  const links: string[] = [];
  const host: SproutHostAdapters = {
    proposeState(effect, reply) {
      state.push(effect);
      store.proposeState(effect, reply);
    },
    emitAction: (effect) => void actions.push(effect),
    openLink: (url) => void links.push(url),
  };
  return { host, state, actions, links, sent: () => state.length + actions.length + links.length };
}
/** What a surface told its host: every result with its info, every diagnostic. */
function watcher() {
  const results: { result: FrameResult; kind: SproutCallKind; info: SproutResultInfo }[] = [];
  const diagnostics: Diagnostic[] = [];
  return {
    results,
    diagnostics,
    onResult: (result: FrameResult, kind: SproutCallKind, info: SproutResultInfo) => void results.push({ result, kind, info }),
    onDiagnostics: (list: readonly Diagnostic[]) => void diagnostics.push(...list),
    /** The source revisions of the frames that came out, without repeats. */
    frameRevisions: () => [...new Set(results.filter((r) => r.result.frame).map((r) => r.result.frame!.envelope.sourceRevision))],
    epochs: () => [...new Set(results.filter((r) => r.result.frame).map((r) => r.result.frame!.envelope.runtimeEpoch))],
    infos: () => [...new Set(results.map((r) => `${r.info.revisionSpace}:${r.info.sourceRevision}`))],
    codes: () => diagnostics.map((d) => d.code),
    /** What was said about the source (a surface without adapters also says that nothing is saved: not this). */
    sourceCodes: () => diagnostics.filter((d) => d.phase === "source").map((d) => d.code),
  };
}
const press = (container: HTMLElement, start: string) => [...container.querySelectorAll("button")].find((b) => b.textContent!.startsWith(start))!.click();
const space = (container: HTMLElement) => frame(container).getAttribute("data-sprout-revision-space");
const base = { catalog: TEST_CATALOG, components: TEST_COMPONENTS, surfaceId: "s" } as const;

describe("a whole source with the host's revision", () => {
  it("a viewer mounted at revision 7: frames, effects and results are revision 7, never 1", () => {
    const h = recordingHost();
    const w = watcher();
    const m = mount(<SproutSurface {...base} engine={prepared} source={ONE} sourceRevision={7} host={h.host} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />);
    expect(text(m.container)).toBe("one n 0k 0saygo");
    expect(space(m.container)).toBe("authority");
    expect(w.frameRevisions()).toEqual([7]);
    // The create-if-absent proposal of the finished program.
    expect(h.state).toMatchObject([{ type: "initState", sourceRevision: 7 }]);
    press(m.container, "n ");
    press(m.container, "say");
    expect(h.state[1]).toMatchObject({ type: "proposeState", sourceRevision: 7 });
    expect(h.actions).toMatchObject([{ type: "emitAction", sourceRevision: 7 }]);
    expect(text(m.container)).toBe("one n 1k 0saygo");
    // Every result, also one without a frame (the action's dispatch), says 7.
    expect(w.infos()).toEqual(["authority:7"]);
    expect(w.results.some((r) => r.kind === "dispatch" && r.result.frame === null)).toBe(true);
    expect(w.frameRevisions()).toEqual([7]);
    expect(w.diagnostics).toEqual([]);
    m.unmount();
  });

  it("a remount at the same revision and source is revision 7 again (a new surface replays it; nothing counts from 1)", () => {
    const { engine, surfaces } = recordingEngine(prepared);
    for (let i = 0; i < 3; i++) {
      const w = watcher();
      const m = mount(<SproutSurface {...base} engine={engine} source={ONE} sourceRevision={7} onResult={w.onResult} />);
      expect(w.frameRevisions()).toEqual([7]);
      expect(surfaces[i]!.current()!.envelope.sourceRevision).toBe(7);
      m.unmount();
    }
    expect(surfaces).toHaveLength(3);
  });

  it("the same revision and source given again to a mounted surface is a replay: no new program, what the person did stays", () => {
    const h = recordingHost();
    const w = watcher();
    const { engine, surfaces } = recordingEngine(prepared);
    const first = createSourceStream({ text: ONE, finished: true, sourceRevision: 7 });
    const ui = (stream: SourceStream) => <SproutSurface {...base} engine={engine} stream={stream} host={h.host} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />;
    const m = mount(ui(first));
    press(m.container, "k ");
    press(m.container, "k ");
    expect(text(m.container)).toBe("one n 0k 2saygo");
    const epochs = w.epochs();
    const sent = h.sent();
    // A reconnect: another handle, the persisted source and its revision.
    m.render(ui(createSourceStream({ text: ONE, finished: true, sourceRevision: 7 })));
    expect(surfaces).toHaveLength(1);
    expect(text(m.container)).toBe("one n 0k 2saygo");
    expect(w.epochs()).toEqual(epochs);
    expect(h.sent()).toBe(sent);
    expect(w.frameRevisions()).toEqual([7]);
    expect(w.diagnostics).toEqual([]);
    expect(frame(m.container).getAttribute("data-sprout-status")).toBe("ready");
    m.unmount();
  });

  it("the same bytes under a new revision are a new program at that revision", () => {
    const h = recordingHost();
    const w = watcher();
    const { engine, surfaces } = recordingEngine(prepared);
    const ui = (revision: number) => <SproutSurface {...base} engine={engine} source={ONE} sourceRevision={revision} host={h.host} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />;
    const m = mount(ui(7));
    press(m.container, "k ");
    expect(text(m.container)).toBe("one n 0k 1saygo");
    const before = w.epochs();
    m.render(ui(8));
    // The same session surface (the authority's numbers go on), a new program: its local state starts again.
    expect(surfaces).toHaveLength(1);
    expect(text(m.container)).toBe("one n 0k 0saygo");
    expect(w.epochs().length).toBe(before.length + 1);
    expect(w.frameRevisions()).toEqual([7, 8]);
    expect(w.results[w.results.length - 1]!.info).toEqual({ revisionSpace: "authority", sourceRevision: 8 });
    press(m.container, "n ");
    expect(h.state[h.state.length - 1]).toMatchObject({ type: "proposeState", sourceRevision: 8 });
    expect(w.diagnostics).toEqual([]);
    m.unmount();
  });

  it("the same revision with other bytes is refused: SOURCE_CONFLICT, the picture and the program stay", () => {
    const h = recordingHost();
    const w = watcher();
    const ui = (source: string) => <SproutSurface {...base} engine={prepared} source={source} sourceRevision={7} host={h.host} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />;
    const m = mount(ui(ONE));
    press(m.container, "k ");
    const epochs = w.epochs();
    m.render(ui(TWO));
    expect(w.diagnostics).toMatchObject([{ code: "SOURCE_CONFLICT", phase: "source", message: "revision 7 is finished with another text: an edit needs a new revision" }]);
    expect(text(m.container)).toBe("one n 0k 1saygo");
    expect(w.epochs()).toEqual(epochs);
    expect(w.frameRevisions()).toEqual([7]);
    // Said on the block, and the block still works.
    expect(frame(m.container).textContent).toContain("an edit needs a new revision");
    press(m.container, "k ");
    expect(text(m.container)).toBe("one n 0k 2saygo");
    // The other bytes under their own revision are taken.
    m.render(<SproutSurface {...base} engine={prepared} source={TWO} sourceRevision={8} host={h.host} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />);
    expect(text(m.container)).toBe("two n 0k 0saygo");
    m.unmount();
  });

  it("an older revision than the surface holds is refused (SOURCE_STALE); a revision that is not one is refused", () => {
    const w = watcher();
    const ui = (source: string, revision: number) => <SproutSurface {...base} engine={prepared} source={source} sourceRevision={revision} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />;
    const m = mount(ui(ONE, 7));
    m.render(ui(TWO, 6));
    expect(w.sourceCodes()).toEqual(["SOURCE_STALE"]);
    expect(text(m.container)).toBe("one n 0k 0saygo");
    m.render(ui(TWO, 7.5));
    expect(w.sourceCodes()).toEqual(["SOURCE_STALE", "SOURCE_CONFLICT"]);
    expect(text(m.container)).toBe("one n 0k 0saygo");
    m.unmount();
  });
});

describe("a stream: each run is bound to its revision when it starts", () => {
  it("the handle: the binding is the run's, the local run count is another number; reset says the binding; publish needs a finished run", () => {
    const stream = createSourceStream({ sourceRevision: 9 });
    expect([stream.revision, stream.sourceRevision]).toEqual([1, 9]);
    const events: SourceStreamEvent[] = [];
    stream.subscribe((event) => events.push(event));
    const three = stream.start({ sourceRevision: 3 });
    expect([three.revision, three.sourceRevision, stream.revision, stream.sourceRevision]).toEqual([2, 3, 2, 3]);
    expect(stream.publish(4)).toBe(false);
    const preview = stream.start();
    expect([preview.revision, preview.sourceRevision, stream.sourceRevision]).toEqual([3, undefined, undefined]);
    // The old run keeps its binding and can do nothing any more.
    expect([three.sourceRevision, three.live, three.appendSource("x"), three.finishSource(), three.cancel(), three.fail("late")]).toEqual([3, false, false, false, false, false]);
    preview.appendSource(ONE);
    expect(stream.publish(4)).toBe(false);
    preview.finishSource({ length: ONE.length });
    expect(stream.publish(-1)).toBe(false);
    expect(stream.publish(1.5)).toBe(false);
    expect(stream.publish(4)).toBe(true);
    expect([stream.revision, stream.sourceRevision, stream.text, stream.state, stream.finishCheck]).toEqual([4, 4, ONE, "finished", { length: ONE.length }]);
    expect(preview.live).toBe(false);
    stream.reset({ sourceRevision: "local" });
    expect(stream.sourceRevision).toBe("local");
    expect(events.filter((e) => e.type === "reset")).toEqual([{ type: "reset", sourceRevision: 3 }, { type: "reset" }, { type: "reset", sourceRevision: 4 }, { type: "reset", sourceRevision: "local" }]);
  });

  it("a run bound to 3 is 3 to its end: its late text and its completion arrive as 3, whatever the host has moved on to", () => {
    const h = recordingHost();
    const w = watcher();
    const stream = createSourceStream();
    const m = mount(<SproutSurface {...base} engine={prepared} stream={stream} host={h.host} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />);
    const run = stream.start({ sourceRevision: 3 });
    run.appendSource(ONE.slice(0, 200));
    // Elsewhere the host is at 4 by now (another message, another handle): nothing here reads that.
    const elsewhere = createSourceStream();
    elsewhere.start({ sourceRevision: 4 });
    run.appendSource(ONE.slice(200));
    run.finishSource({ length: ONE.length });
    expect(text(m.container)).toBe("one n 0k 0saygo");
    expect(w.frameRevisions()).toEqual([3]);
    expect(h.state).toMatchObject([{ type: "initState", sourceRevision: 3 }]);
    press(m.container, "n ");
    expect(h.state[1]).toMatchObject({ type: "proposeState", sourceRevision: 3 });
    expect(w.infos()).toEqual(["authority:3"]);
    m.unmount();
  });

  it("the handle moves to revision 4: the old run's late callbacks do nothing and cannot relabel; the new run is 4", () => {
    const h = recordingHost();
    const w = watcher();
    const { engine, surfaces } = recordingEngine(prepared);
    const stream = createSourceStream();
    const m = mount(<SproutSurface {...base} engine={engine} stream={stream} host={h.host} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />);
    const three = stream.start({ sourceRevision: 3 });
    three.appendSource(ONE);
    three.finishSource();
    // (The handle was made without a binding: the surface made for that, a preview's, was replaced when run 3 began.)
    const made = surfaces.length;
    const four = stream.start({ sourceRevision: 4 });
    four.appendSource(TWO.slice(0, 150));
    const calls = w.results.length;
    // Late events of run 3 (its transport was slow to notice).
    expect([three.appendSource(" more"), three.finishSource(), three.fail("late"), three.cancel()]).toEqual([false, false, false, false]);
    expect(w.results.length).toBe(calls);
    four.appendSource(TWO.slice(150));
    four.finishSource();
    expect(text(m.container)).toBe("two n 0k 0saygo");
    expect(w.frameRevisions()).toEqual([3, 4]);
    // One session surface: 4 follows 3 in the authority's own numbers.
    expect(surfaces).toHaveLength(made);
    expect(surfaces[made - 1]!.current()!.envelope.sourceRevision).toBe(4);
    press(m.container, "say");
    expect(h.actions).toMatchObject([{ sourceRevision: 4 }]);
    expect(w.sourceCodes()).toEqual([]);
    m.unmount();
  });

  it("a viewer that mounts on a handle already at revision 7 (text and completion there) is at 7; a second viewer too", () => {
    const stream = createSourceStream({ text: ONE, finished: true, sourceRevision: 7 });
    const a = watcher();
    const b = watcher();
    const m = mount(
      <>
        <SproutSurface {...base} engine={prepared} surfaceId="a" stream={stream} onResult={a.onResult} />
        <SproutSurface {...base} engine={prepared} surfaceId="b" stream={stream} onResult={b.onResult} />
      </>,
    );
    expect(a.frameRevisions()).toEqual([7]);
    expect(b.frameRevisions()).toEqual([7]);
    m.unmount();
  });

  it("the same revision again after its stream failed (a reconnect): a new session surface takes it and finishes it at that revision", () => {
    const w = watcher();
    const { engine, surfaces } = recordingEngine(prepared);
    const stream = createSourceStream({ sourceRevision: 7 });
    const m = mount(<SproutSurface {...base} engine={engine} stream={stream} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />);
    stream.appendSource(ONE.slice(0, 220));
    stream.fail("the connection dropped");
    expect(frame(m.container).getAttribute("data-sprout-status")).toBe("error");
    const again = stream.start({ sourceRevision: 7 });
    again.appendSource(ONE);
    again.finishSource({ length: ONE.length });
    expect(frame(m.container).getAttribute("data-sprout-status")).toBe("ready");
    expect(text(m.container)).toBe("one n 0k 0saygo");
    expect(surfaces).toHaveLength(2);
    expect(surfaces[1]!.current()!.envelope.sourceRevision).toBe(7);
    expect(w.frameRevisions()).toEqual([7]);
    m.unmount();
  });
});

describe("a preview without an authoritative revision", () => {
  it("is drawn and can be tried, and sends nothing: no state proposal, no action, no link, though the host has all three adapters", () => {
    const h = recordingHost();
    const w = watcher();
    const stream = createSourceStream();
    const m = mount(<SproutSurface {...base} engine={prepared} stream={stream} host={h.host} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />);
    expect(space(m.container)).toBe("preview");
    // Said once, when the surface was made.
    expect(w.diagnostics).toMatchObject([{ code: "EFFECT_SUPPRESSED", phase: "engine" }]);
    const run = stream.start();
    expect(run.sourceRevision).toBeUndefined();
    run.appendSource(ONE.slice(0, 250));
    run.appendSource(ONE.slice(250));
    run.finishSource();
    expect(text(m.container)).toBe("one n 0k 0saygo");
    press(m.container, "k ");
    press(m.container, "n ");
    press(m.container, "say");
    press(m.container, "go");
    // Local state works; the shared value is not accepted into a state of the block's own.
    expect(text(m.container)).toBe("one n 0k 1saygo");
    expect(h.sent()).toBe(0);
    expect(w.results.flatMap((r) => r.result.effects)).toEqual([]);
    expect(w.infos()).toEqual(["preview:null"]);
    expect(w.codes().filter((c) => c === "UNSUPPORTED_CAPABILITY").length).toBeGreaterThanOrEqual(3);
    m.unmount();
  });

  it("published as revision 5: a NEW session surface runs the program bound to 5; the preview's frames are not relabelled and its local changes are not carried over", () => {
    const h = recordingHost();
    const w = watcher();
    const { engine, surfaces } = recordingEngine(prepared);
    const stream = createSourceStream();
    const m = mount(<SproutSurface {...base} engine={engine} stream={stream} host={h.host} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />);
    const run = stream.start();
    run.appendSource(ONE);
    run.finishSource({ length: ONE.length });
    press(m.container, "k ");
    press(m.container, "k ");
    expect(text(m.container)).toBe("one n 0k 2saygo");
    const previewResults = w.results.length;
    const previewFrame = surfaces[0]!.current()!;
    expect(h.sent()).toBe(0);

    expect(stream.publish(5)).toBe(true);
    // The formal instance: another session surface, the program from its first frame at 5.
    expect(surfaces).toHaveLength(2);
    expect(space(m.container)).toBe("authority");
    expect(frame(m.container).getAttribute("data-sprout-status")).toBe("ready");
    expect(text(m.container)).toBe("one n 0k 0saygo");
    const formal = w.results.slice(previewResults);
    expect(formal.filter((r) => r.result.frame).map((r) => r.result.frame!.envelope.sourceRevision)).toEqual(expect.arrayContaining([5]));
    expect(new Set(formal.filter((r) => r.result.frame).map((r) => r.result.frame!.envelope.sourceRevision))).toEqual(new Set([5]));
    expect(formal[formal.length - 1]!.info).toEqual({ revisionSpace: "authority", sourceRevision: 5 });
    // Nothing of the preview says 5: its results were, and stay, "no revision of the host's".
    expect(w.results.slice(0, previewResults).every((r) => r.info.revisionSpace === "preview" && r.info.sourceRevision === null)).toBe(true);
    expect(previewFrame.envelope.sourceRevision).not.toBe(5);
    expect(surfaces[0]!.status()).toBe("disposed");
    // Now it writes, under 5.
    expect(h.state).toMatchObject([{ type: "initState", sourceRevision: 5 }]);
    press(m.container, "n ");
    press(m.container, "say");
    press(m.container, "go");
    expect(h.state[1]).toMatchObject({ type: "proposeState", sourceRevision: 5 });
    expect(h.actions).toMatchObject([{ sourceRevision: 5 }]);
    expect(h.links).toEqual(["https://example.com/"]);
    expect(text(m.container)).toBe("one n 1k 0saygo");
    m.unmount();
  });

  it("the same with a whole source: no sourceRevision is a preview that sends nothing; given 5 it is the program of revision 5", () => {
    const h = recordingHost();
    const w = watcher();
    const { engine, surfaces } = recordingEngine(prepared);
    const ui = (revision?: number) => <SproutSurface {...base} engine={engine} source={ONE} {...(revision === undefined ? {} : { sourceRevision: revision })} host={h.host} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />;
    const m = mount(ui());
    expect(space(m.container)).toBe("preview");
    press(m.container, "n ");
    press(m.container, "say");
    expect(h.sent()).toBe(0);
    expect(w.infos()).toEqual(["preview:null"]);
    m.render(ui(5));
    expect(surfaces).toHaveLength(2);
    expect(space(m.container)).toBe("authority");
    expect(surfaces[1]!.current()!.envelope.sourceRevision).toBe(5);
    expect(h.state).toMatchObject([{ type: "initState", sourceRevision: 5 }]);
    m.unmount();
  });

  it("a preview that is still streaming when its revision is known: the bound run starts over as that revision", () => {
    const h = recordingHost();
    const w = watcher();
    const stream = createSourceStream();
    const m = mount(<SproutSurface {...base} engine={prepared} stream={stream} host={h.host} onResult={w.onResult} />);
    const preview = stream.start();
    preview.appendSource(ONE.slice(0, 250));
    const bound = stream.start({ sourceRevision: 6 });
    expect(preview.appendSource(ONE.slice(250))).toBe(false);
    bound.appendSource(ONE);
    bound.finishSource();
    expect(text(m.container)).toBe("one n 0k 0saygo");
    expect(w.results[w.results.length - 1]!.info).toEqual({ revisionSpace: "authority", sourceRevision: 6 });
    expect(h.state).toMatchObject([{ type: "initState", sourceRevision: 6 }]);
    m.unmount();
  });
});

describe('sourceRevision="local": a host without a source authority', () => {
  it("the surface numbers the revisions itself and sends effects under those numbers; the results say they are not the host's", () => {
    const h = recordingHost();
    const w = watcher();
    const ui = (source: string) => <SproutSurface {...base} engine={prepared} source={source} sourceRevision="local" host={h.host} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />;
    const m = mount(ui(ONE));
    expect(space(m.container)).toBe("local");
    press(m.container, "n ");
    m.render(ui(TWO));
    press(m.container, "say");
    expect(w.frameRevisions()).toEqual([1, 2]);
    expect(h.state.map((e) => e.sourceRevision)).toEqual([1, 1]);
    expect(h.actions.map((e) => e.sourceRevision)).toEqual([2]);
    expect(w.infos()).toEqual(["local:null"]);
    expect(w.diagnostics).toEqual([]);
    m.unmount();
  });

  it("going from local numbers to the host's makes a new session surface: revision 1 of the host is not the surface's own 1", () => {
    const w = watcher();
    const { engine, surfaces } = recordingEngine(prepared);
    const m = mount(<SproutSurface {...base} engine={engine} source={ONE} sourceRevision="local" onResult={w.onResult} onDiagnostics={w.onDiagnostics} />);
    m.render(<SproutSurface {...base} engine={engine} source={TWO} sourceRevision={1} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />);
    expect(surfaces).toHaveLength(2);
    expect(text(m.container)).toBe("two n 0k 0saygo");
    expect(w.results[w.results.length - 1]!.info).toEqual({ revisionSpace: "authority", sourceRevision: 1 });
    expect(w.sourceCodes()).toEqual([]);
    m.unmount();
  });
});
