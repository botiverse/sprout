// A chat message or a generate turn whose commit is renamed into place and cannot be made
// durable (the directory sync fails after the rename): over real HTTP, on every way a turn
// can be started and read. The result is UNCONFIRMED, never "not sent" and never
// "duplicate" from memory; after a restart the file that is there decides.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { ScriptedProvider } from "../src/provider";
import type { ModelProvider, TurnIo, TurnRequest } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer, ServerOptions } from "../src/server";
import { readSse } from "../src/sse";
import type { ChatMessage, GenerateEvent, GeneratePollResponse, ServerEvent, WsServerFrame } from "../src/wire";
import { faultFs, fileError } from "./faultFs";
import type { Faults } from "./faultFs";
import { SOURCES_AT_1, cleanDirs, ident, init, set, tempDir } from "./helpers";

const FILE = "sprout-demo.json";
const SCOPE = "channel-1";
const servers: DemoServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});
const directorySyncFails = (_path: string, directory: boolean) => {
  if (directory) throw fileError("EIO");
};
const surface = ident("todos", "other-scope");

interface Rig {
  dir: string;
  faults: Faults;
  /** Every turn the provider was given. */
  turns: TurnRequest[];
  /** What the provider does; default: the scripted agent. */
  agent: { run: (turn: TurnRequest, io: TurnIo) => Promise<void> };
}
function rig(dir = tempDir()): Rig {
  const inner = new ScriptedProvider({ chunkSize: 48 });
  return { dir, faults: {}, turns: [], agent: { run: (turn, io) => inner.runTurn(turn, io) } };
}
async function open(r: Rig, options: Partial<ServerOptions> = {}) {
  const provider: ModelProvider = { name: "scripted", model: null, runTurn: (turn, io) => (r.turns.push(turn), r.agent.run(turn, io)) };
  const server = createDemoServer({ ...SOURCES_AT_1, dataDir: r.dir, provider, fs: faultFs(r.faults), ...options });
  servers.push(server);
  const { url } = await server.listen(0);
  const headers = { "content-type": "application/json", "x-sprout-token": server.accessToken };
  const post = async (path: string, body: unknown) => {
    const response = await fetch(url + path, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: response.status, type: response.headers.get("content-type") ?? "", body: (await response.json()) as any };
  };
  const get = async (path: string) => {
    const response = await fetch(url + path, { headers });
    return { status: response.status, body: (await response.json()) as any };
  };
  const send = (clientMessageId: string, text = "a counter") => post("/api/chat/send", { viewerId: "you", scopeId: SCOPE, clientMessageId, text });
  const messages = async (): Promise<ChatMessage[]> => (await get(`/api/chat/messages?scopeId=${SCOPE}`)).body.messages;
  /** A commit that works, so that there is a file from before. */
  const seed = async () => expect((await post("/api/state/propose", { viewerId: "you", input: init(surface, "seed-1", { note: "" }) })).body.outcome.kind).toBe("accepted");
  return { server, url, headers, post, get, send, messages, seed };
}
const fileMessages = (dir: string): ChatMessage[] => (JSON.parse(readFileSync(join(dir, FILE), "utf8")) as { host: { messages: Record<string, ChatMessage[]> } }).host.messages[SCOPE] ?? [];
const summary = (list: ChatMessage[]) => list.map((m) => `${m.id} ${m.kind === "agent" ? m.status : "user"}`);

describe("a chat message whose own first commit goes unconfirmed", () => {
  /** Up to the restart: the send is unconfirmed, the host halted, the same id not confirmed. */
  async function unconfirmedSend() {
    const r = rig();
    const first = await open(r);
    await first.seed();
    const before = readFileSync(join(r.dir, FILE));

    r.faults.fsync = directorySyncFails;
    const sent = await first.send("m-0000001");
    r.faults.fsync = undefined;
    // Not "it was not sent": the file holds the two messages.
    expect([sent.status, sent.body.error.code]).toEqual([503, "RESULT_UNCONFIRMED"]);
    expect(sent.body.error.message).toContain("unconfirmed (not refused)");
    expect(summary(fileMessages(r.dir))).toEqual(["u_1 user", "a_1 running"]);
    // No answer was generated for a message that is not confirmed.
    expect(r.turns).toHaveLength(0);
    expect(first.server.notReady).toMatchObject({ code: "DURABILITY_UNCONFIRMED" });

    // Before a restart the same id is NOT confirmed from what memory holds, however often it is sent.
    for (let i = 0; i < 2; i++) {
      const again = await first.send("m-0000001");
      expect([again.status, again.body.error.code]).toEqual([503, "NOT_READY"]);
    }
    // Another text under the same id is not judged either (no 409 from unconfirmed records).
    expect((await first.send("m-0000001", "something else")).body.error.code).toBe("NOT_READY");
    expect((await first.send("m-0000002")).body.error.code).toBe("NOT_READY");
    // A read stays a read: what the file under its name holds. It promises nothing about the send.
    expect(summary(await first.messages())).toEqual(["u_1 user", "a_1 running"]);
    expect((await first.get("/api/health")).status).toBe(503);
    expect(r.turns).toHaveLength(0);
    expect(summary(fileMessages(r.dir))).toEqual(["u_1 user", "a_1 running"]);
    await first.server.close();
    return { r, before };
  }

  it("the disk KEPT the commit: after a restart the same id is a duplicate of those messages; nothing is generated", async () => {
    const { r } = await unconfirmedSend();
    const second = await open(r);
    expect(second.server.notReady).toBeNull();
    // The answer that never ran is ended by the host's restart rule; it is not written now.
    const again = await second.send("m-0000001");
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ duplicate: true, userMessage: { id: "u_1", clientMessageId: "m-0000001" }, agentMessage: { id: "a_1", status: "failed", error: "the server restarted while this answer was being written" } });
    await second.server.app.idle();
    expect(r.turns).toHaveLength(0);
    expect(summary(await second.messages())).toEqual(["u_1 user", "a_1 failed"]);
    // The intent the id stands for is the kept one's.
    expect((await second.send("m-0000001", "something else")).status).toBe(409);
    // And the host works again.
    const next = await second.send("m-0000002");
    expect(next.body).toMatchObject({ duplicate: false, agentMessage: { id: "a_2" } });
    await second.server.app.idle();
    expect(r.turns).toHaveLength(1);
  });

  it("the disk did NOT keep it: after a restart the same id is a fresh message, answered once", async () => {
    const { r, before } = await unconfirmedSend();
    // What a disk that lost the rename shows: the file of before.
    writeFileSync(join(r.dir, FILE), before);
    const second = await open(r);
    expect(second.server.notReady).toBeNull();
    expect(await second.messages()).toEqual([]);
    const again = await second.send("m-0000001");
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ duplicate: false, userMessage: { id: "u_1" }, agentMessage: { id: "a_1" } });
    await second.server.app.idle();
    expect(r.turns).toHaveLength(1);
    expect(summary(await second.messages())).toEqual(["u_1 user", "a_1 done"]);
    // Sent once more it is that message: never a second generation.
    expect((await second.send("m-0000001")).body).toMatchObject({ duplicate: true, agentMessage: { id: "a_1", status: "done" } });
    await second.server.app.idle();
    expect(r.turns).toHaveLength(1);
    expect(summary(await second.messages())).toEqual(["u_1 user", "a_1 done"]);
  });

  it("failing BEFORE the rename it was not applied: DURABILITY_FAILED, no message, still serving, the same id is then accepted once", async () => {
    const r = rig();
    const s = await open(r);
    await s.seed();
    const before = readFileSync(join(r.dir, FILE));
    r.faults.write = (_path, nth) => (nth === 1 ? { write: 10 } : (() => { throw fileError("ENOSPC"); })());
    const sent = await s.send("m-0000001");
    r.faults.write = undefined;
    expect([sent.status, sent.body.error.code, sent.body.error.message]).toEqual([503, "DURABILITY_FAILED", "the change could not be saved; it was not applied"]);
    expect(readFileSync(join(r.dir, FILE)).equals(before)).toBe(true);
    expect(await s.messages()).toEqual([]);
    expect(s.server.notReady).toBeNull();
    expect(r.turns).toHaveLength(0);
    const again = await s.send("m-0000001");
    expect(again.body).toMatchObject({ duplicate: false, agentMessage: { id: "a_1" } });
    await s.server.app.idle();
    expect(r.turns).toHaveLength(1);
    expect(summary(await s.messages())).toEqual(["u_1 user", "a_1 done"]);
  });

  it("readers of the channel are told that the server halted, when it happens and when they connect", async () => {
    const r = rig();
    const s = await open(r);
    await s.seed();
    const events: ServerEvent[] = [];
    const stream = new AbortController();
    const response = await fetch(`${s.url}/api/events?scopeId=${SCOPE}&viewerId=you`, { headers: s.headers, signal: stream.signal });
    void readSse(response.body!, (message) => void events.push(JSON.parse(message.data) as ServerEvent)).catch(() => undefined);
    r.faults.fsync = directorySyncFails;
    expect((await s.send("m-0000001")).body.error.code).toBe("RESULT_UNCONFIRMED");
    r.faults.fsync = undefined;
    for (let i = 0; i < 100 && !events.some((event) => event.type === "halted"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events.filter((event) => event.type === "halted")).toEqual([{ type: "halted", scopeId: SCOPE, code: "DURABILITY_UNCONFIRMED", message: s.server.notReady!.reason }]);
    // The unconfirmed pair was not announced as messages of the channel.
    expect(events.some((event) => event.type === "message")).toBe(false);
    stream.abort();
    // A reader that connects now: the log as the file holds it, and the halt, last.
    const greeting = (await s.get(`/api/events?scopeId=${SCOPE}&viewerId=you&poll=1`)).body.events as ServerEvent[];
    expect(greeting.map((event) => event.type)).toEqual(["messages", "hello", "halted"]);
  });
});

describe("the start of a generate turn whose first commit goes unconfirmed", () => {
  const body = { viewerId: "you", prompt: "a counter", surface: { identity: ident("ui", "generate-scope") } };

  it("polled: 503 RESULT_UNCONFIRMED, no stream id, no turn", async () => {
    const r = rig();
    const s = await open(r);
    await s.seed();
    r.faults.fsync = directorySyncFails;
    const started = await s.post("/api/generate", { ...body, poll: true });
    expect([started.status, started.body.error.code]).toEqual([503, "RESULT_UNCONFIRMED"]);
    expect(started.body.streamId).toBeUndefined();
    r.faults.fsync = undefined;
    expect((await s.post("/api/generate", { ...body, poll: true })).body.error.code).toBe("NOT_READY");
    expect(r.turns).toHaveLength(0);
  });

  it("streamed: 503 RESULT_UNCONFIRMED as JSON, not a stream", async () => {
    const r = rig();
    const s = await open(r);
    await s.seed();
    r.faults.fsync = directorySyncFails;
    const started = await s.post("/api/generate", body);
    expect([started.status, started.body.error.code]).toEqual([503, "RESULT_UNCONFIRMED"]);
    expect(started.type).toContain("application/json");
    r.faults.fsync = undefined;
    expect((await s.post("/api/generate", body)).body.error.code).toBe("NOT_READY");
    expect(r.turns).toHaveLength(0);
  });

  it("over the WebSocket: generate-error 503 RESULT_UNCONFIRMED, then NOT_READY", async () => {
    const r = rig();
    const s = await open(r);
    await s.seed();
    const frames: WsServerFrame[] = [];
    const ws = new WebSocket(`${s.url.replace(/^http/, "ws")}/api/ws`);
    const until = async (test: () => boolean) => {
      for (let i = 0; i < 300 && !test(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(test()).toBe(true);
    };
    ws.on("message", (data) => void frames.push(JSON.parse(String(data)) as WsServerFrame));
    await new Promise((resolve) => ws.once("open", resolve));
    ws.send(JSON.stringify({ type: "auth", token: s.server.accessToken }));
    await until(() => frames.some((frame) => frame.type === "ready"));
    r.faults.fsync = directorySyncFails;
    ws.send(JSON.stringify({ type: "generate", id: "one", body }));
    await until(() => frames.some((frame) => frame.type === "generate-error"));
    r.faults.fsync = undefined;
    ws.send(JSON.stringify({ type: "generate", id: "two", body }));
    await until(() => frames.filter((frame) => frame.type === "generate-error").length === 2);
    expect(frames.filter((frame) => frame.type === "generate-error").map((frame) => [frame.id, frame.status, frame.code])).toEqual([["one", 503, "RESULT_UNCONFIRMED"], ["two", 503, "NOT_READY"]]);
    expect(frames.some((frame) => frame.type === "generate")).toBe(false);
    expect(r.turns).toHaveLength(0);
    ws.terminate();
  });
});

describe("a stream that had started when a commit goes unconfirmed ends with a terminal error that says so", () => {
  const body = { viewerId: "you", prompt: "a counter", surface: { identity: ident("ui", "generate-scope") } };
  /** Reads a streamed generate to its end. */
  const streamed = async (s: Awaited<ReturnType<typeof open>>, request: unknown): Promise<GenerateEvent[]> => {
    const response = await fetch(`${s.url}/api/generate`, { method: "POST", headers: s.headers, body: JSON.stringify(request) });
    expect(response.status).toBe(200);
    const events: GenerateEvent[] = [];
    await readSse(response.body!, (message) => void events.push(JSON.parse(message.data) as GenerateEvent));
    return events;
  };
  /** Polls a generate stream to its end. */
  const polled = async (s: Awaited<ReturnType<typeof open>>, streamId: string): Promise<GenerateEvent[]> => {
    const events: GenerateEvent[] = [];
    for (let after = 0; ; ) {
      const page = (await s.get(`/api/generate/${streamId}?after=${after}`)).body as GeneratePollResponse;
      events.push(...page.events);
      after = page.next;
      if (page.ended) return events;
    }
  };
  const OWN = { type: "error", code: "RESULT_UNCONFIRMED", message: "the answer was written, but it could not be confirmed that the disk keeps it: its result is unconfirmed. This server takes no more writes until it is started again" };
  const OTHER = { type: "error", code: "NOT_READY", message: "the answer was stopped and its end was not saved: this server takes no writes and runs no turns until it is started again" };

  /** The answer runs whole; the commit of its END is the one that cannot be confirmed. */
  const ownEndFails = (r: Rig) => {
    const scripted = r.agent.run;
    r.agent.run = async (turn, io) => {
      await scripted(turn, io);
      r.faults.fsync = directorySyncFails;
    };
  };
  /** The answer waits; ANOTHER request's commit goes unconfirmed meanwhile. */
  const otherCommitFails = (r: Rig, s: () => Awaited<ReturnType<typeof open>>) => {
    r.agent.run = async (_turn, io) => {
      io.text("Here is ");
      r.faults.fsync = directorySyncFails;
      const other = await s().post("/api/state/propose", { viewerId: "you", input: set(surface, "seed-2", 1, "note", "x") });
      expect(other.body.error.code).toBe("RESULT_UNCONFIRMED");
      r.faults.fsync = undefined;
      // The host stopped this turn.
      expect(io.signal.aborted).toBe(true);
      throw new Error("aborted");
    };
  };

  it("streamed, its own end unconfirmed: start, the text, then error RESULT_UNCONFIRMED", async () => {
    const r = rig();
    const s = await open(r);
    await s.seed();
    ownEndFails(r);
    const events = await streamed(s, body);
    expect(events[0]).toMatchObject({ type: "start" });
    expect(events.filter((event) => event.type === "text").length).toBeGreaterThan(0);
    expect(events.at(-1)).toEqual(OWN);
    expect(events.filter((event) => event.type === "done" || event.type === "error" || event.type === "cancelled")).toHaveLength(1);
    expect(s.server.notReady).toMatchObject({ code: "DURABILITY_UNCONFIRMED" });
    expect((await s.post("/api/generate", body)).body.error.code).toBe("NOT_READY");
  });

  it("polled, its own end unconfirmed: the same terminal event, and the same in a resync", async () => {
    const r = rig();
    const s = await open(r);
    await s.seed();
    ownEndFails(r);
    const started = await s.post("/api/generate", { ...body, poll: true });
    expect(started.status).toBe(200);
    const events = await polled(s, started.body.streamId);
    expect(events[0]).toMatchObject({ type: "start" });
    expect(events.at(-1)).toEqual(OWN);

    // A reader whose position the stream's bounded log no longer holds gets the stream as it stands.
    const small = rig();
    const t = await open(small, { generateLogEvents: 2 });
    await t.seed();
    ownEndFails(small);
    const { streamId } = (await t.post("/api/generate", { ...body, poll: true })).body;
    let page: GeneratePollResponse;
    do page = (await t.get(`/api/generate/${streamId}?after=0`)).body as GeneratePollResponse;
    while (!page.ended);
    expect(page.events).toEqual([]);
    expect(page.resync).toMatchObject({ state: "error", code: "RESULT_UNCONFIRMED", message: OWN.message });
  });

  it("streamed, another commit unconfirmed while it runs: stopped, error NOT_READY", async () => {
    const r = rig();
    const s = await open(r);
    await s.seed();
    otherCommitFails(r, () => s);
    const events = await streamed(s, body);
    expect(events.map((event) => event.type)).toEqual(["start", "text", "error"]);
    expect(events.at(-1)).toEqual(OTHER);
  });

  it("polled, another commit unconfirmed while it runs: stopped, error NOT_READY", async () => {
    const r = rig();
    const s = await open(r);
    await s.seed();
    otherCommitFails(r, () => s);
    const started = await s.post("/api/generate", { ...body, poll: true });
    const events = await polled(s, started.body.streamId);
    expect(events.at(-1)).toEqual(OTHER);
    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
  });

  it("a chat answer whose end goes unconfirmed: not announced as done; after a restart the file decides", async () => {
    const r = rig();
    const s = await open(r);
    await s.seed();
    ownEndFails(r);
    const events: ServerEvent[] = [];
    const stream = new AbortController();
    const response = await fetch(`${s.url}/api/events?scopeId=${SCOPE}&viewerId=you`, { headers: s.headers, signal: stream.signal });
    void readSse(response.body!, (message) => void events.push(JSON.parse(message.data) as ServerEvent)).catch(() => undefined);
    const sent = await s.send("m-0000001");
    expect(sent.body).toMatchObject({ duplicate: false, agentMessage: { id: "a_1", status: "running" } });
    for (let i = 0; i < 300 && !events.some((event) => event.type === "halted"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events.some((event) => event.type === "halted")).toBe(true);
    // The reader saw the answer begin and its text; no event said it was done.
    const announced = events.filter((event) => event.type === "message").map((event) => (event.type === "message" && event.message.kind === "agent" ? event.message.status : "user"));
    expect(announced).toEqual(["user", "running"]);
    stream.abort();
    r.faults.fsync = undefined;
    expect((await s.send("m-0000001")).body.error.code).toBe("NOT_READY");
    await s.server.close();
    // The disk kept it: the answer is there, done, and the same id is its duplicate.
    expect(existsSync(join(r.dir, FILE))).toBe(true);
    const again = rig(r.dir);
    const next = await open(again);
    expect((await next.send("m-0000001")).body).toMatchObject({ duplicate: true, agentMessage: { id: "a_1", status: "done" } });
    await next.server.app.idle();
    expect(again.turns).toHaveLength(0);
  });
});
