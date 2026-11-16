// @vitest-environment jsdom
// "Check again" on a block, with nothing stubbed between the click and the server: the real
// ChatBlock, SproutSurface, session and QuickJS guest, the page's bridge and connection,
// real servers on one data directory and one address (stopped and started again as an
// operator does: with another access token, or after a file fault halted them). This file
// only loses an HTTP answer where it says so, counts what leaves the page, and (for the
// bounded host) gives the pane a small window for asking again.
// (paneAnswers.test.ts has the same rules at the transport, without a surface. The harness
// is the one of sourceSwitchSurface.test.ts: built packages, and "trusted" clicks.)
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatBlock } from "../../demo/src/chat/ChatBlock";
import type { ChatBlockProps } from "../../demo/src/chat/ChatBlock";
import { ACTION_UNCONFIRMED, BLOCK_NO_ACCESS, CHECK_NO_ACCESS, CHECK_STOPPED, INIT_UNCONFIRMED } from "../../demo/src/chat/blockNotice";
import { FeedRegistry } from "../../demo/src/chat/surfaceFeed";
import type { ServerHold } from "../../demo/src/durability";
import { ServerConnection } from "../../demo/src/serverClient";
import { createSourceStream } from "../../packages/renderer-react/src/sourceStream";
import { ScriptedProvider } from "../src/provider";
import type { ModelProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer, ServerOptions } from "../src/server";
import type { ChatAgentMessage } from "../src/wire";
import { faultFs, fileError } from "./faultFs";
import type { Faults } from "./faultFs";
import { cleanDirs, tempDir } from "./helpers";

/** The bounds the pane is given for asking again; undefined: the page's own (hostAdapter.ts, PAGE_RETRY_BUDGET). */
const budget = vi.hoisted(() => ({
  current: undefined as { maxAttempts?: number; maxElapsedMs?: number } | undefined,
  /** Every pane the blocks made (their bridges), for a test that plays the HOST towards one. */
  panes: [] as { bridge: { suspendExternalCapabilities(options: { cause: "authentication" | "authorization" | "host-policy" | "unknown"; reason: string }): void; resumeExternalCapabilities(): void } }[],
}));
vi.mock("../../demo/src/hostAdapter", async (original) => {
  const real = await original<typeof import("../../demo/src/hostAdapter")>();
  return { ...real, createPaneHost: (options: Parameters<typeof real.createPaneHost>[0]) => {
    const made = real.createPaneHost({ ...options, ...(budget.current ? { retryBudget: budget.current } : {}) });
    budget.panes.push(made);
    return made;
  } };
});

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
  what: "init" | "set" | "action";
  /** The access token it left with is the one the server of that moment accepts. */
  status: number | "lost";
}
/** Every write and action that left the page, in order. */
let sent: Sent[] = [];
/** The server gets the next action and answers; the answer does not reach the page. */
const lose = {
  action: false,
  /** The interface's own initialisation: the next N of them do not reach the server ("request": the connection broke), or reach it and their answer is lost ("answer"). */
  init: 0,
  initHow: "request" as "request" | "answer",
};
/**
 * This file answers in the server's place: the next change of a person (`set`: with this
 * outcome for its id, kept back until `release` is called), and every request of a path
 * in `refuse` with 401.
 */
const fake = {
  set: null as ((input: { operationId?: string; identity?: unknown }) => unknown) | null,
  /** The same for the next request to the agent (with the change it carries). `hold`: keep its answer back until `release`. */
  action: null as ((input: { requestId?: string; identity?: unknown }) => unknown) | null,
  hold: true,
  release: null as (() => void) | null,
  /** By path: answered here with 401 UNAUTHORIZED (`true`), or with this response. */
  refuse: new Map<string, true | (() => Response)>(),
};
const servers: DemoServer[] = [];
const unmounts: (() => void)[] = [];
let engine: unknown;
beforeAll(async () => {
  engine = await ((await built("session")) as Engine).prepare();
});
beforeEach(() => {
  sent = [];
  lose.action = false;
  lose.init = 0;
  lose.initHow = "request";
  fake.set = fake.action = null;
  fake.hold = true;
  fake.release = null;
  fake.refuse = new Map();
  budget.current = undefined;
  budget.panes.length = 0;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const refusing = fake.refuse.get(path);
    if (refusing) return refusing === true ? new Response(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "the demo access token is missing or wrong" } }), { status: 401, headers: { "content-type": "application/json" } }) : refusing();
    if (path !== "/api/state/propose" && path !== "/api/action") return realFetch(input as string, init);
    const body = (JSON.parse(String(init?.body)) as { input: { operationId?: string; requestId?: string; identity?: unknown; operations?: { op: string }[] } }).input;
    const what = path === "/api/action" ? "action" : body.operations?.[0]?.op === "init" ? "init" : "set";
    const entry: Sent = { path, id: body.operationId ?? body.requestId ?? "", what, status: "lost" };
    sent.push(entry);
    if (what === "init" && lose.init > 0) {
      lose.init--;
      if (lose.initHow === "answer") await realFetch(input as string, init);
      throw new TypeError("the connection broke (test)");
    }
    const played = what === "set" ? fake.set : what === "action" ? fake.action : null;
    if (played) {
      const outcome = played(body);
      if (what === "set") fake.set = null;
      else fake.action = null;
      if (fake.hold) await new Promise<void>((release) => (fake.release = release));
      entry.status = 200;
      return new Response(JSON.stringify({ outcome }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const answer = await realFetch(input as string, init);
    if (what === "action" && lose.action) {
      lose.action = false;
      throw new TypeError("the answer was lost (test)");
    }
    entry.status = answer.status;
    return answer;
  });
  vi.stubGlobal("requestAnimationFrame", (callback: (at: number) => void) => setTimeout(() => callback(performance.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined })) as unknown as typeof window.matchMedia;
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
  fake.release?.();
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
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${container?.innerHTML.slice(0, 2500) ?? ""}`);
    await sleep(10);
  }
};

/** One click that saves a text and asks the agent, in one handler. */
const FORM_SOURCE = `export default function Form() {
  const [savedNote, setSavedNote] = useSharedState("savedNote", "");
  const [ticked, setTicked] = useSharedState("ticked", false);
  return (
    <Stack gap="sm">
      <Text>{savedNote ? "Submitted: " + savedNote : "Not submitted yet."}</Text>
      <Text>{ticked ? "Ticked." : "Not ticked."}</Text>
      <Button onClick={() => setTicked(true)}>Tick</Button>
      <Button variant="primary" onClick={() => { setSavedNote("my text"); raft.reply("summarize"); }}>Submit</Button>
    </Stack>
  );
}
`;
const provider = (): ModelProvider => {
  const scripted = new ScriptedProvider({ chunkSize: 60, delayMs: 1 });
  return { name: "scripted", model: null, runTurn: async (turn, io) => {
    if (turn.kind === "generate") return void io.text(`A form.\n\n\`\`\`genui id=${turn.surfaceId}\n${FORM_SOURCE}\`\`\`\n`);
    return scripted.runTurn(turn, io);
  } };
};
/** A server on this data directory (and, started again, on the same address). */
async function serverOn(dataDir: string, port = 0, accessToken?: string, more: Partial<ServerOptions> = {}) {
  const server = createDemoServer({ dataDir, provider: provider(), ...(accessToken ? { accessToken } : {}), ...more });
  servers.push(server);
  const address = await server.listen(port);
  const owner = () => server.app.messages(SCOPE).find((m): m is ChatAgentMessage => m.kind === "agent" && m.id === "a_1")!;
  return {
    server, ...address, owner,
    read: () => server.app.read("viewer:test", owner().surface!),
    /** The requests to the agent this server holds (each has one answer row in the conversation). */
    actions: () => server.app.messages(SCOPE).filter((m) => m.kind === "agent" && m.cause.kind === "action").length,
  };
}
type Running = Awaited<ReturnType<typeof serverOn>>;
async function stop(running: Running) {
  servers.splice(servers.indexOf(running.server), 1);
  await running.server.close();
}
/** A first server whose log has the form as its first message's interface, at source revision 1. */
async function withForm(more: Partial<ServerOptions> = {}) {
  const dir = tempDir();
  const a = await serverOn(dir, 0, undefined, more);
  const response = await fetch(`${a.url}/api/chat/send`, { method: "POST", headers: { "content-type": "application/json", "x-sprout-token": a.server.accessToken }, body: JSON.stringify({ viewerId: "mate-other", scopeId: SCOPE, clientMessageId: "m-other-message-0001", text: "a form" }) });
  expect(response.status).toBe(200);
  await until(() => a.server.app.messages(SCOPE).some((m) => m.id === "a_1" && m.kind === "agent" && m.status === "done"), "the form's message");
  await a.server.app.idle();
  expect(a.owner().sourceRevision).toBe(1);
  return { dir, a };
}

/** The real ChatBlock of a message, on its own page (connection). `hold`: what the channel would tell it about the server. */
function mountBlock(url: string, token: string, message: ChatAgentMessage) {
  const connection = new ServerConnection(url, token);
  const stopEvents = connection.connect(SCOPE, "you-test", () => undefined, () => undefined);
  const registry = new FeedRegistry(createSourceStream as never);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (next: ChatAgentMessage, hold: ServerHold | null = null) => {
    registry.sync([next]);
    const props: ChatBlockProps = { engine: engine as never, message: next, input: registry.input(next.id), connection, viewerId: "you-test", host: { resolveResource: () => null, openLink: () => undefined }, autoLive: true, hold };
    root.render(React.createElement(ChatBlock, props));
  };
  render(message);
  unmounts.push(() => (root.unmount(), stopEvents()));
  const data = (testid: string) => container.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
  return {
    container, render, connection, data,
    button: (label: string) => [...container.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === label),
    revision: () => data("block-revision-space")?.dataset.revision ?? null,
    line: () => data("block-notice-text")?.textContent ?? null,
    earlier: () => data("block-notice-earlier")?.textContent ?? null,
    holdLine: () => data("block-hold")?.textContent ?? null,
    actionCheck: () => data("block-action-check")?.textContent ?? null,
    writeCheck: () => data("block-uncertain-check")?.textContent ?? null,
    text: () => container.textContent ?? "",
  };
}
const people = () => sent.filter((request) => request.what !== "init");
const HALTED: ServerHold = { kind: "halted", code: "DURABILITY_UNCONFIRMED", reason: "the change could not be confirmed saved" };
/** After the rename: the change is in the file, and it cannot be confirmed that the disk keeps it. */
const directorySyncFails = (_path: string, directory: boolean) => {
  if (directory) throw fileError("EIO");
};
/** Nothing on the block says that something was refused, failed or not sent. */
const saysNoRefusal = (text: string) => expect(text).not.toMatch(/was refused|not sent to the agent|was not saved|could not be saved|failed/i);

describe("an action that was committed, its answer lost, and a server that then does not accept the page", () => {
  it("started again with ANOTHER token: still unconfirmed, nothing is shown as refused, nothing more is sent; with the right token again, 'Check again' confirms it, and the server has ONE action", async () => {
    const { dir, a } = await withForm();
    const token = a.server.accessToken;
    const block = mountBlock(a.url, token, a.owner());
    await until(() => block.revision() === "1" && block.button("Submit") !== undefined, "the form", block.container);
    await until(() => (a.read()?.revision ?? 0) === 1, "the initialised state");

    // The click is committed by the server; its answer does not reach the page.
    lose.action = true;
    block.button("Submit")!.click();
    await until(() => block.line() !== null, "the block's line", block.container);
    expect(block.line()).toBe(ACTION_UNCONFIRMED);
    await a.server.app.idle();
    expect(a.actions()).toBe(1);
    expect(a.read()).toMatchObject({ state: { savedNote: "my text" } });
    const id = people()[0]!.id;
    expect(people()).toEqual([{ path: "/api/action", id, what: "action", status: "lost" }]);

    // The operator starts the server again: the same data, the same address, another token.
    await stop(a);
    const b = await serverOn(dir, a.port, "f".repeat(64));
    expect(b.actions()).toBe(1);
    // The page's event stream comes back to a server that refuses it.
    await until(() => block.connection.accessRefused, "the refusal of the page's access");
    await until(() => block.holdLine() !== null, "the block's line about access", block.container);
    expect(block.holdLine()).toBe(BLOCK_NO_ACCESS);
    // The request is what it was: unconfirmed. Not refused, not failed.
    expect(block.line()).toBe(ACTION_UNCONFIRMED);
    expect(block.earlier()).toBeNull();

    // "Check again": the server is asked whether it accepts the page (it does not); the request is NOT sent.
    block.data("block-action-retry")!.click();
    await until(() => block.actionCheck() === CHECK_NO_ACCESS, "the check's result", block.container);
    expect(block.line()).toBe(ACTION_UNCONFIRMED);
    expect(block.data("block-action-retry")).not.toBeNull();
    saysNoRefusal(`${block.line()} ${block.earlier() ?? ""} ${block.actionCheck()}`);
    // Another press of the form's button while the page is not accepted: nothing leaves either.
    block.button("Tick")!.click();
    block.data("block-action-retry")!.click();
    await sleep(400);
    expect(people()).toEqual([{ path: "/api/action", id, what: "action", status: "lost" }]);
    expect(b.actions()).toBe(1);
    expect(block.line()).toBe(ACTION_UNCONFIRMED);

    // Started again with the token of the page's link.
    await stop(b);
    const c = await serverOn(dir, a.port, token);
    await until(() => block.data("block-action-retry") !== null && !(block.data("block-action-retry") as HTMLButtonElement).disabled, "the button", block.container);
    block.data("block-action-retry")!.click();
    // Confirmed: the same request, answered from the server's record of it. The line goes.
    await until(() => block.line() === null && block.actionCheck() === null, "the confirmation", block.container);
    await until(() => block.holdLine() === null, "the access line to go", block.container);
    await c.server.app.idle();
    const actions = people().filter((request) => request.what === "action");
    expect(actions.length).toBeGreaterThanOrEqual(2);
    expect(new Set(actions.map((request) => request.id))).toEqual(new Set([id]));
    expect(actions.at(-1)!.status).toBe(200);
    // One action, one answer of the agent: the check made no second one.
    expect(c.actions()).toBe(1);
    await until(() => block.text().includes("Submitted: my text"), "the saved text in the interface", block.container);
    // The press that waited behind it while the page was not accepted goes out now, once, as its own request.
    await until(() => c.read()?.state.ticked === true, "the tick that waited", block.container);
    await until(() => block.text().includes("Ticked."), "the tick in the interface", block.container);
    expect(people().map((request) => `${request.what}:${request.id === id ? "same" : "other"}`)).toEqual(["action:same", "action:same", "set:other"]);
    expect(block.connection.accessRefused).toBe(false);
  });
});

describe("a click made while the server does not accept the page", () => {
  it("is not sent, and the block says THAT (no access), not that the server refused the change; with access back the same click works", async () => {
    const { dir, a } = await withForm();
    const token = a.server.accessToken;
    const block = mountBlock(a.url, token, a.owner());
    await until(() => block.revision() === "1" && block.button("Tick") !== undefined, "the form", block.container);
    await until(() => (a.read()?.revision ?? 0) === 1, "the initialised state");
    await stop(a);
    const b = await serverOn(dir, a.port, "f".repeat(64));
    await until(() => block.holdLine() === BLOCK_NO_ACCESS, "the block's line about access", block.container);

    block.button("Tick")!.click();
    await until(() => block.line() !== null, "the block's line", block.container);
    expect(block.line()).toBe("That change was not saved: the server does not accept this page's access token, so it was not sent. What you entered was put back to what is saved. Nothing was sent to the agent.");
    expect(block.line()).not.toContain("refused");
    await sleep(200);
    // Nothing left the page; the interface shows what is saved; nothing is "unconfirmed" (it was never sent).
    expect(people()).toEqual([]);
    expect(block.text()).toContain("Not ticked.");
    expect(block.data("block-uncertain")).toBeNull();
    expect(b.read()).toMatchObject({ state: { ticked: false } });

    // The server accepts the page again (asked by the page: its health), and the click is made again.
    await stop(b);
    const c = await serverOn(dir, a.port, token);
    expect(await block.connection.probeAccess()).toBe(true);
    await until(() => block.holdLine() === null, "the access line to go", block.container);
    block.button("Tick")!.click();
    await until(() => c.read()?.state.ticked === true, "the tick at the server", block.container);
    await until(() => block.text().includes("Ticked.") && block.line() === null, "the tick in the interface, and the line gone", block.container);
    expect(people().map((request) => `${request.what}:${request.status}`)).toEqual(["set:200"]);
  });
});

describe("FORBIDDEN is said by what became of THAT request, not by the page's access at the moment", () => {
  it("a change that WAS sent and is refused by the server (FORBIDDEN), its answer arriving after another request was refused access: 'the server refused it', never 'not sent'; a new click made during the refusal: 'not sent'", async () => {
    const { a } = await withForm();
    const block = mountBlock(a.url, a.server.accessToken, a.owner());
    await until(() => block.revision() === "1" && block.button("Tick") !== undefined, "the form", block.container);
    await until(() => (a.read()?.revision ?? 0) === 1, "the initialised state");

    // The tick leaves the page. The server's answer to it, a denial with the engine's code FORBIDDEN, is on its way back (held).
    fake.set = (input) => ({ kind: "denied", identity: input.identity, code: "FORBIDDEN", message: "Actor lacks write permission for surface", operationId: input.operationId });
    block.button("Tick")!.click();
    await until(() => fake.release !== null, "the change, sent, its answer held");
    const first = people()[0]!.id;
    expect(people().map((request) => request.what)).toEqual(["set"]);

    // Meanwhile ANOTHER request of the page is refused access (401): the pane is paused.
    fake.refuse.set("/api/conversation", true);
    await block.connection.request("GET", `/api/conversation?scopeId=${SCOPE}`).catch(() => undefined);
    expect(block.connection.accessRefused).toBe(true);
    await until(() => block.holdLine() === BLOCK_NO_ACCESS, "the block's line about access", block.container);
    expect(block.line()).toBeNull();

    // The old answer arrives now, while access is refused. It is the server's refusal of a change it was given.
    fake.release!();
    fake.release = null;
    await until(() => block.line() !== null, "the block's line", block.container);
    expect(block.line()).toBe("That change was not saved: the server refused it. What you entered was put back to what is saved. Nothing was sent to the agent.");
    expect(block.line()).not.toContain("not sent");
    expect(block.connection.accessRefused).toBe(true);

    // A new click during the refusal: this one never leaves the page, and is said as that.
    block.button("Tick")!.click();
    await until(() => block.line()?.includes("access token") === true, "the new click's line", block.container);
    expect(block.line()).toBe("That change was not saved: the server does not accept this page's access token, so it was not sent. What you entered was put back to what is saved. Nothing was sent to the agent.");
    expect(block.line()).not.toContain("refused");
    await sleep(150);
    // One request ever left the page: the first tick.
    expect(people().map((request) => request.id)).toEqual([first]);
    // The earlier click's refusal is not rewritten by the later one.
    expect(block.earlier()).toBeNull();
  });
});

describe("FORBIDDEN for ONE click that saves and asks the agent (one request on the wire, the change inside it under the bridge's own id)", () => {
  const FORBIDDEN_ACTION = (input: { requestId?: string; identity?: unknown }) => ({ kind: "denied", identity: input.identity, code: "FORBIDDEN", message: "Actor lacks write permission for surface", requestId: input.requestId });
  const REFUSED = "That click was not saved: the server refused it. What you entered was put back to what is saved. Nothing was sent to the agent.";
  const NOT_SENT = "That click was not saved: the server does not accept this page's access token, so it was not sent. What you entered was put back to what is saved. Nothing was sent to the agent.";
  async function form() {
    const { a } = await withForm();
    const block = mountBlock(a.url, a.server.accessToken, a.owner());
    await until(() => block.revision() === "1" && block.button("Submit") !== undefined, "the form", block.container);
    await until(() => (a.read()?.revision ?? 0) === 1, "the initialised state");
    return { a, block };
  }
  /** Another request of the page is refused access (401): the pane is paused. */
  async function refuseAccess(block: ReturnType<typeof mountBlock>) {
    fake.refuse.set("/api/conversation", true);
    await block.connection.request("GET", `/api/conversation?scopeId=${SCOPE}`).catch(() => undefined);
    expect(block.connection.accessRefused).toBe(true);
    await until(() => block.holdLine() === BLOCK_NO_ACCESS, "the block's line about access", block.container);
  }

  it("really sent and refused by the server: the change AND the request are said as refused by the server; neither as 'not sent'", async () => {
    const { a, block } = await form();
    fake.hold = false;
    fake.action = FORBIDDEN_ACTION;
    block.button("Submit")!.click();
    await until(() => block.line() !== null, "the block's line", block.container);
    await sleep(100);
    // One sentence for the click: its change was refused by the server, and (the same request) nothing reached the agent. Not "not sent".
    expect(block.line()).toBe(REFUSED);
    expect(block.line()).not.toMatch(/not sent|access token/);
    expect(block.earlier()).toBeNull();
    expect(people().map((request) => request.what)).toEqual(["action"]);
    expect(a.actions()).toBe(0);
  });

  it("the same click while the page's access is refused (never sent): both are said as not sent, and nothing leaves the page", async () => {
    const { a, block } = await form();
    await refuseAccess(block);
    block.button("Submit")!.click();
    await until(() => block.line() !== null, "the block's line", block.container);
    await sleep(100);
    expect(block.line()).toBe(NOT_SENT);
    expect(block.line()).not.toContain("refused");
    expect(block.earlier()).toBeNull();
    expect(people()).toEqual([]);
    expect(a.actions()).toBe(0);
  });

  it("a mix: the earlier click was sent and its refusal arrives during the access pause (the server's refusal); a new click during the pause is not sent", async () => {
    const { a, block } = await form();
    fake.action = FORBIDDEN_ACTION;
    block.button("Submit")!.click();
    await until(() => fake.release !== null, "the request, sent, its answer held");
    await refuseAccess(block);
    expect(block.line()).toBeNull();
    fake.release!();
    fake.release = null;
    await until(() => block.line() !== null, "the block's line", block.container);
    await sleep(100);
    expect(block.line()).toBe(REFUSED);
    expect(block.line()).not.toMatch(/not sent|access token/);
    expect(block.connection.accessRefused).toBe(true);
    const first = block.line();
    // A new click during the pause.
    block.button("Submit")!.click();
    await until(() => block.line() !== first, "the new click's line", block.container);
    await sleep(100);
    expect(block.line()).toBe(NOT_SENT);
    expect(block.earlier()).toBeNull();
    expect(people().map((request) => request.what)).toEqual(["action"]);
    expect(a.actions()).toBe(0);
  });
});

describe("the block speaks by the CAUSE of the refusal, and only 'authentication' speaks of the access token", () => {
  const answer = (status: number, code?: string) => () => (code ? new Response(JSON.stringify({ error: { code, message: "no" } }), { status, headers: { "content-type": "application/json" } }) : new Response(null, { status }));
  async function refuse(block: ReturnType<typeof mountBlock>, how: true | (() => Response), cause: string) {
    fake.refuse.set("/api/conversation", how);
    await block.connection.request("GET", `/api/conversation?scopeId=${SCOPE}`).catch(() => undefined);
    fake.refuse.delete("/api/conversation");
    expect(block.connection.accessCause).toBe(cause);
    await until(() => block.data("block-hold")?.dataset.cause === cause, `the block's line for ${cause}`, block.container);
  }
  const PUT = " What you entered was put back to what is saved. Nothing was sent to the agent.";

  it("a 403 of the host's origin rule, then a 401, then (access back) a 403 of unknown meaning: the pause line and each click's line say that cause; a line already said keeps the cause it was said under", async () => {
    const { a } = await withForm();
    const block = mountBlock(a.url, a.server.accessToken, a.owner());
    await until(() => block.revision() === "1" && block.button("Tick") !== undefined, "the form", block.container);
    await until(() => (a.read()?.revision ?? 0) === 1, "the initialised state");

    // The host's origin rule.
    await refuse(block, answer(403, "FORBIDDEN_ORIGIN"), "host-policy");
    expect(block.holdLine()).toBe("Paused: the host does not allow this page to submit from here, so nothing you do here is sent or saved for now. What you did before is not refused by that.");
    block.button("Tick")!.click();
    await until(() => block.line() !== null, "the click's line", block.container);
    const underPolicy = `That change was not saved: the host does not allow this page to submit from here, so it was not sent.${PUT}`;
    expect(block.line()).toBe(underPolicy);
    expect(`${block.holdLine()} ${block.line()}`).not.toMatch(/token/);

    // The cause changes to authentication. What was said of the earlier click is not rewritten.
    await refuse(block, true, "authentication");
    expect(block.holdLine()).toBe(BLOCK_NO_ACCESS);
    await sleep(100);
    expect(block.line()).toBe(underPolicy);
    // A click now is said by the new cause.
    block.button("Tick")!.click();
    await until(() => block.line() !== underPolicy, "the new click's line", block.container);
    expect(block.line()).toBe(`That change was not saved: the server does not accept this page's access token, so it was not sent.${PUT}`);

    // Access is back (asked by the page); then a refusal that does not say what it is: neutral, and no word of a token.
    expect(await block.connection.probeAccess()).toBe(true);
    await until(() => block.holdLine() === null, "the pause line to go", block.container);
    await refuse(block, answer(403), "unknown");
    expect(block.holdLine()).toBe("Paused: nothing you do here can be submitted right now, so it is not sent or saved. What you did before is not refused by that.");
    block.button("Tick")!.click();
    await until(() => block.line()?.includes("right now") === true, "the click's line", block.container);
    expect(block.line()).toBe(`That change was not saved: this can't be submitted right now, so it was not sent.${PUT}`);
    expect(`${block.holdLine()} ${block.line()}`).not.toMatch(/token|permission/);
    // Nothing of the three clicks ever left the page.
    expect(people()).toEqual([]);
  });

  it("'Check again' that cannot ask says why by the cause too", async () => {
    const { a } = await withForm();
    const block = mountBlock(a.url, a.server.accessToken, a.owner());
    await until(() => block.revision() === "1" && block.button("Submit") !== undefined, "the form", block.container);
    await until(() => (a.read()?.revision ?? 0) === 1, "the initialised state");
    lose.action = true;
    block.button("Submit")!.click();
    await until(() => block.line() === ACTION_UNCONFIRMED, "the unconfirmed request", block.container);
    // The page is refused by the host's origin rule; also its health (asked by the check).
    fake.refuse.set("/api/health", answer(403, "FORBIDDEN_ORIGIN"));
    await refuse(block, answer(403, "FORBIDDEN_ORIGIN"), "host-policy");
    block.data("block-action-retry")!.click();
    await until(() => block.actionCheck() !== null && block.actionCheck() !== "Checking with the server…", "the check's result", block.container);
    expect(block.actionCheck()).toBe("Still unconfirmed. It cannot be checked right now: the host does not allow this page to ask from here. Nothing was sent again.");
    expect(block.line()).toBe(ACTION_UNCONFIRMED);
    expect(people().filter((request) => request.what === "action")).toHaveLength(1);
  });
});

describe("'Check again' declined because the SURFACE is suspended (the connection is accepted): each check says the cause of ITS OWN decision", () => {
  // INJECTED: this file plays a host that suspends the surface through the bridge's public
  // `suspendExternalCapabilities({ cause })` (this demo's own wiring suspends only for the connection).
  const WORDS = {
    authorization: "Still unconfirmed. It cannot be checked right now: this page has no permission here. Nothing was sent again.",
    "host-policy": "Still unconfirmed. It cannot be checked right now: the host does not allow this page to ask from here. Nothing was sent again.",
    authentication: "Still unconfirmed. It cannot be checked right now: the server does not accept this page's access token. Nothing was sent again.",
    unknown: "Still unconfirmed. It cannot be checked right now. Nothing was sent again.",
  };
  /** A click that saved a text and asked the agent, with no answer: the change's "unconfirmed" note and the request's line, each with its "Check again". */
  async function unconfirmedBoth() {
    const { a } = await withForm();
    const block = mountBlock(a.url, a.server.accessToken, a.owner());
    await until(() => block.revision() === "1" && block.button("Submit") !== undefined, "the form", block.container);
    await until(() => (a.read()?.revision ?? 0) === 1, "the initialised state");
    lose.action = true;
    block.button("Submit")!.click();
    await until(() => block.line() === ACTION_UNCONFIRMED && block.data("block-uncertain") !== null, "the unconfirmed change and request", block.container);
    const bridge = budget.panes.at(-1)!.bridge;
    const sentSoFar = people().length;
    return { a, block, bridge, sentSoFar };
  }
  const press = async (block: ReturnType<typeof mountBlock>, which: "block-action-retry" | "block-uncertain-retry", shown: () => string | null) => {
    const before = shown();
    block.data(which)!.click();
    await until(() => shown() !== null && shown() !== "Checking with the server…" && shown() !== before, "the check's result", block.container);
  };

  it("suspended for 'authorization': the request's check AND the change's check say 'no permission' (not the token, not the neutral words); when the cause changes afterwards (another suspension, then a 401 on the connection) both lines keep their words", async () => {
    const { block, bridge, sentSoFar } = await unconfirmedBoth();
    bridge.suspendExternalCapabilities({ cause: "authorization", reason: "the host revoked this surface's permission (injected by the test)" });
    expect(block.connection.accessRefused).toBe(false);

    await press(block, "block-action-retry", block.actionCheck);
    expect(block.actionCheck()).toBe(WORDS.authorization);
    await press(block, "block-uncertain-retry", block.writeCheck);
    expect(block.writeCheck()).toBe(WORDS.authorization);
    for (const line of [block.actionCheck()!, block.writeCheck()!]) {
      expect(line).not.toMatch(/token/);
      expect(line).not.toBe(WORDS.unknown);
    }
    // Still unconfirmed, nothing refused, nothing sent by the checks.
    expect(block.line()).toBe(ACTION_UNCONFIRMED);
    expect(people()).toHaveLength(sentSoFar);

    // The cause changes: resumed and suspended for the host's rule...
    bridge.resumeExternalCapabilities();
    bridge.suspendExternalCapabilities({ cause: "host-policy", reason: "injected" });
    await sleep(150);
    expect(block.actionCheck()).toBe(WORDS.authorization);
    expect(block.writeCheck()).toBe(WORDS.authorization);
    // ...and the connection is refused for authentication (a real 401 of another request).
    fake.refuse.set("/api/conversation", true);
    await block.connection.request("GET", `/api/conversation?scopeId=${SCOPE}`).catch(() => undefined);
    expect(block.connection.accessCause).toBe("authentication");
    await until(() => block.holdLine() === BLOCK_NO_ACCESS, "the block's pause line", block.container);
    expect(block.actionCheck()).toBe(WORDS.authorization);
    expect(block.writeCheck()).toBe(WORDS.authorization);
  });

  it("the change's check is declined under 'host-policy'; the cause changes; the request's check is declined under 'authentication': the change's line still says the host's rule, the request's line the access token", async () => {
    const { block, bridge, sentSoFar } = await unconfirmedBoth();
    bridge.suspendExternalCapabilities({ cause: "host-policy", reason: "injected" });
    await press(block, "block-uncertain-retry", block.writeCheck);
    expect(block.writeCheck()).toBe(WORDS["host-policy"]);
    expect(block.actionCheck()).toBeNull();

    bridge.resumeExternalCapabilities();
    bridge.suspendExternalCapabilities({ cause: "authentication", reason: "injected" });
    await press(block, "block-action-retry", block.actionCheck);
    expect(block.actionCheck()).toBe(WORDS.authentication);
    // The earlier line is of its own check.
    expect(block.writeCheck()).toBe(WORDS["host-policy"]);
    expect(block.writeCheck()).not.toMatch(/token/);
    expect(people()).toHaveLength(sentSoFar);

    // And the other way round: the change is checked again now, under the present cause; the request's line stays its own.
    bridge.resumeExternalCapabilities();
    bridge.suspendExternalCapabilities({ cause: "authorization", reason: "injected" });
    await press(block, "block-uncertain-retry", block.writeCheck);
    expect(block.writeCheck()).toBe(WORDS.authorization);
    expect(block.actionCheck()).toBe(WORDS.authentication);
  });

  it("declined by itself (a server that is back while the surface is suspended): the change's line has the bridge's cause at that decision", async () => {
    const { a, block, bridge } = await unconfirmedBoth();
    bridge.suspendExternalCapabilities({ cause: "authorization", reason: "injected" });
    // The channel says the server stopped, then that it is ready again: the block asks by itself, once.
    block.render(a.owner(), HALTED);
    await until(() => block.holdLine() !== null, "the hold line", block.container);
    block.render(a.owner(), null);
    await until(() => block.writeCheck() !== null && block.actionCheck() !== null, "the results of asking by itself", block.container);
    expect(block.writeCheck()).toBe(WORDS.authorization);
    expect(block.actionCheck()).toBe(WORDS.authorization);
  });
});

describe("a server that stopped taking changes for longer than a bounded host may ask again", () => {
  /** The form on a server whose next commit cannot be confirmed (it halts on it), and a pane with a small window. */
  async function halting() {
    budget.current = { maxElapsedMs: 200 };
    const faults: Faults = {};
    const { dir, a } = await withForm({ fs: faultFs(faults) });
    const block = mountBlock(a.url, a.server.accessToken, a.owner());
    await until(() => block.revision() === "1" && block.button("Submit") !== undefined, "the form", block.container);
    await until(() => (a.read()?.revision ?? 0) === 1, "the initialised state");
    faults.fsync = directorySyncFails;
    return { dir, a, block };
  }
  /** The same data directory, address and token, without the fault: as an operator starting the server again. */
  const restart = async (a: Running, dir: string) => {
    await stop(a);
    return serverOn(dir, a.port, a.server.accessToken, { fs: faultFs({}) });
  };

  it("a click that saves AND asks the agent: after the window the page does not ask by itself any more and SAYS so, for the change and for the request, with the button still there; nothing is sent; the person's 'Check again' asks for the SAME request, which is confirmed (one action)", async () => {
    const { dir, a, block } = await halting();
    block.button("Submit")!.click();
    await until(() => block.line() !== null, "the block's line", block.container);
    expect(block.line()).toBe(ACTION_UNCONFIRMED);
    expect(a.server.notReady).toMatchObject({ code: "DURABILITY_UNCONFIRMED" });
    const id = people()[0]!.id;
    expect(people()).toEqual([{ path: "/api/action", id, what: "action", status: 503 }]);
    // The channel tells the block that the server takes no changes: nothing is asked while that lasts.
    block.render(a.owner(), HALTED);
    await until(() => block.holdLine() !== null, "the hold line", block.container);
    expect((block.data("block-action-retry") as HTMLButtonElement).disabled).toBe(true);
    await sleep(350);

    // Started again and ready, after the window: the page's own check is declined by the bridge (RETRY_BUDGET_EXHAUSTED).
    const b = await restart(a, dir);
    block.render(b.owner(), null);
    await until(() => block.actionCheck() !== null && block.writeCheck() !== null, "the result of asking by itself", block.container);
    expect(block.actionCheck()).toBe(CHECK_STOPPED);
    expect(block.actionCheck()).toBe("Still unconfirmed. This page has stopped checking it by itself. Check again to ask the server once more for this same request.");
    expect(block.writeCheck()).toBe(CHECK_STOPPED);
    // Still the unconfirmed request; nothing said as refused; and the way to ask is there, for both.
    expect(block.line()).toBe(ACTION_UNCONFIRMED);
    expect((block.data("block-action-retry") as HTMLButtonElement).disabled).toBe(false);
    expect((block.data("block-uncertain-retry") as HTMLButtonElement).disabled).toBe(false);
    saysNoRefusal(`${block.line()} ${block.earlier() ?? ""} ${block.actionCheck()} ${block.writeCheck() ?? ""}`);
    await sleep(300);
    // Nothing was sent again: not that request, and no other in its place.
    expect(people()).toEqual([{ path: "/api/action", id, what: "action", status: 503 }]);

    // The person asks: the ORIGINAL request goes out again (the bridge's bounds re-opened for it), and is confirmed.
    block.data("block-action-retry")!.click();
    await until(() => block.line() === null && block.data("block-uncertain") === null, "the confirmation", block.container);
    await b.server.app.idle();
    expect(people().map((request) => `${request.what}:${request.id === id ? "same" : "OTHER"}:${request.status}`)).toEqual(["action:same:503", "action:same:200"]);
    // The server had kept it (the file had the change): one action, answered once; the saved text is shown.
    expect(b.actions()).toBe(1);
    expect(b.server.app.messages(SCOPE).filter((m) => m.kind === "agent" && m.cause.kind === "action").map((m) => m.kind === "agent" && m.status)).toEqual(["done"]);
    await until(() => block.text().includes("Submitted: my text"), "the saved text in the interface", block.container);
    expect(block.actionCheck()).toBeNull();
    expect(block.writeCheck()).toBeNull();
  });

  it("a plain change: the surface says it is unconfirmed; after the window and the restart the page does not ask by itself and says so; the person's 'Check again' on the change asks for the SAME request, and it is confirmed", async () => {
    const { dir, a, block } = await halting();
    block.button("Tick")!.click();
    await until(() => block.data("block-uncertain") !== null, "the unconfirmed change", block.container);
    const id = people()[0]!.id;
    expect(people()).toEqual([{ path: "/api/state/propose", id, what: "set", status: 503 }]);
    block.render(a.owner(), HALTED);
    await until(() => block.holdLine() !== null, "the hold line", block.container);
    expect((block.data("block-uncertain-retry") as HTMLButtonElement).disabled).toBe(true);
    await sleep(350);

    const b = await restart(a, dir);
    block.render(b.owner(), null);
    await until(() => block.writeCheck() !== null, "the result of asking by itself", block.container);
    expect(block.writeCheck()).toBe(CHECK_STOPPED);
    await sleep(200);
    expect(people().map((request) => `${request.id === id ? "same" : "OTHER"}:${request.status}`)).toEqual(["same:503"]);
    block.data("block-uncertain-retry")!.click();
    await until(() => people().length === 2 && people()[1]!.status === 200, "the answer to the same request", block.container);
    await until(() => block.data("block-uncertain") === null, "the change to be settled", block.container);
    expect(people().map((request) => `${request.id === id ? "same" : "OTHER"}:${request.status}`)).toEqual(["same:503", "same:200"]);
    expect(b.read()).toMatchObject({ state: { ticked: true } });
    await until(() => block.text().includes("Ticked."), "the tick in the interface", block.container);
    expect(block.writeCheck()).toBeNull();
    expect(block.line()).toBeNull();
  });
});

describe("the interface's own INITIALISATION without an answer (real surface, session, guest, bridge, server): recovered on the page, without a reload", () => {
  const inits = () => sent.filter((request) => request.what === "init");
  const initLine = (block: ReturnType<typeof mountBlock>) => block.data("block-init")?.textContent ?? null;
  const initCheck = (block: ReturnType<typeof mountBlock>) => block.data("block-init-check")?.textContent ?? null;
  /** A server with the form, whose state was never initialised (no page has drawn it yet), and a block whose initialisation gets no answer. */
  async function uninitialised(how: "request" | "answer" = "request", failures = 1) {
    const { dir, a } = await withForm();
    expect(a.read()?.revision ?? 0).toBe(0);
    lose.init = failures;
    lose.initHow = how;
    const block = mountBlock(a.url, a.server.accessToken, a.owner());
    await until(() => initLine(block) !== null, "the line about the initialisation", block.container);
    return { dir, a, block };
  }

  const STARTING = "Unconfirmed: the server has not confirmed this interface's starting state. What you change here is not sent or saved until it has. Check again to ask the server for it.";

  it("the request never reached the server: the block says so; a change made meanwhile is held, not sent; 'Check again' sends the SAME request, the state is confirmed, the line goes, the held change is then sent; one init id ever", async () => {
    const { a, block } = await uninitialised("request");
    expect(initLine(block)).toBe(STARTING);
    expect(STARTING).toBe(INIT_UNCONFIRMED);
    expect(STARTING).not.toMatch(/reload/i);
    expect(inits()).toHaveLength(1);
    const id = inits()[0]!.id;
    expect(a.read()?.revision ?? 0).toBe(0);

    // A change behind it: the bridge holds it (it is not sent on a state that is not confirmed). The line above says that; nothing claims it was saved.
    block.button("Tick")!.click();
    await sleep(250);
    expect(sent.map((request) => request.what)).toEqual(["init"]);
    expect(initLine(block)).toBe(STARTING);
    expect(block.line()).toBeNull();

    block.data("block-init-retry")!.click();
    await until(() => initLine(block) === null, "the line to go", block.container);
    // The original request, again, answered; then the change that waited, under its own id.
    await until(() => a.read()?.state.ticked === true && sent.at(-1)?.status === 200, "the held change at the server", block.container);
    expect(sent.map((request) => `${request.what}:${request.what === "init" ? (request.id === id ? "same" : "OTHER") : "own"}:${request.status}`)).toEqual(["init:same:lost", "init:same:200", "set:own:200"]);
    expect(a.read()).toMatchObject({ revision: 2, state: { savedNote: "", ticked: true } });
    await until(() => block.text().includes("Ticked."), "the tick in the interface", block.container);
    expect(initCheck(block)).toBeNull();
    expect(block.data("block-init-refused")).toBeNull();
    expect(block.line()).toBeNull();
  });

  it("the server TOOK the request and its answer was lost; the page is refused access and accepted again: the block asks by itself, the same request is answered from the server's record, the line goes; one init id ever", async () => {
    const { a, block } = await uninitialised("answer");
    const id = inits()[0]!.id;
    // The server has the starting state; the page does not know.
    expect(a.read()).toMatchObject({ revision: 1, state: { savedNote: "", ticked: false } });
    expect(initLine(block)).toBe(STARTING);

    fake.refuse.set("/api/conversation", true);
    await block.connection.request("GET", `/api/conversation?scopeId=${SCOPE}`).catch(() => undefined);
    fake.refuse.delete("/api/conversation");
    await until(() => block.holdLine() === BLOCK_NO_ACCESS, "the pause line", block.container);
    expect(inits()).toHaveLength(1);
    // Accepted again (asked by the page): nobody presses anything.
    expect(await block.connection.probeAccess()).toBe(true);
    await until(() => initLine(block) === null, "the line to go", block.container);
    expect(inits().map((request) => `${request.id === id ? "same" : "OTHER"}:${request.status}`)).toEqual(["same:lost", "same:200"]);
    expect(a.read()).toMatchObject({ revision: 1, state: { savedNote: "", ticked: false } });
    // The interface works on the confirmed state.
    block.button("Tick")!.click();
    await until(() => a.read()?.state.ticked === true, "a change afterwards", block.container);
  });

  it("'Check again' while the surface is suspended, and while the connection is refused: not asked, the cause of THAT check is shown, nothing is sent; resumed, the same request is asked and answered", async () => {
    const { a, block } = await uninitialised("request");
    const id = inits()[0]!.id;
    const bridge = budget.panes.at(-1)!.bridge;
    const pressInit = async () => {
      const before = initCheck(block);
      block.data("block-init-retry")!.click();
      await until(() => initCheck(block) !== null && initCheck(block) !== "Checking with the server…" && initCheck(block) !== before, "the check's result", block.container);
    };
    // INJECTED: a host that suspended the surface for want of permission (the connection is accepted).
    bridge.suspendExternalCapabilities({ cause: "authorization", reason: "injected by the test" });
    await pressInit();
    expect(initCheck(block)).toBe("Still unconfirmed. It cannot be checked right now: this page has no permission here. Nothing was sent again.");
    expect(initLine(block)).toBe(STARTING);
    bridge.resumeExternalCapabilities();
    // The connection itself is refused (a 401), also its health: the check asks the health and is told no.
    fake.refuse.set("/api/conversation", true);
    fake.refuse.set("/api/health", true);
    await block.connection.request("GET", `/api/conversation?scopeId=${SCOPE}`).catch(() => undefined);
    await until(() => block.holdLine() === BLOCK_NO_ACCESS, "the pause line", block.container);
    await pressInit();
    expect(initCheck(block)).toBe(CHECK_NO_ACCESS);
    expect(inits()).toHaveLength(1);
    expect(a.read()?.revision ?? 0).toBe(0);

    // Accepted again: the person's check goes out as the same request.
    fake.refuse.clear();
    block.data("block-init-retry")!.click();
    await until(() => initLine(block) === null, "the line to go", block.container);
    expect(inits().map((request) => `${request.id === id ? "same" : "OTHER"}:${request.status}`).slice(-1)).toEqual(["same:200"]);
    expect(new Set(inits().map((request) => request.id))).toEqual(new Set([id]));
    expect(a.read()).toMatchObject({ revision: 1 });
  });

  it("past the bounds for asking by itself: the block's own check is declined and says so, with the button; the person's 'Check again' opens them for the same request, which is answered", async () => {
    budget.current = { maxElapsedMs: 150 };
    const { a, block } = await uninitialised("request");
    const id = inits()[0]!.id;
    await sleep(300);
    // A server that had stopped is ready again (as the channel tells the block): it asks by itself, once.
    block.render(a.owner(), HALTED);
    await until(() => block.holdLine() !== null, "the hold line", block.container);
    expect((block.data("block-init-retry") as HTMLButtonElement).disabled).toBe(true);
    block.render(a.owner(), null);
    await until(() => initCheck(block) !== null, "the result of asking by itself", block.container);
    expect(initCheck(block)).toBe(CHECK_STOPPED);
    expect(initLine(block)).toBe(STARTING);
    expect(inits()).toHaveLength(1);
    expect((block.data("block-init-retry") as HTMLButtonElement).disabled).toBe(false);

    block.data("block-init-retry")!.click();
    await until(() => initLine(block) === null, "the line to go", block.container);
    expect(inits().map((request) => `${request.id === id ? "same" : "OTHER"}:${request.status}`)).toEqual(["same:lost", "same:200"]);
    expect(a.read()).toMatchObject({ revision: 1 });
  });

  it("the interface gets a NEWER VERSION while its initialisation is unanswered: the old request is asked once more (the same id) and the server refuses it as the old version's; the block says that it was refused, not that the starting state is confirmed; a change afterwards is sent", async () => {
    const { a, block } = await uninitialised("request");
    const id = inits()[0]!.id;
    // Someone's message makes the server publish version 2 of the interface.
    const response = await fetch(`${a.url}/api/chat/send`, { method: "POST", headers: { "content-type": "application/json", "x-sprout-token": a.server.accessToken }, body: JSON.stringify({ viewerId: "mate-other", scopeId: SCOPE, clientMessageId: "m-other-message-0002", text: "again", target: { messageId: "a_1" } }) });
    expect(response.status).toBe(200);
    await until(() => a.owner().sourceRevision === 2 && a.owner().status === "done", "revision 2");
    await a.server.app.idle();
    block.render(a.owner());
    await until(() => block.revision() === "2", "the interface at revision 2", block.container);
    await until(() => initLine(block) === null, "the unconfirmed line to go", block.container);
    // What this library head does: the new program's initialisation waits on the OLD frozen request, which is sent again and refused (STALE_EVENT).
    expect(inits().map((request) => `${request.id === id ? "same" : "OTHER"}:${request.status}`)).toEqual(["same:lost", "same:200"]);
    expect(a.read()?.revision ?? 0).toBe(0);
    expect(block.data("block-init-refused")!.textContent).toBe("The server refused the request for this interface's starting state, so nothing was saved by it. What you change here is no longer held back.");
    expect(block.data("block-init-refused")!.dataset.code).toBe("STALE_EVENT");
    expect(block.data("block-init-retry")).toBeNull();
    // True to its word: a change is sent now.
    block.button("Tick")!.click();
    await until(() => a.read()?.state.ticked === true, "the change at the server", block.container);
    expect(sent.at(-1)).toMatchObject({ what: "set", status: 200 });
  });
});
