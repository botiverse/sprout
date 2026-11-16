// The whole loop over real HTTP on an ephemeral 127.0.0.1 port, with the scripted
// provider: two viewers on one scope, writes, an action, the agent's read / patch /
// reply, the generate stream, the caps and the access checks.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TODO_SOURCE, TODO_SOURCE_REVISED } from "../src/cannedSources";
import { parseFences } from "../src/fence";
import type { ModelProvider } from "../src/provider";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer, staticFile } from "../src/server";
import type { DemoServer, ServerOptions } from "../src/server";
import { readSse } from "../src/sse";
import type { GenerateEvent, ServerEvent } from "../src/wire";
import { SOURCES_AT_1, GESTURE, act, cleanDirs, ident, init, set, tempDir } from "./helpers";

const servers: DemoServer[] = [];
const streams: AbortController[] = [];
afterEach(async () => {
  for (const stream of streams.splice(0)) stream.abort();
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});

async function start(options: Partial<ServerOptions> = {}, dataDir = tempDir()) {
  const server = createDemoServer({ ...SOURCES_AT_1, dataDir, provider: new ScriptedProvider({ chunkSize: 16 }), ...options });
  servers.push(server);
  const { url } = await server.listen(0);
  const headers = { "content-type": "application/json", "x-sprout-token": server.accessToken };
  const post = async (path: string, body: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(url + path, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as any };
  };
  const get = async (path: string) => {
    const response = await fetch(url + path, { headers });
    return { status: response.status, body: (await response.json()) as any };
  };
  /** An SSE viewer of a scope: its events, and a way to wait for one. */
  const viewer = async (viewerId: string, scopeId = "msg-1") => {
    const controller = new AbortController();
    streams.push(controller);
    const events: ServerEvent[] = [];
    const waiting: (() => void)[] = [];
    const response = await fetch(`${url}/api/events?scopeId=${scopeId}&viewerId=${viewerId}`, { headers, signal: controller.signal });
    expect(response.headers.get("content-type")).toMatch(/text\/event-stream/);
    void readSse(response.body!, (message) => {
      events.push(JSON.parse(message.data) as ServerEvent);
      for (const wake of waiting.splice(0)) wake();
    }).catch(() => undefined);
    const until = async (test: (events: ServerEvent[]) => boolean) => {
      const deadline = Date.now() + 5000;
      while (!test(events)) {
        if (Date.now() > deadline) throw new Error(`timed out; got ${events.map((e) => e.type).join(", ")}`);
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          setTimeout(resolve, 50);
        });
      }
    };
    await until((e) => e.some((x) => x.type === "hello"));
    return { events, until };
  };
  const generate = async (body: unknown) => {
    const response = await fetch(`${url}/api/generate`, { method: "POST", headers, body: JSON.stringify(body) });
    const events: GenerateEvent[] = [];
    if (response.status === 200) await readSse(response.body!, (message) => void events.push(JSON.parse(message.data) as GenerateEvent));
    return { status: response.status, events, error: response.status === 200 ? null : ((await response.json()) as any) };
  };
  return { server, url, post, get, viewer, generate, headers };
}

describe("access", () => {
  it("needs the token, a loopback origin and a body of the declared shape", async () => {
    const { url, post, get, headers } = await start();
    expect((await fetch(`${url}/api/health`)).status).toBe(401);
    expect((await fetch(`${url}/api/health`, { headers: { "x-sprout-token": "wrong" } })).status).toBe(401);
    expect((await get("/api/health")).body).toEqual({ ok: true, provider: "scripted", model: null });
    expect((await fetch(`${url}/api/health`, { headers: { ...headers, origin: "https://evil.example" } })).status).toBe(403);
    expect((await fetch(`${url}/api/health`, { headers: { ...headers, origin: "http://localhost:5173" } })).status).toBe(200);
    expect((await fetch(`${url}/api/agent-tool`, { method: "POST", headers: { "content-type": "application/json", "x-sprout-turn-secret": "nope" }, body: "{}" })).status).toBe(401);

    const id = ident();
    const bad = async (body: unknown) => (await post("/api/state/propose", body)).status;
    expect(await bad({ viewerId: "a", input: set(id, "o", 0, "x", 1) })).toBe(200);
    expect(await bad({ viewerId: "a b", input: set(id, "o2", 1, "x", 1) })).toBe(400);
    expect(await bad({ viewerId: "a", input: { ...set(id, "o3", 1, "x", 1), identity: { scopeId: "msg-1", surfaceId: "todos" } } })).toBe(400);
    expect(await bad({ viewerId: "a", input: { ...set(id, "o4", 1, "x", 1), expectedRevision: 1.5 } })).toBe(400);
    expect(await bad({ viewerId: "a", input: { ...set(id, "o5", 1, "x", 1), operationId: "" } })).toBe(400);
    expect(await bad({ viewerId: "a", input: { ...set(id, "o6", 1, "x", 1), operations: [{ op: "delete", key: "x" }] } })).toBe(400);
    expect(await bad({ viewerId: "a", input: { ...set(id, "o7", 1, "x", 1), operations: [{ op: "set", key: "x", value: 1, path: "a.b" }] } })).toBe(400);
    expect(await bad({ viewerId: "a", input: { ...init(id, "o8", { a: 1 }), expectedRevision: 1 } })).toBe(400);
    expect((await post("/api/action", { viewerId: "a", input: act(id, "r", 1) })).status).toBe(400); // no gesture
    // None of the refused requests changed anything.
    expect((await get("/api/state?scopeId=msg-1&surfaceId=todos&surfaceGeneration=1&stateSchemaVersion=1&viewerId=a")).body.snapshot).toMatchObject({ revision: 1, state: { x: 1 } });
  });
});

describe("static files (SPROUT_STATIC_DIR)", () => {
  it("serves files of the directory only, with their content types, without a token; /api still needs one", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "site/assets"), { recursive: true });
    writeFileSync(join(dir, "site/index.html"), "<!doctype html><title>page</title>");
    writeFileSync(join(dir, "site/assets/app.js"), "export {}");
    writeFileSync(join(dir, "site/assets/engine.wasm"), Buffer.from([0, 97, 115, 109]));
    writeFileSync(join(dir, "secret.txt"), "outside");
    const { url, server } = await start({ staticDir: join(dir, "site") }, join(dir, "data"));
    const head = async (path: string, init: RequestInit = {}) => {
      const response = await fetch(url + path, init);
      return [response.status, response.headers.get("content-type")];
    };
    expect(await head("/")).toEqual([200, "text/html; charset=utf-8"]);
    expect(await (await fetch(`${url}/index.html`)).text()).toContain("<title>page</title>");
    expect(await head("/assets/app.js")).toEqual([200, "text/javascript; charset=utf-8"]);
    expect(await head("/assets/engine.wasm")).toEqual([200, "application/wasm"]);
    expect(await head("/assets/")).toEqual([404, "application/json; charset=utf-8"]);
    expect(await head("/missing.js")).toEqual([404, "application/json; charset=utf-8"]);
    expect((await head("/index.html", { method: "POST" }))[0]).toBe(404);
    // Nothing outside the directory, however the path is written (fetch would normalise "..", so the raw paths are judged directly).
    for (const path of ["/../secret.txt", "/assets/../../secret.txt", "/%2e%2e/secret.txt", "/..%2fsecret.txt", "/assets/..%5c..%5csecret.txt", "/%00", "//etc/passwd", "/assets/%zz"]) {
      expect(staticFile(join(dir, "site"), path), path).toBeNull();
    }
    expect(staticFile(join(dir, "site"), "/assets/../index.html")).toBe(join(dir, "site/index.html"));
    expect((await head("/%2e%2e/secret.txt"))[0]).toBe(404);
    // The API is as before.
    expect((await fetch(`${url}/api/health`)).status).toBe(401);
    expect((await fetch(`${url}/api/health`, { headers: { "x-sprout-token": server.accessToken } })).status).toBe(200);
  });
});

describe("the loop", () => {
  it("two viewers, writes, an action, the agent's patch and reply", async () => {
    const { post, get, viewer } = await start();
    const id = ident();
    const one = await viewer("a");
    const two = await viewer("b");

    expect((await post("/api/state/propose", { viewerId: "a", input: init(id, "a-init", { done: {}, note: "", summary: "" }) })).body.outcome).toMatchObject({ kind: "accepted", revision: 1 });
    expect((await post("/api/state/propose", { viewerId: "b", input: init(id, "b-init", { done: {}, note: "", summary: "" }) })).body.outcome).toMatchObject({ kind: "conflict", revision: 1 });
    expect((await post("/api/state/propose", { viewerId: "a", input: set(id, "a-1", 1, "done", { "Draft the spec": true }) })).body.outcome).toMatchObject({ kind: "accepted", revision: 2 });
    // B writes on what it has not seen replaced: a conflict with the confirmed state, then again on it.
    expect((await post("/api/state/propose", { viewerId: "b", input: set(id, "b-1", 1, "note", "hi") })).body.outcome).toMatchObject({ kind: "conflict", revision: 2, state: { done: { "Draft the spec": true } } });
    expect((await post("/api/state/propose", { viewerId: "b", input: set(id, "b-2", 2, "note", "hi") })).body.outcome).toMatchObject({ kind: "accepted", revision: 3 });

    // Both viewers were pushed every accepted revision, in order, each saying whose write it was.
    for (const v of [one, two]) {
      await v.until((e) => e.filter((x) => x.type === "snapshot").length >= 3);
      expect(v.events.filter((x) => x.type === "snapshot").map((x) => [x.revision, x.origin?.actorId, x.origin?.operationId])).toEqual([
        [1, "viewer:a", "a-init"],
        [2, "viewer:a", "a-1"],
        [3, "viewer:b", "b-2"],
      ]);
    }

    // A real gesture's action: accepted and queued. The receipt is not "the agent has it".
    const receipt = await post("/api/action", { viewerId: "a", input: act(id, "req-1", 3), gesture: GESTURE });
    expect(receipt.status).toBe(200);
    expect(receipt.body.outcome).toMatchObject({ kind: "receipt", status: "queued", committedStateRevision: 3 });
    for (const v of [one, two]) {
      await v.until((e) => e.some((x) => x.type === "turn-end"));
      const turn = v.events.filter((x) => x.type.startsWith("turn-"));
      expect(turn[0]).toMatchObject({ type: "turn-start", turnId: "act_1", cause: { kind: "action", surfaceId: "todos", action: "reply", actorId: "viewer:a" } });
      expect(turn.filter((x) => x.type === "turn-tool").map((x) => (x as { line: string }).line)).toEqual(["read_state(todos) -> ok", "patch_state(todos, summary, expectedRevision 3) -> ok"]);
      expect(turn.filter((x) => x.type === "turn-text").map((x) => (x as { text: string }).text).join("")).toBe('Summary saved to todos (state revision 4): 1 done (Draft the spec); note: "hi".\n');
      expect(turn[turn.length - 1]).toMatchObject({ type: "turn-end", status: "done" });
      // The agent's write reached both as a snapshot from the agent's own actor.
      expect(v.events.filter((x) => x.type === "snapshot").pop()).toMatchObject({ revision: 4, origin: { actorId: "agent:demo" }, state: { summary: '1 done (Draft the spec); note: "hi"' } });
    }
    expect((await get("/api/conversation?scopeId=msg-1")).body.turns).toMatchObject([{ turnId: "act_1", status: "done" }]);

    // "restyle": the agent's answer carries a new source for the same surface id.
    await post("/api/action", { viewerId: "b", input: act(id, "req-2", 4, "reply", { text: "restyle" }), gesture: GESTURE });
    await two.until((e) => e.filter((x) => x.type === "turn-end").length === 2);
    const turns = (await get("/api/conversation?scopeId=msg-1")).body.turns;
    expect(parseFences(turns[1].text).blocks).toEqual([{ id: "todos", source: TODO_SOURCE_REVISED, complete: true }]);
    expect((await get("/api/state?scopeId=msg-1&surfaceId=todos&surfaceGeneration=1&stateSchemaVersion=1&viewerId=b")).body.snapshot.revision).toBe(4);
  });

  it("a restart keeps the state and the conversation; a late viewer starts from the current snapshot", async () => {
    const dir = tempDir();
    const id = ident();
    const first = await start({}, dir);
    await first.post("/api/state/propose", { viewerId: "a", input: set(id, "o1", 0, "done", { "Draft the spec": true }) });
    await first.post("/api/action", { viewerId: "a", input: act(id, "req-1", 1), gesture: GESTURE });
    await first.server.app.idle();
    await first.server.kill();

    const second = await start({}, dir);
    const late = await second.viewer("c");
    await late.until((e) => e.some((x) => x.type === "snapshot"));
    expect(late.events.filter((x) => x.type === "snapshot")).toMatchObject([{ revision: 2, origin: null, state: { summary: "1 done (Draft the spec)" } }]);
    expect((await second.get("/api/conversation?scopeId=msg-1")).body.turns).toHaveLength(1);
    expect((await second.post("/api/action", { viewerId: "a", input: act(id, "req-1", 1), gesture: GESTURE })).body.outcome).toMatchObject({ kind: "receipt", status: "duplicate" });
  });

  it("answers 429 over the action quota and 503 when the change cannot be saved", async () => {
    let fail = false;
    const { post, get } = await start({ actionQuota: { max: 1, windowMs: 60_000 }, failWrite: () => fail });
    const id = ident();
    expect((await post("/api/action", { viewerId: "a", input: act(id, "r1", 0, "reply", { text: "x" }), gesture: GESTURE })).status).toBe(200);
    const over = await post("/api/action", { viewerId: "a", input: act(id, "r2", 0, "reply", { text: "y" }), gesture: GESTURE });
    expect([over.status, over.body.outcome.code]).toEqual([429, "LIMIT_EXCEEDED"]);
    fail = true;
    const unsaved = await post("/api/state/propose", { viewerId: "a", input: set(id, "o1", 0, "x", 1) });
    expect([unsaved.status, unsaved.body.error.code]).toEqual([503, "DURABILITY_FAILED"]);
    fail = false;
    expect((await get("/api/state?scopeId=msg-1&surfaceId=todos&surfaceGeneration=1&stateSchemaVersion=1&viewerId=a")).body.snapshot).toMatchObject({ revision: 0, state: {} });
  });
});

describe("POST /api/generate", () => {
  it("streams numbered text segments with offsets and completes only with done + length", async () => {
    const { generate, get } = await start();
    const { status, events } = await generate({ viewerId: "a", prompt: "a todo list with a summarize button", surface: { identity: ident() } });
    expect(status).toBe(200);
    expect(events[0]).toEqual({ type: "start", streamId: "gen_1", provider: "scripted" });
    const texts = events.filter((e) => e.type === "text");
    let text = "";
    texts.forEach((e, index) => {
      expect([e.seq, e.offset]).toEqual([index + 1, text.length]);
      expect(e.text.length).toBeLessThanOrEqual(16);
      text += e.text;
    });
    expect(texts.length).toBeGreaterThan(50);
    expect(events[events.length - 1]).toEqual({ type: "done", length: text.length });
    expect(parseFences(text).blocks).toEqual([{ id: "todos", source: TODO_SOURCE, complete: true }]);
    expect((await get("/api/conversation?scopeId=msg-1")).body.turns).toMatchObject([{ turnId: "gen_1", status: "done", text }]);
  });

  it("replays the surface's present source when the prompt names no canned one", async () => {
    const { generate } = await start();
    const source = "export default function A() {\n  return <Text>héllo 日本</Text>;\n}\n";
    const { events } = await generate({ viewerId: "a", prompt: "", surface: { identity: ident("editor-block"), currentSource: source } });
    const text = events.filter((e) => e.type === "text").map((e) => e.text).join("");
    expect(parseFences(text).blocks).toEqual([{ id: "editor-block", source, complete: true }]);
  });

  it("a turn that fails ends with error and no done", async () => {
    const half: ModelProvider = {
      name: "scripted",
      model: null,
      async runTurn(_request, io) {
        io.text("```genui id=todos\nexport default function");
        throw new Error("upstream detail");
      },
    };
    const { generate } = await start({ provider: half });
    const { events } = await generate({ viewerId: "a", prompt: "x", surface: { identity: ident() } });
    expect(events.map((e) => e.type)).toEqual(["start", "text", "error"]);
    expect(events[2]).toEqual({ type: "error", message: "the agent turn failed" });
  });

  it("a turn past its deadline is cancelled: error, no done", async () => {
    const slow = new ScriptedProvider({ chunkSize: 4, delayMs: 30 });
    const { generate } = await start({ provider: slow, turnDeadlineMs: 100 });
    const { events } = await generate({ viewerId: "a", prompt: "todo", surface: { identity: ident() } });
    expect(events[events.length - 1]).toEqual({ type: "error", message: "the turn was cancelled or ran past its deadline" });
    expect(events.some((e) => e.type === "done")).toBe(false);
  });

  it("caps: prompt size, turns per hour, one turn at a time", async () => {
    const slow = new ScriptedProvider({ chunkSize: 8, delayMs: 5 });
    const { generate } = await start({ provider: slow, maxPromptChars: 20, maxTurnsPerHour: 2 });
    expect((await generate({ viewerId: "a", prompt: "x".repeat(21) })).status).toBe(413);
    const [first, second] = await Promise.all([generate({ viewerId: "a", prompt: "counter" }), generate({ viewerId: "a", prompt: "counter" })]);
    expect([first.status, second.status].sort()).toEqual([200, 429]);
    expect((second.status === 429 ? second : first).error.error.message).toMatch(/already running/);
    expect((await generate({ viewerId: "a", prompt: "counter" })).status).toBe(200);
    const over = await generate({ viewerId: "a", prompt: "counter" });
    expect(over.status).toBe(429);
    expect(over.error.error.message).toMatch(/at most 2 model turns per hour/);
  });
});
