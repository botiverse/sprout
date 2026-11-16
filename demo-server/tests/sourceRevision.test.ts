// @vitest-environment jsdom
// The host's source revision, from the message to the server and back, with nothing stubbed
// in between: the feed binds a stream run (demo/src/chat/surfaceFeed.ts), the real
// ChatBlock gives the real SproutSurface the message's revision, the real session and
// QuickJS guest run the program at it, a real click in the drawn interface makes the write,
// the page's bridge sends it, and a real server (the source authority) takes it.
// The engine and renderer are the built packages the page imports (packages/*/dist).
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatBlock } from "../../demo/src/chat/ChatBlock";
import type { ChatBlockProps } from "../../demo/src/chat/ChatBlock";
import { FeedRegistry, SurfaceFeed } from "../../demo/src/chat/surfaceFeed";
import type { FeedInput } from "../../demo/src/chat/surfaceFeed";
import { ServerConnection } from "../../demo/src/serverClient";
import { createSourceStream } from "../../packages/renderer-react/src/sourceStream";
import type { SourceRun, SourceStream } from "../../packages/renderer-react/src/sourceStream";
import { TODO_SOURCE, TODO_SOURCE_REVISED } from "../src/cannedSources";
import { ScriptedProvider } from "../src/provider";
import type { ModelProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import type { ChatAgentMessage } from "../src/wire";
import { cleanDirs, tempDir } from "./helpers";

const SCOPE = "channel-generative-ui";
const fromDemo = createRequire(resolve(import.meta.dirname, "../../demo/src/chat/ChatBlock.tsx"));
const React = fromDemo("react") as { createElement(type: unknown, props: unknown, ...children: unknown[]): unknown };
const { createRoot } = fromDemo("react-dom/client") as { createRoot(container: Element): { render(node: unknown): void; unmount(): void } };

// ---- the feed: which revision each input carries --------------------------------------------

describe("the feed binds the host's revision to what it gives the surface", () => {
  const SOURCE = "export default function A() {\n  return <Text>hi</Text>;\n}\n";
  const TEXT = `Here.\n\n\`\`\`genui id=ui-2\n${SOURCE}\`\`\`\nDone.\n`;
  const agent = (more: Partial<ChatAgentMessage> = {}): ChatAgentMessage => ({ kind: "agent", id: "a_2", seq: 2, version: 1, at: 1002, turnId: "gen_2", cause: { kind: "generate", userMessageId: "u_1" }, status: "running", text: "", tools: [], delivery: "stream", provider: "scripted", surface: { scopeId: SCOPE, surfaceId: "ui-2", surfaceGeneration: 1, stateSchemaVersion: 1 }, sourceRevision: 0, ...more });
  const done = (sourceRevision = 1, source = SOURCE) => agent({ text: TEXT, status: "done", version: 1 + sourceRevision, source, sourceRevision });
  /** A feed whose stream handle and runs can be looked at. */
  const watched = () => {
    const made: { stream: SourceStream; runs: SourceRun[]; events: string[] }[] = [];
    const feed = new SurfaceFeed(() => {
      const stream = createSourceStream();
      const entry = { stream, runs: [] as SourceRun[], events: [] as string[] };
      const start = stream.start.bind(stream);
      stream.start = (binding) => {
        const run = start(binding);
        entry.runs.push(run);
        return run;
      };
      stream.subscribe((event) => void entry.events.push(event.type === "reset" ? `reset ${String(event.sourceRevision ?? "preview")}` : event.type));
      made.push(entry);
      return stream;
    });
    return { feed, made };
  };

  it("an answer being written is a run WITHOUT a revision (a preview); when the turn ends the finished text is published as the message's revision 1, on the same handle", () => {
    const { feed, made } = watched();
    let input: FeedInput = feed.sync(agent({ text: TEXT.slice(0, 40) }));
    expect(input.kind).toBe("stream");
    const { stream, runs, events } = made[0]!;
    expect(stream.sourceRevision).toBeUndefined();
    expect(runs[0]!.sourceRevision).toBeUndefined();
    for (let cut = 47; cut < TEXT.length; cut += 7) expect(feed.sync(agent({ text: TEXT.slice(0, cut) }))).toBe(input);
    expect(stream.sourceRevision).toBeUndefined();
    expect(stream.state).toBe("open");

    input = feed.sync(done());
    // The same handle, now on a run bound to the host's revision 1, finished, with the same text.
    expect(input).toEqual({ kind: "stream", stream });
    expect([stream.sourceRevision, stream.state, stream.text]).toEqual([1, "finished", SOURCE]);
    // In order: the preview run was finished, then the published run began and was finished.
    expect(events.filter((event) => event !== "append")).toEqual(["reset preview", "finish", "reset 1", "finish"]);
    expect(made).toHaveLength(1);
    // The done message again (an event that arrives twice): nothing is published a second time.
    const before = events.length;
    expect(feed.sync(done())).toBe(input);
    expect(events).toHaveLength(before);
  });

  it("a late call of the old run (the preview's writer) changes nothing of the published run and cannot give it another revision", () => {
    const { feed, made } = watched();
    feed.sync(agent({ text: TEXT.slice(0, 40) }));
    feed.sync(done());
    const { stream, runs, events } = made[0]!;
    const old = runs[0]!;
    const before = [...events];
    // Its binding is the one it started with, for ever; it is no longer the handle's run.
    expect(old.sourceRevision).toBeUndefined();
    expect(old.live).toBe(false);
    expect(old.appendSource("// late text of the old run\n")).toBe(false);
    expect(old.finishSource({ length: 3 })).toBe(false);
    expect(old.cancel("late")).toBe(false);
    expect(old.fail("late")).toBe(false);
    expect([stream.sourceRevision, stream.state, stream.text]).toEqual([1, "finished", SOURCE]);
    expect(events).toEqual(before);
  });

  it("a stopped or failed answer is never published: it stays a preview without a revision", () => {
    for (const status of ["cancelled", "failed"] as const) {
      const { feed, made } = watched();
      feed.sync(agent({ text: TEXT.slice(0, 60) }));
      feed.sync(agent({ text: TEXT.slice(0, 60), status, version: 2 }));
      expect(made[0]!.stream.sourceRevision).toBeUndefined();
      expect(made[0]!.stream.state).toBe(status === "cancelled" ? "cancelled" : "error");
      expect(made[0]!.events.filter((event) => event.startsWith("reset"))).toEqual(["reset preview"]);
    }
  });

  it("a later version is the whole source with the owner's new revision; the same bytes under a new revision are a new input; a finished message met later carries the revision it is at", () => {
    const { feed } = watched();
    feed.sync(agent({ text: TEXT.slice(0, 40) }));
    feed.sync(done());
    const two = feed.sync(done(2, `${SOURCE}// v2\n`));
    expect(two).toEqual({ kind: "source", source: `${SOURCE}// v2\n`, sourceRevision: 2 });
    // The agent sends the very same text again: the host's revision 3.
    const three = feed.sync(done(3, `${SOURCE}// v2\n`));
    expect(three).toEqual({ kind: "source", source: `${SOURCE}// v2\n`, sourceRevision: 3 });
    expect(three).not.toBe(two);
    expect(feed.sync(done(3, `${SOURCE}// v2\n`))).toBe(three);
    // A reload, a second viewer: a message that is already at revision 7.
    expect(new SurfaceFeed(createSourceStream).sync(done(7))).toEqual({ kind: "source", source: SOURCE, sourceRevision: 7 });
    expect(new SurfaceFeed(createSourceStream).sync(agent({ delivery: "oneshot", text: TEXT, status: "done", source: SOURCE, sourceRevision: 1 }))).toEqual({ kind: "source", source: SOURCE, sourceRevision: 1 });
    // A registry does the same per message.
    const registry = new FeedRegistry(createSourceStream);
    registry.sync([done(7)]);
    expect(registry.input("a_2")).toEqual({ kind: "source", source: SOURCE, sourceRevision: 7 });
  });
});

// ---- the whole path, real ----------------------------------------------------------------------

interface Engine {
  prepare(): Promise<unknown>;
}
const built = (name: string) => import(/* @vite-ignore */ resolve(import.meta.dirname, `../../packages/${name}/dist/index.js`));
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const servers: DemoServer[] = [];
const unmounts: (() => void)[] = [];
let engine: unknown;
/** The `input` of every write the page sent, as it left. */
let writes: { operationId: string; sourceRevision: number }[] = [];
beforeAll(async () => {
  engine = await ((await built("session")) as Engine).prepare();
});
beforeEach(() => {
  writes = [];
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
    if (String(input).endsWith("/api/state/propose")) writes.push((JSON.parse(String(init?.body)) as { input: { operationId: string; sourceRevision: number } }).input);
    return realFetch(input as string, init);
  });
  vi.stubGlobal("requestAnimationFrame", (callback: (at: number) => void) => setTimeout(() => callback(performance.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined })) as unknown as typeof window.matchMedia;
});
afterEach(async () => {
  for (const unmount of unmounts.splice(0)) unmount();
  for (const server of servers.splice(0)) await server.kill();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  cleanDirs();
});
const until = async (test: () => boolean, what: string, container?: HTMLElement) => {
  const deadline = Date.now() + 10_000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${container?.innerHTML.slice(0, 2500) ?? ""}`);
    await sleep(10);
  }
};

/** A real server whose first message's interface (the to-do list) is at source revision `n`. */
async function serverAt(n: number) {
  const scripted = new ScriptedProvider({ chunkSize: 60, delayMs: 1 });
  const provider: ModelProvider = { name: "scripted", model: null, runTurn: async (turn, io) => {
    if (turn.kind === "generate" && /restyle/.test(turn.prompt ?? "")) return void io.text(`Restyled.\n\n\`\`\`genui id=${turn.surfaceId}\n${TODO_SOURCE_REVISED}\`\`\`\n`);
    return scripted.runTurn(turn, io);
  } };
  const server = createDemoServer({ dataDir: tempDir(), provider });
  servers.push(server);
  const { url } = await server.listen(0);
  const headers = { "content-type": "application/json", "x-sprout-token": server.accessToken };
  const owner = () => server.app.messages(SCOPE).find((m): m is ChatAgentMessage => m.kind === "agent" && m.id === "a_1")!;
  const say = async (clientMessageId: string, text: string, target?: string) => {
    const sent = await fetch(`${url}/api/chat/send`, { method: "POST", headers, body: JSON.stringify({ viewerId: "mate-earlier", scopeId: SCOPE, clientMessageId, text, ...(target ? { target: { messageId: target } } : {}) }) });
    expect(sent.status).toBe(200);
    const id = ((await sent.json()) as { agentMessage: { id: string } }).agentMessage.id;
    await until(() => server.app.messages(SCOPE).some((m) => m.id === id && m.kind === "agent" && m.status === "done"), `the answer ${id}`);
    await server.app.idle();
  };
  await say("m-earlier-message-0001", "a to-do list");
  for (let revision = 2; revision <= n; revision++) await say(`m-earlier-message-000${revision}`, "restyle it", "a_1");
  expect(owner().sourceRevision).toBe(n);
  return { server, url, owner, say, read: () => server.app.read("viewer:test", owner().surface!) };
}

/** The real ChatBlock of the owner message, as a viewer who has just opened the channel has it. */
function mountBlock(url: string, token: string, message: ChatAgentMessage, viewerId: string) {
  const connection = new ServerConnection(url, token);
  const stop = connection.connect(SCOPE, viewerId, () => undefined, () => undefined);
  const registry = new FeedRegistry(createSourceStream as never);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (next: ChatAgentMessage) => {
    registry.sync([next]);
    const props: ChatBlockProps = { engine: engine as never, message: next, input: registry.input(next.id), connection, viewerId, host: { resolveResource: () => null, openLink: () => undefined }, autoLive: true };
    root.render(React.createElement(ChatBlock, props));
  };
  render(message);
  unmounts.push(() => (root.unmount(), stop()));
  const frame = () => container.querySelector<HTMLElement>("[data-sprout-frame]");
  const boxes = () => [...container.querySelectorAll<HTMLElement>('[role="checkbox"]')];
  return { container, render, frame, boxes, space: () => frame()?.getAttribute("data-sprout-revision-space") ?? null };
}

describe("the host's revision through the real surface, session, guest, bridge and server", () => {
  it("a viewer who opens a channel whose interface is already at revision 2: the surface runs at 2, a real click is saved under 2, and a tick after the next version (3, the same bytes) under 3", async () => {
    const a = await serverAt(2);
    const block = mountBlock(a.url, a.server.accessToken, a.owner(), "you-test");
    await until(() => block.container.querySelector<HTMLElement>('[data-testid="block-details"]')?.dataset.status === "ready" && block.boxes().length === 4, "the finished interface", block.container);
    // The surface says whose numbers it runs under, and which.
    await until(() => block.container.querySelector<HTMLElement>('[data-testid="block-revision-space"]')?.dataset.revision === "2", "revision 2 in Details", block.container);
    expect(block.container.querySelector<HTMLElement>('[data-testid="block-revision-space"]')!.dataset.space).toBe("authority");
    expect(block.container.textContent).toContain("Shared to-do list (revised by the agent)");
    // The program's own first write (its defaults, create-if-absent) went out under 2 as well.
    await until(() => (a.read()?.revision ?? 0) === 1, "the initialised state");

    block.boxes()[0]!.click();
    await until(() => (a.read()?.revision ?? 0) === 2, "the tick to be saved", block.container);
    expect(a.read()).toMatchObject({ state: { done: { "Draft the spec": true } } });
    expect(writes.length).toBeGreaterThan(0);
    expect(new Set(writes.map((input) => input.sourceRevision))).toEqual(new Set([2]));
    expect(block.container.querySelector('[data-testid="block-notice-text"]')).toBeNull();

    // The agent sends the same source again: the host's revision 3. The mounted block gets the message as it is now.
    await a.say("m-earlier-message-0009", "restyle it", "a_1");
    expect(a.owner()).toMatchObject({ sourceRevision: 3, source: TODO_SOURCE_REVISED });
    block.render(a.owner());
    await until(() => block.container.querySelector<HTMLElement>('[data-testid="block-revision-space"]')?.dataset.revision === "3", "revision 3 in Details", block.container);
    // What was saved is still there in the new program...
    await until(() => block.boxes()[0]?.getAttribute("aria-checked") === "true", "the saved tick in the new version", block.container);
    // ...and the next tick is saved under 3.
    const before = writes.length;
    block.boxes()[1]!.click();
    await until(() => (a.read()?.revision ?? 0) === 3, "the second tick to be saved", block.container);
    expect(a.read()).toMatchObject({ state: { done: { "Draft the spec": true, "Extract the compiler": true } } });
    expect(writes.slice(before).map((input) => input.sourceRevision)).toEqual([3]);
  });

  it("a message without a published source is a preview in the real surface: a click in it changes nothing on the server and no request is made", async () => {
    const a = await serverAt(1);
    // As the page has a message that is still being written: its text so far, no source, revision 0.
    const text = `Here is a shared to-do list.\n\n\`\`\`genui id=ui-1\n${TODO_SOURCE}`;
    const running: ChatAgentMessage = { ...a.owner(), status: "running", text, sourceRevision: 0 };
    delete running.source;
    const block = mountBlock(a.url, a.server.accessToken, running, "you-test");
    await until(() => block.boxes().length === 4, "the preview", block.container);
    expect(block.container.textContent).toContain("Still being written: nothing is saved or sent yet.");
    block.boxes()[0]!.click();
    await sleep(300);
    expect(writes).toEqual([]);
    expect(a.read()?.revision ?? 0).toBe(0);
    // The turn ends: the same block is given the finished message, the program runs at revision 1, and a click is saved.
    block.render(a.owner());
    await until(() => block.container.querySelector<HTMLElement>('[data-testid="block-revision-space"]')?.dataset.revision === "1", "revision 1 in Details", block.container);
    await until(() => (a.read()?.revision ?? 0) === 1, "the initialised state");
    // What was ticked in the preview was not carried over.
    expect(a.read()).toMatchObject({ state: { done: {} } });
    block.boxes()[0]!.click();
    await until(() => (a.read()?.revision ?? 0) === 2, "the tick to be saved", block.container);
    expect(new Set(writes.map((input) => input.sourceRevision))).toEqual(new Set([1]));
  });
});
