// Source revisions are the host's (the header of src/SproutSurface.tsx and of
// src/sourceStream.ts): a number given with a source goes into the session unchanged and
// comes out on frames, effects and results; the surface never counts for the host. With
// the real session.
import { beforeAll, describe, expect, it } from "vitest";
import type { Diagnostic } from "@genui/protocol";
import { prepare } from "@genui/session";
import type { FrameResult, Prepared } from "@genui/session";
import { SproutSurface, createEphemeralState, createSourceStream, useSproutSurface } from "../src/index";
import type { EmitActionEffect, InitStateEffect, ProposeStateEffect, RendererMap, SourceStream, SourceStreamEvent, SproutCallKind, SproutHostAdapters, SproutResultInfo } from "../src/index";
import type { Catalog } from "@genui/protocol";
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

// Navigation has ONE gate. In a preview nothing reaches the host's openLink by any way
// (an <a> of the tree, a catalog component's anchor, a component's own call, the guest's
// raft.openLink), and the document holds no href for the browser to follow by itself.
describe("links: one gate to the host, shut in a preview", () => {
  const LINKS = `export default function A() {
  const [n, setN] = useState(0);
  return (
    <div>
      <a id="plain" href="https://example.com/plain" target="_blank">plain <b>bold</b></a>
      <a id="counted" href={"https://example.com/counted/" + n} onClick={() => setN(n + 1)}>counted {n}</a>
      <Link href="https://example.com/component">component</Link>
      <Opener />
      <button id="guest" onClick={() => raft.openLink("https://example.com/from-guest")}>guest</button>
    </div>
  );
}
`;
  const catalog: Catalog = { ...TEST_CATALOG, components: { ...TEST_CATALOG.components, Opener: { props: {} } } };
  // A catalog component that asks the surface itself (what a registered Link may do).
  function Opener() {
    const surface = useSproutSurface();
    return <button type="button" id="direct" onClick={() => surface?.openLink("https://example.com/direct")}>direct</button>;
  }
  const components: RendererMap = { ...TEST_COMPONENTS, Opener };
  const HELD = "data-sprout-held-href";
  const ui = (opened: [string, string][], w: ReturnType<typeof watcher>, revision?: number | "local") => (
    <SproutSurface engine={prepared} surfaceId="s" catalog={catalog} components={components} profile="web-open/1" source={LINKS} {...(revision === undefined ? {} : { sourceRevision: revision })} host={{ openLink: (url, info) => void opened.push([info.from, url]) }} onResult={w.onResult} onDiagnostics={w.onDiagnostics} />
  );
  const anchor = (container: HTMLElement, label: string) => [...container.querySelectorAll("a")].find((a) => a.textContent!.startsWith(label))!;
  /** Every way a person activates a link: a click (also what Enter on a focused link is), with modifier keys, the middle button. */
  const activations = (): MouseEvent[] => [
    new MouseEvent("click", { bubbles: true, cancelable: true }),
    new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }),
    new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }),
    new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }),
    new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
  ];

  it("a preview: a plain anchor, a registered Link, a component's own openLink and raft.openLink open nothing; no href is in the document", () => {
    const opened: [string, string][] = [];
    const w = watcher();
    const m = mount(ui(opened, w));
    expect(space(m.container)).toBe("preview");
    // What the reader has: the words, without an address to follow and without a target.
    for (const a of m.container.querySelectorAll("a")) {
      expect([a.hasAttribute("href"), a.hasAttribute("target"), a.href]).toEqual([false, false, ""]);
    }
    expect(anchor(m.container, "plain").getAttribute(HELD)).toBe("https://example.com/plain");
    expect(anchor(m.container, "component").getAttribute(HELD)).toBe("https://example.com/component");
    const said = () => w.diagnostics.filter((d) => d.code === "UNSUPPORTED_CAPABILITY" && d.phase === "action");
    for (const label of ["plain", "component"]) {
      for (const event of activations()) {
        const before = said().length;
        // On a child of the anchor too.
        (anchor(m.container, label).querySelector("b") ?? anchor(m.container, label)).dispatchEvent(event);
        expect(event.defaultPrevented, `${label} ${event.type}`).toBe(true);
        expect(said().length).toBe(before + 1);
        expect(said()[before]!.message).toBe("the link was not opened: this surface is a preview without a source revision (nothing is sent or opened from it)");
      }
    }
    press(m.container, "direct");
    expect(said().at(-1)!.message).toContain("is a preview without a source revision");
    press(m.container, "guest");
    // The guest's call is refused by the session, with the same code and phase.
    expect(said().at(-1)).toMatchObject({ code: "UNSUPPORTED_CAPABILITY", phase: "action", message: expect.stringContaining("raft.openLink was not sent") });
    expect(opened).toEqual([]);
    expect(w.results.flatMap((r) => r.result.effects)).toEqual([]);
    m.unmount();
  });

  it("a preview: an anchor React draws again with another href is without one again (after every commit)", () => {
    const opened: [string, string][] = [];
    const w = watcher();
    const m = mount(ui(opened, w));
    const counted = () => anchor(m.container, "counted");
    expect([counted().hasAttribute("href"), counted().getAttribute(HELD)]).toEqual([false, "https://example.com/counted/0"]);
    // The guest's own handler still runs (local state), and its new href does not reach the document.
    counted().click();
    expect(counted().textContent).toBe("counted 1");
    expect([counted().hasAttribute("href"), counted().getAttribute(HELD)]).toEqual([false, "https://example.com/counted/1"]);
    expect(opened).toEqual([]);
    m.unmount();
  });

  it.each([["the host's revision", 7], ["local numbers", "local"]] as const)("with %s the same four ways all end at the host's openLink, through the gate, and the hrefs are in the document", (_name, revision) => {
    const opened: [string, string][] = [];
    const w = watcher();
    const m = mount(ui(opened, w, revision));
    expect(anchor(m.container, "plain").getAttribute("href")).toBe("https://example.com/plain");
    expect(anchor(m.container, "plain").getAttribute("target")).toBe("_blank");
    expect(m.container.querySelectorAll(`[${HELD}]`)).toHaveLength(0);
    for (const event of activations()) {
      anchor(m.container, "plain").dispatchEvent(event);
      // Never the browser's own navigation, also not with a target or a modifier key.
      expect(event.defaultPrevented).toBe(true);
    }
    expect(opened).toEqual(Array.from({ length: 5 }, () => ["link", "https://example.com/plain"]));
    anchor(m.container, "component").click();
    press(m.container, "direct");
    press(m.container, "guest");
    expect(opened.slice(5)).toEqual([["link", "https://example.com/component"], ["link", "https://example.com/direct"], ["guest", "https://example.com/from-guest"]]);
    expect(w.diagnostics.filter((d) => d.phase === "action")).toEqual([]);
    m.unmount();
  });

  it("a preview that gets its revision: the addresses and the target are back in the document and the links open", () => {
    const opened: [string, string][] = [];
    const w = watcher();
    const m = mount(ui(opened, w));
    expect(anchor(m.container, "plain").hasAttribute("href")).toBe(false);
    m.render(ui(opened, w, 5));
    expect(space(m.container)).toBe("authority");
    for (const [label, url] of [["plain", "https://example.com/plain"], ["counted", "https://example.com/counted/0"], ["component", "https://example.com/component"]] as const) {
      expect(anchor(m.container, label).getAttribute("href"), label).toBe(url);
    }
    expect(anchor(m.container, "plain").getAttribute("target")).toBe("_blank");
    expect(m.container.querySelectorAll(`[${HELD}], [data-sprout-held-target], [data-sprout-held-href-attribute]`)).toHaveLength(0);
    anchor(m.container, "plain").click();
    expect(opened).toEqual([["link", "https://example.com/plain"]]);
    // And back to a preview (the source is edited again, not published yet): shut again.
    m.render(ui(opened, w));
    expect(anchor(m.container, "plain").hasAttribute("href")).toBe(false);
    anchor(m.container, "plain").click();
    expect(opened).toHaveLength(1);
    m.unmount();
  });
});

// A listener may call the handle from inside a notification. A run's steps stay on that
// run: a publication that is overtaken stops, and never writes into the run that replaced it.
describe("the handle under re-entrant listeners", () => {
  const finishedPreview = () => {
    const stream = createSourceStream();
    const run = stream.start();
    run.appendSource(ONE);
    run.finishSource({ length: ONE.length });
    return stream;
  };
  const snapshot = (stream: SourceStream) => ({ sourceRevision: stream.sourceRevision, text: stream.text, state: stream.state, finishCheck: stream.finishCheck });

  it("start(8) from inside the reset notification of publish(7): publish says false; run 8 is empty and open", () => {
    const stream = finishedPreview();
    let eight: ReturnType<SourceStream["start"]> | null = null;
    stream.subscribe((event) => {
      if (event.type === "reset" && event.sourceRevision === 7) eight = stream.start({ sourceRevision: 8 });
    });
    expect(stream.publish(7)).toBe(false);
    expect(snapshot(stream)).toEqual({ sourceRevision: 8, text: "", state: "open", finishCheck: undefined });
    expect([eight!.sourceRevision, eight!.live]).toEqual([8, true]);
    // Run 8 is its writer's: it takes its own text and its own end.
    expect(eight!.appendSource(TWO)).toBe(true);
    expect(eight!.finishSource()).toBe(true);
    expect(snapshot(stream)).toMatchObject({ sourceRevision: 8, text: TWO, state: "finished" });
  });

  it("start(8) from inside the append notification of publish(7): the old text is not finished into run 8", () => {
    const stream = finishedPreview();
    let eight: ReturnType<SourceStream["start"]> | null = null;
    stream.subscribe((event) => {
      if (event.type === "append" && stream.sourceRevision === 7) eight = stream.start({ sourceRevision: 8 });
    });
    expect(stream.publish(7)).toBe(false);
    expect(snapshot(stream)).toEqual({ sourceRevision: 8, text: "", state: "open", finishCheck: undefined });
    expect(eight!.live).toBe(true);
  });

  it("reset() and cancel() from inside the reset notification of publish(7): nothing more of the publication happens", () => {
    const reset = finishedPreview();
    reset.subscribe((event) => {
      if (event.type === "reset" && event.sourceRevision === 7) reset.reset();
    });
    expect(reset.publish(7)).toBe(false);
    expect(snapshot(reset)).toEqual({ sourceRevision: undefined, text: "", state: "open", finishCheck: undefined });

    const cancelled = finishedPreview();
    cancelled.subscribe((event) => {
      if (event.type === "reset" && event.sourceRevision === 7) cancelled.cancel("no");
    });
    expect(cancelled.publish(7)).toBe(false);
    // Run 7 was stopped before its text: it is a cancelled run without text, not a finished one.
    expect(snapshot(cancelled)).toEqual({ sourceRevision: 7, text: "", state: "cancelled", finishCheck: undefined });
    expect(cancelled.message).toBe("no");
  });

  it("a listener that does not re-enter: publish is the whole publication, as before", () => {
    const stream = finishedPreview();
    const events: string[] = [];
    stream.subscribe((event) => events.push(event.type));
    expect(stream.publish(7)).toBe(true);
    expect(events).toEqual(["reset", "append", "finish"]);
    expect(snapshot(stream)).toEqual({ sourceRevision: 7, text: ONE, state: "finished", finishCheck: { length: ONE.length } });
  });

  it("start(8) from inside the reset notification of start(7): the writer returned for 7 is 7's (not live), never run 8's", () => {
    const stream = createSourceStream();
    let eight: ReturnType<SourceStream["start"]> | null = null;
    stream.subscribe((event) => {
      if (event.type === "reset" && event.sourceRevision === 7) eight = stream.start({ sourceRevision: 8 });
    });
    const seven = stream.start({ sourceRevision: 7 });
    expect([seven.sourceRevision, seven.live, seven.revision < eight!.revision]).toEqual([7, false, true]);
    expect([seven.appendSource(ONE), seven.finishSource(), seven.cancel(), seven.fail("x")]).toEqual([false, false, false, false]);
    expect(snapshot(stream)).toEqual({ sourceRevision: 8, text: "", state: "open", finishCheck: undefined });
    expect(eight!.live).toBe(true);
  });

  it("an event of a run is not told to the listeners that were already told of the next run", () => {
    const stream = createSourceStream();
    const second: string[] = [];
    // The first listener starts run 8 when run 7's text arrives; the second only records.
    stream.subscribe((event) => {
      if (event.type === "append" && stream.sourceRevision === 7) stream.start({ sourceRevision: 8 });
    });
    stream.subscribe((event) => second.push(event.type === "reset" ? `reset:${String(event.sourceRevision)}` : event.type === "append" ? `append:${event.text}` : event.type));
    const seven = stream.start({ sourceRevision: 7 });
    seven.appendSource("of seven");
    // Not [..., "reset:8", "append:of seven"]: that would be seven's text read as eight's.
    expect(second).toEqual(["reset:7", "reset:8"]);
    // The same for a reset that is overtaken inside its own notification.
    const third = createSourceStream();
    const told: string[] = [];
    third.subscribe((event) => {
      if (event.type === "reset" && event.sourceRevision === 7) third.start({ sourceRevision: 8 });
    });
    third.subscribe((event) => told.push(event.type === "reset" ? `reset:${String(event.sourceRevision)}` : event.type));
    third.start({ sourceRevision: 7 });
    expect(told).toEqual(["reset:8"]);
  });
});

describe("a surface whose host starts the next run from a callback", () => {
  it("onResult of revision 7's finish starts run 8: the surface ends on 8 with 8's text; nothing of 7 is applied to 8", () => {
    const w = watcher();
    const stream = createSourceStream();
    let eight: ReturnType<SourceStream["start"]> | null = null;
    const onResult = (result: FrameResult, kind: SproutCallKind, info: SproutResultInfo) => {
      w.onResult(result, kind, info);
      if (kind === "finish" && info.sourceRevision === 7 && eight === null) eight = stream.start({ sourceRevision: 8 });
    };
    const m = mount(<SproutSurface {...base} engine={prepared} stream={stream} onResult={onResult} onDiagnostics={w.onDiagnostics} />);
    const seven = stream.start({ sourceRevision: 7 });
    seven.appendSource(ONE);
    seven.finishSource();
    expect(stream.sourceRevision).toBe(8);
    expect(text(m.container)).toBe("one n 0k 0saygo");
    eight!.appendSource(TWO);
    eight!.finishSource();
    expect(text(m.container)).toBe("two n 0k 0saygo");
    expect(w.frameRevisions()).toEqual([7, 8]);
    expect(w.sourceCodes()).toEqual([]);
    m.unmount();
  });

  it("a publication overtaken from the surface's own callback: publish(7) is false, the surface follows run 8", () => {
    const w = watcher();
    const stream = createSourceStream();
    const preview = stream.start();
    preview.appendSource(ONE);
    preview.finishSource();
    let eight: ReturnType<SourceStream["start"]> | null = null;
    const onResult = (result: FrameResult, kind: SproutCallKind, info: SproutResultInfo) => {
      w.onResult(result, kind, info);
      // The first result of the formal instance (revision 7's text arriving): the host has a newer one already.
      if (info.revisionSpace === "authority" && eight === null) eight = stream.start({ sourceRevision: 8 });
    };
    const m = mount(<SproutSurface {...base} engine={prepared} stream={stream} onResult={onResult} onDiagnostics={w.onDiagnostics} />);
    expect(stream.publish(7)).toBe(false);
    expect([stream.sourceRevision, stream.text, stream.state]).toEqual([8, "", "open"]);
    eight!.appendSource(TWO);
    eight!.finishSource();
    expect(text(m.container)).toBe("two n 0k 0saygo");
    expect(w.results[w.results.length - 1]!.info).toEqual({ revisionSpace: "authority", sourceRevision: 8 });
    expect(w.sourceCodes()).toEqual([]);
    m.unmount();
  });

  it("a cancelled run of which nothing had arrived, and a callback that starts the next run while it is made known: the next run is not the one that is ended", () => {
    const w = watcher();
    const stream = createSourceStream({ sourceRevision: 7 });
    let eight: ReturnType<SourceStream["start"]> | null = null;
    const onResult = (result: FrameResult, kind: SproutCallKind, info: SproutResultInfo) => {
      w.onResult(result, kind, info);
      if (kind === "source" && eight === null) eight = stream.start({ sourceRevision: 8 });
    };
    const m = mount(<SproutSurface {...base} engine={prepared} stream={stream} onResult={onResult} onDiagnostics={w.onDiagnostics} />);
    // Revision 7 is stopped before any text: the surface makes it known ("source") and then ends it ("abandon").
    stream.cancel("stopped");
    expect(stream.sourceRevision).toBe(8);
    expect(w.results.filter((r) => r.kind === "abandon")).toEqual([]);
    eight!.appendSource(TWO);
    eight!.finishSource();
    expect(frame(m.container).getAttribute("data-sprout-status")).toBe("ready");
    expect(text(m.container)).toBe("two n 0k 0saygo");
    expect(w.results[w.results.length - 1]!.info).toEqual({ revisionSpace: "authority", sourceRevision: 8 });
    m.unmount();
  });
});
