// The long-poll transport over real HTTP on an ephemeral 127.0.0.1 port, with the scripted
// provider: the scope's events as a sequence-numbered bounded log, a generate turn's events
// as a polled stream, and the same caps, token and completion rules as the streamed ones.
import { afterEach, describe, expect, it } from "vitest";
import { TODO_SOURCE } from "../src/cannedSources";
import { parseFences } from "../src/fence";
import type { ModelProvider } from "../src/provider";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer, ServerOptions } from "../src/server";
import { readSse } from "../src/sse";
import type { EventsPollResponse, GenerateEvent, GeneratePollResponse } from "../src/wire";
import { SOURCES_AT_1, GESTURE, act, cleanDirs, ident, set, tempDir } from "./helpers";

const servers: DemoServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (test: () => boolean, what: string) => {
  const deadline = Date.now() + 5000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
};

async function start(options: Partial<ServerOptions> = {}) {
  const server = createDemoServer({ ...SOURCES_AT_1, dataDir: tempDir(), provider: new ScriptedProvider({ chunkSize: 16 }), ...options });
  servers.push(server);
  const { url } = await server.listen(0);
  const headers = { "content-type": "application/json", "x-sprout-token": server.accessToken };
  const post = async (path: string, body?: unknown) => {
    const response = await fetch(url + path, { method: "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as any };
  };
  const get = async (path: string) => {
    const response = await fetch(url + path, { headers });
    return { status: response.status, body: (await response.json()) as any };
  };
  /** One poll of a scope's events: the first (no `after`), or after a sequence number. */
  const events = async (viewerId: string, after?: number, scopeId = "msg-1") => {
    const answer = await get(`/api/events?scopeId=${scopeId}&viewerId=${viewerId}&poll=1${after === undefined ? "" : `&after=${after}`}`);
    expect(answer.status).toBe(200);
    return answer.body as EventsPollResponse;
  };
  /** Polls a generate stream to its end: every event in order, and how many requests it took. */
  const drain = async (streamId: string, from = 0) => {
    const all: GenerateEvent[] = [];
    let after = from;
    let polls = 0;
    for (;;) {
      const answer = await get(`/api/generate/${streamId}?after=${after}`);
      if (answer.status !== 200) throw new Error(`poll answered ${answer.status}`);
      const body = answer.body as GeneratePollResponse;
      polls++;
      expect(body.next).toBe(after + body.events.length);
      all.push(...body.events);
      after = body.next;
      if (body.ended) return { events: all, next: after, polls };
    }
  };
  const streamed = async (body: unknown) => {
    const response = await fetch(`${url}/api/generate`, { method: "POST", headers, body: JSON.stringify(body) });
    const all: GenerateEvent[] = [];
    await readSse(response.body!, (message) => void all.push(JSON.parse(message.data) as GenerateEvent));
    return all;
  };
  return { server, url, headers, post, get, events, drain, streamed };
}

/** A provider that says `chunks` pieces `delayMs` apart and records whether it was aborted. */
function slowProvider(chunks: number, delayMs: number) {
  const seen = { aborted: false, said: 0 };
  const provider: ModelProvider = {
    name: "scripted",
    model: null,
    async runTurn(_request, io) {
      io.signal.addEventListener("abort", () => void (seen.aborted = true), { once: true });
      for (let i = 0; i < chunks; i++) {
        if (io.signal.aborted) throw new Error("aborted");
        io.text(`piece ${i}\n`);
        seen.said++;
        await sleep(delayMs);
      }
    },
  };
  return { provider, seen };
}

describe("GET /api/events?poll=1", () => {
  it("fans the scope's events out to two polling viewers, in order, each with its sequence number; a held poll is answered by the next event", async () => {
    const { post, events } = await start();
    const id = ident();
    const a = await events("a");
    const b = await events("b");
    // The first answer is what a streaming connect sends first, and it ends at once.
    expect(a.events).toEqual([{ type: "hello", scopeId: "msg-1", provider: "scripted", logId: expect.any(String), seq: a.next }]);
    expect(b.events.map((e) => e.type)).toEqual(["hello"]);

    // Both viewers are waiting when the write happens: both are answered by it.
    const heldA = events("a", a.next);
    const heldB = events("b", b.next);
    await sleep(50);
    expect((await post("/api/state/propose", { viewerId: "a", input: set(id, "o1", 0, "x", 1) })).body.outcome).toMatchObject({ kind: "accepted", revision: 1 });
    const [gotA, gotB] = await Promise.all([heldA, heldB]);
    for (const got of [gotA, gotB]) {
      expect(got.events).toMatchObject([{ type: "snapshot", revision: 1, origin: { actorId: "viewer:a", operationId: "o1" }, state: { x: 1 } }]);
      expect(got.events[0]!.seq).toBe(got.next);
    }
    expect(gotA.next).toBe(gotB.next);

    // Events that happen between two polls wait in the log: an action, the agent's turn, its write.
    await post("/api/state/propose", { viewerId: "b", input: set(id, "o2", 1, "done", { "Draft the spec": true }) });
    await post("/api/action", { viewerId: "a", input: act(id, "req-1", 2), gesture: GESTURE });
    for (const [name, from] of [["a", gotA.next], ["b", gotB.next]] as const) {
      const all: EventsPollResponse["events"] = [];
      let after = from;
      while (!all.some((e) => e.type === "turn-end")) {
        const answer = await events(name, after);
        all.push(...answer.events);
        after = answer.next;
      }
      expect(all.map((e) => e.seq)).toEqual([...all.map((e) => e.seq)].sort((x, y) => x - y));
      expect(new Set(all.map((e) => e.seq)).size).toBe(all.length);
      expect(all[0]).toMatchObject({ type: "snapshot", revision: 2, origin: { actorId: "viewer:b" } });
      expect(all.filter((e) => e.type === "turn-start")).toMatchObject([{ turnId: "act_1", cause: { kind: "action", action: "reply" } }]);
      expect(all.filter((e) => e.type === "snapshot").pop()).toMatchObject({ revision: 3, origin: { actorId: "agent:demo" } });
      expect(all[all.length - 1]).toMatchObject({ type: "turn-end", status: "done" });
    }
    // Another scope's viewer saw none of it.
    const other = await events("c", undefined, "msg-2");
    expect(other.events.map((e) => e.type)).toEqual(["hello"]);
  });

  it("resumes after a sequence number: the same events with the same numbers, nothing twice past it; a poll with nothing to say ends empty after the hold time", async () => {
    const { post, events, get } = await start({ pollHoldMs: 120 });
    const id = ident();
    const first = await events("a");
    for (let i = 0; i < 4; i++) await post("/api/state/propose", { viewerId: "a", input: set(id, `o${i}`, i, "n", i) });
    const all = await events("a", first.next);
    expect(all.events.map((e) => (e.type === "snapshot" ? e.revision : null))).toEqual([1, 2, 3, 4]);
    // Asked again from the same place (the answer was lost): the same answer.
    expect(await events("a", first.next)).toEqual(all);
    // From the middle: only what is after it.
    const middle = all.events[1]!.seq;
    expect((await events("a", middle)).events).toEqual(all.events.slice(2));
    // At the head: held, then an empty answer with the same cursor.
    const began = Date.now();
    expect(await events("a", all.next)).toEqual({ events: [], next: all.next });
    expect(Date.now() - began).toBeGreaterThanOrEqual(100);
    // A viewer that connects now starts from the current snapshot, not from the history.
    const late = await events("b");
    expect(late.events).toMatchObject([{ type: "hello" }, { type: "snapshot", revision: 4, origin: null, state: { n: 3 } }]);
    expect(late.next).toBe(all.next);
    expect((await get("/api/events?scopeId=msg-1&viewerId=a&poll=1&after=x")).status).toBe(400);
    expect((await get("/api/events?scopeId=msg-1&viewerId=a&poll=1&after=-1")).status).toBe(400);
    expect((await get("/api/events?scopeId=msg-1&viewerId=a%20b&poll=1")).status).toBe(400);
  });

  it("a cursor older than the ring, or not one of this server's, is answered resync; the viewer then starts as a fresh connect does", async () => {
    const { post, events } = await start({ pollRing: { maxEvents: 3, maxAgeMs: 60_000 } });
    const id = ident();
    const first = await events("a");
    for (let i = 0; i < 3; i++) await post("/api/state/propose", { viewerId: "a", input: set(id, `o${i}`, i, "n", i) });
    // Exactly the ring: still answerable.
    expect((await events("a", first.next)).events).toHaveLength(3);
    for (let i = 3; i < 6; i++) await post("/api/state/propose", { viewerId: "a", input: set(id, `o${i}`, i, "n", i) });
    // Revisions 1..3 fell out of the ring: not "here are 4..6" as if nothing were missing.
    const gone = await events("a", first.next);
    expect(gone).toEqual({ resync: true, events: [], next: gone.next });
    const again = await events("a");
    expect(again.events).toMatchObject([{ type: "hello" }, { type: "snapshot", revision: 6, origin: null, state: { n: 5 } }]);
    expect(again.next).toBe(gone.next);
    // A number from the future (another process's log), and one from before this log existed.
    expect(await events("a", again.next + 1000)).toMatchObject({ resync: true });
    expect(await events("a", 7)).toMatchObject({ resync: true });
    // A scope nobody polled yet: any cursor is foreign to it.
    expect(await events("a", again.next, "msg-9")).toMatchObject({ resync: true });
  });

  it("the ring drops by age too", async () => {
    let now = 1_000_000;
    const { post, events } = await start({ pollRing: { maxEvents: 500, maxAgeMs: 1000 }, now: () => now, pollHoldMs: 50 });
    const id = ident();
    const first = await events("a");
    await post("/api/state/propose", { viewerId: "a", input: set(id, "o0", 0, "n", 0) });
    const one = await events("a", first.next);
    expect(one.events).toHaveLength(1);
    now += 2000;
    // The reader that had it is not asked to resync; the one that had not is.
    expect(await events("a", one.next)).toEqual({ events: [], next: one.next });
    expect(await events("a", first.next)).toMatchObject({ resync: true });
  });
});

describe("POST /api/generate with poll: true", () => {
  const body = { viewerId: "a", prompt: "a todo list with a summarize button", surface: { identity: ident() } };

  it("delivers the same events as the streamed response, in order, and ends only with the explicit completion", async () => {
    const { post, get, drain, streamed } = await start({ provider: new ScriptedProvider({ chunkSize: 16, delayMs: 1 }) });
    const viaStream = await streamed(body);
    const begun = await post("/api/generate", { ...body, poll: true });
    expect([begun.status, begun.body]).toEqual([200, { streamId: "gen_2" }]);
    const polled = await drain("gen_2");
    expect(polled.polls).toBeGreaterThan(1);

    expect(polled.events[0]).toEqual({ type: "start", streamId: "gen_2", provider: "scripted" });
    expect(polled.events.slice(1)).toEqual(viaStream.slice(1));
    const text = polled.events.filter((e) => e.type === "text").map((e) => e.text).join("");
    expect(parseFences(text).blocks).toEqual([{ id: "todos", source: TODO_SOURCE, complete: true }]);
    // One terminal event, the last one, with the answer's length.
    expect(polled.events.filter((e) => e.type === "done" || e.type === "error" || e.type === "cancelled")).toEqual([{ type: "done", length: text.length }]);
    expect(polled.events[polled.events.length - 1]).toEqual({ type: "done", length: text.length });

    // Asked again, from the start or from the middle: the same events at the same places.
    expect((await get("/api/generate/gen_2?after=0")).body).toEqual({ events: polled.events, next: polled.next, ended: true });
    expect((await get("/api/generate/gen_2?after=10")).body.events).toEqual(polled.events.slice(10));
    // At the end: nothing more, at once (not held), and no second terminal event.
    const began = Date.now();
    expect((await get(`/api/generate/gen_2?after=${polled.next}`)).body).toEqual({ events: [], next: polled.next, ended: true });
    expect(Date.now() - began).toBeLessThan(2000);
    expect((await get(`/api/generate/gen_2?after=${polled.next + 1}`)).status).toBe(400);
    expect((await get("/api/conversation?scopeId=msg-1")).body.turns).toMatchObject([{ turnId: "gen_1", status: "done", text }, { turnId: "gen_2", status: "done", text }]);
    // The cancel of a stream that has ended cancels nothing.
    expect((await post("/api/generate/gen_2/cancel")).body).toEqual({ cancelled: false });
  });

  it("a turn that fails, and one past its deadline, end with error and no done", async () => {
    const half: ModelProvider = {
      name: "scripted",
      model: null,
      async runTurn(_request, io) {
        io.text("```genui id=todos\nexport default function");
        throw new Error("upstream detail");
      },
    };
    const failing = await start({ provider: half });
    const { streamId } = (await failing.post("/api/generate", { ...body, poll: true })).body;
    expect((await failing.drain(streamId)).events).toEqual([
      { type: "start", streamId, provider: "scripted" },
      { type: "text", seq: 1, offset: 0, text: "```genui id=todos\nexport default function" },
      { type: "error", message: "the agent turn failed" },
    ]);

    const late = await start({ provider: slowProvider(100, 20).provider, turnDeadlineMs: 100 });
    const second = (await late.post("/api/generate", { ...body, poll: true })).body.streamId;
    const events = (await late.drain(second)).events;
    expect(events[events.length - 1]).toEqual({ type: "error", message: "the turn was cancelled or ran past its deadline" });
    expect(events.some((e) => e.type === "done")).toBe(false);
  });

  it("the cancel endpoint stops a polled turn (and a streamed one): cancelled, never done, the provider is aborted", async () => {
    const { provider, seen } = slowProvider(500, 10);
    const { post, get, drain, url, headers } = await start({ provider });
    const { streamId } = (await post("/api/generate", { ...body, poll: true })).body;
    const some = (await get(`/api/generate/${streamId}?after=0`)).body as GeneratePollResponse;
    expect(some.ended).toBe(false);
    expect(some.events[0]).toMatchObject({ type: "start", streamId });
    expect((await post(`/api/generate/${streamId}/cancel`)).body).toEqual({ cancelled: true });
    const rest = await drain(streamId, some.next);
    expect(rest.events[rest.events.length - 1]).toEqual({ type: "cancelled", reason: "stop" });
    await until(() => seen.aborted, "the provider's abort");
    const all = (await get(`/api/generate/${streamId}?after=0`)).body as GeneratePollResponse;
    expect(all.events.filter((e) => e.type === "done" || e.type === "error" || e.type === "cancelled")).toEqual([{ type: "cancelled", reason: "stop" }]);
    expect(all.events.filter((e) => e.type === "text").length).toBeLessThan(500);
    expect((await post(`/api/generate/${streamId}/cancel`)).body).toEqual({ cancelled: false });
    expect((await get("/api/conversation?scopeId=msg-1")).body.turns).toMatchObject([{ turnId: streamId, status: "failed", error: "the turn was cancelled or ran past its deadline" }]);
    expect((await post("/api/generate/gen_999/cancel")).status).toBe(404);

    // The server is free again, and the same endpoint stops a streamed turn by its id.
    const response = await fetch(`${url}/api/generate`, { method: "POST", headers, body: JSON.stringify(body) });
    const events: GenerateEvent[] = [];
    await readSse(response.body!, (message) => {
      const event = JSON.parse(message.data) as GenerateEvent;
      events.push(event);
      if (event.type === "start") void post(`/api/generate/${event.streamId}/cancel`);
    });
    expect(events[events.length - 1]).toEqual({ type: "cancelled", reason: "stop" });
    // A streamed turn has the same numbered log: its id can be polled (transportSwitch.test.ts).
    const again = (await get("/api/generate/gen_2?after=0")).body as GeneratePollResponse;
    expect(again.ended).toBe(true);
    expect(again.events).toEqual(events);
  });

  it("a polled stream nobody polls is cancelled and its provider aborted; one that is polled is not", async () => {
    const abandoned = slowProvider(500, 10);
    const first = await start({ provider: abandoned.provider, pollAbandonMs: 150 });
    const { streamId } = (await first.post("/api/generate", { ...body, poll: true })).body;
    await until(() => abandoned.seen.aborted, "the abandoned turn's abort");
    expect(abandoned.seen.said).toBeLessThan(100);
    const left = await first.drain(streamId);
    expect(left.events[left.events.length - 1]).toEqual({ type: "cancelled", reason: "abandoned" });
    expect(left.events.some((e) => e.type === "done")).toBe(false);
    await first.server.app.idle();
    // The one-turn-at-a-time lock was given back.
    expect((await first.post("/api/generate", { ...body, poll: true })).status).toBe(200);

    // Polled without a pause (each poll held up to 100 ms): it outlives the abandon time many times over.
    const kept = slowProvider(40, 15);
    const second = await start({ provider: kept.provider, pollAbandonMs: 150, pollHoldMs: 100 });
    const id = (await second.post("/api/generate", { ...body, poll: true })).body.streamId;
    const all = await second.drain(id);
    expect(all.events.filter((e) => e.type === "text")).toHaveLength(40);
    expect(all.events[all.events.length - 1]).toMatchObject({ type: "done" });
    expect(kept.seen.aborted).toBe(false);
  });

  it("an ended stream is dropped after its keep time", async () => {
    const { post, drain, get } = await start({ pollKeepMs: 100 });
    const { streamId } = (await post("/api/generate", { ...body, poll: true })).body;
    await drain(streamId);
    await sleep(250);
    expect((await get(`/api/generate/${streamId}?after=0`)).status).toBe(404);
  });

  it("the caps and the token hold as on the streamed path", async () => {
    const { post, get, drain, url, headers } = await start({ provider: new ScriptedProvider({ chunkSize: 8, delayMs: 5 }), maxPromptChars: 20, maxTurnsPerHour: 3 });
    const short = { viewerId: "a", prompt: "counter", poll: true };
    expect((await post("/api/generate", { ...short, prompt: "x".repeat(21) })).status).toBe(413);
    expect((await post("/api/generate", { ...short, poll: "yes" })).status).toBe(400);

    // One turn at a time: the second is refused while the first runs, polled or streamed.
    const first = await post("/api/generate", short);
    expect(first.status).toBe(200);
    const busy = await post("/api/generate", short);
    expect([busy.status, busy.body.error.code]).toEqual([429, "LIMIT_EXCEEDED"]);
    expect(busy.body.error.message).toMatch(/already running/);
    const busyStream = await fetch(`${url}/api/generate`, { method: "POST", headers, body: JSON.stringify({ viewerId: "a", prompt: "counter" }) });
    expect(busyStream.status).toBe(429);

    // No token: nothing of a stream is readable or stoppable, no poll of the events either.
    const noToken = { "content-type": "application/json" };
    expect((await fetch(`${url}/api/generate/${first.body.streamId}?after=0`, { headers: noToken })).status).toBe(401);
    expect((await fetch(`${url}/api/generate/${first.body.streamId}/cancel`, { method: "POST", headers: noToken })).status).toBe(401);
    expect((await fetch(`${url}/api/generate`, { method: "POST", headers: noToken, body: JSON.stringify(short) })).status).toBe(401);
    expect((await fetch(`${url}/api/events?scopeId=msg-1&viewerId=a&poll=1`, { headers: { ...noToken, "x-sprout-token": "wrong" } })).status).toBe(401);
    expect((await fetch(`${url}/api/events?scopeId=msg-1&viewerId=a&poll=1`, { headers: { ...headers, origin: "https://evil.example" } })).status).toBe(403);
    // The refused requests did not stop the turn.
    expect((await drain(first.body.streamId)).events.pop()).toMatchObject({ type: "done" });

    // Turns per hour: the refused ones were not counted, the two that ran were; one more runs, then no more.
    const third = await post("/api/generate", short);
    expect(third.status).toBe(200);
    await drain(third.body.streamId);
    const fourth = await post("/api/generate", short);
    expect(fourth.status).toBe(200);
    await drain(fourth.body.streamId);
    const over = await post("/api/generate", short);
    expect(over.status).toBe(429);
    expect(over.body.error.message).toMatch(/at most 3 model turns per hour/);
    expect((await get("/api/generate/gen_77?after=0")).status).toBe(404);
  });
});
