// @vitest-environment jsdom
// The reveal hook itself (demo/src/chat/useReveal.ts), mounted with the page's own React in
// a document: the frames are this file's (a queue it runs by hand), the clock too.
//   - the end of a stream whose last grapheme was held back while the scheduler was idle;
//   - the reader's "reduce motion" setting, switched while an answer is being written.
// (Here because this package has the test runner; React is taken from where the hook takes it.)
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSourceStream } from "../../packages/renderer-react/src/sourceStream";
import { proseOf, splitMessage } from "../../demo/src/chat/prose";
import { SurfaceFeed } from "../../demo/src/chat/surfaceFeed";
import { useReveal } from "../../demo/src/chat/useReveal";
import type { ChatAgentMessage } from "../src/wire";

// The React the hook imports (demo's), so there is one copy of it in this file.
const fromDemo = createRequire(resolve(import.meta.dirname, "../../demo/src/chat/useReveal.ts"));
const React = fromDemo("react") as { createElement(type: unknown, props: Record<string, unknown>): unknown; act(run: () => void): void };
const { createRoot } = fromDemo("react-dom/client") as { createRoot(container: Element): { render(node: unknown): void; unmount(): void } };

let clock = 1000;
let frames = new Map<number, (at: number) => void>();
let requested = 0;
let reduced = false;
const motionListeners = new Set<() => void>();
const unmounts: (() => void)[] = [];

beforeEach(() => {
  clock = 1000;
  frames = new Map();
  requested = 0;
  reduced = false;
  motionListeners.clear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.stubGlobal("requestAnimationFrame", (callback: (at: number) => void) => {
    frames.set(++requested, callback);
    return requested;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => void frames.delete(id));
  // One query object, as a browser gives for the same query: `matches` is read when asked.
  const query = {
    get matches() {
      return reduced;
    },
    addEventListener: (_: string, listener: () => void) => void motionListeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => void motionListeners.delete(listener),
  };
  window.matchMedia = ((asked: string) => {
    expect(asked).toBe("(prefers-reduced-motion: reduce)");
    return query;
  }) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The hook in a component, in a root of a real document. `shown`: what it returned last. */
function mount(prose: string, streaming: boolean) {
  const seen = { shown: -1, renders: 0 };
  const Probe = (props: { prose: string; streaming: boolean }) => {
    seen.shown = useReveal(props.prose, props.streaming, "a_1");
    seen.renders++;
    return null;
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (next: string, open: boolean) => React.act(() => root.render(React.createElement(Probe, { prose: next, streaming: open })));
  render(prose, streaming);
  unmounts.push(() => React.act(() => root.unmount()));
  return { seen, render };
}
/** One animation frame, 16 ms later: every callback that was waiting. false: none was. */
function frame(): boolean {
  if (frames.size === 0) return false;
  clock += 16;
  const due = [...frames.values()];
  frames.clear();
  React.act(() => {
    for (const callback of due) callback(clock);
  });
  return true;
}
/** Frames until the hook asks for no more. */
function settle(): number {
  let ran = 0;
  while (frame()) if (++ran > 2000) throw new Error("the hook never stops asking for frames");
  return ran;
}
/** The reader switches the system's "reduce motion" setting. */
function setReduced(next: boolean) {
  reduced = next;
  React.act(() => {
    for (const listener of [...motionListeners]) listener();
  });
}

describe("useReveal: the end of the stream settles what is visible", () => {
  const tails: [string, string][] = [
    ["half a flag (one regional indicator)", "Hi \u{1f1fa}"],
    ["an emoji and a joiner that waits for its other half", "Hi \u{1f469}‍"],
    ["a high surrogate whose low half has not come", "Hi \ud83d"],
  ];
  for (const [name, text] of tails) {
    it(`open tail already waited to idle, then the same text finishes: ${name}`, () => {
      const { seen, render } = mount("", true);
      render(text, true);
      expect(settle()).toBeGreaterThan(0);
      // Everything but the last grapheme, which the next piece could still extend; and the loop is at rest.
      expect(seen.shown).toBe(3);
      expect(frames.size).toBe(0);
      clock += 5000;
      expect(frame()).toBe(false);
      expect(seen.shown).toBe(3);

      // The turn ends with the same text: nothing arrives, the scheduler has nothing to do, and the grapheme is owed.
      render(text, false);
      settle();
      expect(seen.shown).toBe(text.length);
      expect(frames.size).toBe(0);
    });
  }

  it("the same end with nothing held back asks for no frame at all", () => {
    const { seen, render } = mount("", true);
    render("Hi there", true);
    settle();
    expect(seen.shown).toBe(8);
    const before = requested;
    render("Hi there", false);
    expect(requested).toBe(before);
    expect(seen.shown).toBe(8);
  });
});

describe("useReveal and the reader's reduce-motion setting", () => {
  const A = "The first paragraph of an answer, long enough that a reveal at a readable pace needs many frames to get through all of it. ";
  const SOURCE = "export default function A() {\n  return <Text>hi</Text>;\n}\n";
  const B = "And after the interface some more words, again enough of them that they are not out in a frame or two. ";
  const FENCED = `${A}\n\n\`\`\`genui id=ui-2\n${SOURCE}\`\`\`\n`;
  const agent = (text: string, more: Partial<ChatAgentMessage> = {}): ChatAgentMessage => ({ kind: "agent", id: "a_2", seq: 2, version: 1, at: 1002, turnId: "gen_2", cause: { kind: "generate", userMessageId: "u_1" }, status: "running", text, tools: [], delivery: "stream", provider: "scripted", surface: { scopeId: "channel", surfaceId: "ui-2", surfaceGeneration: 1, stateSchemaVersion: 1 }, sourceRevision: 0, ...more });

  /** A message as MessageRow has it: its prose goes to the hook, its text to the interface's feed. */
  function message() {
    const view = mount("", true);
    let stream: ReturnType<typeof createSourceStream> | null = null;
    const feed = new SurfaceFeed(() => (stream = createSourceStream()));
    let prose = "";
    return {
      seen: view.seen,
      prose: () => prose,
      source: () => stream?.text ?? "",
      state: () => stream?.state ?? null,
      arrive(text: string, done = false) {
        prose = proseOf(splitMessage(text, done));
        feed.sync(done ? agent(text, { status: "done", version: 2, source: SOURCE, sourceRevision: 1 }) : agent(text));
        view.render(prose, !done);
      },
    };
  }

  it("switched on while an answer is written: what has arrived is visible at once and stays so, without a frame; the interface's source went on by itself all along", () => {
    const m = message();
    // Motion allowed: the words come a few per frame, the source as it arrives.
    m.arrive(A);
    frame();
    frame();
    expect(m.seen.shown).toBeGreaterThan(0);
    expect(m.seen.shown).toBeLessThan(A.length / 2);
    const half = FENCED.length - 30;
    m.arrive(FENCED.slice(0, half));
    frame();
    expect(m.seen.shown).toBeLessThan(A.length / 2);
    expect(m.source()).toBe(SOURCE.slice(0, m.source().length));
    expect(m.source().length).toBeGreaterThan(20);
    expect(frames.size).toBe(1);

    // The setting is switched on: all of the prose that is there, in that very update, and the loop stops.
    setReduced(true);
    expect(m.seen.shown).toBe(m.prose().length);
    expect(m.seen.shown).toBeGreaterThanOrEqual(A.length);
    expect(frames.size).toBe(0);
    const asked = requested;

    // More arrives: visible with the render that brings it, never a frame; the source is whole when its fence closed.
    m.arrive(FENCED + B.slice(0, 40));
    expect(m.seen.shown).toBe(m.prose().length);
    expect(m.source()).toBe(SOURCE);
    expect(m.state()).toBe("open");
    // Still never half a grapheme of an open stream: that is not motion.
    m.arrive(`${FENCED}${B.slice(0, 40)}\u{1f1fa}`);
    expect(m.seen.shown).toBe(m.prose().length - 2);
    m.arrive(`${FENCED}${B.slice(0, 40)}\u{1f1fa}\u{1f1f8}`);
    expect(m.seen.shown).toBe(m.prose().length);
    expect(requested).toBe(asked);
    expect(frames.size).toBe(0);

    // Switched off again: nothing is taken back, and only what arrives from now on is typed out.
    setReduced(false);
    const level = m.prose().length;
    expect(m.seen.shown).toBe(level);
    expect(frames.size).toBe(0);
    m.arrive(`${FENCED}${B.slice(0, 40)}\u{1f1fa}\u{1f1f8}${B.slice(40)}`);
    frame();
    expect(m.seen.shown).toBeGreaterThanOrEqual(level);
    expect(m.seen.shown).toBeLessThan(m.prose().length);
    expect(frames.size).toBe(1);

    // And on again in the middle of that, then the end of the turn: whole, no frame, the source finished by the turn's end.
    setReduced(true);
    expect(m.seen.shown).toBe(m.prose().length);
    expect(frames.size).toBe(0);
    const before = requested;
    m.arrive(`${FENCED}${B.slice(0, 40)}\u{1f1fa}\u{1f1f8}${B}Done.\u{1f1fa}`, true);
    expect(m.seen.shown).toBe(m.prose().length);
    expect(requested).toBe(before);
    expect(m.state()).toBe("finished");
  });

  it("on from the start: every piece is visible in the render that brings it, and the hook never asks for a frame", () => {
    reduced = true;
    const m = message();
    const text = FENCED + B;
    for (let cut = 9; cut < text.length; cut += 9) {
      m.arrive(text.slice(0, cut));
      expect(m.seen.shown).toBe(m.prose().length);
    }
    m.arrive(text, true);
    expect(m.seen.shown).toBe(m.prose().length);
    expect(m.source()).toBe(SOURCE);
    expect(requested).toBe(0);
  });
});
