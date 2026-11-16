// One generate stream, two transports (real HTTP on a loopback port, scripted provider):
// a stream id is the same stream whichever way it is read; switching never starts a
// second model run; overlapping, repeated and out-of-order answers are applied exactly
// once; a reader the bounded log can no longer serve gets the whole answer so far and
// the stream's state; stop / abandoned are cancellations, never a finish, and what was
// committed before them stays committed.
import { createServer, request as httpRequest } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ServerModelStream } from "../../demo/src/modelStream";
import { ServerConnection } from "../../demo/src/serverClient";
import { TODO_SOURCE } from "../src/cannedSources";
import type { ModelProvider, ToolResult } from "../src/provider";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer, ServerOptions } from "../src/server";
import { readSse } from "../src/sse";
import type { GenerateEvent, GeneratePollResponse } from "../src/wire";
import { SOURCES_AT_1, cleanDirs, ident, init, tempDir } from "./helpers";

const servers: DemoServer[] = [];
const proxies: Server[] = [];
afterEach(async () => {
  for (const proxy of proxies.splice(0)) {
    proxy.closeAllConnections();
    proxy.close();
  }
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (test: () => boolean, what: string) => {
  const deadline = Date.now() + 5000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
};

const identity = ident("todos", "msg-1");
const body = { viewerId: "a", prompt: "a todo list", surface: { identity } };

/** A provider that counts its runs and says whether one was aborted. */
function counting(inner: ModelProvider) {
  const seen = { runs: 0, aborted: 0 };
  const provider: ModelProvider = {
    name: "scripted",
    model: null,
    runTurn(request, io) {
      seen.runs++;
      io.signal.addEventListener("abort", () => void seen.aborted++, { once: true });
      return inner.runTurn(request, io);
    },
  };
  return { provider, seen };
}

async function start(options: Partial<ServerOptions> = {}, scripted: { chunkSize?: number; delayMs?: number } = { chunkSize: 16, delayMs: 2 }) {
  const { provider, seen } = counting(options.provider ?? new ScriptedProvider(scripted));
  const server = createDemoServer({ ...SOURCES_AT_1, dataDir: tempDir(), ...options, provider });
  servers.push(server);
  const { url } = await server.listen(0);
  const headers = { "content-type": "application/json", "x-sprout-token": server.accessToken };
  const post = async (path: string, json?: unknown) => {
    const response = await fetch(url + path, { method: "POST", headers, ...(json === undefined ? {} : { body: JSON.stringify(json) }) });
    return { status: response.status, body: (await response.json()) as any };
  };
  const poll = async (streamId: string, after: number) => {
    const response = await fetch(`${url}/api/generate/${streamId}?after=${after}`, { headers });
    expect(response.status).toBe(200);
    return (await response.json()) as GeneratePollResponse;
  };
  /** Every answer of a poller that reads the stream to its end. */
  const drain = async (streamId: string, from = 0) => {
    const answers: GeneratePollResponse[] = [];
    for (let after = from; ; ) {
      const answer = await poll(streamId, after);
      answers.push(answer);
      after = answer.next;
      if (answer.ended) return answers;
    }
  };
  /** A streamed generate: its events as they arrive, and how to close the response. */
  const streamed = () => {
    const events: GenerateEvent[] = [];
    const controller = new AbortController();
    const ended = fetch(`${url}/api/generate`, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal })
      .then((response) => readSse(response.body!, (message) => void events.push(JSON.parse(message.data) as GenerateEvent)))
      .catch(() => undefined);
    return { events, ended, close: () => controller.abort() };
  };
  return { server, url, headers, post, poll, drain, streamed, seen };
}

/** The page's stream adapter fed by hand: what it told its surface. */
function adapter() {
  let feed: (event: unknown) => void = () => undefined;
  let end: () => void = () => undefined;
  const seen = { source: "", done: [] as unknown[], errors: [] as string[], aborted: false };
  const connection = {
    generate: (_body: unknown, signal: AbortSignal, onEvent: (event: unknown) => void) => {
      feed = onEvent;
      signal.addEventListener("abort", () => void (seen.aborted = true), { once: true });
      return new Promise<void>((resolve) => void (end = resolve));
    },
  } as unknown as ServerConnection;
  const handle = new ServerModelStream(connection, "a").start({ prompt: "todo", surface: { identity } }, {
    onChunk: (text) => void (seen.source += text),
    onDone: (check) => void seen.done.push(check),
    onError: (error) => void seen.errors.push(error.message),
  });
  return { seen, handle, feed: (event: unknown) => feed(event), end: () => end() };
}
const terminal = (events: GenerateEvent[]) => events.filter((e) => e.type === "done" || e.type === "error" || e.type === "cancelled");
const textOf = (events: GenerateEvent[]) => events.map((e) => (e.type === "text" ? e.text : "")).join("");

/** A proxy that cuts the streamed generate response after `bytes` bytes of its body. Everything else passes. */
async function cuttingProxy(target: string, bytes: number) {
  const upstream = new URL(target);
  let cut = 0;
  const server = createServer((request, response) => {
    const forward = httpRequest({ host: upstream.hostname, port: upstream.port, path: request.url, method: request.method, headers: { ...request.headers, host: upstream.host } }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      const streaming = request.method === "POST" && request.url === "/api/generate";
      let sent = 0;
      answer.on("data", (chunk: Buffer) => {
        if (response.destroyed) return;
        response.write(chunk);
        sent += chunk.length;
        if (streaming && sent >= bytes) {
          cut++;
          response.destroy();
          forward.destroy();
        }
      });
      answer.on("end", () => void (response.destroyed || response.end()));
    });
    forward.on("error", () => void response.destroy());
    request.pipe(forward);
  });
  proxies.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, cuts: () => cut };
}

describe("one stream id, whichever transport", () => {
  it("a streamed turn's id can be polled while it runs and after: the same events at the same positions, one model run", async () => {
    const { streamed, drain, poll, seen, server } = await start();
    const sse = streamed();
    await until(() => sse.events.length > 0, "the start event");
    const streamId = (sse.events[0] as { streamId: string }).streamId;
    const polled = (await drain(streamId)).flatMap((answer) => answer.events);
    await sse.ended;
    expect(polled).toEqual(sse.events);
    expect(terminal(polled)).toEqual([{ type: "done", length: textOf(polled).length }]);
    // Afterwards, from any position: the same events, no second terminal event.
    expect(await poll(streamId, 0)).toEqual({ events: sse.events, next: sse.events.length, ended: true });
    expect((await poll(streamId, 5)).events).toEqual(sse.events.slice(5));
    expect(seen).toEqual({ runs: 1, aborted: 0 });
    expect(server.app.conversation("msg-1")).toMatchObject([{ turnId: streamId, status: "done" }]);
  });

  it("(i) a streamed response and a poller overlapping on the same stream: the text is applied once, one terminal event, one model run", async () => {
    const { streamed, drain, seen } = await start();
    const sse = streamed();
    await until(() => sse.events.length > 0, "the start event");
    const streamId = (sse.events[0] as { streamId: string }).streamId;
    const polled = (await drain(streamId)).flatMap((answer) => answer.events);
    await sse.ended;
    const a = adapter();
    // Both connections deliver everything; the poller runs three events ahead, then behind.
    const length = sse.events.length;
    for (let i = 0; i < length; i++) {
      if (i + 3 < length && i % 2 === 0) a.feed(polled[i + 3]);
      a.feed(sse.events[i]);
      a.feed(polled[i]);
    }
    expect(a.seen.errors).toEqual([]);
    expect(a.seen.source).toBe(TODO_SOURCE);
    expect(a.seen.done).toEqual([{ length: TODO_SOURCE.length }]);
    // A late connection delivers the whole stream once more: nothing is appended, nothing finishes again.
    for (const event of polled) a.feed(event);
    expect(a.seen.source).toBe(TODO_SOURCE);
    expect(a.seen.done.length).toBe(1);
    expect(seen.runs).toBe(1);
  });

  it("(i) two pollers whose answers arrive interleaved, repeated and out of order: exactly once, one terminal event, one model run", async () => {
    const { post, poll, drain, seen } = await start({}, { chunkSize: 64, delayMs: 2 });
    const { streamId } = (await post("/api/generate", { ...body, poll: true })).body as { streamId: string };
    // Two real pollers on the same id, at their own pace.
    const [first, second] = await Promise.all([drain(streamId), (async () => (await sleep(15), drain(streamId)))()]);
    const all = first.flatMap((answer) => answer.events);
    expect(second.flatMap((answer) => answer.events)).toEqual(all);
    // The same stream cut into answers of 5 and of 7 events, as two pollers would get them.
    const batches = (size: number) => Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));
    const five = batches(5);
    const seven = batches(7);
    const order: GenerateEvent[][] = [];
    for (let i = 0; i < Math.max(five.length, seven.length); i += 2) {
      // Each pair of answers of a poller arrives swapped; the pollers alternate; one answer comes twice.
      for (const list of [five, seven]) {
        if (list[i + 1]) order.push(list[i + 1]!);
        if (list[i]) order.push(list[i]!);
      }
      if (five[i]) order.push(five[i]!);
    }
    // The terminal event is in an answer that arrives BEFORE the answer in front of it.
    const doneAt = order.findIndex((batch) => batch.some((e) => e.type === "done"));
    expect(order.slice(doneAt + 1).flat().some((e) => e.type === "text")).toBe(true);
    const a = adapter();
    for (const batch of order) for (const event of batch) a.feed(event);
    expect(a.seen.errors).toEqual([]);
    expect(a.seen.source).toBe(TODO_SOURCE);
    expect(a.seen.done).toEqual([{ length: TODO_SOURCE.length }]);
    expect(seen.runs).toBe(1);
    expect((await poll(streamId, 0)).events.filter((e) => e.type === "done" || e.type === "error" || e.type === "cancelled").length).toBe(1);
  });

  it("the page's connection continues a streamed response that breaks by polls of the same stream id: the whole source, one model run, no cancel", async () => {
    const { url, server, seen } = await start({}, { chunkSize: 16, delayMs: 3 });
    // The 2 KB padding comment, then some events, then the connection is cut.
    const proxy = await cuttingProxy(url, 2048 + 900);
    const connection = new ServerConnection(proxy.url, server.accessToken, { transport: "stream" });
    const got = { source: "", done: [] as unknown[], errors: [] as string[] };
    new ServerModelStream(connection, "a").start({ prompt: "todo", surface: { identity } }, {
      onChunk: (text) => void (got.source += text),
      onDone: (check) => void got.done.push(check),
      onError: (error) => void got.errors.push(error.message),
    });
    await until(() => got.done.length + got.errors.length > 0, "the end of the run");
    expect(proxy.cuts()).toBe(1);
    expect(got.errors).toEqual([]);
    expect(got.source).toBe(TODO_SOURCE);
    expect(got.done).toEqual([{ length: TODO_SOURCE.length }]);
    expect(connection.transport).toBe("stream");
    expect(seen).toEqual({ runs: 1, aborted: 0 });
    expect(server.app.conversation("msg-1")).toMatchObject([{ turnId: "gen_1", status: "done" }]);
    expect(server.app.conversation("msg-1").length).toBe(1);
  });

  it("a streamed response that is closed with no poll after it is cancelled as abandoned after the grace time: never a finish", async () => {
    const { streamed, poll, seen, server } = await start({ streamGraceMs: 80 }, { chunkSize: 4, delayMs: 10 });
    const sse = streamed();
    await until(() => sse.events.some((e) => e.type === "text"), "some text");
    const streamId = (sse.events[0] as { streamId: string }).streamId;
    sse.close();
    await until(() => seen.aborted === 1, "the provider's abort");
    await server.app.idle();
    const after = await poll(streamId, 0);
    expect(after.ended).toBe(true);
    expect(terminal(after.events)).toEqual([{ type: "cancelled", reason: "abandoned" }]);
    expect(server.app.conversation("msg-1")).toMatchObject([{ status: "failed" }]);
  });

  it("a poll inside the grace time keeps the turn: the reader switched, the run goes on to its done", async () => {
    const { streamed, drain, seen } = await start({ streamGraceMs: 300 }, { chunkSize: 16, delayMs: 3 });
    const sse = streamed();
    await until(() => sse.events.filter((e) => e.type === "text").length >= 3, "some text");
    const streamId = (sse.events[0] as { streamId: string }).streamId;
    sse.close();
    await sse.ended;
    const before = sse.events.slice();
    const rest = (await drain(streamId, before.length)).flatMap((answer) => answer.events);
    // Nothing twice, nothing missing: the positions are the stream's, not the connection's.
    const a = adapter();
    for (const event of [...before, ...rest]) a.feed(event);
    expect(a.seen.errors).toEqual([]);
    expect(a.seen.source).toBe(TODO_SOURCE);
    expect(terminal(rest).map((e) => e.type)).toEqual(["done"]);
    expect(seen).toEqual({ runs: 1, aborted: 0 });
  });
});

describe("(ii) a poller behind the stream's bounded log", () => {
  it("gets a resync with the whole answer so far and state running; the final source is that of an uninterrupted run", async () => {
    const { post, poll, server, seen } = await start({ generateLogEvents: 8 }, { chunkSize: 16, delayMs: 3 });
    const { streamId } = (await post("/api/generate", { ...body, poll: true })).body as { streamId: string };
    const connection = new ServerConnection(server.url(), server.accessToken, { transport: "poll" });
    const a = adapter();
    const first = await poll(streamId, 0);
    expect(first.resync).toBeUndefined();
    for (const event of first.events) a.feed(event);
    const held = a.seen.source;
    // The reader is away while more than the ring's 8 events happen: a segment is lost to it.
    let now = first;
    await until(() => (void poll(streamId, first.next + 20).then((answer) => (now = answer), () => undefined), now.next > first.next + 20), "the stream to move on");
    const missed = await poll(streamId, first.next);
    expect(missed.events).toEqual([]);
    expect(missed.resync).toMatchObject({ streamId, provider: "scripted", state: "running" });
    expect(missed.resync!.offset).toBe(missed.resync!.text.length);
    expect(missed.resync!.text.length).toBeGreaterThan(textOf(first.events).length + 8 * 16 - 1);
    expect(missed.resync!.text.startsWith(textOf(first.events))).toBe(true);
    // The page's own poll loop goes on from there (resync first, then events).
    a.feed({ type: "resync", ...missed.resync });
    expect(a.seen.source.startsWith(held)).toBe(true);
    expect(a.seen.source.length).toBeGreaterThan(held.length);
    await connection.pollStream(streamId, missed.next, new AbortController().signal, (event) => a.feed(event));
    expect(a.seen.errors).toEqual([]);
    expect(a.seen.source).toBe(TODO_SOURCE);
    expect(a.seen.done).toEqual([{ length: TODO_SOURCE.length }]);
    expect(seen).toEqual({ runs: 1, aborted: 0 });
  });

  it("after the end: state completed with the length; a reader that held a prefix finishes from it, one that holds other text is a conflict", async () => {
    const { post, poll, drain } = await start({ generateLogEvents: 8 });
    const { streamId } = (await post("/api/generate", { ...body, poll: true })).body as { streamId: string };
    const first = await poll(streamId, 0);
    // A second reader keeps the stream alive to its end; the first one comes back late.
    await drain(streamId, first.next);
    const late = await poll(streamId, first.next);
    expect(late).toMatchObject({ events: [], ended: true, resync: { state: "completed", segments: expect.any(Number) } });
    expect(late.resync!.length).toBe(late.resync!.text.length);

    const a = adapter();
    for (const event of first.events) a.feed(event);
    a.feed({ type: "resync", ...late.resync });
    expect(a.seen.errors).toEqual([]);
    expect(a.seen.source).toBe(TODO_SOURCE);
    expect(a.seen.done).toEqual([{ length: TODO_SOURCE.length }]);

    const other = adapter();
    other.feed({ type: "start", streamId, provider: "scripted" });
    other.feed({ type: "text", seq: 1, offset: 0, text: "something else entirely" });
    other.feed({ type: "resync", ...late.resync });
    expect(other.seen.done).toEqual([]);
    expect(other.seen.errors).toEqual(["SOURCE_CONFLICT: the server's text of the stream is not a continuation of what arrived"]);
    // A resync that claims completion at another length completes nothing.
    const short = adapter();
    short.feed({ type: "resync", ...late.resync, length: late.resync!.text.length + 1 });
    expect(short.seen.done).toEqual([]);
    expect(short.seen.errors.length).toBe(1);
  });

  it("a cancelled stream resyncs as cancelled with the text it had: never completed", async () => {
    const { post, poll } = await start({ generateLogEvents: 4 }, { chunkSize: 8, delayMs: 5 });
    const { streamId } = (await post("/api/generate", { ...body, poll: true })).body as { streamId: string };
    let seenNext = 0;
    await until(() => (void poll(streamId, 0).then((answer) => (seenNext = answer.next), () => undefined), seenNext > 12), "some events");
    expect((await post(`/api/generate/${streamId}/cancel`)).body).toEqual({ cancelled: true });
    await until(() => (void poll(streamId, seenNext).then((answer) => (seenNext = answer.ended ? -1 : answer.next), () => undefined), seenNext === -1), "the end");
    const late = await poll(streamId, 1);
    expect(late.resync).toMatchObject({ state: "cancelled", reason: "stop" });
    const a = adapter();
    a.feed({ type: "resync", ...late.resync });
    expect(a.seen.done).toEqual([]);
    expect(a.seen.errors).toEqual(["the turn was cancelled"]);
  });
});

describe("(iii) cancel is not a finish, and not a rollback", () => {
  /** Reads the state, patches it, then talks slowly. */
  function patchingProvider() {
    const made = { patched: null as ToolResult | null };
    const inner = new ScriptedProvider({ chunkSize: 4, delayMs: 10 });
    const provider: ModelProvider = {
      name: "scripted",
      model: null,
      async runTurn(request, io) {
        const read = await io.tools.readState(request.surfaceId!);
        made.patched = await io.tools.patchState(request.surfaceId!, "summary", "written by the agent before the stop", read.revision as number);
        await inner.runTurn(request, io);
      },
    };
    return { provider, made };
  }

  it("data that arrives after Stop (a late poll answer, a late segment, a late done) is ignored: nothing is appended, nothing finishes", async () => {
    const { post, poll, drain, seen } = await start({}, { chunkSize: 16, delayMs: 2 });
    const { streamId } = (await post("/api/generate", { ...body, poll: true })).body as { streamId: string };
    // The whole stream, as answers that are still "in flight" when Stop is pressed.
    const answers = await drain(streamId);
    const all = answers.flatMap((answer) => answer.events);
    const a = adapter();
    for (const event of all.slice(0, 6)) a.feed(event);
    const held = a.seen.source;
    a.handle.cancel();
    expect(a.seen.aborted).toBe(true);
    for (const event of all.slice(6)) a.feed(event);
    a.feed({ type: "resync", streamId, provider: "scripted", text: textOf(all), offset: textOf(all).length, segments: 999, state: "completed", length: textOf(all).length });
    a.end();
    await sleep(10);
    expect(a.seen.source).toBe(held);
    expect(a.seen.done).toEqual([]);
    expect(a.seen.errors).toEqual([]);
    expect(seen.runs).toBe(1);
    expect((await poll(streamId, 0)).ended).toBe(true);
  });

  it("a run the server cancelled ends once as an error; a late done of the same stream does not finish it", async () => {
    const a = adapter();
    a.feed({ type: "start", streamId: "gen_1", provider: "scripted" });
    a.feed({ type: "text", seq: 1, offset: 0, text: "```genui id=todos\nexport default" });
    a.feed({ type: "cancelled", reason: "stop" });
    a.feed({ type: "text", seq: 2, offset: 32, text: " function A() {}\n```\n" });
    a.feed({ type: "done", length: 53 });
    expect(a.seen.done).toEqual([]);
    expect(a.seen.errors).toEqual(["the turn was cancelled"]);
    expect(a.seen.source).toBe("export default");
  });

  it("Stop on a streamed turn is the cancel endpoint: cancelled (stop), the provider aborted; a patch_state committed before it is still in the state", async () => {
    const { provider, made } = patchingProvider();
    const { server, post, poll, seen } = await start({ provider });
    expect((await post("/api/state/propose", { viewerId: "a", input: init(identity, "op-init", { done: {} }) })).body.outcome).toMatchObject({ kind: "accepted", revision: 1 });
    const connection = new ServerConnection(server.url(), server.accessToken, { transport: "stream" });
    const got = { source: "", done: [] as unknown[], errors: [] as string[] };
    const handle = new ServerModelStream(connection, "a").start({ prompt: "todo", surface: { identity } }, {
      onChunk: (text) => void (got.source += text),
      onDone: (check) => void got.done.push(check),
      onError: (error) => void got.errors.push(error.message),
    });
    await until(() => got.source.length > 10, "some source");
    expect(made.patched).toMatchObject({ ok: true, revision: 2 });
    handle.cancel();
    await until(() => seen.aborted === 1, "the provider's abort");
    await server.app.idle();
    const held = got.source;
    await sleep(50);
    // The page: no finish, no error callback after its own cancel, nothing more appended.
    expect([got.source, got.done, got.errors]).toEqual([held, [], []]);
    // The server: an explicit cancellation, not a completion ...
    const stream = await poll("gen_1", 0);
    expect(terminal(stream.events)).toEqual([{ type: "cancelled", reason: "stop" }]);
    expect(server.app.conversation("msg-1")).toMatchObject([{ turnId: "gen_1", status: "failed" }]);
    // ... and what the turn committed before it is the state, at its revision: not rolled back.
    expect(server.app.read("viewer:a", identity)).toMatchObject({ revision: 2, state: { done: {}, summary: "written by the agent before the stop" } });
    const state = await fetch(`${server.url()}/api/state?scopeId=msg-1&surfaceId=todos&surfaceGeneration=1&stateSchemaVersion=1&viewerId=a`, { headers: { "x-sprout-token": server.accessToken } });
    expect(((await state.json()) as { snapshot: { revision: number } }).snapshot.revision).toBe(2);
  });
});
