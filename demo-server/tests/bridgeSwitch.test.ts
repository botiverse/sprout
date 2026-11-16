// The page's state bridge (demo/src/hostAdapter.ts) when the surface leaves the program its
// work was made in, while a write is out: a real server, the bridge with its real
// coordinator, the block's notice fed as ChatBlock feeds it, and this file holding the
// answer of the first write back. What had not left the page must never leave it; what had
// left keeps its envelope and its answer is still taken for what it is.
import type { FrameResult, ResultReceipt, StateReceipt } from "@genui/session";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GestureBook, NO_NOTICE, noticeText, reduceNotice, watchAdapters } from "../../demo/src/chat/blockNotice";
import type { NoticeState, Outcome } from "../../demo/src/chat/blockNotice";
import { createPaneHost } from "../../demo/src/hostAdapter";
import { ServerConnection } from "../../demo/src/serverClient";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import { cleanDirs, ident, tempDir } from "./helpers";

const servers: DemoServer[] = [];
const stops: (() => void)[] = [];
/** Every write and action the page sent, as it left: its path and its `input`. */
let requests: { path: string; input: { operationId?: string; requestId?: string; sourceRevision: number } }[] = [];
/** The answer of the next write is kept back (the server HAS answered) until `release()`. */
const held = { next: false, release: null as (() => void) | null };
/** The next N writes are handed to the transport and get NO answer (the connection breaks; the server is not reached). */
const broken = { next: 0 };

beforeEach(() => {
  requests = [];
  held.next = false;
  held.release = null;
  broken.next = 0;
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const write = path === "/api/state/propose" || path === "/api/action";
    if (write) requests.push({ path, input: (JSON.parse(String(init?.body)) as { input: { sourceRevision: number } }).input });
    if (path === "/api/state/propose" && broken.next > 0) {
      broken.next--;
      throw new TypeError("the connection broke");
    }
    const answer = await realFetch(input as string, init);
    if (path === "/api/state/propose" && held.next) {
      held.next = false;
      await new Promise<void>((release) => (held.release = release));
    }
    return answer;
  });
});
afterEach(async () => {
  held.release?.();
  for (const stop of stops.splice(0)) stop();
  for (const server of servers.splice(0)) await server.kill();
  vi.unstubAllGlobals();
  cleanDirs();
});
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const until = async (test: () => boolean, what: string) => {
  const deadline = Date.now() + 8000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
};
const identity = ident("ui-1", "channel");
const authority = (sourceRevision: number, frameRevision = 1): [FrameResult, "finish", { revisionSpace: "authority"; sourceRevision: number }] => [
  { status: "ready", effects: [], frame: { envelope: { sourceRevision, runtimeEpoch: 1, frameRevision } } } as unknown as FrameResult,
  "finish",
  { revisionSpace: "authority", sourceRevision },
];
const preview = (): [FrameResult, "source", { revisionSpace: "preview"; sourceRevision: null }] => [
  { status: "preview", effects: [], frame: { envelope: { sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1 } } } as unknown as FrameResult,
  "source",
  { revisionSpace: "preview", sourceRevision: null },
];

/** A block as ChatBlock has it, on a server whose published revision of the surface the test sets. */
async function setup() {
  const published = { revision: 1 };
  /** ms the bridge waits between deciding to send a write and handing it to the transport. */
  const latency = { ms: 0 };
  const server = createDemoServer({ dataDir: tempDir(), provider: new ScriptedProvider(), externalSourceAuthority: () => published.revision });
  servers.push(server);
  const { url } = await server.listen(0);
  const connection = new ServerConnection(url, server.accessToken);
  let live = false;
  stops.push(connection.connect(identity.scopeId, "you", () => undefined, (status) => void (live = status === "live")));
  await until(() => live, "the connection");
  const log: string[] = [];
  const host = createPaneHost({ connection, identity, viewerId: "you", latency: () => latency.ms, log: (entry) => void log.push(entry.what) });
  stops.push(() => host.dispose());
  let state: NoticeState = NO_NOTICE;
  const outcomes: Outcome[] = [];
  const book = new GestureBook();
  const adapters = watchAdapters(host.adapters, book, (outcome) => {
    outcomes.push(outcome);
    state = reduceNotice(state, outcome);
  });
  adapters.subscribeState!(identity.surfaceId, () => undefined);
  let listener: ((event: { isTrusted: boolean }) => void) | null = null;
  host.attach({ addEventListener: (_: string, handler: typeof listener) => void (listener = handler), removeEventListener: () => undefined } as unknown as HTMLElement);
  const receipts = new Map<string, StateReceipt>();
  const results = new Map<string, ResultReceipt>();
  const set = (operationId: string, key: string, value: unknown) => ({ type: "proposeState" as const, surfaceId: identity.surfaceId, surfaceGeneration: 1, sourceRevision: 0, operationId, baseRevision: 0, operations: [{ op: "set" as const, key, value: value as never }] });
  const reply = (requestId: string) => ({ type: "emitAction" as const, surfaceId: identity.surfaceId, surfaceGeneration: 1, sourceRevision: 0, action: "reply", requestId, expectedStateRevision: 0, payload: { text: "summarize" } });
  return {
    server, published, latency, host, log, outcomes, receipts, results, set, reply,
    read: () => server.app.read("viewer:test", identity),
    line: () => (state.notice ? noticeText(state.notice) : null),
    /** ONE dispatch of the surface: its effects are one gesture, made by a real input event. */
    click(...effects: (ReturnType<typeof set> | ReturnType<typeof reply>)[]) {
      listener!({ isTrusted: true });
      book.note(effects);
      for (const effect of effects) {
        if (effect.type === "proposeState") adapters.proposeState!(effect, (receipt) => void receipts.set(effect.operationId, receipt));
        else adapters.emitAction!(effect, (receipt) => void results.set(effect.requestId, receipt));
      }
    },
  };
}
type Rig = Awaited<ReturnType<typeof setup>>;
let api: Rig;
/**
 * W1 is out and its answer held; then, in a second click, W2 and an action behind it.
 * Returns when the server has answered W1 (the page has not been told).
 */
async function queueBehindHeldWrite(rig: Rig): Promise<void> {
  rig.host.onResult(...authority(1));
  held.next = true;
  rig.click(rig.set("w.1", "first", "sent"));
  await until(() => held.release !== null, "the first write's answer, held");
  rig.click(rig.set("w.2", "second", "never sent"), rig.reply("act.1"));
  await sleep(50);
  // One request has left the page. The second write and the action wait behind it.
  expect(requests.map((r) => r.input.operationId ?? r.input.requestId)).toEqual(["w.1"]);
  expect([...rig.receipts.keys(), ...rig.results.keys()]).toEqual([]);
}


describe("the bridge when the surface leaves its program while a write is out", () => {
  it("to a preview: the queued write and the waiting action are withdrawn at once and said; the write that was out is answered for what it was; nothing else is ever sent", async () => {
    api = await setup();
    await queueBehindHeldWrite(api);

    // The surface is a preview now (no revision of the host's stands behind it).
    api.host.onResult(...preview());
    // At once, without waiting for the first write's answer: the unsent write is denied, the action is not sent.
    expect(api.receipts.get("w.2")).toMatchObject({ type: "denied", operationId: "w.2", code: "PREVIEW_NOT_FINISHED" });
    expect(api.results.get("act.1")).toMatchObject({ requestId: "act.1", status: "not sent: PREVIEW_NOT_FINISHED" });
    expect(api.receipts.has("w.1")).toBe(false);
    expect(api.line()).toBe("That click was not saved: this interface is still being written, and nothing is saved or sent until it is finished. What you entered was put back to what is saved. Nothing was sent to the agent.");
    // A click in the preview makes nothing either.
    api.click(api.set("w.3", "third", "in the preview"), api.reply("act.2"));
    expect(api.receipts.get("w.3")).toMatchObject({ type: "denied", code: "PREVIEW_NOT_FINISHED" });
    expect(api.results.get("act.2")).toMatchObject({ status: "not sent: PREVIEW_NOT_FINISHED" });

    // Now the first write's answer arrives.
    held.release!();
    held.release = null;
    await until(() => api.receipts.has("w.1"), "the first write's answer");
    // It is recorded as what it was: accepted, under the envelope it left with (revision 1).
    expect(api.receipts.get("w.1")).toMatchObject({ type: "accepted", operationId: "w.1", revision: 1, state: { first: "sent" } });
    expect(api.outcomes.find((outcome) => outcome.request === "w:w.1")).toMatchObject({ kind: "write", result: "saved" });
    // And it started nothing: exactly one request was ever sent.
    await sleep(700);
    expect(requests.map((r) => [r.path, r.input.operationId ?? r.input.requestId, r.input.sourceRevision])).toEqual([["/api/state/propose", "w.1", 1]]);
    expect(api.read()).toMatchObject({ revision: 1, state: { first: "sent" } });
    expect(api.read()!.state).not.toHaveProperty("second");
    // The late success of the earlier click does not take the later click's line away.
    expect(api.line()).toContain("That click was not saved");
    expect(api.log.join("\n")).toContain("write w.2 withdrawn before it was sent");

    // The source is published again at the same revision: a new click works, and nothing old comes back with it.
    api.host.onResult(...authority(1, 2));
    api.click(api.set("w.4", "fourth", "after"));
    await until(() => api.receipts.has("w.4"), "a write after the preview");
    expect(api.receipts.get("w.4")).toMatchObject({ type: "accepted", revision: 2, state: { first: "sent", fourth: "after" } });
    await sleep(300);
    expect(requests.map((r) => r.input.operationId ?? r.input.requestId)).toEqual(["w.1", "w.4"]);
    expect(api.line()).toBeNull();
  });

  it("to a NEW revision of the host's: the same, said as 'replaced by a newer version'; the write that was out is judged under its own revision, the next click goes out under the new one", async () => {
    api = await setup();
    await queueBehindHeldWrite(api);

    // The server publishes revision 2, and the surface runs it.
    api.published.revision = 2;
    api.host.onResult(...authority(2));
    expect(api.receipts.get("w.2")).toMatchObject({ type: "denied", operationId: "w.2", code: "STALE_EVENT" });
    expect(api.results.get("act.1")).toMatchObject({ requestId: "act.1", status: "not sent: STALE_EVENT" });
    expect(api.receipts.has("w.1")).toBe(false);
    expect(api.line()).toBe("This interface was replaced by a newer version while you were using it. What you just did was not saved; try again in the new version. Nothing was sent to the agent.");

    held.release!();
    held.release = null;
    await until(() => api.receipts.has("w.1"), "the first write's answer");
    // It reached the server while revision 1 was the published one, and was accepted as that.
    expect(api.receipts.get("w.1")).toMatchObject({ type: "accepted", operationId: "w.1", revision: 1 });
    await sleep(700);
    expect(requests.map((r) => [r.input.operationId ?? r.input.requestId, r.input.sourceRevision])).toEqual([["w.1", 1]]);
    expect(api.read()).toMatchObject({ revision: 1, state: { first: "sent" } });
    expect(api.line()).toContain("replaced by a newer version");

    // A click in the new version: sent under 2, on top of what the first write saved.
    api.click(api.set("w.3", "third", "in version 2"), api.reply("act.2"));
    await until(() => api.receipts.has("w.3") && api.results.has("act.2"), "the new version's write and action");
    expect(api.receipts.get("w.3")).toMatchObject({ type: "accepted", revision: 2, state: { first: "sent", third: "in version 2" } });
    expect(api.results.get("act.2")).toMatchObject({ status: "queued for the agent" });
    expect(requests.map((r) => [r.input.operationId ?? r.input.requestId, r.input.sourceRevision])).toEqual([["w.1", 1], ["w.3", 2], ["act.2", 2]]);
    expect(api.read()!.state).not.toHaveProperty("second");
    await api.server.app.idle();
  });

  it("a write that was out and is answered 'stale' after the switch is recorded as that, and still starts nothing", async () => {
    api = await setup();
    api.host.onResult(...authority(1));
    // This time the REQUEST is late: the server sees it only after it published revision 2.
    api.published.revision = 2;
    api.click(api.set("w.1", "first", "late"));
    api.click(api.set("w.2", "second", "never sent"), api.reply("act.1"));
    api.host.onResult(...authority(2));
    expect(api.receipts.get("w.2")).toMatchObject({ type: "denied", code: "STALE_EVENT" });
    expect(api.results.get("act.1")).toMatchObject({ status: "not sent: STALE_EVENT" });
    await until(() => api.receipts.has("w.1"), "the first write's answer");
    expect(api.receipts.get("w.1")).toMatchObject({ type: "denied", operationId: "w.1", code: "STALE_EVENT" });
    await sleep(700);
    expect(requests.map((r) => [r.input.operationId ?? r.input.requestId, r.input.sourceRevision])).toEqual([["w.1", 1]]);
    expect(api.read()?.revision ?? 0).toBe(0);
  });

  // "Decided to send" is not "out". Between the two the bridge may wait (its simulated
  // latency); only a write that was handed to the transport keeps its envelope and is
  // answered by its own request.
  it("the surface becomes a preview while the first write is only SCHEDULED (the simulated delay): it never leaves, and is answered as not saved", async () => {
    api = await setup();
    api.latency.ms = 300;
    api.host.onResult(...authority(1));
    api.click(api.set("w.1", "first", "scheduled"));
    api.click(api.set("w.2", "second", "queued"), api.reply("act.1"));
    await sleep(50);
    expect(requests).toEqual([]);
    api.host.onResult(...preview());
    // All three at once: none of them was out.
    expect(api.receipts.get("w.1")).toMatchObject({ type: "denied", operationId: "w.1", code: "PREVIEW_NOT_FINISHED" });
    expect(api.receipts.get("w.2")).toMatchObject({ type: "denied", operationId: "w.2", code: "PREVIEW_NOT_FINISHED" });
    expect(api.results.get("act.1")).toMatchObject({ status: "not sent: PREVIEW_NOT_FINISHED" });
    expect(api.line()).toContain("this interface is still being written");
    // The delay passes: nothing was, and nothing is, sent.
    await sleep(700);
    expect(requests).toEqual([]);
    expect(api.read()?.revision ?? 0).toBe(0);
    // Published again: a new click is sent (after its own delay), alone.
    api.host.onResult(...authority(1, 2));
    api.click(api.set("w.3", "third", "after"));
    await until(() => api.receipts.has("w.3"), "a write after the preview");
    expect(api.receipts.get("w.3")).toMatchObject({ type: "accepted", revision: 1, state: { third: "after" } });
    expect(requests.map((r) => [r.input.operationId, r.input.sourceRevision])).toEqual([["w.3", 1]]);
  });

  it("the surface gets a NEW revision while the first write is only scheduled: it never leaves under the old revision; the next click goes out under the new one", async () => {
    api = await setup();
    api.latency.ms = 300;
    api.host.onResult(...authority(1));
    api.click(api.set("w.1", "first", "scheduled"));
    api.click(api.set("w.2", "second", "queued"), api.reply("act.1"));
    await sleep(50);
    api.published.revision = 2;
    api.host.onResult(...authority(2));
    expect(api.receipts.get("w.1")).toMatchObject({ type: "denied", code: "STALE_EVENT" });
    expect(api.receipts.get("w.2")).toMatchObject({ type: "denied", code: "STALE_EVENT" });
    expect(api.results.get("act.1")).toMatchObject({ status: "not sent: STALE_EVENT" });
    expect(api.line()).toContain("replaced by a newer version");
    await sleep(700);
    expect(requests).toEqual([]);
    api.click(api.set("w.3", "third", "in version 2"));
    await until(() => api.receipts.has("w.3"), "a write in version 2");
    expect(api.receipts.get("w.3")).toMatchObject({ type: "accepted", revision: 1, state: { third: "in version 2" } });
    expect(requests.map((r) => [r.input.operationId, r.input.sourceRevision])).toEqual([["w.3", 2]]);
  });

  it("the surface becomes a preview between a first attempt that got no answer and its retry: the SAME envelope is asked again (its fate is unknown, and only that id can tell), its answer is recorded, and nothing else leaves", async () => {
    api = await setup();
    api.host.onResult(...authority(1));
    // The first attempt is handed to the transport and gets no answer.
    broken.next = 1;
    api.click(api.set("w.1", "first", "unknown fate"));
    api.click(api.set("w.2", "second", "queued"), api.reply("act.1"));
    await until(() => requests.length === 1, "the first attempt");
    api.host.onResult(...preview());
    // W1 was OUT: it is not answered here. What was behind it is.
    expect(api.receipts.has("w.1")).toBe(false);
    expect(api.receipts.get("w.2")).toMatchObject({ type: "denied", code: "PREVIEW_NOT_FINISHED" });
    expect(api.results.get("act.1")).toMatchObject({ status: "not sent: PREVIEW_NOT_FINISHED" });
    // The retry (about half a second later): the same id, the same revision, the same body.
    await until(() => api.receipts.has("w.1"), "the retried write's answer");
    expect(api.receipts.get("w.1")).toMatchObject({ type: "accepted", operationId: "w.1", revision: 1, state: { first: "unknown fate" } });
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[0]!.input).toMatchObject({ operationId: "w.1", sourceRevision: 1 });
    await sleep(700);
    expect(requests).toHaveLength(2);
    expect(api.read()).toMatchObject({ revision: 1, state: { first: "unknown fate" } });
    expect(api.read()!.state).not.toHaveProperty("second");
  });
});
