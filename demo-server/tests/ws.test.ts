// The WebSocket transport over real sockets on loopback: the server's endpoint (auth,
// Origin / Host, order, resume, heartbeat) with the `ws` package's client, and the page's
// connection (demo/src/serverClient.ts, node's own WebSocket) through small proxies of
// this file: one that can cut every connection, one that refuses or passes the Upgrade
// and holds HTTP bodies back or not.
import { createServer, request as httpRequest } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { connect as netConnect, createServer as createTcpServer } from "node:net";
import type { AddressInfo, Server as TcpServer, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { EMPTY_CHAT, reduceChat } from "../../demo/src/chat/chatStore";
import type { ChatState } from "../../demo/src/chat/chatStore";
import { ServerModelStream } from "../../demo/src/modelStream";
import { ServerConnection, TransportChooser, forcedTransport } from "../../demo/src/serverClient";
import type { ConnectionOptions, ConnectionStatus } from "../../demo/src/serverClient";
import { TODO_SOURCE } from "../src/cannedSources";
import { ScriptedProvider, cadencePieces, parseCadence } from "../src/provider";
import type { ModelProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer, ServerOptions } from "../src/server";
import type { ChatAgentMessage, ChatSendResponse, ServerEvent, WsServerFrame } from "../src/wire";
import { SOURCES_AT_1, cleanDirs, ident, tempDir } from "./helpers";

const SCOPE = "channel";
const servers: DemoServer[] = [];
const closers: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(test: () => T, what: string, ms = 8000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = test();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** A provider that counts its runs and its deltas. */
function counting(inner: ModelProvider) {
  const seen = { runs: 0, deltas: 0 };
  const provider: ModelProvider = {
    name: "scripted",
    model: null,
    runTurn(request, io) {
      seen.runs++;
      return inner.runTurn(request, { ...io, text: (chunk) => (seen.deltas++, io.text(chunk)) });
    },
  };
  return { provider, seen };
}

async function start(options: Partial<ServerOptions> = {}) {
  const count = counting(options.provider ?? new ScriptedProvider({ cadence: { chars: [2, 6], ms: [1, 3], seed: 7 } }));
  const server = createDemoServer({ ...SOURCES_AT_1, dataDir: tempDir(), ...options, provider: count.provider });
  servers.push(server);
  const { url, port } = await server.listen(0);
  const headers = { "content-type": "application/json", "x-sprout-token": server.accessToken };
  const send = async (text: string, clientMessageId: string, base = url) => {
    const response = await fetch(`${base}/api/chat/send`, { method: "POST", headers, body: JSON.stringify({ viewerId: "you", scopeId: SCOPE, clientMessageId, text }) });
    expect(response.status).toBe(200);
    return (await response.json()) as ChatSendResponse;
  };
  const stored = async (id: string) => ((await (await fetch(`${url}/api/chat/messages?scopeId=${SCOPE}`, { headers })).json()) as { messages: ChatAgentMessage[] }).messages.find((m) => m.id === id)!;
  return { server, url, port, send, stored, runs: count.seen };
}

/** A raw client: every frame it got, how it was closed. */
function client(url: string, options: { headers?: Record<string, string>; autoPong?: boolean } = {}) {
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}`, { headers: options.headers ?? {}, autoPong: options.autoPong ?? true });
  const frames: WsServerFrame[] = [];
  const state = { open: false, closed: null as number | null, refused: null as number | null, pings: 0 };
  ws.on("open", () => void (state.open = true));
  ws.on("message", (data) => void frames.push(JSON.parse(String(data)) as WsServerFrame));
  ws.on("close", (code) => void (state.closed = code));
  ws.on("ping", () => void state.pings++);
  ws.on("unexpected-response", (_request, response) => {
    state.refused = response.statusCode ?? 0;
    response.resume();
  });
  ws.on("error", () => void (state.closed ??= -1));
  closers.push(() => ws.terminate());
  const say = (frame: unknown) => ws.send(JSON.stringify(frame));
  const events = () => frames.flatMap((f) => (f.type === "subscribed" ? f.events : f.type === "event" ? [f.event] : []));
  return { ws, frames, state, say, events };
}
/** Opened, authenticated and subscribed to the channel. */
async function reader(url: string, token: string, after?: number) {
  const c = client(`${url}/api/ws`);
  await until(() => c.state.open, "the socket to open");
  c.say({ type: "auth", token });
  await until(() => c.frames.some((f) => f.type === "ready"), "ready");
  c.say({ type: "subscribe", scopeId: SCOPE, viewerId: "raw", ...(after === undefined ? {} : { after }) });
  await until(() => c.frames.some((f) => f.type === "subscribed"), "subscribed");
  return c;
}
const textOf = (events: ServerEvent[], messageId: string) => events.filter((e) => e.type === "message-text" && e.messageId === messageId).map((e) => (e as { text: string }).text).join("");

/** A TCP pass-through whose connections can all be cut at once. */
async function cuttable(port: number) {
  const pairs = new Set<[Socket, Socket]>();
  const server: TcpServer = createTcpServer((near) => {
    const far = netConnect(port, "127.0.0.1");
    const pair: [Socket, Socket] = [near, far];
    pairs.add(pair);
    near.pipe(far).pipe(near);
    const end = () => {
      pairs.delete(pair);
      near.destroy();
      far.destroy();
    };
    near.on("error", end).on("close", end);
    far.on("error", end).on("close", end);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const cut = () => {
    for (const [near, far] of [...pairs]) {
      near.destroy();
      far.destroy();
    }
  };
  closers.push(async () => {
    cut();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, cut, open: () => pairs.size };
}

/** An HTTP reverse proxy: bodies passed as they come or held back until the upstream
 *  response ended (`buffer`), an Upgrade passed through or refused (`upgrade`). */
async function httpProxy(target: string, options: { buffer: boolean; upgrade: "pass" | "refuse" }) {
  const upgrades: string[] = [];
  const asked: string[] = [];
  const server: Server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    const upstream = httpRequest(target + request.url!, { method: request.method, headers: { ...request.headers, host: new URL(target).host } }, (answer) => {
      if (!options.buffer) {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.on("data", (chunk: Buffer) => response.write(chunk));
        answer.on("end", () => response.end());
        answer.on("error", () => response.destroy());
        return;
      }
      const body: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => body.push(chunk));
      answer.on("error", () => response.destroy());
      answer.on("end", () => {
        const whole = Buffer.concat(body);
        const headers = { ...answer.headers, "content-length": String(whole.length) };
        delete headers["transfer-encoding"];
        response.writeHead(answer.statusCode ?? 502, headers);
        response.end(whole);
      });
    });
    upstream.on("error", () => response.destroy());
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });
  server.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => {
    upgrades.push(request.url ?? "");
    socket.on("error", () => socket.destroy());
    if (options.upgrade === "refuse") return void socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    const far = netConnect(Number(new URL(target).port), "127.0.0.1", () => {
      const lines = [`${request.method} ${request.url} HTTP/1.1`];
      for (let i = 0; i < request.rawHeaders.length; i += 2) lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
      far.write(`${lines.join("\r\n")}\r\n\r\n`);
      far.write(head);
      far.pipe(socket).pipe(far);
    });
    far.on("error", () => socket.destroy());
    socket.on("close", () => far.destroy());
    far.on("close", () => socket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, upgrades, asked };
}

/** The page's connection with the chat's reducer behind it. */
function viewer(base: string, token: string, options: ConnectionOptions = {}) {
  const connection = new ServerConnection(base, token, options);
  const statuses: ConnectionStatus[] = [];
  const events: ServerEvent[] = [];
  const switched: string[] = [];
  let chat: ChatState = EMPTY_CHAT;
  connection.onTransport((transport) => void switched.push(transport));
  closers.push(connection.connect(SCOPE, "page", (event) => {
    events.push(event);
    chat = reduceChat(chat, event);
  }, (status) => void statuses.push(status)));
  return { connection, statuses, events, switched, chat: () => chat, live: () => until(() => statuses.at(-1) === "live", "the connection to be live") };
}

describe("the WebSocket endpoint: who may use it", () => {
  it("a socket that does not send its auth frame in time is closed, and was told nothing", async () => {
    const { url } = await start({ wsAuthMs: 120 });
    const c = client(`${url}/api/ws`);
    const began = Date.now();
    await until(() => c.state.closed !== null, "the close");
    expect(c.state.closed).toBe(4401);
    expect(Date.now() - began).toBeGreaterThanOrEqual(100);
    expect(c.frames).toEqual([]);
  });

  it("a wrong token, or a request before the token, closes the socket; a token in the URL is not looked at", async () => {
    const { url, server } = await start();
    const wrong = client(`${url}/api/ws`);
    await until(() => wrong.state.open, "open");
    wrong.say({ type: "auth", token: "0".repeat(64) });
    await until(() => wrong.state.closed !== null, "the close");
    expect(wrong.state.closed).toBe(4401);
    expect(wrong.frames).toMatchObject([{ type: "error", code: "UNAUTHORIZED" }]);

    const early = client(`${url}/api/ws?token=${server.accessToken}`);
    await until(() => early.state.open, "open");
    early.say({ type: "subscribe", scopeId: SCOPE, viewerId: "raw" });
    await until(() => early.state.closed !== null, "the close");
    expect(early.state.closed).toBe(4401);
    expect(early.frames.filter((f) => f.type !== "error")).toEqual([]);

    const good = await reader(url, server.accessToken);
    expect(good.events().map((e) => e.type)).toEqual(["hello"]);
    // Frames that are not JSON text end the socket.
    good.ws.send("not json");
    await until(() => good.state.closed !== null, "the close");
    expect(good.state.closed).toBe(4400);
  });

  it("Origin and Host are judged as on the HTTP routes: loopback, or exactly the one public host", async () => {
    const { url, port, server } = await start({ publicHost: "demo.example" });
    const tryWith = async (headers: Record<string, string>, path = "/api/ws") => {
      const c = client(`${url}${path}`, { headers });
      await until(() => c.state.open || c.state.refused !== null || c.state.closed !== null, "an answer to the upgrade");
      return c.state.open ? "open" : c.state.refused;
    };
    expect(await tryWith({ origin: "https://evil.example" })).toBe(403);
    expect(await tryWith({ host: "evil.example" })).toBe(403);
    expect(await tryWith({ origin: "https://demo.example.evil.example" })).toBe(403);
    expect(await tryWith({ host: "demo.example", origin: "https://sub.demo.example" })).toBe(403);
    expect(await tryWith({ origin: `http://127.0.0.1:${port}` })).toBe("open");
    expect(await tryWith({ origin: "http://localhost:5173" })).toBe("open");
    expect(await tryWith({ host: "demo.example", origin: "https://demo.example" })).toBe("open");
    expect(await tryWith({}, "/api/events")).toBe(404);
    // The same header on an HTTP route, for the same answer.
    const http = await fetch(`${url}/api/health`, { headers: { "x-sprout-token": server.accessToken, origin: "https://evil.example" } });
    expect(http.status).toBe(403);
  });
});

describe("the WebSocket endpoint: the channel's events", () => {
  it("every delta of an answer is its own frame, in order, numbered like the long-poll log", async () => {
    const { url, server, send, stored, runs } = await start();
    const c = await reader(url, server.accessToken);
    const sent = await send("a to-do list", "client-msg-0001");
    const id = sent.agentMessage.id;
    await until(() => c.events().some((e) => e.type === "message" && e.message.id === id && e.message.kind === "agent" && e.message.status === "done"), "the end of the answer");
    const final = await stored(id);
    const deltas = c.frames.filter((f) => f.type === "event" && f.event.type === "message-text") as Extract<WsServerFrame, { type: "event" }>[];
    // One frame per delta of the provider: nothing joined on the way.
    expect(deltas.length).toBe(runs.deltas);
    expect(deltas.length).toBeGreaterThan(200);
    let offset = 0;
    for (const frame of deltas) {
      const event = frame.event as Extract<ServerEvent, { type: "message-text" }>;
      expect(event.offset).toBe(offset);
      expect(event.text.length).toBeGreaterThanOrEqual(1);
      expect(event.text.length).toBeLessThanOrEqual(7);
      offset += event.text.length;
    }
    expect(textOf(c.events(), id)).toBe(final.text);
    const seqs = c.frames.filter((f) => f.type === "event").map((f) => (f as { seq: number }).seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    // The same numbers a poller reads: its answer after the first frame's number is the rest.
    const first = c.frames.find((f) => f.type === "subscribed") as Extract<WsServerFrame, { type: "subscribed" }>;
    const polled = (await (await fetch(`${url}/api/events?scopeId=${SCOPE}&viewerId=p&poll=1&after=${first.next}`, { headers: { "x-sprout-token": server.accessToken } })).json()) as { events: { seq: number }[] };
    expect(polled.events.map((e) => e.seq)).toEqual(seqs);
    expect(runs.runs).toBe(1);
  });

  it("a socket dropped in the middle of an answer resumes after its number: the rest once, the text identical, one model run; an older number repeats events that are no-ops", async () => {
    const { url, server, send, stored, runs } = await start();
    const whole = await reader(url, server.accessToken);
    const first = await reader(url, server.accessToken);
    const sent = await send("a to-do list", "client-msg-0001");
    const id = sent.agentMessage.id;
    await until(() => textOf(first.events(), id).length > 300, "a part of the answer");
    first.ws.terminate();
    const had = first.frames.filter((f) => f.type === "event") as Extract<WsServerFrame, { type: "event" }>[];
    const last = had.at(-1)!.seq;
    await sleep(60);

    const second = await reader(url, server.accessToken, last);
    const again = second.frames.find((f) => f.type === "subscribed") as Extract<WsServerFrame, { type: "subscribed" }>;
    // A resume: no greeting, the same number.
    expect(again).toMatchObject({ resync: false, events: [], next: last });
    await until(() => second.events().some((e) => e.type === "message" && e.message.id === id && e.message.kind === "agent" && e.message.status === "done"), "the end of the answer");
    await until(() => whole.events().some((e) => e.type === "message" && e.message.id === id && e.message.kind === "agent" && e.message.status === "done"), "the end, for the reader that stayed");
    const final = await stored(id);
    expect(textOf(first.events(), id) + textOf(second.events(), id)).toBe(final.text);
    expect(textOf(whole.events(), id)).toBe(final.text);
    const resumed = second.frames.filter((f) => f.type === "event").map((f) => (f as { seq: number }).seq);
    expect(Math.min(...resumed)).toBeGreaterThan(last);
    expect(runs.runs).toBe(1);

    // From an older number: events come again, and the page's reducer takes each once.
    const older = had[Math.floor(had.length / 2)]!.seq;
    const third = await reader(url, server.accessToken, older);
    await until(() => third.events().some((e) => e.type === "message" && e.message.id === id && e.message.kind === "agent" && e.message.status === "done"), "the replay");
    let chat = [...first.events(), ...second.events()].reduce(reduceChat, EMPTY_CHAT);
    const before = chat.messages.find((m) => m.id === id)!;
    chat = third.events().reduce(reduceChat, chat);
    expect(chat.messages.find((m) => m.id === id)).toBe(before);
    expect(before.text).toBe(final.text);

    // A number of no log of this server: resync, and the greeting.
    const lost = await reader(url, server.accessToken, 5);
    expect(lost.frames.find((f) => f.type === "subscribed")).toMatchObject({ resync: true });
    expect(lost.events().map((e) => e.type)).toEqual(["messages", "hello"]);
  });

  it("the page's connection: its socket is cut mid-answer; it reconnects and resumes, no second greeting, the same text as a reader that was not cut", async () => {
    const { url, port, server, send, stored, runs } = await start({ provider: new ScriptedProvider({ cadence: { chars: [2, 6], ms: [3, 6], seed: 3 } }) });
    const proxy = await cuttable(port);
    const cut = viewer(proxy.url, server.accessToken);
    const steady = viewer(url, server.accessToken);
    await cut.live();
    await steady.live();
    expect(cut.connection.transport).toBe("ws");
    const sent = await send("a to-do list", "client-msg-0001");
    const id = sent.agentMessage.id;
    const text = (v: typeof cut) => v.chat().messages.find((m) => m.id === id)?.text ?? "";
    await until(() => text(cut).length > 200, "a part of the answer");
    const greetings = cut.events.filter((e) => e.type === "hello" || e.type === "messages").length;
    proxy.cut();
    await until(() => cut.statuses.includes("unreachable"), "the page to notice");
    await until(() => cut.statuses.at(-1) === "live", "the page to be back");
    // Still being written while the page was away and when it came back.
    expect((await stored(id)).status).toBe("running");
    await until(() => (cut.chat().messages.find((m) => m.id === id) as ChatAgentMessage | undefined)?.status === "done", "the end of the answer", 20000);
    await until(() => (steady.chat().messages.find((m) => m.id === id) as ChatAgentMessage | undefined)?.status === "done", "the end, for the steady reader");
    const final = await stored(id);
    expect(text(cut)).toBe(final.text);
    expect(text(steady)).toBe(final.text);
    expect(textOf(cut.events, id)).toBe(textOf(steady.events, id));
    expect(cut.events.filter((e) => e.type === "hello" || e.type === "messages").length).toBe(greetings);
    expect(cut.connection.transport).toBe("ws");
    expect(cut.switched).toEqual([]);
    expect(runs.runs).toBe(1);
  }, 30000);
});

describe("the WebSocket endpoint: generate streams", () => {
  const identity = ident("editor-block", "demo-message-1");
  const generate = (connection: ServerConnection) => {
    const seen = { source: "", done: [] as unknown[], errors: [] as string[] };
    const handle = new ServerModelStream(connection, "page").start({ prompt: "todo", surface: { identity } }, {
      onChunk: (text) => void (seen.source += text),
      onDone: (check) => void seen.done.push(check),
      onError: (error) => void seen.errors.push(error.message),
    });
    return { seen, handle };
  };

  it("a generate turn over the socket: the same events at the same positions as its long-poll log; a second one meanwhile is refused with the cap", async () => {
    const { url, server, runs } = await start({ provider: new ScriptedProvider({ chunkSize: 9, delayMs: 2 }) });
    const c = await reader(url, server.accessToken);
    c.say({ type: "generate", id: "one", body: { viewerId: "raw", prompt: "todo" } });
    await until(() => c.frames.some((f) => f.type === "generate" && f.event.type === "text"), "the first text");
    c.say({ type: "generate", id: "two", body: { viewerId: "raw", prompt: "todo" } });
    await until(() => c.frames.some((f) => f.type === "generate-error"), "the refusal");
    expect(c.frames.find((f) => f.type === "generate-error")).toMatchObject({ id: "two", status: 429, code: "LIMIT_EXCEEDED" });
    await until(() => c.frames.some((f) => f.type === "generate" && f.event.type === "done"), "done");
    const mine = c.frames.filter((f) => f.type === "generate") as Extract<WsServerFrame, { type: "generate" }>[];
    expect(mine.map((f) => f.n)).toEqual(mine.map((_, index) => index + 1));
    expect(mine[0]!.event).toMatchObject({ type: "start", streamId: "gen_1" });
    const polled = (await (await fetch(`${url}/api/generate/gen_1?after=0`, { headers: { "x-sprout-token": server.accessToken } })).json()) as { events: unknown[] };
    expect(mine.map((f) => f.event)).toEqual(polled.events);
    // Reading it again from a position, on the socket: the same events, no run.
    c.say({ type: "generate-resume", id: "three", streamId: "gen_1", after: mine.length - 3 });
    await until(() => c.frames.filter((f) => f.type === "generate" && f.id === "three").length === 3, "the resumed tail");
    expect(c.frames.filter((f) => f.type === "generate" && f.id === "three").map((f) => (f as { n: number }).n)).toEqual([mine.length - 2, mine.length - 1, mine.length]);
    c.say({ type: "generate-resume", id: "four", streamId: "gen_999", after: 0 });
    await until(() => c.frames.some((f) => f.type === "generate-error" && f.id === "four"), "the unknown stream");
    expect(c.frames.find((f) => f.type === "generate-error" && f.id === "four")).toMatchObject({ status: 404 });
    expect(runs.runs).toBe(1);
  });

  it("the page's stream adapter over a socket that is cut mid-generation: the whole source, one done, one model run", async () => {
    const { port, server, runs } = await start({ provider: new ScriptedProvider({ chunkSize: 6, delayMs: 3 }) });
    const proxy = await cuttable(port);
    const page = viewer(proxy.url, server.accessToken);
    await page.live();
    const { seen } = generate(page.connection);
    await until(() => seen.source.length > 150, "a part of the source");
    proxy.cut();
    await until(() => seen.done.length + seen.errors.length > 0, "the end of the stream", 20000);
    expect(seen.errors).toEqual([]);
    expect(seen.source).toBe(TODO_SOURCE);
    expect(seen.done).toEqual([{ length: TODO_SOURCE.length }]);
    expect(runs.runs).toBe(1);
    expect(server.app.conversation("demo-message-1")).toMatchObject([{ turnId: "gen_1", status: "done" }]);
  }, 30000);

  it("Stop over the socket transport is the cancel endpoint: the stream ends cancelled", async () => {
    const { url, server } = await start({ provider: new ScriptedProvider({ chunkSize: 4, delayMs: 5 }) });
    const page = viewer(url, server.accessToken);
    await page.live();
    const { seen, handle } = generate(page.connection);
    await until(() => seen.source.length > 40, "a part of the source");
    handle.cancel();
    await until(() => server.app.conversation("demo-message-1")[0]?.status === "failed", "the turn to end");
    const polled = (await (await fetch(`${url}/api/generate/gen_1?after=0`, { headers: { "x-sprout-token": server.accessToken } })).json()) as { events: { type: string; reason?: string }[] };
    expect(polled.events.at(-1)).toEqual({ type: "cancelled", reason: "stop" });
    expect(seen.done).toEqual([]);
  });
});

describe("the heartbeat", () => {
  it("pings and beats at the interval keep an answering socket; one that stops answering is dropped", async () => {
    const { url, server } = await start({ wsHeartbeatMs: 50 });
    const alive = await reader(url, server.accessToken);
    const deaf = client(`${url}/api/ws`, { autoPong: false });
    await until(() => deaf.state.open, "open");
    deaf.say({ type: "auth", token: server.accessToken });
    await until(() => deaf.state.closed !== null, "the silent socket to be dropped");
    // Dropped without a close frame, after the ping it did not answer.
    expect(deaf.state.closed).toBe(1006);
    expect(deaf.state.pings).toBeGreaterThanOrEqual(1);
    await sleep(200);
    expect(alive.state.closed).toBeNull();
    expect(alive.state.pings).toBeGreaterThanOrEqual(3);
    expect(alive.frames.filter((f) => f.type === "beat").length).toBeGreaterThanOrEqual(3);
  });

  it("the page answers beats, and takes a socket that went silent for dead: it reconnects and resumes", async () => {
    const { url, server } = await start({ wsHeartbeatMs: 40 });
    const page = viewer(url, server.accessToken, { wsIdleMs: 150 });
    await page.live();
    await sleep(400);
    // Beats arrived inside every idle window: never taken for dead.
    expect(page.statuses).toEqual(["connecting", "live"]);

    const quiet = await start({ wsHeartbeatMs: 60_000 });
    const other = viewer(quiet.url, quiet.server.accessToken, { wsIdleMs: 120 });
    await other.live();
    await until(() => other.statuses.includes("unreachable"), "the silent socket to be given up");
    await until(() => other.statuses.at(-1) === "live", "the reconnect");
    expect(other.events.filter((e) => e.type === "hello")).toHaveLength(1);
  });
});

describe("which transport the page uses", () => {
  it("the chooser: ws, then stream, then poll; the first that greets stays; a forced one is the only one", () => {
    const c = new TransportChooser();
    expect(c.current).toBe("ws");
    expect(c.failed("no-hello")).toEqual({ pause: false });
    expect(c.current).toBe("stream");
    expect(c.failed("no-hello")).toEqual({ pause: false });
    expect(c.current).toBe("poll");
    c.greeted();
    // Settled: lost twice, it is tried again; the third time the choice starts over.
    expect(c.failed("lost")).toEqual({ pause: true });
    expect(c.failed("lost")).toEqual({ pause: true });
    expect(c.current).toBe("poll");
    expect(c.failed("lost")).toEqual({ pause: true });
    expect(c.current).toBe("ws");

    // Nothing answers at all (the server is down): from the top again, after a pause.
    const down = new TransportChooser();
    expect(down.failed("no-hello")).toEqual({ pause: false });
    expect(down.failed("lost")).toEqual({ pause: true });
    expect(down.current).toBe("ws");

    // A settled socket that reconnects late is not a reason to leave it at once.
    const settled = new TransportChooser();
    settled.greeted();
    expect(settled.failed("no-hello")).toEqual({ pause: true });
    expect(settled.current).toBe("ws");
    settled.greeted();
    expect(settled.failed("lost")).toEqual({ pause: true });
    expect(settled.current).toBe("ws");

    for (const forced of ["ws", "stream", "poll"] as const) {
      const f = new TransportChooser(forced);
      expect(f.current).toBe(forced);
      expect(f.failed("no-hello")).toEqual({ pause: true });
      expect(f.failed("lost")).toEqual({ pause: true });
      f.greeted();
      for (let i = 0; i < 5; i++) f.failed("lost");
      expect(f.current).toBe(forced);
    }
  });

  it("the URL fragment forces one", () => {
    expect(forcedTransport("#token=abc&transport=poll")).toBe("poll");
    expect(forcedTransport("#/dev&token=abc&transport=ws&x=1")).toBe("ws");
    expect(forcedTransport("#transport=stream")).toBe("stream");
    expect(forcedTransport("#token=abc")).toBeNull();
    expect(forcedTransport("#transport=carrier-pigeon")).toBeNull();
    expect(forcedTransport("#xtransport=poll")).toBeNull();
  });

  it("an Upgrade that is refused: the page falls back to the streamed fetch, live without ever being unreachable", async () => {
    const { url, server, send } = await start();
    const proxy = await httpProxy(url, { buffer: false, upgrade: "refuse" });
    const page = viewer(proxy.url, server.accessToken);
    await page.live();
    expect(proxy.upgrades).toEqual(["/api/ws"]);
    expect(page.connection.transport).toBe("stream");
    expect(page.switched).toEqual(["stream"]);
    expect(page.statuses).toEqual(["connecting", "live"]);
    const sent = await send("a counter", "client-msg-0001", proxy.url);
    await until(() => (page.chat().messages.find((m) => m.id === sent.agentMessage.id) as ChatAgentMessage | undefined)?.status === "done", "the answer over the stream");
  });

  it("no Upgrade and bodies held back: ws, then stream (4 s rule, shortened here), then polls", async () => {
    const { url, server, send } = await start();
    const proxy = await httpProxy(url, { buffer: true, upgrade: "refuse" });
    const page = viewer(proxy.url, server.accessToken, { helloTimeoutMs: 250 });
    await page.live();
    expect(page.connection.transport).toBe("poll");
    expect(page.switched).toEqual(["stream", "poll"]);
    expect(page.statuses).toEqual(["connecting", "live"]);
    const sent = await send("a counter", "client-msg-0001", proxy.url);
    await until(() => (page.chat().messages.find((m) => m.id === sent.agentMessage.id) as ChatAgentMessage | undefined)?.status === "done", "the answer over polls");
  });

  it("an Upgrade that passes while HTTP bodies are held back (a Cloudflare quick tunnel): the page uses the socket and gets every delta as it is written", async () => {
    const { url, server, send, runs } = await start();
    const proxy = await httpProxy(url, { buffer: true, upgrade: "pass" });
    const page = viewer(proxy.url, server.accessToken);
    await page.live();
    expect(page.connection.transport).toBe("ws");
    expect(page.switched).toEqual([]);
    const sent = await send("a to-do list", "client-msg-0001", proxy.url);
    const id = sent.agentMessage.id;
    await until(() => (page.chat().messages.find((m) => m.id === id) as ChatAgentMessage | undefined)?.status === "done", "the answer over the socket");
    expect(page.events.filter((e) => e.type === "message-text").length).toBe(runs.deltas);
    // No streamed GET of the events was ever asked through the proxy.
    expect(proxy.asked.filter((line) => line.startsWith("GET /api/events"))).toEqual([]);
  });

  it("a socket that opens but never greets within its time is left for the streamed fetch", async () => {
    const { url, server } = await start();
    // Accepts the TCP connection and says nothing.
    const held = new Set<Socket>();
    const mute = createTcpServer((socket) => {
      held.add(socket);
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => mute.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => {
      for (const socket of held) socket.destroy();
      mute.close(() => resolve());
    }));
    const began = Date.now();
    const page = viewer(url, server.accessToken, { wsTimeoutMs: 200, webSocketUrl: `ws://127.0.0.1:${(mute.address() as AddressInfo).port}/api/ws` });
    await page.live();
    expect(Date.now() - began).toBeGreaterThanOrEqual(190);
    expect(page.connection.transport).toBe("stream");
  });

  it("forced transports are used whatever else would work", async () => {
    const { url, server } = await start();
    for (const transport of ["ws", "stream", "poll"] as const) {
      const page = viewer(url, server.accessToken, { transport });
      await page.live();
      expect(page.connection.transport).toBe(transport);
      expect(page.switched).toEqual([]);
    }
  });
});

describe("the scripted provider's cadence", () => {
  it("cuts a text into pieces of the asked size and pace, the same for the same seed, never inside a surrogate pair", () => {
    const text = "Hello 👩‍👩‍👧 world, this is a longer text with 🇩🇪 flags and é accents.".repeat(8);
    const cadence = { chars: [2, 6] as const, ms: [15, 40] as const, seed: 42 };
    const pieces = cadencePieces(text, cadence);
    expect(pieces.map((p) => p.text).join("")).toBe(text);
    expect(pieces).toEqual(cadencePieces(text, cadence));
    expect(pieces).not.toEqual(cadencePieces(text, { ...cadence, seed: 43 }));
    for (const piece of pieces) {
      expect(piece.text.length).toBeGreaterThanOrEqual(1);
      expect(piece.text.length).toBeLessThanOrEqual(7);
      expect(piece.pauseMs).toBeGreaterThanOrEqual(15);
      expect(piece.pauseMs).toBeLessThanOrEqual(40);
      const last = piece.text.charCodeAt(piece.text.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
    const sizes = new Set(pieces.map((p) => p.text.length));
    expect(sizes.size).toBeGreaterThanOrEqual(4);
    expect(parseCadence("2-6:15-40")).toEqual({ chars: [2, 6], ms: [15, 40] });
    expect(parseCadence("6-2:15-40")).toBeNull();
    expect(parseCadence("fast")).toBeNull();
  });
});
