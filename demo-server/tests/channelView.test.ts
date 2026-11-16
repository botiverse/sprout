// @vitest-environment jsdom
// The chat page's real ChannelView (and under it MessageRow, ChatBlock, the composer, the
// page's connection, log, feeds and host adapter), mounted with the page's own React and
// raft-ui in a jsdom document, against real demo servers on a loopback port.
//
// What is NOT real here: the generated interface itself. SproutSurface is replaced by a stub
// (no engine, no guest, nothing drawn in the frame) that hands this file the host adapters
// the block gave it, so a test can do what a guest's handler would do (a write of two keys).
// And jsdom lays nothing out: no sizes, no scrolling, no styles. Those are a browser's to show.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelViewProps } from "../../demo/src/chat/ChannelView";
import { ChannelView } from "../../demo/src/chat/ChannelView";
import { accessWords } from "../../demo/src/access";
import { ACCESS_REFUSED } from "../../demo/src/chat/composer";
import { ANSWER_PAUSED, ANSWER_WAITS, SEND_NOT_KEPT, SEND_UNCONFIRMED } from "../../demo/src/durability";
import type { ServerInfo } from "../../demo/src/chat/ChannelView";
import { ServerConnection } from "../../demo/src/serverClient";
import { TODO_SOURCE_REVISED } from "../src/cannedSources";
import { ScriptedProvider } from "../src/provider";
import type { ModelProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer, ServerOptions } from "../src/server";
import { faultFs, fileError } from "./faultFs";
import type { Faults } from "./faultFs";
import type { ChatAgentMessage, ChatMessage } from "../src/wire";
import { cleanDirs, tempDir } from "./helpers";

// The generated interface: a stub that keeps the props the block gave it (see the header).
// Faithful to the real surface in ONE thing these tests are about: whose source revision
// it runs under. It reads the binding as the surface does (the `sourceRevision` prop of a
// whole source, or the stream's current run) and says it in onResult's third argument:
// the host's number ("authority"), or a preview (no number). Unlike the real surface it
// keeps the host's adapters reachable in a preview too, so a test can try to write there.
interface StubStream {
  readonly sourceRevision: number | "local" | undefined;
  readonly text: string;
  subscribe(listener: (event: { type: string }) => void): () => void;
}
interface StubProps {
  surfaceId: string;
  primitivesVersion?: string;
  source?: string;
  sourceRevision?: number | "local";
  stream?: StubStream;
  host: {
    proposeState(effect: unknown, reply: (receipt: unknown) => void): void;
    emitAction(effect: unknown, reply: (receipt: unknown) => void): void;
    subscribeState?(surfaceId: string, listener: (receipt: { type: string; revision?: number; state?: Record<string, unknown> }) => void): () => void;
  };
  onResult(result: unknown, kind: string, info: { revisionSpace: "authority" | "local" | "preview"; sourceRevision: number | null }): void;
  onDiagnostics(found: readonly { code: string; phase: string; message: string }[], context: { kind: string }): void;
  renderUncertain?(info: { attempts: number; retry(): void }): unknown;
}
/** What the stub's NEXT result at a revision of the host's carries as the session's `droppedOperations` (then emptied). */
const stubNext: { dropped: { operationId: string; operations: { op: "set"; key: string; value: unknown }[] }[] } = { dropped: [] };
interface Stub {
  props: StubProps;
  /** The host's revision the block was last told the interface runs at; null: a preview. */
  revision: number | null;
  /** Every revision it was told, in order. */
  told: (number | null)[];
  /** Snapshots of other people's writes the host pushed to it. */
  pushed: { revision?: number; state?: Record<string, unknown> }[];
  /** The confirmed state revision the interface stands on (from receipts and snapshots), as the session keeps it. */
  stateRevision: number;
  /** ONE dispatch of the interface with several effects (a handler that writes and calls the agent). */
  dispatch(effects: { effect: unknown; reply: (receipt: unknown) => void }[]): void;
}
/** By surface id: the stub mounted last under it. */
const surfaces = new Map<string, StubProps>();
/** Every mounted stub; an element's `data-stub` is its place here. */
const stubs: Stub[] = [];
/** The surfaces whose finished frame at a revision of the host's the block has been told of (from then on its coordinator takes writes). */
const finished = new Set<string>();
vi.mock("../../packages/renderer-react/dist/index.js", async () => {
  const actual = { ...(await vi.importActual<Record<string, unknown>>("../../packages/renderer-react/src/sourceStream")), RENDERER_PRIMITIVES_VERSIONS: (await vi.importActual<{ RENDERER_PRIMITIVES_VERSIONS: readonly string[] }>("../../packages/renderer-react/src/portable")).RENDERER_PRIMITIVES_VERSIONS };
  const { createRequire: req } = await import("node:module");
  const { resolve: join } = await import("node:path");
  const R = req(join(import.meta.dirname, "../../demo/src/chat/ChatBlock.tsx"))("react") as { createElement(type: string, props: Record<string, unknown>, ...children: unknown[]): unknown; useEffect(run: () => void | (() => void), deps: unknown[]): void; useState<T>(initial: T | (() => T)): [T, (next: (held: T) => T) => void] };
  const SproutSurface = (props: StubProps) => {
    const [stub] = R.useState<Stub>(() => {
      const made: Stub = { props, revision: null, told: [], pushed: [], stateRevision: 0, dispatch: () => undefined };
      stubs.push(made);
      return made;
    });
    // What a test asks of the interface goes the way a real click goes: the surface first hands
    // the host the RESULT of the dispatch that made the effect (the bridge plans from it), then
    // the effect itself to its adapter. One effect per call here; `dispatch` takes several.
    const result = (effects: unknown[]) => {
      const at = stub.revision;
      props.onResult({ status: at === null ? "preview" : "ready", effects, frame: { envelope: { sourceRevision: at ?? 1, runtimeEpoch: 1, frameRevision: 1 }, stats: { nodes: 1 } } }, "dispatch", at === null ? { revisionSpace: "preview", sourceRevision: null } : { revisionSpace: "authority", sourceRevision: at });
    };
    // As the session stamps an effect: the program's source revision and the confirmed state revision it stands on.
    const bound = <T extends object>(effect: T): T => ({ ...effect, sourceRevision: stub.revision ?? 1, ...((effect as { type?: string }).type === "emitAction" ? { expectedStateRevision: stub.stateRevision } : { baseRevision: stub.stateRevision }) });
    /** The receipt on its way to the test: the confirmed revision it carries is the interface's from now on; a
     *  write without an answer is offered again as the surface offers it (its own retry: the same effect). */
    const taking = (effect: unknown, reply: (receipt: unknown) => void) => (receipt: unknown) => {
      const got = receipt as { type?: string; revision?: number; committedStateRevision?: number };
      const revision = got.revision ?? got.committedStateRevision;
      if (typeof revision === "number" && revision > stub.stateRevision) stub.stateRevision = revision;
      if (got.type === "uncertain") props.renderUncertain?.({ attempts: 1, retry: () => props.host.proposeState(effect, taking(effect, reply)) });
      reply(receipt);
    };
    const acting: StubProps = {
      ...props,
      host: {
        ...props.host,
        proposeState: (effect, reply) => {
          const made = bound(effect as object);
          result([made]);
          props.host.proposeState(made, taking(made, reply));
        },
        emitAction: (effect, reply) => {
          const made = bound(effect as object);
          result([made]);
          props.host.emitAction(made, taking(made, reply));
        },
      },
    };
    stub.props = acting;
    stub.dispatch = (effects) => {
      const made = effects.map(({ effect, reply }) => ({ effect: bound(effect as { type: string }), reply }));
      result(made.map((entry) => entry.effect));
      for (const { effect, reply } of made) {
        if (effect.type === "emitAction") props.host.emitAction(effect, taking(effect, reply));
        else props.host.proposeState(effect, taking(effect, reply));
      }
    };
    surfaces.set(props.surfaceId, acting);
    // A stream's binding changes outside React (a new run, a publish): drawn again, as the surface does.
    const [, again] = R.useState(0);
    R.useEffect(() => props.stream?.subscribe(() => again((n) => n + 1)), [props.stream]);
    const binding = props.stream ? props.stream.sourceRevision : props.sourceRevision;
    const revision = typeof binding === "number" ? binding : null;
    R.useEffect(() => {
      stub.revision = revision;
      stub.told.push(revision);
      if (revision === null) {
        // A preview: its frames are in no revision of the host's.
        finished.delete(props.surfaceId);
        props.onResult({ status: "preview", effects: [], frame: { envelope: { sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1 }, stats: { nodes: 1 } } }, "source", { revisionSpace: "preview", sourceRevision: null });
        return;
      }
      // A finished source at the host's revision: the coordinator's frame.
      const dropped = stubNext.dropped.splice(0);
      props.onResult({ status: "ready", effects: [], frame: { envelope: { sourceRevision: revision, runtimeEpoch: 1, frameRevision: 1 }, stats: { nodes: 1 } }, ...(dropped.length ? { droppedOperations: dropped } : {}) }, "finish", { revisionSpace: "authority", sourceRevision: revision });
      finished.add(props.surfaceId);
    }, [revision]);
    R.useEffect(() => props.host.subscribeState?.(props.surfaceId, (receipt) => {
      if (typeof receipt.revision === "number" && receipt.revision > stub.stateRevision) stub.stateRevision = receipt.revision;
      stub.pushed.push(receipt);
    }), []);
    const text = props.stream ? props.stream.text : props.source;
    return R.createElement("div", { "data-testid": "stub-surface", "data-stub": stubs.indexOf(stub), "data-surface": props.surfaceId, "data-revision": revision ?? "", "data-source-length": text?.length ?? 0 });
  };
  return { ...actual, SproutSurface };
});
vi.mock("@genui/catalog-raft-ui", () => ({ RAFT_UI_CATALOG: {}, RAFT_UI_RENDERERS: {} }));

// The React and raft-ui the page's modules import (demo's), so there is one copy of each.
const fromDemo = createRequire(resolve(import.meta.dirname, "../../demo/src/chat/ChannelView.tsx"));
const React = fromDemo("react") as { createElement(type: unknown, props: unknown, ...children: unknown[]): unknown; useState<T>(initial: T): [T, (next: T) => void] };
const { createRoot } = fromDemo("react-dom/client") as { createRoot(container: Element): { render(node: unknown): void; unmount(): void } };
const raft = fromDemo("@botiverse/raft-ui") as Record<"ThemeProvider" | "TooltipProvider" | "ToastProvider", unknown>;

const servers: DemoServer[] = [];
const unmounts: (() => void)[] = [];
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const until = async (test: () => boolean, what: string, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${document.body.innerHTML.slice(0, 3000)}`);
    await sleep(10);
  }
};

/** Every body of POST /api/chat/send as it left the page, and a way to keep or lose answers. */
const sends = {
  bodies: [] as Record<string, unknown>[],
  /** The next N sends reach the server and are answered; the page gets a broken connection. */
  lose: 0,
  /** The next send's answer is kept back until `release()`. */
  hold: false,
  release: null as (() => void) | null,
  /** Every request of the page, "METHOD /path". */
  paths: [] as string[],
  /** The `input` of every write and action the page sent, as it left. */
  writes: [] as Record<string, unknown>[],
  /** The next write of an interface is kept back BEFORE it reaches the server, until `releaseWrite()`. */
  holdWrite: false,
  releaseWrite: null as (() => void) | null,
  /** The Origin a browser would send for a page of another site, added to every request (the SERVER answers by its own rule). */
  origin: null as string | null,
  /** Every request is answered here with a 403 that says nothing (no body). */
  forbid: false,
};
/** Node's fetch, for what the TEST asks a server itself (another viewer's message). */
let plainFetch: typeof fetch = fetch;
let base = "";
/** Each ChannelView's connection and the handler it gave it (to say something on a connection's behalf). */
const views: { connection: ServerConnection; onEvent: (event: unknown, generation: number) => void }[] = [];

beforeEach(() => {
  sends.bodies = [];
  sends.lose = 0;
  sends.hold = false;
  sends.release = null;
  sends.paths = [];
  sends.writes = [];
  sends.holdWrite = false;
  sends.releaseWrite = null;
  sends.origin = null;
  sends.forbid = false;
  plainFetch = globalThis.fetch;
  surfaces.clear();
  stubNext.dropped = [];
  stubs.length = 0;
  finished.clear();
  views.length = 0;
  const connect = ServerConnection.prototype.connect;
  vi.spyOn(ServerConnection.prototype, "connect").mockImplementation(function (this: ServerConnection, scopeId, viewerId, onEvent, onStatus) {
    views.push({ connection: this, onEvent: onEvent as never });
    return connect.call(this, scopeId, viewerId, onEvent, onStatus);
  });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  const nodeFetch = globalThis.fetch;
  const realFetch: typeof fetch = (input, init) => nodeFetch(input, sends.origin ? { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), origin: sends.origin } } : init);
  // The page asks its own origin ("/api/..."); node's fetch needs the whole address.
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input).startsWith("/") ? base + String(input) : String(input);
    if (sends.forbid) return new Response(null, { status: 403 });
    sends.paths.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    if (url.endsWith("/api/state/propose") || url.endsWith("/api/action")) sends.writes.push((JSON.parse(String(init?.body)) as { input: Record<string, unknown> }).input);
    if (url.endsWith("/api/state/propose") && sends.holdWrite) {
      sends.holdWrite = false;
      await new Promise<void>((release) => (sends.releaseWrite = release));
    }
    if (!url.endsWith("/api/chat/send")) return realFetch(url, init);
    sends.bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const answer = await realFetch(url, init);
    if (sends.lose > 0) {
      sends.lose--;
      await answer.arrayBuffer();
      throw new TypeError("the connection broke before the answer arrived");
    }
    if (sends.hold) {
      sends.hold = false;
      await new Promise<void>((release) => (sends.release = release));
    }
    return answer;
  });
  vi.stubGlobal("requestAnimationFrame", (callback: (at: number) => void) => setTimeout(() => callback(performance.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView = () => undefined;
  (globalThis as { CSS?: unknown }).CSS ??= { escape: (value: string) => value };
});
afterEach(async () => {
  for (const unmount of unmounts.splice(0)) unmount();
  sends.release?.();
  sends.releaseWrite?.();
  for (const server of servers.splice(0)) await server.kill();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  cleanDirs();
});

async function serverOn(dataDir: string, port = 0, accessToken?: string, more: Partial<ServerOptions> = {}) {
  const server = createDemoServer({ dataDir, provider: new ScriptedProvider({ chunkSize: 40, delayMs: 2 }), ...(accessToken ? { accessToken } : {}), ...more });
  servers.push(server);
  const address = await server.listen(port);
  return { server, ...address };
}
async function kill(server: DemoServer) {
  servers.splice(servers.indexOf(server), 1);
  await server.kill();
}
/** A data directory whose log already has a conversation (its ids start at u_1 / a_1 like every log's). */
async function directoryWith(prompt: string): Promise<string> {
  const dataDir = tempDir();
  const { server, url } = await serverOn(dataDir);
  const headers = { "content-type": "application/json", "x-sprout-token": server.accessToken };
  const sent = await fetch(`${url}/api/chat/send`, { method: "POST", headers, body: JSON.stringify({ viewerId: "someone", scopeId: "channel-generative-ui", clientMessageId: "m-earlier-message-0001", text: prompt }) });
  expect(sent.status).toBe(200);
  await until(() => server.app.messages("channel-generative-ui").some((m) => m.kind === "agent" && m.status === "done" && m.source !== undefined), "the earlier conversation's interface");
  await server.app.idle();
  await kill(server);
  sends.bodies = [];
  return dataDir;
}

/** The page's viewer, in a document at the server's address with its access link. */
/** What the view last told the page's shell about the server (the sidebar's status line is drawn from it). */
const told: { server: ServerInfo | null } = { server: null };
function mount(url: string, token: string, role: "you" | "mate" = "you") {
  base = url;
  told.server = null;
  (globalThis as unknown as { jsdom: { reconfigure(options: { url: string }): void } }).jsdom.reconfigure({ url: `${url}/#token=${token}` });
  const container = document.createElement("div");
  document.body.append(container);
  const Page = () => {
    const [streaming, setStreaming] = React.useState(true);
    const props: ChannelViewProps = { role, engine: {} as never, split: false, streaming, onStreaming: setStreaming, onServer: (info) => void (told.server = info) };
    return React.createElement(raft.ThemeProvider, { defaultMode: "light" }, React.createElement(raft.TooltipProvider, null, React.createElement(raft.ToastProvider, null, React.createElement(ChannelView, props))));
  };
  const root = createRoot(container);
  root.render(React.createElement(Page, null));
  unmounts.push(() => root.unmount());
  const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
  const one = (selector: string) => container.querySelector<HTMLElement>(selector);
  const box = () => one('[data-testid="composer-input"]') as HTMLTextAreaElement;
  return {
    container, all, one, box,
    /** Rows of the timeline: kind, message id, status. */
    rows: () => all('[data-testid="message"]').map((row) => `${row.dataset.kind}:${row.dataset.messageId}${row.dataset.status ? `:${row.dataset.status}` : ""}`),
    async ready() {
      await until(() => one(`[data-testid="pane-${role}"]`)?.dataset.loaded !== undefined && !box().disabled, "the channel to be loaded and the composer usable");
    },
    type(text: string) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
      box().dispatchEvent(new Event("input", { bubbles: true }));
    },
    key(key: string) {
      box().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    },
    /** Types and presses Enter, once the composer would send. */
    async say(text: string) {
      await until(() => !box().disabled, "the composer");
      this.type(text);
      await until(() => box().value === text && one('[data-testid="send-button"]') !== null && !(one('[data-testid="send-button"]') as HTMLButtonElement).disabled, `the send button for "${text}"`);
      this.key("Enter");
    },
    /** The agent's finished row for the message `id`, with its block mounted. */
    async answered(id: string) {
      await until(() => one(`[data-testid="message"][data-message-id="${id}"]`)?.dataset.status === "done", `the answer ${id}`);
    },
    target: () => one('[data-testid="composer-target"]')?.dataset.target ?? null,
    /** The stub interface this page has mounted for a surface. */
    stub: (surfaceId: string): Stub | null => {
      const element = one(`[data-testid="stub-surface"][data-surface="${surfaceId}"]`);
      return element ? (stubs[Number(element.dataset.stub)] ?? null) : null;
    },
  };
}
const logOf = (server: DemoServer): ChatMessage[] => server.app.messages("channel-generative-ui");
const agentOf = (server: DemoServer, id: string) => logOf(server).find((m): m is ChatAgentMessage => m.kind === "agent" && m.id === id)!;

describe("the local echo and the server's rows are the same rows (the real ChannelView)", () => {
  it("from the send to the finished answer there is always exactly one row of the person's message and one of the answer, and they are the same elements throughout", async () => {
    const a = await serverOn(tempDir());
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    // Every state of the timeline the document goes through, as a browser's observer would see it.
    const seen: string[] = [];
    const observer = new MutationObserver(() => {
      const rows = page.rows().join(" | ");
      if (seen.at(-1) !== rows) seen.push(rows);
    });
    observer.observe(page.container, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-message-id", "data-status"] });
    await page.say("a to-do list");
    await until(() => page.rows().length === 2, "the echo");
    const [person, answer] = page.all('[data-testid="message"]');
    expect(person!.dataset.pending).toBe("");
    expect(answer!.dataset.messageId).toMatch(/^pending-a-/);
    await page.answered("a_1");
    observer.disconnect();
    // The same two elements, now the log's rows: updated, not mounted again.
    expect(page.all('[data-testid="message"]')).toEqual([person, answer]);
    expect(person!.dataset.messageId).toBe("u_1");
    expect(person!.dataset.pending).toBeUndefined();
    expect(answer!.dataset.messageId).toBe("a_1");
    // No moment without the pair, and none with more than the pair.
    expect(seen.length).toBeGreaterThanOrEqual(2);
    // (Before the send the timeline is empty; from the first row on it never is again.)
    const from = seen.findIndex((rows) => rows !== "");
    expect(seen.slice(from).filter((rows) => !/^user:[^ ]+ \| agent:[^ ]+$/.test(rows))).toEqual([]);
    expect(seen[from]).toMatch(/^user:pending-u-[^ ]+ \| agent:pending-a-[^ ]+:running$/);
    expect(seen.at(-1)).toBe("user:u_1 | agent:a_1:done");
  });
});

describe("the chosen interface is of ONE log (the real ChannelView, two real servers at one address)", () => {
  it("a target chosen in the old log is dropped when another log with the same message id arrives: the person is told, the words stay, and the next send changes nothing", async () => {
    const other = await directoryWith("a counter");
    const a = await serverOn(tempDir());
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("a to-do list");
    await page.answered("a_1");
    // "Change this interface" on a_1 of the OLD log, and some words that are not sent yet.
    await until(() => page.one('[data-testid="change-interface"]') !== null, "the control");
    page.one('[data-testid="change-interface"]')!.click();
    await until(() => page.target() === "a_1", "the target");
    expect(page.box().placeholder).toBe("Say what to change…");
    page.type("make it blue");
    await until(() => page.box().value === "make it blue", "the draft");
    const oldSource = agentOf(a.server, "a_1").source!;

    // The server comes back on another directory: another log, NOT empty, that has an a_1 with an interface too.
    await kill(a.server);
    const b = await serverOn(other, a.port, a.server.accessToken);
    const newSource = agentOf(b.server, "a_1").source!;
    expect(newSource).not.toBe(oldSource);
    await until(() => page.one('[data-testid="composer-target-lost"]') !== null, "the notice that the choice is gone");
    // The old choice is not read as the new log's a_1.
    expect(page.target()).toBeNull();
    expect(page.one('[data-testid="composer-target-lost"]')!.getAttribute("role")).toBe("status");
    expect(page.one('[data-testid="composer-target-lost"]')!.textContent).toContain("choose an interface again");
    expect(page.box().value).toBe("make it blue");
    expect(page.box().placeholder).toBe("Message #generative-ui");
    await until(() => page.rows().join(" | ") === "user:u_1 | agent:a_1:done", "the new log's rows");
    await until(() => Number(page.one('[data-testid="stub-surface"]')?.dataset.sourceLength) === newSource.length, "the new log's interface");

    // Sent as it stands: a plain new message of the new log. Its a_1 is not changed.
    await until(() => !(page.one('[data-testid="send-button"]') as HTMLButtonElement).disabled, "the send button");
    page.key("Enter");
    await until(() => sends.bodies.length === 2, "the send");
    expect(sends.bodies[1]).toMatchObject({ text: "make it blue" });
    expect(sends.bodies[1]).not.toHaveProperty("target");
    expect(sends.bodies[1]!.clientMessageId).not.toBe(sends.bodies[0]!.clientMessageId);
    await page.answered("a_2");
    await b.server.app.idle();
    expect(agentOf(b.server, "a_1")).toMatchObject({ source: newSource, sourceRevision: 1 });
    expect(logOf(b.server).filter((m) => m.kind === "user").map((m) => m.kind === "user" && m.targetMessageId)).toEqual([undefined, undefined]);
    // Sent: the notice has done its work.
    expect(page.one('[data-testid="composer-target-lost"]')).toBeNull();
  });

  it("a send that was out during the switch: its late answer neither puts the old target back nor takes away a choice made in the new log, and its words come back", async () => {
    const other = await directoryWith("a counter");
    const a = await serverOn(tempDir());
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("a to-do list");
    await page.answered("a_1");
    await until(() => page.one('[data-testid="change-interface"]') !== null, "the control");
    page.one('[data-testid="change-interface"]')!.click();
    await until(() => page.target() === "a_1", "the target");
    // Sent about the old a_1; the old server takes it, its answer is on its way for a long time.
    sends.hold = true;
    await page.say("restyle it");
    await until(() => sends.release !== null, "the old server's answer, kept back");
    expect(sends.bodies[1]).toMatchObject({ text: "restyle it", target: { messageId: "a_1" } });

    await kill(a.server);
    const b = await serverOn(other, a.port, a.server.accessToken);
    const newSource = agentOf(b.server, "a_1").source!;
    await until(() => page.one('[data-testid="composer-target-lost"]') !== null, "the notice");
    expect(page.target()).toBeNull();
    // The old send is over for this view NOW, while its answer is still on its way:
    expect(sends.release).not.toBeNull();
    // its words are back in the box and the box can be written in,
    await until(() => page.box().value === "restyle it" && !page.box().disabled, "the words back in the box, at once");
    // the timeline is the new log's and nothing else: no row of the old message, no "Thinking",
    await until(() => page.rows().join(" | ") === "user:u_1 | agent:a_1:done", "the new log's rows only");
    expect(page.all('[data-testid="message"][data-pending]')).toEqual([]);
    expect(page.all('[data-testid="typing"]')).toEqual([]);
    // and the composer is free: it would send, and says nothing of a send that is out.
    await until(() => !(page.one('[data-testid="send-button"]') as HTMLButtonElement).disabled, "the composer to be free");
    expect(page.one('[data-testid="composer-reason"]')!.textContent).not.toMatch(/Sending|answering/);
    expect(page.one('[data-testid="stop-button"]')).toBeNull();
    // The person goes on in the new log: other words in the box.
    page.type("restyle it, in blue");
    await until(() => page.box().value === "restyle it, in blue", "the new draft");
    // The person chooses the NEW log's a_1 (the same id).
    await until(() => Number(page.one('[data-testid="stub-surface"]')?.dataset.sourceLength) === newSource.length, "the new log's interface");
    page.one('[data-testid="change-interface"]')!.click();
    await until(() => page.target() === "a_1", "the new choice");
    expect(page.one('[data-testid="composer-target-lost"]')).toBeNull();

    // Now the old answer arrives ("accepted", with the old log's messages).
    sends.release!();
    sends.release = null;
    await sleep(200);
    // It ended its own task and nothing else: the draft written since is as it was, the composer is still free,
    expect(page.box().value).toBe("restyle it, in blue");
    expect(page.box().disabled).toBe(false);
    expect((page.one('[data-testid="send-button"]') as HTMLButtonElement).disabled).toBe(false);
    expect(page.one('[data-testid="banner-notice"]')).toBeNull();
    // the new choice stands, nothing of the old log is in the timeline, and nothing was sent again by itself.
    expect(page.target()).toBe("a_1");
    expect(page.rows()).toEqual(["user:u_1", "agent:a_1:done"]);
    expect(sends.bodies).toHaveLength(2);
    expect(logOf(b.server)).toHaveLength(2);

    // Sent again: about the new a_1, as a NEW message (the old id was the old server's).
    await until(() => !(page.one('[data-testid="send-button"]') as HTMLButtonElement).disabled, "the send button");
    page.key("Enter");
    await until(() => sends.bodies.length === 3, "the send");
    expect(sends.bodies[2]).toMatchObject({ text: "restyle it, in blue", target: { messageId: "a_1" } });
    expect(sends.bodies[2]!.clientMessageId).not.toBe(sends.bodies[1]!.clientMessageId);
    await page.answered("a_2");
    await b.server.app.idle();
    expect(page.target()).toBeNull();
  });
});

describe("a send that is tried again, through the real ChannelView", () => {
  it("accepted, the answer lost, the Streaming switch turned, Enter again: the same body, a duplicate, one pair of rows; the next new message follows the switch", async () => {
    const a = await serverOn(tempDir());
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    sends.lose = 1;
    await page.say("a to-do list");
    // The page is told the server could not be reached, and has the words back; the server has the message and answers it.
    await until(() => page.one('[data-testid="banner-notice"]') !== null, "the banner");
    expect(page.one('[data-testid="banner-notice"]')!.textContent).toContain("Can't reach the demo server");
    await until(() => page.box().value === "a to-do list", "the words back in the box");
    await page.answered("a_1");
    expect(page.rows()).toEqual(["user:u_1", "agent:a_1:done"]);

    // "Streaming" off, then the same words again.
    const streaming = page.one('[data-testid="streaming-switch"]')!;
    expect(streaming.getAttribute("aria-checked")).toBe("true");
    streaming.click();
    await until(() => streaming.getAttribute("aria-checked") === "false", "the switch");
    await until(() => !(page.one('[data-testid="send-button"]') as HTMLButtonElement).disabled, "the send button");
    page.key("Enter");
    await until(() => sends.bodies.length === 2 && page.box().value === "", "the retry");
    expect(sends.bodies[0]).toMatchObject({ text: "a to-do list", delivery: "stream" });
    expect(sends.bodies[1]).toEqual(sends.bodies[0]);
    await sleep(100);
    // A duplicate for the server: still one message and one answer, on the page and in the log; no refusal is shown.
    expect(page.rows()).toEqual(["user:u_1", "agent:a_1:done"]);
    expect(logOf(a.server)).toHaveLength(2);
    expect(page.one('[data-testid="banner-notice"]')).toBeNull();

    // A new message is sent as the switch says now, under its own id.
    await page.say("a checklist");
    await until(() => sends.bodies.length === 3, "the new message");
    expect(sends.bodies[2]).toMatchObject({ text: "a checklist", delivery: "oneshot" });
    expect(sends.bodies[2]!.clientMessageId).not.toBe(sends.bodies[0]!.clientMessageId);
    await page.answered("a_2");
    expect(agentOf(a.server, "a_2").delivery).toBe("oneshot");
  });
});

describe("a refused interaction is a line on the block (the real ChatBlock; the interface itself is a stub)", () => {
  it("appears in the block's status region with a named dismiss button, goes when dismissed, and goes with the next write that is saved", async () => {
    const a = await serverOn(tempDir());
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("a to-do list");
    await page.answered("a_1");
    await until(() => finished.has("ui-1") && page.one('[data-testid="block-notice"]') !== null, "the block");
    const region = page.one('[data-testid="block-notice"]')!;
    // Always in the document (a live region must be there before its text is), and empty.
    expect(region.getAttribute("role")).toBe("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.textContent).toBe("");
    expect(region.dataset.shown).toBeUndefined();

    // A request the page refuses at once: the interface asks for the agent with no click of the person behind it.
    const host = surfaces.get("ui-1")!.host;
    const action = (requestId: string) => {
      const results: { status: string }[] = [];
      host.emitAction({ type: "emitAction", surfaceId: "ui-1", surfaceGeneration: 1, sourceRevision: 1, action: "reply", requestId, expectedStateRevision: 0, payload: { text: "summarize" } }, (receipt) => results.push(receipt as { status: string }));
      return results;
    };
    const write = (operationId: string, operations: [string, unknown][]) => {
      const receipts: { type: string; code?: string }[] = [];
      host.proposeState({ type: "proposeState", surfaceId: "ui-1", surfaceGeneration: 1, sourceRevision: 1, operationId, baseRevision: 0, operations: operations.map(([key, value]) => ({ op: "set", key, value })) }, (receipt) => receipts.push(receipt as { type: string }));
      return receipts;
    };
    expect(action("r.1")).toMatchObject([{ requestId: "r.1", status: expect.stringMatching(/^not sent: /) }]);
    await until(() => region.dataset.shown === "", "the line");
    expect(page.one('[data-testid="block-notice"]')).toBe(region);
    const text = page.one('[data-testid="block-notice-text"]')!.textContent!;
    expect(text).toBe("Nothing was sent to the agent: the page could not tie the request to your click. Try it once more. What is saved in this interface was not changed.");
    expect(text).not.toMatch(/[A-Z]{2,}_[A-Z]/);
    // "Details" is closed, and it is where the code is.
    const details = page.one('[data-testid="block-details"]') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    const dismiss = page.one('[data-testid="block-notice-dismiss"]') as HTMLButtonElement;
    expect(dismiss.tagName).toBe("BUTTON");
    expect(dismiss.getAttribute("aria-label")).toBe("Dismiss this notice");

    dismiss.click();
    await until(() => region.dataset.shown === undefined, "the line to go");
    expect(region.textContent).toBe("");
    expect(page.one('[data-testid="block-notice-dismiss"]')).toBeNull();

    // Refused again; the next write this page saves (another request of the person, a moment later) clears it.
    action("r.2");
    await until(() => region.dataset.shown === "", "the line again");
    await sleep(100);
    // Two keys in one write (what a "Submit" handler does): one request, saved whole.
    const saved = write("w.3", [["note", "kept"], ["submitted", true]]);
    await until(() => saved.length === 1, "the write");
    expect(saved[0]).toMatchObject({ type: "accepted" });
    await until(() => region.dataset.shown === undefined, "the line to go with the saved write");
    expect(region.textContent).toBe("");
    expect(sends.writes.filter((input) => input.operationId === "w.3")).toMatchObject([{ operations: [{ op: "set", key: "note", value: "kept" }, { op: "set", key: "submitted", value: true }] }]);
    expect(a.server.app.read("viewer:test", agentOf(a.server, "a_1").surface!)).toMatchObject({ state: { note: "kept", submitted: true } });

  });
});

// ---- a server that is up and takes no changes ------------------------------------------------

const FILE = "sprout-demo.json";
const HALTED_TITLE = "The server stopped taking changes";
const HALTED_TEXT = "It could not confirm that the last one was saved. Nothing new is accepted until it is restarted. What you see may include a change that is not confirmed.";
const HALTED_COMPOSER = "The server is not taking changes until it is restarted. You can write again when it is back.";
/** After the rename: the change is in the file, and it cannot be confirmed that the disk keeps it. */
const directorySyncFails = (_path: string, directory: boolean) => {
  if (directory) throw fileError("EIO");
};
const logIdOf = (dir: string) => (JSON.parse(readFileSync(join(dir, FILE), "utf8")) as { host: { logId: string } }).host.logId;

describe("a send whose result is unconfirmed, and the server that halted on it (the real ChannelView, real servers with a file fault)", () => {
  /** A channel with one confirmed exchange, then a send that the server answers RESULT_UNCONFIRMED. */
  async function unconfirmedSend() {
    const dir = tempDir();
    const faults: Faults = {};
    const a = await serverOn(dir, 0, undefined, { fs: faultFs(faults) });
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("hello there");
    await page.answered("a_1");
    // (Its words are all out: what the rows are from here on is what they stay.)
    await until(() => page.all("[data-revealing]").length === 0 && page.one('[data-testid="message-actions"]') !== null, "the answer to be revealed");
    const confirmed = page.all('[data-testid="message"]');
    const confirmedHtml = confirmed.map((row) => row.outerHTML);
    const before = readFileSync(join(dir, FILE));

    faults.fsync = directorySyncFails;
    await page.say("a to-do list");
    await until(() => page.one('[data-testid="send-unconfirmed"]') !== null, "the unconfirmed marker");
    faults.fsync = undefined;
    return { dir, a, page, confirmed, confirmedHtml, before };
  }
  /** The same data directory, address and token: as an operator starting the server again. */
  const restart = async (old: Awaited<ReturnType<typeof serverOn>>, dir: string) => {
    servers.splice(servers.indexOf(old.server), 1);
    await old.server.close();
    return serverOn(dir, old.port, old.server.accessToken, { fs: faultFs({}) });
  };

  it("the message's rows stay, marked unconfirmed (not failed, not 'not sent'); the banner says the server stopped; the composer waits; nothing confirmed is touched; nothing is sent again", async () => {
    const { a, page, confirmed, confirmedHtml } = await unconfirmedSend();
    expect(a.server.notReady).toMatchObject({ code: "DURABILITY_UNCONFIRMED" });
    // The request's own marker, on its two rows.
    const rows = page.all('[data-testid="message"]');
    expect(rows.map((row) => `${row.dataset.kind}:${row.dataset.sendState ?? ""}`)).toEqual(["user:", "agent:", "user:unconfirmed", "agent:unconfirmed"]);
    expect(page.one('[data-testid="send-unconfirmed"]')!.textContent).toBe(SEND_UNCONFIRMED);
    expect(page.one('[data-testid="send-unconfirmed"]')!.getAttribute("role")).toBe("status");
    expect(page.one('[data-testid="answer-waits"]')!.textContent).toBe(ANSWER_WAITS);
    expect(rows[3]!.querySelector('[data-testid="message-status"]')!.textContent).toBe("Unconfirmed");
    expect(page.all('[data-testid="typing"]')).toEqual([]);
    expect(page.all('[data-testid="message-notice"]')).toEqual([]);
    // Not "not sent": the words are not back in the box, and no failure is shown for the send.
    expect(page.box().value).toBe("");
    expect(page.one('[data-testid="banner-notice"]')).toBeNull();

    // The server's own state, apart from that marker: the banner, the composer, the status line.
    await until(() => page.one('[data-testid="banner-hold"]') !== null, "the banner");
    const banner = page.one('[data-testid="banner-hold"]')!;
    expect(banner.dataset.hold).toBe("halted");
    expect(banner.textContent).toBe(HALTED_TITLE + HALTED_TEXT);
    expect(page.one('[data-testid="banner-unreachable"]')).toBeNull();
    expect(page.box().disabled).toBe(true);
    expect(page.one('[data-testid="composer-reason"]')!.textContent).toBe(HALTED_COMPOSER);
    expect(page.one('[data-testid="stop-button"]')).toBeNull();
    await until(() => told.server?.hold?.kind === "halted", "the status line's word");
    expect(told.server).toMatchObject({ link: "live", hold: { kind: "halted", code: "DURABILITY_UNCONFIRMED" } });

    // `halted` changed nothing that was confirmed: the same two rows, as they were.
    expect(page.all('[data-testid="message"]').slice(0, 2)).toEqual(confirmed);
    expect(confirmed.map((row) => row.outerHTML)).toEqual(confirmedHtml);
    expect(confirmed[1]!.dataset.status).toBe("done");
    // And the page sent that message once.
    await sleep(700);
    expect(sends.bodies.filter((body) => body.text === "a to-do list")).toHaveLength(1);
    expect(page.one('[data-testid="send-again"]')).toBeNull();
  });

  it("the disk KEPT it: after a restart (the same logId) and a ready answer the banner goes, the log is read again and the rows are what it holds; a late `halted` of the old connection does not stop the composer", async () => {
    const { dir, a, page, confirmed } = await unconfirmedSend();
    await until(() => page.one('[data-testid="banner-hold"]') !== null, "the banner");
    const logId = logIdOf(dir);
    // The connection attempt the halted server was reached on.
    const view = views.at(-1)!;
    const generationThen = view.connection.connectionGeneration;

    const b = await restart(a, dir);
    expect(logIdOf(dir)).toBe(logId);
    expect(b.server.notReady).toBeNull();
    await until(() => page.one('[data-testid="banner-hold"]') === null && !page.box().disabled, "the banner to go and the composer to be usable", 15_000);
    // The log, read again, has the message: an ordinary row now (its answer was ended by the server's restart rule).
    await until(() => page.rows().join(" | ") === "user:u_1 | agent:a_1:done | user:u_2 | agent:a_2:failed", "the rows of the re-read log");
    expect(page.all("[data-send-state]")).toEqual([]);
    expect(page.one('[data-testid="send-unconfirmed"]')).toBeNull();
    expect(page.one('[data-testid="send-again"]')).toBeNull();
    expect(page.all('[data-testid="message"]').slice(0, 2)).toEqual(confirmed);
    expect(told.server).toMatchObject({ link: "live", hold: null });
    expect(page.one('[data-testid="composer-reason"]')!.textContent).not.toBe(HALTED_COMPOSER);
    // Nothing was sent again by the page.
    expect(sends.bodies.filter((body) => body.text === "a to-do list")).toHaveLength(1);

    // A `halted` that arrives now from the connection attempt the old server was on: late, not this server's word.
    expect(view.connection.connectionGeneration).toBeGreaterThan(generationThen);
    view.onEvent({ type: "halted", scopeId: "channel-generative-ui", code: "DURABILITY_UNCONFIRMED", message: "said by the server that is gone" }, generationThen);
    await sleep(150);
    expect(page.one('[data-testid="banner-hold"]')).toBeNull();
    expect(page.box().disabled).toBe(false);
    expect(told.server).toMatchObject({ hold: null });
    // The control: the same event on the PRESENT connection attempt is taken.
    view.onEvent({ type: "halted", scopeId: "channel-generative-ui", code: "DURABILITY_UNCONFIRMED", message: "said by this server" }, view.connection.connectionGeneration);
    await until(() => page.one('[data-testid="banner-hold"]') !== null && page.box().disabled, "the present connection's halt");
  });

  it("the disk did NOT keep it: the row says so and offers 'Send again', which sends the SAME message (id, delivery) and is then answered", async () => {
    const { dir, a, page, before } = await unconfirmedSend();
    await until(() => page.one('[data-testid="banner-hold"]') !== null, "the banner");
    servers.splice(servers.indexOf(a.server), 1);
    await a.server.close();
    // What a disk that lost the rename shows: the file of before.
    writeFileSync(join(dir, FILE), before);
    await serverOn(dir, a.port, a.server.accessToken, { fs: faultFs({}) });
    await until(() => page.one('[data-testid="send-not-kept"]') !== null, "the row that says it was not kept", 15_000);
    expect(page.one('[data-testid="banner-hold"]')).toBeNull();
    expect(page.one('[data-testid="send-not-kept"]')!.textContent).toBe(`${SEND_NOT_KEPT}Send again`);
    // Its own row only: no answer is on its way, nobody is "thinking".
    expect(page.all('[data-testid="message"]').map((row) => `${row.dataset.kind}:${row.dataset.sendState ?? ""}`)).toEqual(["user:", "agent:", "user:not-kept"]);
    expect(page.all('[data-testid="typing"]')).toEqual([]);
    expect(page.box().value).toBe("");
    expect(page.box().disabled).toBe(false);
    expect(sends.bodies).toHaveLength(2);

    const again = page.one('[data-testid="send-again"]') as HTMLButtonElement;
    await until(() => !(page.one('[data-testid="send-again"]') as HTMLButtonElement).disabled, "Send again to be possible");
    expect(again.tagName).toBe("BUTTON");
    again.click();
    await until(() => sends.bodies.length === 3, "the message, sent again");
    // The same message in every field: the id, the words, the delivery it was first sent with.
    expect(sends.bodies[2]).toEqual(sends.bodies[1]);
    expect(sends.bodies[2]).toMatchObject({ text: "a to-do list", delivery: "stream" });
    await page.answered("a_2");
    expect(page.rows()).toEqual(["user:u_1", "agent:a_1:done", "user:u_2", "agent:a_2:done"]);
    expect(page.all("[data-send-state]")).toEqual([]);
    expect(page.one('[data-testid="send-not-kept"]')).toBeNull();
  });

  it("an answer whose end goes unconfirmed is not shown as failed: it is paused while the server is halted, and after the restart it is what the file kept", async () => {
    const dir = tempDir();
    const faults: Faults = {};
    const scripted = new ScriptedProvider({ chunkSize: 40, delayMs: 2 });
    // The answer runs whole; the commit of its END is the one that cannot be confirmed.
    const provider: ModelProvider = { name: "scripted", model: null, runTurn: async (turn, io) => {
      await scripted.runTurn(turn, io);
      faults.fsync = directorySyncFails;
    } };
    const a = await serverOn(dir, 0, undefined, { fs: faultFs(faults), provider });
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("hello there");
    await until(() => page.one('[data-testid="banner-hold"]') !== null, "the banner");
    faults.fsync = undefined;
    // The row of the answer: still the running one (no event said it ended), said as paused; no failure, no "thinking".
    const row = page.one('[data-testid="message"][data-kind="agent"]')!;
    expect(row.dataset.status).toBe("running");
    expect(row.dataset.sendState).toBeUndefined();
    expect(row.querySelector('[data-testid="message-status"]')!.textContent).toBe("Paused");
    expect(row.querySelector('[data-testid="answer-paused"]')!.textContent).toBe(ANSWER_PAUSED);
    expect(page.all('[data-testid="message-notice"]')).toEqual([]);
    expect(page.all('[data-testid="typing"]')).toEqual([]);
    expect(page.one('[data-testid="stop-button"]')).toBeNull();
    // The person's own message was confirmed (its send was answered): no marker on it.
    expect(page.all("[data-send-state]")).toEqual([]);

    servers.splice(servers.indexOf(a.server), 1);
    await a.server.close();
    await serverOn(dir, a.port, a.server.accessToken, { fs: faultFs({}) });
    await until(() => page.one('[data-testid="banner-hold"]') === null, "the banner to go", 15_000);
    await until(() => page.rows().join(" | ") === "user:u_1 | agent:a_1:done", "the answer the file kept");
    expect(page.one('[data-testid="answer-paused"]')).toBeNull();
  });

  it("a server that is up but not ready from its start (its data file is refused): the banner gives the server's reason, not 'can't reach', and the composer is disabled", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, FILE), "this is not a data file");
    const a = await serverOn(dir);
    expect(a.server.notReady).not.toBeNull();
    const page = mount(a.url, a.server.accessToken);
    await until(() => page.one('[data-testid="banner-hold"]') !== null, "the banner", 15_000);
    const banner = page.one('[data-testid="banner-hold"]')!;
    expect(banner.dataset.hold).toBe("not-ready");
    expect(banner.dataset.code).toBe(a.server.notReady!.code);
    expect(banner.textContent).toContain("The server is running, but it is not ready");
    expect(banner.textContent).toContain("It could not load its saved data, so nothing can be sent or changed until that is fixed and the server is started again.");
    expect(page.one('[data-testid="banner-hold-reason"]')!.textContent).toBe(a.server.notReady!.reason);
    expect(page.one('[data-testid="banner-unreachable"]')).toBeNull();
    expect(page.box().disabled).toBe(true);
    expect(page.one('[data-testid="composer-reason"]')!.textContent).toBe("The server is not ready: nothing can be sent until it is fixed and started again.");
    expect(told.server).toMatchObject({ hold: { kind: "not-ready", code: a.server.notReady!.code } });
  });

  it("an interface's write whose result is unconfirmed: the block says 'unconfirmed' (not 'refused'), and it is settled when the server is back", async () => {
    const dir = tempDir();
    const faults: Faults = {};
    const a = await serverOn(dir, 0, undefined, { fs: faultFs(faults) });
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("a to-do list");
    await page.answered("a_1");
    await until(() => finished.has("ui-1") && page.one('[data-testid="block-notice"]') !== null, "the block");
    const host = surfaces.get("ui-1")!.host;
    const receipts: { type: string }[] = [];
    faults.fsync = directorySyncFails;
    host.proposeState({ type: "proposeState", surfaceId: "ui-1", surfaceGeneration: 1, sourceRevision: 1, operationId: "w.1", baseRevision: 0, operations: [{ op: "set", key: "note", value: "kept or not" }] }, (receipt) => receipts.push(receipt as { type: string }));
    await until(() => page.one('[data-testid="block-hold"]') !== null, "the block's line");
    faults.fsync = undefined;
    expect(page.one('[data-testid="block-hold"]')!.textContent).toBe("Unconfirmed: the server stopped before it confirmed your last change here. It may or may not be saved. It is settled when the server is back.");
    // Not a refusal: the interface was told "no answer" (it keeps the change on show and can ask again), nothing else.
    expect(page.one('[data-testid="block-notice-text"]')).toBeNull();
    expect(receipts).toMatchObject([{ type: "uncertain", operationId: "w.1" }]);
    expect(page.one('[data-testid="banner-hold"]')).not.toBeNull();
    // Asked once: nothing is sent again while the server holds.
    await sleep(600);
    expect(sends.writes.filter((input) => input.operationId === "w.1")).toHaveLength(1);

    servers.splice(servers.indexOf(a.server), 1);
    await a.server.close();
    const b = await serverOn(dir, a.port, a.server.accessToken, { fs: faultFs({}) });
    // The server is back: the SAME request is asked again, once, and answered; the line goes with its receipt.
    await until(() => receipts.length === 2 && page.one('[data-testid="block-hold"]') === null, "the write to be settled", 20_000);
    expect(receipts[1]).toMatchObject({ type: "accepted" });
    const asked = sends.writes.filter((input) => input.operationId === "w.1");
    expect(asked).toHaveLength(2);
    expect(asked[1]).toEqual(asked[0]);
    expect(b.server.app.read("viewer:test", agentOf(b.server, "a_1").surface!)).toMatchObject({ state: { note: "kept or not" } });
  });
});

// ---- the server's source authority ------------------------------------------------------------

describe("an interface and the source the server holds for it (the real ChannelView and ChatBlock; the interface itself is a stub)", () => {
  const set = (operationId: string, key: string, value: unknown) => ({ type: "proposeState", surfaceId: "ui-1", surfaceGeneration: 1, sourceRevision: 1, operationId, baseRevision: 0, operations: [{ op: "set", key, value }] });
  const writes = () => sends.paths.filter((path) => path === "POST /api/state/propose").length;
  /** The scripted agent, and for "restyle" a new version of the interface the message is about. */
  const revising = (chunkSize = 40, delayMs = 2): ModelProvider => {
    const scripted = new ScriptedProvider({ chunkSize, delayMs });
    return { name: "scripted", model: null, runTurn: async (turn, io) => {
      if (turn.kind === "generate" && /restyle/.test(turn.prompt ?? "")) return void io.text(`Restyled.\n\n\`\`\`genui id=${turn.surfaceId}\n${TODO_SOURCE_REVISED}\`\`\`\n`);
      return scripted.runTurn(turn, io);
    } };
  };
  /** Another viewer sends a message about a_1 that makes the server publish a new version of its interface. */
  const reviseByAnother = async (a: Awaited<ReturnType<typeof serverOn>>, page: ReturnType<typeof mount>, to = 2) => {
    const sent = await plainFetch(`${a.url}/api/chat/send`, { method: "POST", headers: { "content-type": "application/json", "x-sprout-token": a.server.accessToken }, body: JSON.stringify({ viewerId: "mate-other", scopeId: "channel-generative-ui", clientMessageId: `m-another-viewer-000${to}`, text: "restyle it", target: { messageId: "a_1" } }) });
    expect(sent.status).toBe(200);
    await until(() => agentOf(a.server, "a_1").sourceRevision === to, "the server's new version");
    // The page has it too: the block is given the new source, with its revision.
    await until(() => page.stub("ui-1")?.props.sourceRevision === to && page.stub("ui-1")!.props.source === agentOf(a.server, "a_1").source, "the new version on the page");
  };

  it("while its message is still being written nothing a person does in the block is sent: no request leaves the page, and the block says why; once it is finished a write is saved", async () => {
    const a = await serverOn(tempDir(), 0, undefined, { provider: new ScriptedProvider({ chunkSize: 12, delayMs: 25 }) });
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("a to-do list");
    await until(() => (page.stub("ui-1")?.told.length ?? 0) > 0 && page.one('[data-testid="message"][data-kind="agent"]')?.dataset.status === "running", "the block of the running answer");
    // The interface is a preview: no revision of the host's stands behind it.
    expect(page.stub("ui-1")!.told).toEqual([null]);
    expect(agentOf(a.server, "a_1")).toMatchObject({ status: "running", sourceRevision: 0 });
    const host = surfaces.get("ui-1")!.host;
    const receipts: unknown[] = [];
    host.proposeState(set("w.1", "note", "too early"), (receipt) => receipts.push(receipt));
    host.emitAction({ type: "emitAction", surfaceId: "ui-1", surfaceGeneration: 1, sourceRevision: 1, action: "reply", requestId: "r.1", expectedStateRevision: 0, payload: { text: "summarize" } }, (receipt) => receipts.push(receipt));
    // (The real surface does not even call the host's adapters in a preview; the stub does, and the page's bridge answers.)
    expect(receipts).toMatchObject([{ type: "denied", operationId: "w.1", code: "SOURCE_UNBOUND" }, { requestId: "r.1", status: "denied: SOURCE_UNBOUND" }]);
    await until(() => page.one('[data-testid="block-notice-text"]') !== null, "the block's line");
    // (Two requests of the stub, each its own gesture: the line is the later one's, the action's.)
    expect(page.one('[data-testid="block-notice-text"]')!.textContent).toBe("Nothing was sent to the agent: this interface is still being written, and nothing is saved or sent until it is finished. What is saved in this interface was not changed.");
    expect(agentOf(a.server, "a_1").status).toBe("running");
    // Nothing went to the server for it: no write, no action.
    await sleep(100);
    expect(sends.paths.filter((path) => path === "POST /api/state/propose" || path === "POST /api/action")).toEqual([]);

    await page.answered("a_1");
    await until(() => agentOf(a.server, "a_1").sourceRevision === 1, "the published source");
    const saved: { type: string }[] = [];
    host.proposeState(set("w.2", "note", "now it is finished"), (receipt) => saved.push(receipt as { type: string }));
    await until(() => saved.length === 1, "the write");
    expect(saved[0]).toMatchObject({ type: "accepted", revision: 1 });
    expect(writes()).toBe(1);
    await until(() => page.one('[data-testid="block-notice-text"]') === null, "the line to go");
  });

  it("STALE_EVENT while a new version arrived during the request: 'replaced by a newer version', the block already has the new source, and nothing is sent again", async () => {
    const a = await serverOn(tempDir(), 0, undefined, { provider: revising() });
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("a to-do list");
    await page.answered("a_1");
    await until(() => finished.has("ui-1"), "the block");
    const host = surfaces.get("ui-1")!.host;
    // A write made in version 1 is on its way...
    sends.holdWrite = true;
    const receipts: { type: string; code?: string }[] = [];
    host.proposeState(set("w.1", "note", "made in version 1"), (receipt) => receipts.push(receipt as { type: string }));
    await until(() => sends.releaseWrite !== null, "the write, on its way");
    // ...when the interface gets a new version.
    await reviseByAnother(a, page);
    sends.releaseWrite!();
    sends.releaseWrite = null;
    await until(() => receipts.length === 1, "the server's answer");
    expect(receipts[0]).toMatchObject({ type: "denied", code: "STALE_EVENT" });
    await until(() => page.one('[data-testid="block-notice-text"]') !== null, "the block's line");
    expect(page.one('[data-testid="block-notice-text"]')!.textContent).toBe("This interface was replaced by a newer version while you were using it. What you just did was not saved; try again in the new version. Nothing was sent to the agent.");
    expect(Number(page.one('[data-testid="stub-surface"]')!.dataset.sourceLength)).toBe(TODO_SOURCE_REVISED.length);
    // Not saved, and not sent a second time under any id.
    await sleep(700);
    expect(writes()).toBe(1);
    expect(a.server.app.read("viewer:test", agentOf(a.server, "a_1").surface!)?.revision ?? 0).toBe(0);
  });

  /** A server whose first message's interface was brought to source revision `n` before anyone looks. */
  const serverAt = async (n: number, dir = tempDir()) => {
    const a = await serverOn(dir, 0, undefined, { provider: revising() });
    const headers = { "content-type": "application/json", "x-sprout-token": a.server.accessToken };
    const say = async (clientMessageId: string, text: string, target?: string) => {
      const sent = await plainFetch(`${a.url}/api/chat/send`, { method: "POST", headers, body: JSON.stringify({ viewerId: "mate-earlier", scopeId: "channel-generative-ui", clientMessageId, text, ...(target ? { target: { messageId: target } } : {}) }) });
      expect(sent.status).toBe(200);
      const id = ((await sent.json()) as { agentMessage: { id: string } }).agentMessage.id;
      await until(() => agentOf(a.server, id).status === "done", `the answer ${id}`);
      await a.server.app.idle();
    };
    await say("m-earlier-message-0001", "a to-do list");
    // The same bytes each time: every one is still a new revision of the host's.
    for (let revision = 2; revision <= n; revision++) await say(`m-earlier-message-000${revision}`, "restyle it", "a_1");
    expect(agentOf(a.server, "a_1").sourceRevision).toBe(n);
    return a;
  };
  /** A write of one key from the page's interface, and its receipt. */
  const write = async (page: ReturnType<typeof mount>, operationId: string, key: string, value: unknown) => {
    const receipts: { type: string; code?: string; revision?: number; state?: Record<string, unknown> }[] = [];
    page.stub("ui-1")!.props.host.proposeState(set(operationId, key, value), (receipt) => receipts.push(receipt as { type: string }));
    await until(() => receipts.length === 1, `the answer to ${operationId}`);
    return receipts[0]!;
  };
  const sentAs = (operationId: string) => sends.writes.find((input) => input.operationId === operationId)?.sourceRevision;
  const mounted = async (page: ReturnType<typeof mount>, revision: number) => until(() => page.stub("ui-1")?.revision === revision, `the interface at revision ${revision}`);

  it("a pane mounted on a message already at source revision 2 is told revision 2 and its write is saved under it", async () => {
    const a = await serverAt(2);
    const page = mount(a.url, a.server.accessToken);
    await mounted(page, 2);
    // From its first frame: no revision 1, no preview on the way.
    expect(page.stub("ui-1")!.told).toEqual([2]);
    expect(await write(page, "w.1", "note", "saved at 2")).toMatchObject({ type: "accepted", revision: 1 });
    expect(sentAs("w.1")).toBe(2);
    expect(a.server.app.read("viewer:test", agentOf(a.server, "a_1").surface!)).toMatchObject({ state: { note: "saved at 2" } });
    expect(page.one('[data-testid="block-notice-text"]')).toBeNull();
  });

  it("a new viewer on a message whose revision is already 7 runs at 7 and writes; the same bytes published as revision 8 are a new revision for it, and it goes on writing", async () => {
    const a = await serverAt(7);
    const page = mount(a.url, a.server.accessToken);
    await mounted(page, 7);
    expect(page.stub("ui-1")!.told).toEqual([7]);
    // "Details" says it too (drawn on its timer).
    await until(() => page.one('[data-testid="block-revision-space"]')?.dataset.revision === "7", "the revision in Details");
    expect(page.one('[data-testid="block-revision-space"]')!.textContent).toBe("the interface runs at the server's revision 7");
    expect(await write(page, "w.1", "note", "at 7")).toMatchObject({ type: "accepted" });
    expect(sentAs("w.1")).toBe(7);
    // The agent sends the very same source again: the host's revision 8.
    const before = agentOf(a.server, "a_1").source;
    await reviseByAnother(a, page, 8);
    expect(agentOf(a.server, "a_1").source).toBe(before);
    await mounted(page, 8);
    expect(page.stub("ui-1")!.told).toEqual([7, 8]);
    expect(await write(page, "w.2", "note", "at 8")).toMatchObject({ type: "accepted", state: { note: "at 8" } });
    expect(sentAs("w.2")).toBe(8);
  });

  it("a pane that watched the answer being written: a preview without a revision, then revision 1 when the turn ended, then revision 2 live; it writes under each in turn", async () => {
    const a = await serverOn(tempDir(), 0, undefined, { provider: revising(12, 20) });
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("a to-do list");
    await until(() => (page.stub("ui-1")?.told.length ?? 0) > 0, "the block of the running answer");
    expect(page.stub("ui-1")!.told).toEqual([null]);
    expect(page.one('[data-testid="block"]')!.dataset.input).toBe("stream");
    await page.answered("a_1");
    await mounted(page, 1);
    // The run it watched had no revision; the finished source was then published as the message's.
    expect(page.stub("ui-1")!.told).toEqual([null, 1]);
    expect(page.one('[data-testid="block"]')!.dataset.input).toBe("stream");
    expect(await write(page, "w.1", "note", "at 1")).toMatchObject({ type: "accepted", revision: 1 });
    expect(sentAs("w.1")).toBe(1);
    await reviseByAnother(a, page);
    await mounted(page, 2);
    expect(page.stub("ui-1")!.told).toEqual([null, 1, 2]);
    // The same mounted block (its coordinator, its saved state): it keeps writing, now under 2.
    expect(await write(page, "w.2", "more", "at 2")).toMatchObject({ type: "accepted", revision: 2, state: { note: "at 1", more: "at 2" } });
    expect(sentAs("w.2")).toBe(2);
    expect(page.one('[data-testid="block-notice-text"]')).toBeNull();
  });

  it("withdrawn changes are said from the result's `droppedOperations` by their reason: not from a diagnostic's text, not for an entry that is still in flight, neutrally for a reason the page does not know", async () => {
    const a = await serverOn(tempDir(), 0, undefined, { provider: revising() });
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("a to-do list");
    await page.answered("a_1");
    await mounted(page, 1);
    const stub = page.stub("ui-1")!;
    const text = () => page.one('[data-testid="block-notice-text"]')?.textContent ?? null;
    const result = (droppedOperations: { operationId: string; reason?: string }[]) => ({ status: "ready", effects: [], frame: { envelope: { sourceRevision: 1, runtimeEpoch: 1, frameRevision: 2 }, stats: { nodes: 1 } }, droppedOperations: droppedOperations.map((entry) => ({ operations: [{ op: "set", key: "note", value: "x" }], ...entry })) });
    const tell = (droppedOperations: { operationId: string; reason?: string }[]) => stub.props.onResult(result(droppedOperations), "state", { revisionSpace: "authority", sourceRevision: 1 });

    // Words that look like the session's own, with operation ids in them, and NO structure beside them: not protocol.
    stub.props.onDiagnostics([{ code: "STATE_CONFLICT", phase: "state", message: "the source changed from revision 1 to 2: changes of the previous program that are not confirmed are not carried into the new one; taken back, not sent again: op-held-1, op-held-2" }], { kind: "source" });
    await sleep(200);
    expect(text()).toBeNull();

    // A reason the page does not know (and one that only reads like "replaced"): neutral.
    tell([{ operationId: "op-held-3", reason: "replaced-by-something-new" }]);
    await until(() => text() !== null, "the neutral line");
    expect(text()).toBe("Your change here was withdrawn; it was not saved.");
    // No reason at all (an older session): neutral too.
    tell([{ operationId: "op-held-4" }]);
    await sleep(100);
    expect(text()).toBe("Your change here was withdrawn; it was not saved.");
    // By reason, in a result that changes no revision: said as what the reason says.
    tell([{ operationId: "op-held-5", reason: "source-switched" }]);
    await until(() => text()?.startsWith("This interface was replaced") === true, "the 'replaced' line");
    tell([{ operationId: "op-held-6", reason: "concurrent-state" }]);
    await until(() => text() === "That change was not saved: the saved state was updated first, and the interface now shows what is saved. Nothing was sent to the agent.", "the 'saved state was updated' line");

    // A mixed list: one write that IS out (handed to the bridge, its answer held), and two that never left.
    page.one('[data-testid="block-notice-dismiss"]')!.click();
    await until(() => text() === null, "the line to go");
    sends.holdWrite = true;
    const receipts: { type: string }[] = [];
    stub.props.host.proposeState(set("w.out", "note", "on its way"), (receipt) => receipts.push(receipt as { type: string }));
    await until(() => sends.releaseWrite !== null, "the write, on its way");
    tell([{ operationId: "w.out", reason: "concurrent-state" }]);
    await sleep(150);
    // Only the in-flight one was named: nothing is said (its own answer will speak).
    expect(text()).toBeNull();
    tell([{ operationId: "w.out", reason: "denied" }, { operationId: "op-held-7", reason: "denied" }, { operationId: "op-held-8", reason: "denied" }]);
    await until(() => text() !== null, "the line for the two that never left");
    // One line for what was withdrawn together, by its reason; not "the server refused it" (they were never sent).
    expect(text()).toBe("That change was not saved: the change before it was refused, so this one was never sent. What you entered was put back to what is saved. Nothing was sent to the agent.");
    expect(page.one('[data-testid="block-notice-earlier"]')).toBeNull();
    // The write that was out is answered by its own request: saved. Said nowhere as "not saved".
    sends.releaseWrite!();
    sends.releaseWrite = null;
    await until(() => receipts.length === 1, "its answer");
    expect(receipts[0]).toMatchObject({ type: "accepted" });
    await sleep(150);
    expect(page.one('[data-testid="block-notice-earlier"]')).toBeNull();
    expect(text()).toContain("the change before it was refused");
    // Nothing of the withdrawn ones was ever sent.
    expect(sends.writes.map((input) => input.operationId)).toEqual(["w.out"]);
  });

  it("a change the BRIDGE held and withdrew is said ONCE, by the bridge's reason, also when the session's result names the same change (before it, or after the line was dismissed)", async () => {
    const a = await serverOn(tempDir(), 0, undefined, { provider: revising() });
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("a to-do list");
    await page.answered("a_1");
    await mounted(page, 1);
    const stub = page.stub("ui-1")!;
    const text = () => page.one('[data-testid="block-notice-text"]')?.textContent ?? null;
    const frame = (sourceRevision: number, droppedOperations: { operationId: string; reason: string }[] = []) => ({ status: "ready", effects: [], frame: { envelope: { sourceRevision, runtimeEpoch: 1, frameRevision: 2 }, stats: { nodes: 1 } }, ...(droppedOperations.length ? { droppedOperations: droppedOperations.map((entry) => ({ operations: [{ op: "set", key: "more", value: "held" }], ...entry })) } : {}) });
    const sessionNames = (operationId: string, sourceRevision: number) => stub.props.onResult(frame(sourceRevision, [{ operationId, reason: "source-switched" }]), "state", { revisionSpace: "authority", sourceRevision });

    // One write is out (its request held on the way); a second is handed to the bridge, which holds it behind the first.
    sends.holdWrite = true;
    const receipts = new Map<string, { type: string; reason?: string; draftOperations?: unknown }>();
    stub.props.host.proposeState(set("w.out", "note", "on its way"), (receipt) => receipts.set("w.out", receipt as never));
    await until(() => sends.releaseWrite !== null, "the write, on its way");
    stub.props.host.proposeState(set("w.held", "more", "held"), (receipt) => receipts.set("w.held", receipt as never));
    await sleep(80);
    expect([...receipts.keys()]).toEqual([]);
    // The session names the held change while the bridge still has it: not said here (the bridge will say what becomes of it).
    sessionNames("w.held", 1);
    await sleep(120);
    expect(text()).toBeNull();

    // The surface runs revision 2 of the host's: the bridge withdraws what it held, and says so, with the reason and the draft.
    stub.props.onResult(frame(2), "finish", { revisionSpace: "authority", sourceRevision: 2 });
    expect(receipts.get("w.held")).toMatchObject({ type: "withdrawn", reason: "source-switched", draftOperations: [{ op: "set", key: "more", value: "held" }] });
    await until(() => text() !== null, "the line");
    expect(text()).toBe("This interface was replaced by a newer version while you were using it. What you just did was not saved; try again in the new version. Nothing was sent to the agent.");
    expect(page.one('[data-testid="block-notice-earlier"]')).toBeNull();
    // The person has read it. The session's own list names the same change afterwards: it is the same withdrawal, not a second one.
    page.one('[data-testid="block-notice-dismiss"]')!.click();
    await until(() => text() === null, "the line to go");
    sessionNames("w.held", 2);
    await sleep(150);
    expect(text()).toBeNull();
    expect(page.one('[data-testid="block-notice-earlier"]')).toBeNull();
    // Another change the session withdraws is still said.
    sessionNames("op-other-1", 2);
    await until(() => text() !== null, "another change's line");
    sends.releaseWrite!();
    sends.releaseWrite = null;
    await until(() => receipts.has("w.out"), "the first write's own answer");
    expect(sends.writes.map((input) => input.operationId)).toEqual(["w.out"]);
  });

  it("a second viewer mounted after a revision writes, and both viewers see it", async () => {
    const a = await serverOn(tempDir(), 0, undefined, { provider: revising() });
    const you = mount(a.url, a.server.accessToken);
    await you.ready();
    await you.say("a to-do list");
    await you.answered("a_1");
    await reviseByAnother(a, you);
    await mounted(you, 2);
    // The teammate opens the channel now: the interface is at 2 for them from the start.
    const mate = mount(a.url, a.server.accessToken, "mate");
    await mounted(mate, 2);
    expect(mate.stub("ui-1")!.told).toEqual([2]);
    expect(await write(mate, "mate.1", "note", "from the teammate")).toMatchObject({ type: "accepted", revision: 1 });
    expect(sends.writes.find((input) => input.operationId === "mate.1")?.sourceRevision).toBe(2);
    // The first viewer is pushed it...
    await until(() => you.stub("ui-1")!.pushed.some((push) => push.state?.note === "from the teammate"), "the push to the first viewer");
    // ...and writes on top of it, which the teammate is pushed.
    expect(await write(you, "you.1", "more", "from you")).toMatchObject({ type: "accepted", revision: 2, state: { note: "from the teammate", more: "from you" } });
    await until(() => mate.stub("ui-1")!.pushed.some((push) => push.state?.more === "from you"), "the push to the teammate");
  });

  it("after a server restart a tick in a revised interface is saved: the reconnected pane is still at the host's revision 2", async () => {
    const dir = tempDir();
    const a = await serverOn(dir, 0, undefined, { provider: revising() });
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("a to-do list");
    await page.answered("a_1");
    await reviseByAnother(a, page);
    await mounted(page, 2);
    expect(await write(page, "w.1", "ticked", { one: true })).toMatchObject({ type: "accepted", revision: 1 });

    servers.splice(servers.indexOf(a.server), 1);
    await a.server.close();
    const b = await serverOn(dir, a.port, a.server.accessToken, { provider: revising() });
    expect(agentOf(b.server, "a_1").sourceRevision).toBe(2);
    await until(() => told.server?.link === "live" && !page.box().disabled, "the page to be connected again", 15_000);
    await sleep(300);
    // The same block, not mounted again; the revision it runs at is the message's.
    expect(page.stub("ui-1")!.told.at(-1)).toBe(2);
    const tick = await write(page, "w.2", "ticked", { one: true, two: true });
    expect(tick).toMatchObject({ type: "accepted", revision: 2, state: { ticked: { one: true, two: true } } });
    expect(sentAs("w.2")).toBe(2);
    expect(b.server.app.read("viewer:test", agentOf(b.server, "a_1").surface!)).toMatchObject({ revision: 2, state: { ticked: { one: true, two: true } } });
  });
});

describe("a server that answers and does not accept the page's access token (the real ChannelView, real servers)", () => {
  it("started again with another token: the banner and the composer say that the token was not accepted (not 'can't be reached'), nothing can be sent, and the rows are what they were", async () => {
    const dir = tempDir();
    const a = await serverOn(dir);
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("hello there");
    await page.answered("a_1");
    await until(() => page.all("[data-revealing]").length === 0, "the answer to be revealed");
    const rows = page.all('[data-testid="message"]').map((row) => `${row.dataset.kind}:${row.dataset.sendState ?? ""}:${row.dataset.status ?? ""}`);

    // The operator starts it again on the same data and address, with another token.
    await kill(a.server);
    await serverOn(dir, a.port, "e".repeat(64));
    await until(() => page.one('[data-testid="banner-unreachable"]')?.dataset.access === "refused", "the banner about the token");
    expect(page.one('[data-testid="banner-unreachable"]')!.textContent).toBe("This link's access token was not accepted" + "The server may have been restarted with a new token. Open the page again with the address it printed. Nothing is sent from this page until then; what you did before is not refused by this.");
    // The token is spoken of because THIS refusal is one of authentication (the server's 401), not because it is a refusal.
    expect(page.one('[data-testid="banner-unreachable"]')!.dataset.cause).toBe("authentication");
    expect(page.box().disabled).toBe(true);
    expect(page.one('[data-testid="composer-reason"]')!.textContent).toBe(ACCESS_REFUSED);
    expect(page.one('[data-testid="banner-hold"]')).toBeNull();
    // Nothing that was confirmed is touched by it.
    expect(page.all('[data-testid="message"]').map((row) => `${row.dataset.kind}:${row.dataset.sendState ?? ""}:${row.dataset.status ?? ""}`)).toEqual(rows);
    expect(page.all('[data-testid="message-notice"]')).toEqual([]);
  });

  it("refused by the host's origin rule (the server's own 403), then by a 403 that says nothing: the banner and the composer say THAT cause, never a word of a token or an address; the composer cannot send; with the cause gone they go", async () => {
    const a = await serverOn(tempDir());
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    const connection = views[0]!.connection;
    const banner = () => page.one('[data-testid="banner-unreachable"]');
    const reason = () => page.one('[data-testid="composer-reason"]')?.textContent ?? null;
    const noTokenTalk = () => expect(page.container.textContent).not.toMatch(/token|address/i);

    // A request of the page carries another site's Origin: the server refuses it by its own rule.
    sends.origin = "http://elsewhere.example";
    const refused = await connection.request("GET", "/api/health").then(() => null, (error: { status: number; code: string }) => error);
    expect(refused).toMatchObject({ status: 403, code: "FORBIDDEN_ORIGIN" });
    await until(() => banner()?.dataset.cause === "host-policy", "the banner for the host's rule");
    const policy = accessWords("host-policy");
    expect(banner()!.dataset.access).toBe("refused");
    expect(banner()!.textContent).toBe("The host does not allow this page to submit from here" + "The server only takes requests from where its own rule allows (for this demo: the machine it runs on). Nothing is sent from this page while that is so; what you did before is not refused by this.");
    expect(banner()!.textContent).toBe(policy.bannerTitle + policy.bannerDescription);
    expect(page.box().disabled).toBe(true);
    expect(reason()).toBe("The host does not allow this page to submit from here, so nothing can be sent.");
    expect(page.one('[data-testid="banner-hold"]')).toBeNull();
    noTokenTalk();

    // The cause changes: a refusal that does not say what it is.
    sends.forbid = true;
    await connection.request("GET", "/api/health").catch(() => undefined);
    await until(() => banner()?.dataset.cause === "unknown", "the banner for a refusal of unknown meaning");
    expect(banner()!.textContent).toBe("The server is not taking this page's requests right now" + "It refused one, and did not say why. Nothing is sent from this page until it takes them again; what you did before is not refused by this.");
    expect(page.box().disabled).toBe(true);
    expect(reason()).toBe("This can't be submitted right now; nothing was sent.");
    noTokenTalk();
    expect(page.container.textContent).not.toMatch(/permission|does not allow/);

    // The server takes the page again (asked by the page): the banner goes and the composer is usable.
    sends.forbid = false;
    sends.origin = null;
    expect(await connection.probeAccess()).toBe(true);
    await until(() => banner() === null && !page.box().disabled, "the banner to go and the composer to come back");
    // Under the composer: its ordinary hint again (which one depends on what the page knows of the server), none of the refusal's words.
    for (const cause of ["authentication", "authorization", "host-policy", "unknown"] as const) expect(reason()).not.toBe(accessWords(cause).composer);
  });
});
