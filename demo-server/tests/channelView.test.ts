// @vitest-environment jsdom
// The chat page's real ChannelView (and under it MessageRow, ChatBlock, the composer, the
// page's connection, log, feeds and host adapter), mounted with the page's own React and
// raft-ui in a jsdom document, against real demo servers on a loopback port.
//
// What is NOT real here: the generated interface itself. SproutSurface is replaced by a stub
// (no engine, no guest, nothing drawn in the frame) that hands this file the host adapters
// the block gave it, so a test can do what a guest's handler would do (a write of two keys).
// And jsdom lays nothing out: no sizes, no scrolling, no styles. Those are a browser's to show.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelViewProps } from "../../demo/src/chat/ChannelView";
import { ChannelView } from "../../demo/src/chat/ChannelView";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import type { ChatAgentMessage, ChatMessage } from "../src/wire";
import { cleanDirs, tempDir } from "./helpers";

// The generated interface: a stub that keeps the props the block gave it (see the header).
interface StubProps {
  surfaceId: string;
  primitivesVersion?: string;
  source?: string;
  host: { proposeState(effect: unknown, reply: (receipt: unknown) => void): void };
  onResult(result: unknown, kind: string): void;
}
const surfaces = new Map<string, StubProps>();
vi.mock("../../packages/renderer-react/dist/index.js", async () => {
  const actual = { ...(await vi.importActual<Record<string, unknown>>("../../packages/renderer-react/src/sourceStream")), RENDERER_PRIMITIVES_VERSIONS: (await vi.importActual<{ RENDERER_PRIMITIVES_VERSIONS: readonly string[] }>("../../packages/renderer-react/src/portable")).RENDERER_PRIMITIVES_VERSIONS };
  const { createRequire: req } = await import("node:module");
  const { resolve: join } = await import("node:path");
  const R = req(join(import.meta.dirname, "../../demo/src/chat/ChatBlock.tsx"))("react") as { createElement(type: string, props: Record<string, unknown>, ...children: unknown[]): unknown; useEffect(run: () => void, deps: unknown[]): void };
  const SproutSurface = (props: StubProps) => {
    surfaces.set(props.surfaceId, props);
    // As a surface that finished its source: the coordinator's frame.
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
};
let base = "";

beforeEach(() => {
  sends.bodies = [];
  sends.lose = 0;
  sends.hold = false;
  sends.release = null;
  surfaces.clear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  const realFetch = globalThis.fetch;
  // The page asks its own origin ("/api/..."); node's fetch needs the whole address.
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input).startsWith("/") ? base + String(input) : String(input);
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
  for (const server of servers.splice(0)) await server.kill();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  cleanDirs();
});

async function serverOn(dataDir: string, port = 0, accessToken?: string) {
  const server = createDemoServer({ dataDir, provider: new ScriptedProvider({ chunkSize: 40, delayMs: 2 }), ...(accessToken ? { accessToken } : {}) });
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
function mount(url: string, token: string) {
  base = url;
  (globalThis as unknown as { jsdom: { reconfigure(options: { url: string }): void } }).jsdom.reconfigure({ url: `${url}/#token=${token}` });
  const container = document.createElement("div");
  document.body.append(container);
  const Page = () => {
    const [streaming, setStreaming] = React.useState(true);
    const props: ChannelViewProps = { role: "you", engine: {} as never, split: false, streaming, onStreaming: setStreaming };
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
    await until(() => surfaces.has("ui-1") && page.one('[data-testid="block-notice"]') !== null, "the block");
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
