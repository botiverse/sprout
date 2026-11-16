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
const frame = (frameRevision: number, status = "ready", runtimeEpoch = 1) => ({ status, frame: { envelope: { sourceRevision: 1, runtimeEpoch, frameRevision } } }) as unknown as FrameResult;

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
    const pushed: StateReceipt[] = [];
    const results: ResultReceipt[] = [];
    host.adapters.subscribeState!(identity.surfaceId, (receipt) => pushed.push(receipt));
    let listener: ((event: { isTrusted: boolean }) => void) | null = null;
    host.attach({ addEventListener: (_: string, handler: typeof listener) => void (listener = handler), removeEventListener: () => undefined } as unknown as HTMLElement);
    host.onResult(frame(1), "finish", { revisionSpace: "authority", sourceRevision: 1 });
    let op = 0;
    return {
      host, log, receipts, pushed, results,
      gesture: (isTrusted = true) => listener!({ isTrusted }),
      init: (defaults: Record<string, never> | Record<string, unknown>) => host.adapters.proposeState!({ type: "initState", surfaceId: identity.surfaceId, surfaceGeneration: 1, sourceRevision: 1, operationId: `${name}.init`, expectedRevision: 0, defaults: defaults as never, schemaVersion: 1 }, (r) => receipts.push(r)),
      write: (operations: [string, unknown][], baseRevision = 0) => {
        const operationId = `${name}.${++op}`;
        host.adapters.proposeState!({ type: "proposeState", surfaceId: identity.surfaceId, surfaceGeneration: 1, sourceRevision: 1, operationId, baseRevision, operations: operations.map(([key, value]) => ({ op: "set" as const, key, value: value as never })) }, (r) => receipts.push(r));
        return operationId;
      },
      action: (text: string, requestId: string) => host.adapters.emitAction!({ type: "emitAction", surfaceId: identity.surfaceId, surfaceGeneration: 1, sourceRevision: 1, action: "reply", requestId, expectedStateRevision: 0, payload: { text } }, (r) => results.push(r)),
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
    expect(b.receipts).toEqual([]);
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

  it("an effect with several keys is one batch: this coordinator cannot carry it, so it is refused whole and nothing is saved", async () => {
    const { read, pane } = await setup();
    const a = await pane("a");
    const id = a.write([["x", 1], ["y", 2], ["z", 3]]);
    // Refused at once, as the whole effect: never a chain that could apply x and y and report on z.
    expect(a.receipts).toEqual([{ type: "denied", surfaceId: "editor-block", surfaceGeneration: 1, operationId: id, code: "UNSUPPORTED_CAPABILITY" }]);
    expect(a.log.at(-1)).toMatch(/^UNSUPPORTED_CAPABILITY: one interaction changed 3 shared keys \(x, y, z\)/);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(read()).toMatchObject({ revision: 0, state: {} });
    // The pane is not stuck: a one-key write goes through.
    a.write([["x", 1]]);
    await until(() => a.receipts.length === 2, "the next write");
    expect(a.receipts[1]).toMatchObject({ type: "accepted", revision: 1, state: { x: 1 } });
  });

  it("an unreachable server leaves the write unconfirmed: the same request is repeated, nothing else is sent, then it is answered once", async () => {
    let fail = true;
    const { read, pane } = await setup({ failWrite: () => fail });
    const a = await pane("a");
    a.write([["x", 1]]);
    await until(() => a.log.some((line) => line.startsWith("UNCONFIRMED")), "the unconfirmed notice");
    expect(a.receipts).toEqual([]);
    expect(read().revision).toBe(0);
    fail = false;
    await until(() => a.receipts.length === 1, "the answer after the retry");
    expect(a.receipts[0]).toMatchObject({ type: "accepted", revision: 1 });
    expect(read()).toMatchObject({ revision: 1, state: { x: 1 } });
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
    // A gesture, then another frame is committed (a timer's render): the token is of the old frame.
    a.gesture();
    a.host.onResult(frame(2), "tick", { revisionSpace: "authority", sourceRevision: 1 });
    a.action("summarize", "req-stale");
    expect(a.results[2]!.status).toBe("not sent: STALE_ACTIVATION_TOKEN");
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

  it("an action made with an unanswered write waits for it and stands on the revision it confirmed", async () => {
    const { read, pane, server } = await setup();
    const a = await pane("a", 120);
    // One click: a setter and raft.reply in the same handler.
    a.gesture();
    a.write([["done", { "Draft the spec": true }]]);
    a.action("summarize", "req-1");
    expect(a.results).toEqual([]);
    expect(a.log.at(-1)).toMatch(/waits for this pane's unanswered write/);
    await until(() => a.results.length === 1, "the receipt");
    expect(a.results[0]).toMatchObject({ status: "queued for the agent", committedStateRevision: 1 });
    await server.app.idle();
    // One write of the viewer and one of the agent: the click's change was not sent twice.
    expect(read()).toMatchObject({ revision: 2, state: { done: { "Draft the spec": true }, summary: "1 done (Draft the spec)" } });
  });

  it("an action whose write was not saved is not sent", async () => {
    const { pane, server } = await setup();
    const a = await pane("a");
    const b = await pane("b", 150);
    b.gesture();
    b.write([["note", "B"]]);
    b.action("summarize", "req-b");
    a.write([["note", "A"]]);
    await until(() => b.results.length === 1, "the action's answer");
    expect(b.results[0]!.status).toBe("not sent: the change it was made with was not saved");
    await server.app.idle();
    expect(server.app.conversation("demo-message-1")).toEqual([]);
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
