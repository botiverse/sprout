// The demo page's host adapter (demo/src/hostAdapter.ts: @sprout-ui/state-action's
// client coordinator between a surface's effects and the server) and its stream adapter
// (demo/src/modelStream.ts), against a real server on an ephemeral loopback port. The
// surface is played by hand: the effects a session would emit, the receipts it would get.
import type { FrameResult, ResultReceipt, StateReceipt } from "@genui/session";
import { afterEach, describe, expect, it } from "vitest";
import { createPaneHost } from "../../demo/src/hostAdapter";
import type { PaneHost } from "../../demo/src/hostAdapter";
import { ServerModelStream } from "../../demo/src/modelStream";
import { ServerConnection } from "../../demo/src/serverClient";
import { TODO_SOURCE } from "../src/cannedSources";
import type { ModelProvider } from "../src/provider";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer, ServerOptions } from "../src/server";
import { SOURCES_AT_1, cleanDirs, ident, tempDir } from "./helpers";
import { driveSurface } from "./paneDriver";

const servers: DemoServer[] = [];
const stops: (() => void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});

const until = async (test: () => boolean, what: string) => {
  const deadline = Date.now() + 5000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const _frame = (frameRevision: number, status = "ready", runtimeEpoch = 1) => ({ status, frame: { envelope: { sourceRevision: 1, runtimeEpoch, frameRevision } } }) as unknown as FrameResult;

async function setup(options: Partial<ServerOptions> = {}) {
  const server = createDemoServer({ ...SOURCES_AT_1, dataDir: tempDir(), provider: new ScriptedProvider(), ...options });
  servers.push(server);
  const { url } = await server.listen(0);
  const identity = ident("editor-block", "demo-message-1");
  const read = () => server.app.read("viewer:test", identity)!;
  /** A pane: its adapter, what its surface was told, and a way to make a real gesture. */
  const pane = async (name: string, latency = 0) => {
    const connection = new ServerConnection(url, server.accessToken);
    const log: string[] = [];
    let live = false;
    stops.push(connection.connect(identity.scopeId, name, () => undefined, (status) => void (live = status === "live")));
    await until(() => live, "the event stream");
    const host: PaneHost = createPaneHost({ connection, identity, viewerId: name, latency: () => latency, log: (entry) => log.push(entry.what) });
    stops.push(() => host.dispose());
    const receipts: StateReceipt[] = [];
    const results: ResultReceipt[] = [];
    // The pane's surface, as a real one drives the bridge (paneDriver.ts): at the host's revision 1.
    const surface = driveSurface(host, identity);
    surface.source(1);
    let op = 0;
    return {
      host, log, receipts, results, surface,
      pushed: surface.pushed,
      gesture: (isTrusted = true) => surface.gesture(isTrusted),
      init: (defaults: Record<string, never> | Record<string, unknown>) => surface.init(`${name}.init`, defaults, (r) => receipts.push(r)),
      /** One handler run that changes these keys. */
      write: (operations: [string, unknown][]) => {
        const operationId = `${name}.${++op}`;
        surface.dispatch({ write: operations, id: operationId, reply: (r) => receipts.push(r) });
        return operationId;
      },
      action: (text: string, requestId: string) => surface.dispatch({ action: text, id: requestId, reply: (r) => results.push(r) }),
    };
  };
  return { server, url, identity, read, pane };
}

describe("shared state through the coordinator", () => {
  it("initialises once with an operation id; the second viewer gets the existing state", async () => {
    const { read, pane, server } = await setup();
    const a = await pane("a");
    a.init({ done: {}, note: "A's default" });
    await until(() => a.receipts.length === 1, "the answer to the init");
    expect(a.receipts[0]).toMatchObject({ type: "snapshot", operationId: "a.init", surfaceId: "editor-block", surfaceGeneration: 1, revision: 1, state: { note: "A's default" } });
    const b = await pane("b");
    // B connected after the state existed: it has the snapshot and proposes no defaults over it.
    await until(() => b.pushed.length === 1, "the snapshot on connect");
    b.init({ done: {}, note: "B's default" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Answered with the state that exists (the shared bridge answers an init with the snapshot); B's defaults were not saved over it.
    expect(b.receipts).toMatchObject([{ type: "snapshot", operationId: "b.init", revision: 1, state: { note: "A's default" } }]);
    expect(read()).toMatchObject({ revision: 1, state: { note: "A's default" } });
    // The init went out under the session's operation id, as this viewer's.
    const file = JSON.parse(server.app["lastGood"] as string) as { engine: string };
    expect(file.engine).toContain(String.raw`[\"viewer:a\",\"a.init\"]`);
  });

  it("an accepted write is answered once; the other viewer gets it as a snapshot; the writer does not get its own echo", async () => {
    const { read, pane } = await setup();
    const a = await pane("a");
    const b = await pane("b");
    const id = a.write([["done", { x: true }]]);
    await until(() => a.receipts.length === 1 && b.pushed.length === 1, "the answer and the push");
    expect(a.receipts).toEqual([{ type: "accepted", surfaceId: "editor-block", surfaceGeneration: 1, operationId: id, revision: 1, state: { done: { x: true } } }]);
    expect(b.pushed).toMatchObject([{ type: "snapshot", revision: 1, state: { done: { x: true } } }]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(a.pushed).toEqual([]);
    expect(read().revision).toBe(1);
  });

  it("two viewers write on the same revision: one is accepted, the other gets the confirmed state and is not sent again", async () => {
    const { read, pane } = await setup();
    const a = await pane("a");
    const b = await pane("b", 150); // B's write leaves 150 ms late
    b.write([["note", "from B"]]);
    a.write([["note", "from A"]]);
    await until(() => a.receipts.length === 1 && b.receipts.length === 1, "both answers");
    expect(a.receipts[0]).toMatchObject({ type: "accepted", revision: 1 });
    // B learnt of A's write first (the push), then its own late request came back as a conflict.
    expect(b.pushed).toMatchObject([{ type: "snapshot", revision: 1, state: { note: "from A" } }]);
    expect(b.receipts[0]).toMatchObject({ type: "conflict", revision: 1, state: { note: "from A" } });
    expect(b.log.some((line) => line.startsWith("STATE_CONFLICT"))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(read()).toMatchObject({ revision: 1, state: { note: "from A" } });
  });

  it("an effect with several keys is one batch: it goes out as ONE request and is saved whole", async () => {
    const { read, pane } = await setup();
    const a = await pane("a");
    const b = await pane("b");
    const id = a.write([["x", 1], ["y", 2], ["z", 3]]);
    await until(() => a.receipts.length === 1, "the answer");
    // One answer for the whole effect, one revision: never x and y applied and z reported on.
    expect(a.receipts).toEqual([{ type: "accepted", surfaceId: "editor-block", surfaceGeneration: 1, operationId: id, revision: 1, state: { x: 1, y: 2, z: 3 } }]);
    expect(read()).toMatchObject({ revision: 1, state: { x: 1, y: 2, z: 3 } });
    await until(() => b.pushed.length === 1, "the other viewer's push");
    expect(b.pushed).toMatchObject([{ type: "snapshot", revision: 1, state: { x: 1, y: 2, z: 3 } }]);
  });

  it("a write the server could not answer for is UNCERTAIN: not repeated by itself, nothing else is sent behind it, and asked again as the same request it is answered once", async () => {
    let fail = true;
    const { read, pane } = await setup({ failWrite: () => fail });
    const a = await pane("a");
    const first = a.write([["x", 1]]);
    await until(() => a.receipts.length === 1, "the answer that says no answer");
    expect(a.receipts[0]).toMatchObject({ type: "uncertain", operationId: first });
    expect(a.log.some((line) => line.startsWith("WRITE_UNCERTAIN"))).toBe(true);
    expect(read().revision).toBe(0);
    // A second change waits behind it: it is not sent while the first has no answer.
    const behind: StateReceipt[] = [];
    a.surface.dispatch({ write: [["y", 2]], id: "a.behind", reply: (r) => behind.push(r) });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(behind).toEqual([]);
    expect(read().revision).toBe(0);
    // The server works again; nothing happens by itself...
    fail = false;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(read().revision).toBe(0);
    // ...until the surface asks again for THAT request (its retry): answered once, and then the one behind it goes.
    const again: StateReceipt[] = [];
    a.surface.retry(first, (r) => again.push(r));
    await until(() => again.length === 1 && behind.length === 1, "the answers after the retry");
    expect(again[0]).toMatchObject({ type: "accepted", operationId: first, revision: 1, state: { x: 1 } });
    expect(behind[0]).toMatchObject({ type: "accepted", operationId: "a.behind", revision: 2, state: { x: 1, y: 2 } });
    expect(read()).toMatchObject({ revision: 2, state: { x: 1, y: 2 } });
  });
});

describe("actions need a gesture on this pane's committed frame", () => {
  it("no gesture, an untrusted event, a used gesture and a gesture of an older frame are refused; a real one wakes the agent", async () => {
    const { read, pane, server } = await setup();
    const a = await pane("a");
    const b = await pane("b");
    a.write([["done", { "Draft the spec": true }]]);
    await until(() => a.receipts.length === 1, "the write");

    a.action("summarize", "req-none");
    expect(a.results).toEqual([{ requestId: "req-none", surfaceId: "editor-block", surfaceGeneration: 1, status: "not sent: USER_ACTIVATION_REQUIRED" }]);
    a.gesture(false); // a synthetic event (dispatchEvent from a script)
    a.action("summarize", "req-untrusted");
    expect(a.results[1]!.status).toBe("not sent: USER_ACTIVATION_REQUIRED");
    // A gesture, then another frame is committed (a timer's render): the gesture does not outlive the frame it was made on.
    a.gesture();
    a.surface.tick();
    a.action("summarize", "req-stale");
    expect(a.results[2]!.status).toBe("not sent: USER_ACTIVATION_REQUIRED");
    // A gesture made in another pane does not serve this one.
    b.gesture();
    a.action("summarize", "req-other-pane");
    expect(a.results[3]!.status).toBe("not sent: USER_ACTIVATION_REQUIRED");
    await server.app.idle();
    expect(server.app.conversation("demo-message-1")).toEqual([]);

    a.gesture();
    a.action("summarize", "req-1");
    a.action("summarize", "req-2"); // the same gesture again
    expect(a.results[4]!.status).toBe("not sent: USER_ACTIVATION_REQUIRED");
    await until(() => a.results.length === 6, "the receipt");
    // Accepted and queued: the receipt does not say the agent has it.
    expect(a.results[5]).toMatchObject({ requestId: "req-1", status: "queued for the agent", committedStateRevision: 1 });
    await until(() => b.pushed.some((p) => p.type === "snapshot" && p.revision === 2), "the agent's write at the other viewer");
    expect(read()).toMatchObject({ revision: 2, state: { summary: "1 done (Draft the spec)" } });
    expect(a.pushed.at(-1)).toMatchObject({ type: "snapshot", revision: 2 });
    expect(server.app.conversation("demo-message-1")).toHaveLength(1);
  });

  it("one click that changes two keys and calls the agent is ONE request: the keys and the action are saved together, once, with one entry for the agent", async () => {
    const { read, pane, server } = await setup();
    const a = await pane("a");
    const b = await pane("b");
    const requests: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: unknown, init?: RequestInit) => (/\/api\/(state\/propose|action)$/.test(String(input)) && requests.push(`${new URL(String(input)).pathname} ${Object.keys((JSON.parse(String(init?.body)) as { input: object }).input).includes("saveOperations") ? "with saveOperations" : "plain"}`), realFetch(input as string, init))) as typeof fetch;
    try {
      // setSavedNote(note); setSubmitted(true); raft.reply("summarize") in one handler.
      a.gesture();
      a.surface.dispatch({ write: [["savedNote", "my text"], ["submitted", true]], id: "a.save", reply: (r) => a.receipts.push(r) }, { action: "summarize", id: "req-1", reply: (r) => a.results.push(r) });
      await until(() => a.results.length === 1 && a.receipts.length === 1, "the answers");
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(requests).toEqual(["/api/action with saveOperations"]);
    expect(a.receipts[0]).toMatchObject({ type: "accepted", operationId: "a.save", revision: 1, state: { savedNote: "my text", submitted: true } });
    expect(a.results[0]).toMatchObject({ requestId: "req-1", status: "queued for the agent", committedStateRevision: 1 });
    await server.app.idle();
    // Once: one turn of the agent, on the state the click saved (its own summary is revision 2).
    expect(server.app.conversation("demo-message-1")).toHaveLength(1);
    expect(read()).toMatchObject({ revision: 2, state: { savedNote: "my text", submitted: true } });
    await until(() => b.pushed.some((p) => p.type === "snapshot" && p.revision === 2), "the other viewer's pushes");
  });

  it("a second click while the first click's write is out: its action waits for that write and then stands on the revision it confirmed", async () => {
    const { read, pane, server } = await setup();
    const a = await pane("a", 120);
    a.write([["done", { "Draft the spec": true }]]);
    a.gesture();
    a.action("summarize", "req-1");
    expect(a.results).toEqual([]);
    await until(() => a.results.length === 1, "the receipt");
    expect(a.receipts[0]).toMatchObject({ type: "accepted", revision: 1 });
    expect(a.results[0]).toMatchObject({ status: "queued for the agent", committedStateRevision: 1 });
    await server.app.idle();
    // One write of the viewer and one of the agent: the click's change was not sent twice.
    expect(read()).toMatchObject({ revision: 2, state: { done: { "Draft the spec": true }, summary: "1 done (Draft the spec)" } });
  });

  it("a save that is refused takes its action with it: nothing is delivered to the agent, and both are answered as not saved / not sent", async () => {
    const { read, pane, server } = await setup();
    const a = await pane("a");
    const b = await pane("b", 150);
    // B's click: a change and the agent, in one handler. A's write lands first.
    b.gesture();
    b.surface.dispatch({ write: [["note", "B"]], id: "b.save", reply: (r) => b.receipts.push(r) }, { action: "summarize", id: "req-b", reply: (r) => b.results.push(r) });
    a.write([["note", "A"]]);
    await until(() => b.results.length === 1 && b.receipts.length === 1, "the answers to B's click");
    expect(b.receipts[0]).toMatchObject({ type: "conflict", operationId: "b.save", revision: 1, state: { note: "A" } });
    expect(b.results[0]!.status).toMatch(/^(conflict|not sent)/);
    await server.app.idle();
    expect(server.app.conversation("demo-message-1")).toEqual([]);
    expect(read()).toMatchObject({ revision: 1, state: { note: "A" } });
  });
});

describe("the stream adapter", () => {
  const run = (url: string, token: string, request = { prompt: "todo" }) => {
    const seen = { source: "", prose: "", done: [] as unknown[], errors: [] as string[] };
    const stream = new ServerModelStream(new ServerConnection(url, token), "page");
    const handle = stream.start({ ...request, surface: { identity: ident("editor-block", "demo-message-1") } }, {
      onChunk: (text) => void (seen.source += text),
      onProse: (text) => void (seen.prose += text),
      onDone: (check) => void seen.done.push(check),
      onError: (error) => void seen.errors.push(error.message),
    });
    return { seen, handle };
  };

  it("hands on the block's source and finishes only on the explicit completion, with the source's length", async () => {
    const { url, server } = await setup({ provider: new ScriptedProvider({ chunkSize: 7 }) });
    const { seen } = run(url, server.accessToken);
    await until(() => seen.done.length + seen.errors.length > 0, "the end of the stream");
    expect(seen.errors).toEqual([]);
    expect(seen.source).toBe(TODO_SOURCE);
    expect(seen.done).toEqual([{ length: TODO_SOURCE.length }]);
    expect(seen.prose).toContain("Scripted provider: no model was called.");
  });

  it("a stream that ends without completing, or without a closed block, is an error and never a finish", async () => {
    const broken = (text: string, fail: boolean): ModelProvider => ({
      name: "scripted",
      model: null,
      async runTurn(_request, io) {
        io.text(text);
        if (fail) throw new Error("gone");
      },
    });
    for (const [provider, message] of [
      [broken("```genui id=editor-block\nexport default function A() {", true), "the agent turn failed"],
      [broken("```genui id=editor-block\nexport default function A() {", false), "the answer's genui block was not closed"],
      [broken("just words", false), "the answer has no genui block"],
    ] as const) {
      const { url, server } = await setup({ provider });
      const { seen } = run(url, server.accessToken);
      await until(() => seen.errors.length > 0, "the error");
      expect(seen.errors).toEqual([message]);
      expect(seen.done).toEqual([]);
    }
  });

  it("after cancel nothing of the run arrives any more, and the server's turn is stopped", async () => {
    const { url, server } = await setup({ provider: new ScriptedProvider({ chunkSize: 4, delayMs: 10 }) });
    const { seen, handle } = run(url, server.accessToken);
    await until(() => seen.source.length > 20, "some source");
    handle.cancel();
    const at = seen.source.length;
    await server.app.idle();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen.source.length).toBe(at);
    expect(seen.done).toEqual([]);
    expect(seen.errors).toEqual([]);
    expect(server.app.conversation("demo-message-1")).toMatchObject([{ status: "failed", error: "the turn was cancelled or ran past its deadline" }]);
  });
});
