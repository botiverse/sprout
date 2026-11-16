// The page's connection (demo/src/serverClient.ts), host adapter and stream adapter over
// the long-poll transport: against the server directly, and through a small reverse proxy
// of this file that holds every upstream response back until it has ended (what a
// Cloudflare quick tunnel did to the streamed responses).
import { createServer, request as httpRequest } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { FrameResult, ResultReceipt, StateReceipt } from "@genui/session";
import { afterEach, describe, expect, it } from "vitest";
import { createPaneHost } from "../../demo/src/hostAdapter";
import { ServerModelStream } from "../../demo/src/modelStream";
import { ServerConnection } from "../../demo/src/serverClient";
import type { ConnectionOptions, ConnectionStatus } from "../../demo/src/serverClient";
import { TODO_SOURCE } from "../src/cannedSources";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer, ServerOptions } from "../src/server";
import type { ServerEvent } from "../src/wire";
import { SOURCES_AT_1, cleanDirs, ident, tempDir } from "./helpers";

const servers: DemoServer[] = [];
const proxies: Server[] = [];
const stops: (() => void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const proxy of proxies.splice(0)) {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  }
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (test: () => boolean, what: string) => {
  const deadline = Date.now() + 8000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
};
const frame = (frameRevision: number) => ({ status: "ready", frame: { envelope: { sourceRevision: 1, runtimeEpoch: 1, frameRevision } } }) as unknown as FrameResult;

interface ProxyOptions {
  /** true: the upstream answered, and its answer is thrown away (the client sees a broken connection). */
  drop?: (method: string, url: string) => boolean;
  /** The URL asked upstream instead. */
  rewrite?: (url: string) => string;
}

/**
 * A reverse proxy on a loopback port that answers only when the upstream response has
 * ENDED, with the whole body at once. A response that never ends is never answered.
 * `answered`: the requests it has answered; `asked`: every request it got.
 */
async function bufferingProxy(target: string, options: ProxyOptions = {}) {
  const asked: string[] = [];
  const answered: string[] = [];
  const server = createServer((request, response) => {
    const line = `${request.method} ${request.url}`;
    asked.push(line);
    const sent: Buffer[] = [];
    request.on("data", (chunk: Buffer) => sent.push(chunk));
    request.on("end", () => {
      const upstream = httpRequest(target + (options.rewrite?.(request.url!) ?? request.url!), { method: request.method, headers: { ...request.headers, host: new URL(target).host } }, (answer) => {
        const body: Buffer[] = [];
        answer.on("data", (chunk: Buffer) => body.push(chunk));
        answer.on("error", () => response.destroy());
        answer.on("end", () => {
          if (options.drop?.(request.method!, request.url!)) return void response.destroy();
          const whole = Buffer.concat(body);
          const headers = { ...answer.headers, "content-length": String(whole.length) };
          delete headers["transfer-encoding"];
          answered.push(line);
          response.writeHead(answer.statusCode ?? 502, headers);
          response.end(whole);
        });
      });
      upstream.on("error", () => response.destroy());
      // The client gave up: so does the proxy.
      response.on("close", () => upstream.destroy());
      upstream.end(Buffer.concat(sent));
    });
  });
  proxies.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked, answered };
}

async function setup(options: Partial<ServerOptions> = {}) {
  const server = createDemoServer({ ...SOURCES_AT_1, dataDir: tempDir(), provider: new ScriptedProvider({ chunkSize: 7, delayMs: 2 }), ...options });
  servers.push(server);
  const { url } = await server.listen(0);
  const identity = ident("editor-block", "demo-message-1");
  const read = () => server.app.read("viewer:test", identity)!;
  /** A pane of a page at `base`: its connection, its adapter, what its surface was told. */
  const pane = async (base: string, name: string, connectionOptions: ConnectionOptions) => {
    const connection = new ServerConnection(base, server.accessToken, connectionOptions);
    const statuses: ConnectionStatus[] = [];
    const events: ServerEvent[] = [];
    stops.push(connection.connect(identity.scopeId, name, (event) => void events.push(event), (status) => void statuses.push(status)));
    await until(() => statuses.at(-1) === "live", "the connection");
    const host = createPaneHost({ connection, identity, viewerId: name, latency: () => 0, log: () => undefined });
    stops.push(() => host.dispose());
    const receipts: StateReceipt[] = [];
    const pushed: StateReceipt[] = [];
    const results: ResultReceipt[] = [];
    host.adapters.subscribeState!(identity.surfaceId, (receipt) => pushed.push(receipt));
    let listener: ((event: { isTrusted: boolean }) => void) | null = null;
    host.attach({ addEventListener: (_: string, handler: typeof listener) => void (listener = handler), removeEventListener: () => undefined } as unknown as HTMLElement);
    host.onResult(frame(1), "finish", { revisionSpace: "authority", sourceRevision: 1 });
    let op = 0;
    return {
      connection, statuses, events, receipts, pushed, results,
      gesture: () => listener!({ isTrusted: true }),
      write: (key: string, value: unknown) => host.adapters.proposeState!({ type: "proposeState", surfaceId: identity.surfaceId, surfaceGeneration: 1, sourceRevision: 1, operationId: `${name}.${++op}`, baseRevision: 0, operations: [{ op: "set" as const, key, value: value as never }] }, (r) => receipts.push(r)),
      action: (text: string, requestId: string) => host.adapters.emitAction!({ type: "emitAction", surfaceId: identity.surfaceId, surfaceGeneration: 1, sourceRevision: 1, action: "reply", requestId, expectedStateRevision: 0, payload: { text } }, (r) => results.push(r)),
    };
  };
  const generate = (connection: ServerConnection) => {
    const seen = { source: "", prose: "", done: [] as unknown[], errors: [] as string[] };
    const handle = new ServerModelStream(connection, "page").start({ prompt: "todo", surface: { identity } }, {
      onChunk: (text) => void (seen.source += text),
      onProse: (text) => void (seen.prose += text),
      onDone: (check) => void seen.done.push(check),
      onError: (error) => void seen.errors.push(error.message),
    });
    return { seen, handle };
  };
  /** Generate, a write seen by the other reader, a button's action, the agent's write and reply. */
  const loop = async (a: Awaited<ReturnType<typeof pane>>, b: Awaited<ReturnType<typeof pane>>) => {
    const { seen } = generate(a.connection);
    await until(() => seen.done.length + seen.errors.length > 0, "the end of the generate stream");
    expect(seen.errors).toEqual([]);
    expect(seen.source).toBe(TODO_SOURCE);
    expect(seen.done).toEqual([{ length: TODO_SOURCE.length }]);
    expect(seen.prose).toContain("Scripted provider: no model was called.");

    a.write("done", { "Draft the spec": true });
    await until(() => a.receipts.length === 1 && b.pushed.length === 1, "the answer and the other reader's push");
    expect(a.receipts[0]).toMatchObject({ type: "accepted", revision: 1 });
    expect(b.pushed[0]).toMatchObject({ type: "snapshot", revision: 1, state: { done: { "Draft the spec": true } } });
    // The writer does not get its own echo as a push.
    expect(a.pushed).toEqual([]);

    b.gesture();
    b.action("summarize", "req-1");
    await until(() => b.results.length === 1, "the receipt");
    expect(b.results[0]).toMatchObject({ status: "queued for the agent", committedStateRevision: 1 });
    for (const p of [a, b]) {
      await until(() => p.events.some((e) => e.type === "turn-end"), "the end of the agent's turn");
      expect(p.pushed.at(-1)).toMatchObject({ type: "snapshot", revision: 2, state: { summary: "1 done (Draft the spec)" } });
      const turn = p.events.filter((e) => e.type.startsWith("turn-"));
      expect(turn.map((e) => e.type)).toEqual(["turn-start", "turn-tool", "turn-tool", ...turn.filter((e) => e.type === "turn-text").map(() => "turn-text"), "turn-end"]);
      expect(turn.filter((e) => e.type === "turn-text").map((e) => (e as { text: string }).text).join("")).toBe("Summary saved to editor-block (state revision 2): 1 done (Draft the spec).\n");
    }
    expect(read()).toMatchObject({ revision: 2, state: { summary: "1 done (Draft the spec)" } });
    expect(server.app.conversation("demo-message-1")).toMatchObject([{ turnId: "gen_1", status: "done" }, { turnId: "act_1", status: "done" }]);
  };
  return { server, url, identity, read, pane, generate, loop };
}

describe("the page over long polls", () => {
  it("transport poll: generate, a write, the push, an action and the agent's turn all complete without a streamed response", async () => {
    const { url, pane, loop } = await setup();
    const proxy = await bufferingProxy(url);
    const a = await pane(proxy.url, "a", { transport: "poll" });
    const b = await pane(proxy.url, "b", { transport: "poll" });
    await loop(a, b);
    // Nothing was asked for as a stream: every events request was a poll, and the generate was polled.
    expect(proxy.asked.filter((line) => line.startsWith("GET /api/events") && !line.includes("poll=1"))).toEqual([]);
    expect(proxy.asked.filter((line) => line.startsWith("GET /api/generate/gen_1?after=")).length).toBeGreaterThan(1);
    expect(a.statuses).toEqual(["connecting", "live"]);
  });

  it("a streaming connect that says no hello in time (a proxy that holds streamed bodies back) falls back to poll for good, and the loop completes", async () => {
    const { url, pane, loop } = await setup();
    const proxy = await bufferingProxy(url);
    const switched: string[] = [];
    const began = Date.now();
    const a = await pane(proxy.url, "a", { helloTimeoutMs: 300 });
    expect(Date.now() - began).toBeGreaterThanOrEqual(290);
    a.connection.onTransport((transport) => void switched.push(transport));
    const b = await pane(proxy.url, "b", { helloTimeoutMs: 300 });
    for (const p of [a, b]) {
      expect(p.connection.transport).toBe("poll");
      // Never "unreachable" on the way: connecting, then live.
      expect(p.statuses).toEqual(["connecting", "live"]);
    }
    // The stream was tried once per connection and the proxy never answered it.
    const streams = (lines: string[]) => lines.filter((line) => line.startsWith("GET /api/events") && !line.includes("poll=1"));
    expect(streams(proxy.asked)).toHaveLength(2);
    expect(streams(proxy.answered)).toEqual([]);
    await loop(a, b);
    // Still polling, and the generate went by poll (a streamed POST would not have been answered until its end).
    expect(streams(proxy.asked)).toHaveLength(2);
    expect(proxy.asked).toContain("GET /api/generate/gen_1?after=0");
    expect(switched).toEqual([]);
  });

  it("with a server that is reached directly, the page stays on the first transport (the WebSocket) and never polls", async () => {
    const { url, pane, server } = await setup();
    const switched: string[] = [];
    const a = await pane(url, "a", { helloTimeoutMs: 150 });
    a.connection.onTransport((transport) => void switched.push(transport));
    await sleep(400);
    expect(a.connection.transport).toBe("ws");
    expect(switched).toEqual([]);
    expect(a.statuses).toEqual(["connecting", "live"]);
    // The socket reads the scope's numbered log (the one a poller would read).
    expect(server.app["scopeLogs"].size).toBe(1);
  });

  it("polls answered twice or lost are placed by the same rules as streamed segments: a repeat is a no-op, a lost answer is asked for again", async () => {
    const { url, pane, generate, server } = await setup({ provider: new ScriptedProvider({ chunkSize: 5, delayMs: 3 }) });
    let polls = 0;
    const proxy = await bufferingProxy(url, {
      // Every poll of the generate stream is asked from up to 4 events earlier: the answer repeats events the page has.
      rewrite: (path) => path.replace(/^(\/api\/generate\/gen_\d+\?after=)(\d+)$/, (_, head: string, after: string) => head + Math.max(0, Number(after) - 4)),
      // The third and the sixth answer never arrive, and one of the events polls is lost too.
      drop: (method, path) => method === "GET" && /[?&]after=/.test(path) && [3, 6, 7].includes(++polls),
    });
    const a = await pane(proxy.url, "a", { transport: "poll" });
    const b = await pane(proxy.url, "b", { transport: "poll" });
    const { seen } = generate(a.connection);
    await until(() => seen.done.length + seen.errors.length > 0, "the end of the generate stream");
    expect(seen.errors).toEqual([]);
    expect(seen.source).toBe(TODO_SOURCE);
    expect(seen.done).toEqual([{ length: TODO_SOURCE.length }]);
    expect(polls).toBeGreaterThan(7);

    // The events poll resumes after a lost answer from its cursor: every revision, once, in order.
    for (let i = 1; i <= 5; i++) {
      a.write("n", i);
      await until(() => a.receipts.length === i, `write ${i}`);
    }
    await until(() => b.pushed.some((p) => p.type === "snapshot" && p.revision === 5), "the last push");
    expect(b.pushed.map((p) => (p.type === "snapshot" ? p.revision : null))).toEqual([1, 2, 3, 4, 5]);
    expect(b.events.filter((e) => e.type === "hello")).toHaveLength(1);
    await server.app.idle();
  });

  it("Stop cancels a polled turn on the server; after it nothing of the run arrives", async () => {
    const { url, pane, generate, server } = await setup({ provider: new ScriptedProvider({ chunkSize: 4, delayMs: 10 }) });
    const proxy = await bufferingProxy(url);
    const a = await pane(proxy.url, "a", { transport: "poll" });
    const { seen, handle } = generate(a.connection);
    await until(() => seen.source.length > 20, "some source");
    handle.cancel();
    const at = seen.source.length;
    await until(() => proxy.answered.includes("POST /api/generate/gen_1/cancel"), "the cancel request");
    await server.app.idle();
    await sleep(100);
    expect(seen.source.length).toBe(at);
    expect(seen.done).toEqual([]);
    expect(seen.errors).toEqual([]);
    expect(server.app.conversation("demo-message-1")).toMatchObject([{ status: "failed", error: "the turn was cancelled or ran past its deadline" }]);
    // The server is free for the next turn at once.
    const next = generate(a.connection);
    await until(() => next.seen.done.length + next.seen.errors.length > 0, "the next run");
    expect(next.seen.errors).toEqual([]);
    expect(next.seen.source).toBe(TODO_SOURCE);
  });

  it("a server that stops its turn because nobody polled says so to a late reader as an error, never as a finish", async () => {
    const { url, server, identity } = await setup({ provider: new ScriptedProvider({ chunkSize: 4, delayMs: 10 }), pollAbandonMs: 100 });
    const connection = new ServerConnection(url, server.accessToken, { transport: "poll" });
    const started = await connection.request<{ streamId: string }>("POST", "/api/generate", { viewerId: "page", prompt: "todo", surface: { identity }, poll: true });
    await until(() => server.app.conversation("demo-message-1")[0]?.status === "failed", "the server stopping the turn");
    const answer = await connection.request<{ events: { type: string; reason?: string }[]; ended: boolean }>("GET", `/api/generate/${started.streamId}?after=0`);
    expect(answer.ended).toBe(true);
    expect(answer.events.at(-1)).toEqual({ type: "cancelled", reason: "abandoned" });
  });
});
