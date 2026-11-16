// @vitest-environment jsdom
// A block that leaves the program its work was made in while a write is out, and links in
// a preview, with NOTHING stubbed between the click and the server: the real ChatBlock,
// the real SproutSurface, session and QuickJS guest, the page's bridge and connection, a
// real server. Clicks are real DOM clicks in the drawn interface. This file only holds an
// HTTP answer (or request) back and counts what leaves the page.
// (bridgeSwitch.test.ts drives the bridge directly; this is the same through the surface.)
//
// Two things a test in jsdom has to supply: the built packages the page imports
// (packages/*/dist), and "trusted" input: jsdom cannot make an event the browser calls
// trusted, so the listeners the bridge puts on the block for gestures are handed the
// click with isTrusted true (TRUSTED below). Nothing else is helped along.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatBlock } from "../../demo/src/chat/ChatBlock";
import type { ChatBlockProps } from "../../demo/src/chat/ChatBlock";
import { FeedRegistry } from "../../demo/src/chat/surfaceFeed";
import { ServerConnection } from "../../demo/src/serverClient";
import { createSourceStream } from "../../packages/renderer-react/src/sourceStream";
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
interface Engine {
  prepare(): Promise<unknown>;
}
const built = (name: string) => import(/* @vite-ignore */ resolve(import.meta.dirname, `../../packages/${name}/dist/index.js`));
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const TRUSTED = new Set(["click", "input", "change", "keydown", "pointerup"]);

interface Sent {
  path: string;
  id: string;
  sourceRevision: number;
  /** "init": the program's own create-if-absent; "set": a person's change; "action". */
  what: "init" | "set" | "action";
}
/** Every write and action that left the page, in order. */
let sent: Sent[] = [];
/** Hold the next person's write: its ANSWER (the server has applied it), or the REQUEST (the server has not seen it). */
const hold = { answer: false, request: false, release: null as (() => void) | null };
const servers: DemoServer[] = [];
const unmounts: (() => void)[] = [];
let engine: unknown;
beforeAll(async () => {
  engine = await ((await built("session")) as Engine).prepare();
});
beforeEach(() => {
  sent = [];
  hold.answer = hold.request = false;
  hold.release = null;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path !== "/api/state/propose" && path !== "/api/action") return realFetch(input as string, init);
    const body = (JSON.parse(String(init?.body)) as { input: { operationId?: string; requestId?: string; sourceRevision: number; operations?: { op: string }[] } }).input;
    const what = path === "/api/action" ? "action" : body.operations?.[0]?.op === "init" ? "init" : "set";
    sent.push({ path, id: body.operationId ?? body.requestId ?? "", sourceRevision: body.sourceRevision, what });
    const waitHere = () => new Promise<void>((release) => (hold.release = release));
    if (what === "set" && hold.request) {
      hold.request = false;
      await waitHere();
    }
    const answer = await realFetch(input as string, init);
    if (what === "set" && hold.answer) {
      hold.answer = false;
      await waitHere();
    }
    return answer;
  });
  vi.stubGlobal("requestAnimationFrame", (callback: (at: number) => void) => setTimeout(() => callback(performance.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined })) as unknown as typeof window.matchMedia;
  // "Trusted" input (see the header): only for capture listeners of the gesture events, which are the bridge's.
  const add = EventTarget.prototype.addEventListener;
  vi.spyOn(EventTarget.prototype, "addEventListener").mockImplementation(function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
    if (options === true && TRUSTED.has(type) && typeof listener === "function") {
      const inner = listener;
      return add.call(this, type, (event: Event) => inner(new Proxy(event, { get: (target, key) => (key === "isTrusted" ? true : Reflect.get(target, key, target)) })), options);
    }
    return add.call(this, type, listener, options);
  });
});
afterEach(async () => {
  hold.release?.();
  for (const unmount of unmounts.splice(0)) unmount();
  for (const server of servers.splice(0)) await server.kill();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  cleanDirs();
});
const until = async (test: () => boolean, what: string, container?: HTMLElement) => {
  const deadline = Date.now() + 10_000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${container?.innerHTML.slice(0, 1500) ?? ""}`);
    await sleep(10);
  }
};

/** A form whose Submit handler sets two keys and calls the agent, in one handler (the shape that used to lose the person's text). */
const FORM_SOURCE = `export default function Form() {
  const [savedNote, setSavedNote] = useSharedState("savedNote", "");
  const [submitted, setSubmitted] = useSharedState("submitted", false);
  return (
    <Stack gap="sm">
      <Text>{submitted ? "Submitted: " + savedNote : "Not submitted yet."}</Text>
      <Button variant="primary" onClick={() => { setSavedNote("my text"); setSubmitted(true); raft.reply("summarize"); }}>Submit</Button>
    </Stack>
  );
}
`;

/** A real server with the to-do list (or, `first` "a form", the form above) as its first message's interface, at source revision 1. */
async function server(first = "a to-do list") {
  const scripted = new ScriptedProvider({ chunkSize: 60, delayMs: 1 });
  const provider: ModelProvider = { name: "scripted", model: null, runTurn: async (turn, io) => {
    if (turn.kind === "generate" && /restyle/.test(turn.prompt ?? "")) return void io.text(`Restyled.\n\n\`\`\`genui id=${turn.surfaceId}\n${TODO_SOURCE_REVISED}\`\`\`\n`);
    if (turn.kind === "generate" && /a form/.test(turn.prompt ?? "")) return void io.text(`A form.\n\n\`\`\`genui id=${turn.surfaceId}\n${FORM_SOURCE}\`\`\`\n`);
    return scripted.runTurn(turn, io);
  } };
  const made = createDemoServer({ dataDir: tempDir(), provider });
  servers.push(made);
  const { url } = await made.listen(0);
  const headers = { "content-type": "application/json", "x-sprout-token": made.accessToken };
  const owner = () => made.app.messages(SCOPE).find((m): m is ChatAgentMessage => m.kind === "agent" && m.id === "a_1")!;
  let n = 0;
  const say = async (text: string, target?: string) => {
    const response = await fetch(`${url}/api/chat/send`, { method: "POST", headers, body: JSON.stringify({ viewerId: "mate-other", scopeId: SCOPE, clientMessageId: `m-other-message-000${++n}`, text, ...(target ? { target: { messageId: target } } : {}) }) });
    expect(response.status).toBe(200);
    const id = ((await response.json()) as { agentMessage: { id: string } }).agentMessage.id;
    await until(() => made.app.messages(SCOPE).some((m) => m.id === id && m.kind === "agent" && m.status === "done"), `the answer ${id}`);
    await made.app.idle();
  };
  await say(first);
  expect(owner().sourceRevision).toBe(1);
  return { server: made, url, owner, say, read: () => made.app.read("viewer:test", owner().surface!), actions: () => made.app.messages(SCOPE).filter((m) => m.kind === "agent" && m.cause.kind === "action").length };
}

/** The real ChatBlock of a message. `links`: what reached the page's link gate. */
function mountBlock(url: string, token: string | null, message: ChatAgentMessage, connect = true) {
  const connection = new ServerConnection(url, token);
  // `connect` false: a page whose event stream is behind (it gets no snapshot of others' writes); its requests still work.
  const stop = token && connect ? connection.connect(SCOPE, "you-test", () => undefined, () => undefined) : () => undefined;
  const registry = new FeedRegistry(createSourceStream as never);
  const links: [string, string][] = [];
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (next: ChatAgentMessage) => {
    registry.sync([next]);
    const props: ChatBlockProps = { engine: engine as never, message: next, input: registry.input(next.id), connection, viewerId: "you-test", host: { resolveResource: () => null, openLink: (to, info) => void links.push([to, info.from]) }, autoLive: true };
    root.render(React.createElement(ChatBlock, props));
  };
  render(message);
  unmounts.push(() => (root.unmount(), stop()));
  const data = (testid: string) => container.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
  return {
    container, render, registry, links, data,
    boxes: () => [...container.querySelectorAll<HTMLElement>('[role="checkbox"]')],
    button: (label: string) => [...container.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === label)!,
    revision: () => data("block-revision-space")?.dataset.revision ?? null,
    space: () => container.querySelector("[data-sprout-frame]")?.getAttribute("data-sprout-revision-space") ?? null,
    line: () => data("block-notice-text")?.textContent ?? null,
    earlier: () => data("block-notice-earlier")?.textContent ?? null,
  };
}
type Block = ReturnType<typeof mountBlock>;
const people = () => sent.filter((request) => request.what !== "init").map((request) => `${request.what}@${request.sourceRevision}`);

/**
 * At revision 1: one tick is sent and held (`how`), a second tick and "Ask the agent to
 * summarize" are made behind it. Returns when exactly the first tick has left the page.
 */
async function queueBehindHeldTick(a: Awaited<ReturnType<typeof server>>, block: Block, how: "answer" | "request") {
  await until(() => block.revision() === "1" && block.boxes().length === 4, "the interface at revision 1", block.container);
  await until(() => (a.read()?.revision ?? 0) === 1, "the initialised state");
  hold[how] = true;
  block.boxes()[0]!.click();
  await until(() => hold.release !== null, "the first tick, held");
  block.boxes()[1]!.click();
  block.button("Ask the agent to summarize").click();
  await sleep(150);
  expect(people()).toEqual(["set@1"]);
  expect(a.actions()).toBe(0);
}
const REPLACED = "This interface was replaced by a newer version while you were using it. What you just did was not saved; try again in the new version. Nothing was sent to the agent.";
const EARLIER_ACTION = "An earlier request was not sent to the agent: this interface was replaced by a newer version while you were using it. Try again in the new version.";

describe("one click that saves and submits (real surface, session, guest, shared bridge, server)", () => {
  it("a Submit handler that sets two keys and calls raft.reply: ONE request, both keys saved with the action, the agent answers once, and the block says nothing", async () => {
    const a = await server("a form");
    const block = mountBlock(a.url, a.server.accessToken, a.owner());
    await until(() => block.revision() === "1" && block.button("Submit") !== undefined, "the form", block.container);
    await until(() => (a.read()?.revision ?? 0) === 1, "the initialised state");
    expect(a.read()).toMatchObject({ state: { savedNote: "", submitted: false } });

    block.button("Submit").click();
    await until(() => a.actions() === 1, "the action at the server", block.container);
    // One request left the page for that click: the action, carrying the save.
    expect(sent.filter((request) => request.what !== "init").map((request) => `${request.path} ${request.what}@${request.sourceRevision}`)).toEqual(["/api/action action@1"]);
    await a.server.app.idle();
    // Both keys are saved (one revision for the click; the agent's own summary is the next), and the interface shows them.
    expect(a.read()).toMatchObject({ state: { savedNote: "my text", submitted: true } });
    await until(() => block.container.textContent!.includes("Submitted: my text"), "the saved text in the interface", block.container);
    // The agent was told once.
    expect(a.server.app.messages(SCOPE).filter((m) => m.kind === "agent" && m.cause.kind === "action").map((m) => m.kind === "agent" && m.status)).toEqual(["done"]);
    expect(block.line()).toBeNull();
    expect(block.earlier()).toBeNull();
    // A second press is its own request, not a repeat of the first.
    block.button("Submit").click();
    await until(() => a.actions() === 2, "the second action", block.container);
    await a.server.app.idle();
    expect(sent.filter((request) => request.what === "action")).toHaveLength(2);
  });
});

describe("authority 1 -> authority 2 through the real surface, with a write out and work behind it", () => {
  it("the first tick's ANSWER is late: it was saved under 1 and is recorded; the second tick and the action never leave and are said; the next tick goes out under 2", async () => {
    const a = await server();
    const block = mountBlock(a.url, a.server.accessToken, a.owner());
    await queueBehindHeldTick(a, block, "answer");
    // The server has the first tick (revision 2 of the state); the page has not been told.
    expect(a.read()).toMatchObject({ revision: 2, state: { done: { "Draft the spec": true } } });

    // Someone's message makes the server publish version 2 of the interface; the block is given the message as it is now.
    await a.say("restyle it", "a_1");
    expect(a.owner().sourceRevision).toBe(2);
    block.render(a.owner());
    await until(() => block.revision() === "2", "the interface at revision 2", block.container);
    // Said at once, before the first tick's answer: the second tick (it never became a request).
    await until(() => block.line() !== null, "the block's line", block.container);
    expect(block.line()).toBe(REPLACED);
    // ...and the action, AT the switch too (the bridge's "not sent: SOURCE_SWITCHED"): the first tick's answer is still held.
    await until(() => block.earlier() !== null, "the action's line", block.container);
    expect(hold.release).not.toBeNull();
    expect(block.earlier()).toBe(EARLIER_ACTION);
    // Why it was not sent is the newer version. Nothing claims that a change was not saved because of it, or that the server refused anything.
    expect(`${block.line()} ${block.earlier()}`).not.toMatch(/the change it came with was not saved|refused/);
    expect(people()).toEqual(["set@1"]);

    hold.release!();
    hold.release = null;
    await sleep(800);
    // The first tick's own answer (saved under 1) changes neither line: what was saved and why the action was not sent are separate statements.
    expect(block.line()).toBe(REPLACED);
    expect(block.earlier()).toBe(EARLIER_ACTION);
    // Exactly one request of the person's was ever sent; no action reached the server; the second tick is nowhere.
    expect(people()).toEqual(["set@1"]);
    expect(a.actions()).toBe(0);
    expect(a.read()).toMatchObject({ revision: 2, state: { done: { "Draft the spec": true } } });
    // The new version shows what the first tick saved, and not the second.
    await until(() => block.boxes()[0]?.getAttribute("aria-checked") === "true", "the saved tick in version 2", block.container);
    expect(block.boxes()[1]!.getAttribute("aria-checked")).toBe("false");
    expect(block.container.textContent).toContain("Shared to-do list (revised by the agent)");

    // A tick in version 2: sent under 2, saved; the lines go.
    block.boxes()[2]!.click();
    await until(() => (a.read()?.revision ?? 0) === 3, "the tick in version 2", block.container);
    expect(a.read()).toMatchObject({ state: { done: { "Draft the spec": true, "Write the renderer": true } } });
    expect(people()).toEqual(["set@1", "set@2"]);
    await until(() => block.line() === null && block.earlier() === null, "the lines to go", block.container);
  });

  it("the first tick's REQUEST is late: the server sees it after version 2 and refuses it as stale; nothing of that click or the ones behind it is saved or sent again", async () => {
    const a = await server();
    const block = mountBlock(a.url, a.server.accessToken, a.owner());
    await queueBehindHeldTick(a, block, "request");
    expect(a.read()).toMatchObject({ revision: 1 });

    await a.say("restyle it", "a_1");
    block.render(a.owner());
    await until(() => block.revision() === "2", "the interface at revision 2", block.container);
    await until(() => block.line() !== null, "the block's line", block.container);
    expect(block.line()).toBe(REPLACED);

    // Now the request reaches the server, with the envelope it left with: revision 1.
    hold.release!();
    hold.release = null;
    await sleep(800);
    expect(people()).toEqual(["set@1"]);
    expect(a.actions()).toBe(0);
    expect(a.read()).toMatchObject({ revision: 1, state: { done: {} } });
    expect(block.boxes().map((box) => box.getAttribute("aria-checked"))).toEqual(["false", "false", "false", "false"]);
    // Still said, and as a replacement.
    expect(`${block.line()} ${block.earlier()}`).toContain("replaced by a newer version");

    block.boxes()[3]!.click();
    await until(() => (a.read()?.revision ?? 0) === 2, "a tick in version 2", block.container);
    expect(a.read()).toMatchObject({ state: { done: { "Run it on a phone": true } } });
    expect(people()).toEqual(["set@1", "set@2"]);
  });
});

describe("a change the session withdrew before it was ever sent is said by the session's own reason (real surface, session, bridge, server)", () => {
  const CONFLICT = "That change was not saved: the saved state was updated first, and the interface now shows what is saved. Nothing was sent to the agent.";
  const EARLIER_CONFLICT = "An earlier change was not saved: the saved state was updated first, and the interface now shows what is saved.";
  /** At revision 1: the first tick's REQUEST is held before the server sees it; a second tick is made behind it (the session holds it). */
  const twoTicks = async (a: Awaited<ReturnType<typeof server>>, block: Block) => {
    await until(() => block.revision() === "1" && block.boxes().length === 4, "the interface at revision 1", block.container);
    await until(() => (a.read()?.revision ?? 0) === 1, "the initialised state");
    hold.request = true;
    block.boxes()[0]!.click();
    await until(() => hold.release !== null, "the first tick, held");
    block.boxes()[1]!.click();
    await sleep(100);
    expect(people()).toEqual(["set@1"]);
    expect(block.line()).toBeNull();
  };
  /** Someone else's write, straight into the server. */
  const another = (a: Awaited<ReturnType<typeof server>>) =>
    expect(a.server.app.propose("viewer:mate-other", { identity: a.owner().surface!, sourceRevision: a.owner().sourceRevision, expectedRevision: 1, operationId: "other.1", operations: [{ op: "set", key: "note", value: "from another viewer" }] })).toMatchObject({ kind: "accepted", revision: 2 });
  const release = async () => {
    hold.release!();
    hold.release = null;
    await sleep(700);
  };

  it('"concurrent-state": another viewer\'s write arrives while one tick is out and a second waits behind it: the second is said at once (it never leaves); the first is said by its own answer', async () => {
    const a = await server();
    const block = mountBlock(a.url, a.server.accessToken, a.owner());
    await twoTicks(a, block);
    another(a);
    // The snapshot reaches this pane: the held tick is withdrawn. The tick that is out is NOT spoken of yet.
    await until(() => block.line() !== null, "the block's line", block.container);
    expect(block.line()).toBe(CONFLICT);
    expect(block.earlier()).toBeNull();
    expect(people()).toEqual(["set@1"]);
    // Its request reaches the server now and is answered: a conflict. Said as the earlier click's.
    await release();
    expect(block.line()).toBe(CONFLICT);
    expect(block.earlier()).toBe(EARLIER_CONFLICT);
    expect(people()).toEqual(["set@1"]);
    expect(a.read()).toMatchObject({ revision: 2, state: { done: {}, note: "from another viewer" } });
    expect(block.boxes().map((box) => box.getAttribute("aria-checked"))).toEqual(["false", "false", "false", "false"]);
  });

  it('"conflict": the tick that is out is answered with a conflict (this page had not been sent the other write): the tick behind it goes with it, and each is said once', async () => {
    const a = await server();
    const block = mountBlock(a.url, a.server.accessToken, a.owner(), false);
    await twoTicks(a, block);
    another(a);
    await sleep(150);
    // No snapshot came (the page's events are behind): nothing is said yet.
    expect(block.line()).toBeNull();
    await release();
    // The answer: a conflict. The held tick is withdrawn by it (said first, as the later click), the answered one by its receipt.
    expect(block.line()).toBe(CONFLICT);
    expect(block.earlier()).toBe(EARLIER_CONFLICT);
    expect(people()).toEqual(["set@1"]);
    expect(a.read()).toMatchObject({ revision: 2, state: { done: {}, note: "from another viewer" } });
  });

  it('"denied": the tick that is out is refused by the server: the tick behind it was never sent and is said as that, the refused one by its own answer', async () => {
    const a = await server();
    const block = mountBlock(a.url, a.server.accessToken, a.owner());
    await twoTicks(a, block);
    // The server publishes version 2; this block has not been given it (the message has not reached the page yet).
    await a.say("restyle it", "a_1");
    await release();
    expect(block.line()).toBe("That change was not saved: the change before it was refused, so this one was never sent. What you entered was put back to what is saved. Nothing was sent to the agent.");
    // The refused one: the server called it stale, and no new version has reached this page: not "replaced".
    expect(block.earlier()).toBe("An earlier change was not saved: this interface could not save changes then.");
    expect(people()).toEqual(["set@1"]);
    expect(a.read()).toMatchObject({ revision: 1, state: { done: {} } });
  });
});

describe("authority -> preview through the real surface (NOT a transition the page makes: the stream handle is reset by this test)", () => {
  it("a published block whose handle starts a new run without a revision: the action behind the held tick is not sent, only the first tick ever left, and after publication a new tick works", async () => {
    const a = await server();
    // A viewer who watched the answer: the block's input is the stream handle, published as revision 1.
    const text = a.owner().text;
    const running: ChatAgentMessage = { ...a.owner(), status: "running", text: text.slice(0, text.indexOf("```genui") + 40), sourceRevision: 0 };
    delete running.source;
    const block = mountBlock(a.url, a.server.accessToken, running);
    await until(() => block.space() === "preview", "the watched preview", block.container);
    block.render(a.owner());
    await queueBehindHeldTick(a, block, "answer");
    const input = block.registry.input("a_1");
    expect(input.kind).toBe("stream");
    const stream = input.kind === "stream" ? input.stream : null;

    // No code of the page does this to a published block (see the report): a new run without a revision.
    stream!.reset();
    await until(() => block.space() === "preview", "the block as a preview again", block.container);
    await until(() => block.line() !== null, "the block's line", block.container);
    expect(block.line()).toBe("Nothing was sent to the agent: this interface is still being written, and nothing is saved or sent until it is finished. What is saved in this interface was not changed.");

    hold.release!();
    hold.release = null;
    await sleep(800);
    expect(people()).toEqual(["set@1"]);
    expect(a.actions()).toBe(0);
    expect(a.read()).toMatchObject({ revision: 2, state: { done: { "Draft the spec": true } } });

    // Published again as revision 1: a new program, bound to it; a tick is saved on top of the first one.
    stream!.appendSource(TODO_SOURCE, 0);
    stream!.finishSource({ length: TODO_SOURCE.length });
    expect(stream!.publish(1, { length: TODO_SOURCE.length })).toBe(true);
    await until(() => block.space() === "authority" && block.boxes()[0]?.getAttribute("aria-checked") === "true", "the published interface with the saved tick", block.container);
    block.boxes()[2]!.click();
    await until(() => (a.read()?.revision ?? 0) === 3, "a tick after the publication", block.container);
    expect(a.read()).toMatchObject({ state: { done: { "Draft the spec": true, "Write the renderer": true } } });
    expect(people()).toEqual(["set@1", "set@1"]);
  });
});

describe("links in a preview, through the real surface", () => {
  // (The chat page draws under portable/1 with the raft-ui catalog: a link is the catalog's
  // Link. A plain <a> is not an element of that profile at all; it is in the source to show that.)
  const LINKS = `export default function Links() {
  return (
    <Stack gap="sm">
      <a href="https://example.com/plain">A plain anchor</a>
      <Link href="https://example.com/catalog">A catalog link</Link>
      <Button onClick={() => raft.openLink("https://example.com/guest")}>Open from the program</Button>
    </Stack>
  );
}
`;
  const message = (more: Partial<ChatAgentMessage>): ChatAgentMessage => ({ kind: "agent", id: "a_1", seq: 2, version: 1, at: 1000, turnId: "gen_1", cause: { kind: "generate", userMessageId: "u_1" }, status: "running", text: "", tools: [], delivery: "stream", provider: "scripted", surface: { scopeId: SCOPE, surfaceId: "ui-1", surfaceGeneration: 1, stateSchemaVersion: 1 }, sourceRevision: 0, ...more });
  const TEXT = `Two links.\n\n\`\`\`genui id=ui-1\n${LINKS}\`\`\`\n`;

  it("while the answer is written the link has no address and neither a click on it nor the program's own raft.openLink reaches the page; once it is published the link has its address and both go to the page's gate, which opens nothing by itself", async () => {
    const opened = vi.spyOn(window, "open").mockImplementation(() => null);
    // The whole program has arrived, the closing fence has not: still a preview.
    const block = mountBlock("", null, message({ text: TEXT.slice(0, TEXT.lastIndexOf("```")) }));
    const anchors = () => [...block.container.querySelectorAll<HTMLAnchorElement>("[data-sprout-tree] a")];
    await until(() => anchors().length === 1 && block.button("Open from the program") !== undefined, "the link and the button, drawn", block.container);
    expect(block.space()).toBe("preview");
    // The plain <a> is refused by the page's profile (said in its place); the catalog link is drawn without an address.
    expect(block.container.querySelector("[data-sprout-tree] [data-sprout-notice]")!.textContent).toBe("<a> is not supported here");
    expect(anchors().map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("target")])).toEqual([["A catalog link", null, null]]);
    anchors()[0]!.click();
    block.button("Open from the program").click();
    await sleep(150);
    expect(block.links).toEqual([]);
    expect(opened).not.toHaveBeenCalled();

    // The turn ends: the message has its source at revision 1.
    block.render(message({ text: TEXT, status: "done", version: 2, source: LINKS, sourceRevision: 1 }));
    await until(() => block.space() === "authority" && anchors().length === 1 && anchors()[0]!.getAttribute("href") !== null, "the published link", block.container);
    expect(anchors()[0]!.getAttribute("href")).toBe("https://example.com/catalog");
    anchors()[0]!.click();
    await until(() => block.links.length === 1, "the click at the gate", block.container);
    block.button("Open from the program").click();
    await until(() => block.links.length === 2, "the program's link at the gate", block.container);
    // The page's gate is asked (it shows its "open this link?" bar); the block itself opens nothing.
    expect(block.links).toEqual([["https://example.com/catalog", "link"], ["https://example.com/guest", "guest"]]);
    expect(opened).not.toHaveBeenCalled();
  });
});
