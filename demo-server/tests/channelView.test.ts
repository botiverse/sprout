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
interface StubProps {
  surfaceId: string;
  primitivesVersion?: string;
  source?: string;
  host: { proposeState(effect: unknown, reply: (receipt: unknown) => void): void; emitAction(effect: unknown, reply: (receipt: unknown) => void): void };
  onResult(result: unknown, kind: string): void;
}
const surfaces = new Map<string, StubProps>();
/** The surfaces whose finished frame the block has been told of (from then on its coordinator takes writes). */
const finished = new Set<string>();
vi.mock("../../packages/renderer-react/dist/index.js", async () => {
  const actual = { ...(await vi.importActual<Record<string, unknown>>("../../packages/renderer-react/src/sourceStream")), RENDERER_PRIMITIVES_VERSIONS: (await vi.importActual<{ RENDERER_PRIMITIVES_VERSIONS: readonly string[] }>("../../packages/renderer-react/src/portable")).RENDERER_PRIMITIVES_VERSIONS };
  const { createRequire: req } = await import("node:module");
  const { resolve: join } = await import("node:path");
  const R = req(join(import.meta.dirname, "../../demo/src/chat/ChatBlock.tsx"))("react") as { createElement(type: string, props: Record<string, unknown>, ...children: unknown[]): unknown; useEffect(run: () => void, deps: unknown[]): void };
  const SproutSurface = (props: StubProps) => {
    surfaces.set(props.surfaceId, props);
    // As a surface that finished its source: the coordinator's frame.
    R.useEffect(() => void finished.add(props.surfaceId), []);
    R.useEffect(() => props.onResult({ status: "ready", effects: [], frame: { envelope: { sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1 }, stats: { nodes: 1 } } }, "finish"), []);
    return R.createElement("div", { "data-testid": "stub-surface", "data-surface": props.surfaceId, "data-source-length": props.source?.length ?? 0 });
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
  /** The next write of an interface is kept back BEFORE it reaches the server, until `releaseWrite()`. */
  holdWrite: false,
  releaseWrite: null as (() => void) | null,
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
  sends.holdWrite = false;
  sends.releaseWrite = null;
  plainFetch = globalThis.fetch;
  surfaces.clear();
  finished.clear();
  views.length = 0;
  const connect = ServerConnection.prototype.connect;
  vi.spyOn(ServerConnection.prototype, "connect").mockImplementation(function (this: ServerConnection, scopeId, viewerId, onEvent, onStatus) {
    views.push({ connection: this, onEvent: onEvent as never });
    return connect.call(this, scopeId, viewerId, onEvent, onStatus);
  });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  const realFetch = globalThis.fetch;
  // The page asks its own origin ("/api/..."); node's fetch needs the whole address.
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input).startsWith("/") ? base + String(input) : String(input);
    sends.paths.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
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
function mount(url: string, token: string) {
  base = url;
  told.server = null;
  (globalThis as unknown as { jsdom: { reconfigure(options: { url: string }): void } }).jsdom.reconfigure({ url: `${url}/#token=${token}` });
  const container = document.createElement("div");
  document.body.append(container);
  const Page = () => {
    const [streaming, setStreaming] = React.useState(true);
    const props: ChannelViewProps = { role: "you", engine: {} as never, split: false, streaming, onStreaming: setStreaming, onServer: (info) => void (told.server = info) };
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
      await until(() => one('[data-testid="pane-you"]')?.dataset.loaded !== undefined && !box().disabled, "the channel to be loaded and the composer usable");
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

    // What a guest's Submit handler does: two keys in one write. Refused by the page, whole.
    // The page mounts every surface with the host's one choice of primitives (wire.ts).
    expect(surfaces.get("ui-1")!.primitivesVersion).toBe("portable-primitives/2");
    const host = surfaces.get("ui-1")!.host;
    const write = (operationId: string, operations: [string, unknown][]) => {
      const receipts: { type: string; code?: string }[] = [];
      host.proposeState({ type: "proposeState", surfaceId: "ui-1", surfaceGeneration: 1, sourceRevision: 1, operationId, baseRevision: 0, operations: operations.map(([key, value]) => ({ op: "set", key, value })) }, (receipt) => receipts.push(receipt as { type: string }));
      return receipts;
    };
    expect(write("w.1", [["savedNote", "my text"], ["submitted", true]])).toMatchObject([{ type: "denied", code: "UNSUPPORTED_CAPABILITY" }]);
    await until(() => region.dataset.shown === "", "the line");
    expect(page.one('[data-testid="block-notice"]')).toBe(region);
    const text = page.one('[data-testid="block-notice-text"]')!.textContent!;
    expect(text).toBe("That change was not saved: this interface tried something this page does not support. What you entered was put back to what is saved. Nothing was sent to the agent.");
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

    // Refused again; the next write this page can save (another request of the person, a moment later) clears it.
    write("w.2", [["a", 1], ["b", 2]]);
    await until(() => region.dataset.shown === "", "the line again");
    await sleep(100);
    const saved = write("w.3", [["note", "kept"]]);
    await until(() => saved.length === 1, "the write");
    expect(saved[0]).toMatchObject({ type: "accepted" });
    await until(() => region.dataset.shown === undefined, "the line to go with the saved write");
    expect(region.textContent).toBe("");
    expect(a.server.app.read("viewer:test", agentOf(a.server, "a_1").surface!)).toMatchObject({ state: { note: "kept" } });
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
    await until(() => page.one('[data-testid="block-hold"]') !== null || receipts.length > 0, "the block's line or an answer");
    expect({ receipts, banner: page.one('[data-testid="banner-hold"]')?.dataset.hold ?? null, halted: a.server.notReady?.code ?? null }).toEqual({ receipts: [], banner: "halted", halted: "DURABILITY_UNCONFIRMED" });
    faults.fsync = undefined;
    expect(page.one('[data-testid="block-hold"]')!.textContent).toBe("Unconfirmed: the server stopped before it confirmed your last change here. It may or may not be saved. It is settled when the server is back.");
    // Not a refusal, and nothing was answered to the interface: it shows the change as the person made it.
    expect(page.one('[data-testid="block-notice-text"]')).toBeNull();
    expect(receipts).toEqual([]);
    expect(page.one('[data-testid="banner-hold"]')).not.toBeNull();

    servers.splice(servers.indexOf(a.server), 1);
    await a.server.close();
    const b = await serverOn(dir, a.port, a.server.accessToken, { fs: faultFs({}) });
    // The same request (its id) is answered by the server that is back: the line goes with its receipt.
    await until(() => receipts.length === 1 && page.one('[data-testid="block-hold"]') === null, "the write to be settled", 20_000);
    expect(receipts[0]).toMatchObject({ type: "accepted" });
    expect(b.server.app.read("viewer:test", agentOf(b.server, "a_1").surface!)).toMatchObject({ state: { note: "kept or not" } });
  });
});

// ---- the server's source authority ------------------------------------------------------------

describe("an interface and the source the server holds for it (the real ChannelView and ChatBlock; the interface itself is a stub)", () => {
  const set = (operationId: string, key: string, value: unknown) => ({ type: "proposeState", surfaceId: "ui-1", surfaceGeneration: 1, sourceRevision: 1, operationId, baseRevision: 0, operations: [{ op: "set", key, value }] });
  const writes = () => sends.paths.filter((path) => path === "POST /api/state/propose").length;
  /** The scripted agent, and for "restyle" a new version of the interface the message is about. */
  const revising = (): ModelProvider => {
    const scripted = new ScriptedProvider({ chunkSize: 40, delayMs: 2 });
    return { name: "scripted", model: null, runTurn: async (turn, io) => {
      if (turn.kind === "generate" && /restyle/.test(turn.prompt ?? "")) return void io.text(`Restyled.\n\n\`\`\`genui id=${turn.surfaceId}\n${TODO_SOURCE_REVISED}\`\`\`\n`);
      return scripted.runTurn(turn, io);
    } };
  };
  /** Another viewer sends a message about a_1 that makes the server publish a new version of its interface. */
  const reviseByAnother = async (a: Awaited<ReturnType<typeof serverOn>>, page: ReturnType<typeof mount>) => {
    const sent = await plainFetch(`${a.url}/api/chat/send`, { method: "POST", headers: { "content-type": "application/json", "x-sprout-token": a.server.accessToken }, body: JSON.stringify({ viewerId: "mate-other", scopeId: "channel-generative-ui", clientMessageId: "m-another-viewer-0001", text: "restyle it", target: { messageId: "a_1" } }) });
    expect(sent.status).toBe(200);
    await until(() => agentOf(a.server, "a_1").sourceRevision === 2, "the server's new version");
    // The page has it too: the block is given the new source.
    await until(() => Number(page.one('[data-testid="stub-surface"]')?.dataset.sourceLength) === agentOf(a.server, "a_1").source!.length, "the new version on the page");
  };

  it("while its message is still being written nothing a person does in the block is sent: no request leaves the page, and the block says why; once it is finished a write is saved", async () => {
    const a = await serverOn(tempDir(), 0, undefined, { provider: new ScriptedProvider({ chunkSize: 12, delayMs: 25 }) });
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("a to-do list");
    await until(() => finished.has("ui-1") && page.one('[data-testid="message"][data-kind="agent"]')?.dataset.status === "running", "the block of the running answer");
    expect(agentOf(a.server, "a_1")).toMatchObject({ status: "running", sourceRevision: 0 });
    const host = surfaces.get("ui-1")!.host;
    const receipts: unknown[] = [];
    host.proposeState(set("w.1", "note", "too early"), (receipt) => receipts.push(receipt));
    host.emitAction({ type: "emitAction", surfaceId: "ui-1", surfaceGeneration: 1, sourceRevision: 1, action: "reply", requestId: "r.1", expectedStateRevision: 0, payload: { text: "summarize" } }, (receipt) => receipts.push(receipt));
    expect(receipts).toEqual([{ type: "denied", operationId: "w.1", code: "PREVIEW_NOT_FINISHED" }, { requestId: "r.1", status: "not sent: PREVIEW_NOT_FINISHED" }]);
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

  it("a write the server calls stale although no new version arrived since it was made is not blamed on a replacement: 'cannot save changes right now', and nothing is sent again", async () => {
    const a = await serverOn(tempDir(), 0, undefined, { provider: revising() });
    const page = mount(a.url, a.server.accessToken);
    await page.ready();
    await page.say("a to-do list");
    await page.answered("a_1");
    await until(() => finished.has("ui-1"), "the block");
    const host = surfaces.get("ui-1")!.host;
    const first: { type: string }[] = [];
    host.proposeState(set("w.1", "note", "saved in version 1"), (receipt) => first.push(receipt as { type: string }));
    await until(() => first.length === 1, "the first write");
    expect(first[0]).toMatchObject({ type: "accepted" });
    await reviseByAnother(a, page);
    // The stub interface goes on saying source revision 1 (as a surface that numbers its sources itself does on a message at 2).
    const second: { type: string; code?: string }[] = [];
    host.proposeState(set("w.2", "note", "made after the new version"), (receipt) => second.push(receipt as { type: string }));
    await until(() => second.length === 1, "the server's answer");
    expect(second[0]).toMatchObject({ type: "denied", code: "STALE_EVENT" });
    await until(() => page.one('[data-testid="block-notice-text"]') !== null, "the block's line");
    expect(page.one('[data-testid="block-notice-text"]')!.textContent).toBe("This interface cannot save changes right now. What you entered was put back to what is saved. Nothing was sent to the agent.");
    await sleep(700);
    expect(writes()).toBe(2);
    expect(a.server.app.read("viewer:test", agentOf(a.server, "a_1").surface!)).toMatchObject({ revision: 1, state: { note: "saved in version 1" } });
  });

  // These need the surface to be told the host's source revision (the renderer's new
  // `sourceRevision` entry point; ChatBlock passes only the source today). Until that is
  // wired, a pane mounted on a message that is already at revision 2 sends revision 1.
  it.todo("a pane mounted on a message already at source revision 2 writes successfully");
  it.todo("a second viewer mounted after a revision writes, and both viewers see it");
  it.todo("after a server restart a tick in a revised interface is saved");
  it.todo("a live pane that received revision 2 keeps writing");
});
