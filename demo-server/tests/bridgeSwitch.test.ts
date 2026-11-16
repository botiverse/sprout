// The page's state bridge (demo/src/hostAdapter.ts: the library's shared bridge over this
// page's transport) when the surface leaves the program its work was made in, while a write
// is out: a real server, the block's notice fed as ChatBlock feeds it, the surface driven as
// a real one drives the bridge (paneDriver.ts), and this file holding the answer of the
// first write back. What had not left the page must never leave it; what had
// left keeps its envelope and its answer is still taken for what it is.
import type { ResultReceipt, StateReceipt } from "@genui/session";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENTERED_PREVIEW, GestureBook, NO_NOTICE, noticeText, outcomeOfEvent, reduceNotice } from "../../demo/src/chat/blockNotice";
import type { NoticeState, Outcome } from "../../demo/src/chat/blockNotice";
import { createPaneHost } from "../../demo/src/hostAdapter";
import { ServerConnection } from "../../demo/src/serverClient";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import { cleanDirs, ident, tempDir } from "./helpers";
import { driveSurface } from "./paneDriver";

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

/** A block as ChatBlock has it, on a server whose published revision of the surface the test sets. */
async function setup() {
  const published = { revision: 1 };
  const server = createDemoServer({ dataDir: tempDir(), provider: new ScriptedProvider(), externalSourceAuthority: () => published.revision });
  servers.push(server);
  const { url } = await server.listen(0);
  const connection = new ServerConnection(url, server.accessToken);
  let live = false;
  stops.push(connection.connect(identity.scopeId, "you", () => undefined, (status) => void (live = status === "live")));
  await until(() => live, "the connection");
  const log: string[] = [];
  let state: NoticeState = NO_NOTICE;
  const outcomes: Outcome[] = [];
  const book = new GestureBook();
  const host = createPaneHost({ connection, identity, viewerId: "you", latency: () => 0, uncertainAfterMs: 60_000, log: (entry) => void log.push(entry.what), onOutcome: (event) => {
    // With the host's facts, as ChatBlock gives them: whether the surface is a preview now, and whether the request was put on the wire.
    const facts = { preview: surface.sourceRevision === null, sent: host.wasSent(event.kind, event.kind === "write" ? event.operationId : event.requestId) };
    return queueMicrotask(() => {
    const outcome = outcomeOfEvent(event, book, facts);
    if (!outcome) return;
    outcomes.push(outcome);
    state = reduceNotice(state, outcome);
    });
  } });
  stops.push(() => host.dispose());
  const surface = driveSurface(host, identity, (effects) => book.note(effects));
  const receipts = new Map<string, StateReceipt>();
  const results = new Map<string, ResultReceipt>();
  const write = (id: string, key: string, value: unknown) => ({ write: [[key, value]] as [string, unknown][], id, reply: (receipt: StateReceipt) => void receipts.set(id, receipt) });
  const ask = (id: string) => ({ action: "summarize", id, reply: (receipt: ResultReceipt) => void results.set(id, receipt) });
  return {
    server, published, host, surface, log, outcomes, receipts, results, write, ask,
    read: () => server.app.read("viewer:test", identity),
    line: () => (state.notice ? noticeText(state.notice) : null),
    /** ONE dispatch of the surface, made by a real input event: its effects are one gesture. */
    click(...requests: (ReturnType<typeof write> | ReturnType<typeof ask>)[]) {
      surface.gesture();
      surface.dispatch(...requests);
    },
  };
}
type Rig = Awaited<ReturnType<typeof setup>>;
let api: Rig;
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const sentIds = () => requests.map((r) => r.input.operationId ?? r.input.requestId);
/**
 * W1 is out and its answer held; then, in a second click, W2 and an action behind it.
 * Returns when the server has answered W1 (the page has not been told).
 */
async function queueBehindHeldWrite(rig: Rig): Promise<void> {
  rig.surface.source(1);
  held.next = true;
  rig.click(rig.write("w.1", "first", "sent"));
  await until(() => held.release !== null, "the first write's answer, held");
  rig.click(rig.write("w.2", "second", "never sent"), rig.ask("act.1"));
  await sleep(50);
  // One request has left the page. The second write and the action wait behind it.
  expect(sentIds()).toEqual(["w.1"]);
  expect([...rig.receipts.keys(), ...rig.results.keys()]).toEqual([]);
}

describe("the bridge when the surface leaves its program while a write is out", () => {
  it("to a preview (the bridge unbinds): the queued write and the waiting action are withdrawn at once and said; the write that was out is not sent again and nothing else ever leaves", async () => {
    api = await setup();
    await queueBehindHeldWrite(api);

    // The surface is a preview now (no revision of the host's stands behind it).
    api.surface.preview();
    // At once, without waiting for the first write's answer: the unsent write is WITHDRAWN (the bridge's reason, and the draft; not a denial), the action is not sent.
    expect(api.receipts.get("w.2")).toMatchObject({ type: "withdrawn", operationId: "w.2", reason: "source-switched", draftOperations: [{ op: "set", key: "second", value: "never sent" }] });
    expect(api.results.get("act.1")).toMatchObject({ requestId: "act.1", status: "not sent: SOURCE_UNBOUND" });
    await tick();
    // The bridge's one reason for it is "source-switched"; the page, which knows the surface is a preview, does not say "replaced by a newer version".
    expect(api.outcomes).toEqual([
      { kind: "write", result: "withdrawn", reason: ENTERED_PREVIEW, gesture: 2, request: "w:w.2" },
      { kind: "action", result: "not-sent", code: "SOURCE_UNBOUND", gesture: 2, request: "a:act.1" },
    ]);
    expect(api.line()).toBe("That click was not saved: this interface is still being written, and nothing is saved or sent until it is finished. What you entered was put back to what is saved. Nothing was sent to the agent.");
    // A click in the preview makes nothing either.
    api.click(api.write("w.3", "third", "in the preview"), api.ask("act.2"));
    // (A click made IN the preview is refused as that: it was never held.)
    expect(api.receipts.get("w.3")).toMatchObject({ type: "denied", code: "SOURCE_UNBOUND" });
    expect(api.results.get("act.2")?.status).toMatch(/SOURCE_UNBOUND$/);

    // Now the first write's answer arrives.
    held.release!();
    held.release = null;
    await sleep(700);
    // It started nothing: exactly one request was ever sent, with the envelope it left with (revision 1).
    expect(requests.map((r) => [r.path, r.input.operationId ?? r.input.requestId, r.input.sourceRevision])).toEqual([["/api/state/propose", "w.1", 1]]);
    expect(api.read()).toMatchObject({ revision: 1, state: { first: "sent" } });
    expect(api.read()!.state).not.toHaveProperty("second");
    // The late answer of the earlier click does not take the later click's line away.
    expect(api.line()).toContain("this interface is still being written");

    // The source is published again at the same revision: a new click works, on top of what the first write saved, and nothing old comes back with it.
    api.surface.source(1);
    await until(() => api.surface.stateRevision === 1, "the saved state at the re-bound surface");
    api.click(api.write("w.4", "fourth", "after"));
    await until(() => api.receipts.has("w.4"), "a write after the preview");
    expect(api.receipts.get("w.4")).toMatchObject({ type: "accepted", revision: 2, state: { first: "sent", fourth: "after" } });
    await sleep(300);
    expect(sentIds()).toEqual(["w.1", "w.4"]);
    await tick();
    expect(api.line()).toBeNull();
  });

  it("to a NEW revision of the host's: the queued write and the waiting action never leave; the write that was out is judged under its own revision; the next click goes out under the new one", async () => {
    api = await setup();
    await queueBehindHeldWrite(api);

    // The server publishes revision 2, and the surface runs it.
    api.published.revision = 2;
    api.surface.source(2);
    // The action that waited is NOT sent, and is told so at the switch, by its reason (not when the first write is answered, and not as "its write was not saved").
    expect(api.results.get("act.1")).toMatchObject({ status: "not sent: SOURCE_SWITCHED" });
    await tick();
    expect(api.receipts.has("w.1")).toBe(false);

    held.release!();
    held.release = null;
    await until(() => api.receipts.has("w.1"), "the first write's answer");
    // It reached the server while revision 1 was the published one, and was accepted as that.
    expect(api.receipts.get("w.1")).toMatchObject({ type: "accepted", operationId: "w.1", revision: 1 });
    expect(api.results.get("act.1")).toMatchObject({ status: "not sent: SOURCE_SWITCHED" });
    await sleep(700);
    expect(requests.map((r) => [r.input.operationId ?? r.input.requestId, r.input.sourceRevision])).toEqual([["w.1", 1]]);
    expect(api.read()).toMatchObject({ revision: 1, state: { first: "sent" } });
    expect(api.read()!.state).not.toHaveProperty("second");

    // A click in the new version: sent under 2, on top of what the first write saved.
    api.click(api.write("w.3", "third", "in version 2"), api.ask("act.2"));
    await until(() => api.receipts.has("w.3") && api.results.has("act.2"), "the new version's write and action");
    expect(api.receipts.get("w.3")).toMatchObject({ type: "accepted", revision: 2, state: { first: "sent", third: "in version 2" } });
    expect(api.results.get("act.2")).toMatchObject({ status: "queued for the agent" });
    // One request for that click: the keys and the action together, under revision 2.
    expect(requests.map((r) => [r.path, r.input.requestId ?? r.input.operationId, r.input.sourceRevision])).toEqual([["/api/state/propose", "w.1", 1], ["/api/action", "act.2", 2]]);
    expect(api.read()!.state).not.toHaveProperty("second");
    await api.server.app.idle();
  });

  it("a write that was out and is answered 'stale' after the switch is recorded as that, and still starts nothing", async () => {
    api = await setup();
    api.surface.source(1);
    // This time the REQUEST is late: the server sees it only after it published revision 2.
    api.published.revision = 2;
    api.click(api.write("w.1", "first", "late"));
    api.click(api.write("w.2", "second", "never sent"), api.ask("act.1"));
    api.surface.source(2);
    await until(() => api.receipts.has("w.1"), "the first write's answer");
    expect(api.receipts.get("w.1")).toMatchObject({ type: "denied", operationId: "w.1", code: "STALE_EVENT" });
    await sleep(700);
    expect(requests.map((r) => [r.input.operationId ?? r.input.requestId, r.input.sourceRevision])).toEqual([["w.1", 1]]);
    expect(api.results.get("act.1")?.status).toMatch(/^not sent: /);
    expect(api.read()?.revision ?? 0).toBe(0);
  });

  it("a late answer of an old request after unbind and re-bind sends nothing and brings nothing of the old click back", async () => {
    api = await setup();
    await queueBehindHeldWrite(api);
    api.surface.preview();
    api.surface.source(1);
    held.release!();
    held.release = null;
    await sleep(700);
    expect(sentIds()).toEqual(["w.1"]);
    expect(api.read()).toMatchObject({ revision: 1, state: { first: "sent" } });
    expect(api.read()!.state).not.toHaveProperty("second");
    expect(api.server.app.conversation("channel")).toEqual([]);
    // After it, the re-bound surface's click is saved on top of what that write saved.
    await until(() => api.surface.stateRevision === 1, "the saved state at the re-bound surface");
    api.click(api.write("w.5", "fifth", "of the new binding"));
    await until(() => api.receipts.has("w.5"), "the new click's answer");
    expect(api.receipts.get("w.5")).toMatchObject({ type: "accepted", revision: 2, state: { first: "sent", fifth: "of the new binding" } });
  });

  it("a write the bridge held and never sent, withdrawn by a source switch, is ANSWERED at the switch: 'withdrawn', with the structured reason and the draft; its action is 'not sent: SOURCE_SWITCHED'; neither waits for the write that is out", async () => {
    api = await setup();
    await queueBehindHeldWrite(api);
    api.published.revision = 2;
    api.surface.source(2);
    // In the call of the switch itself: the first write's answer is still held.
    expect(api.receipts.get("w.2")).toMatchObject({ type: "withdrawn", operationId: "w.2", reason: "source-switched", draftOperations: [{ op: "set", key: "second", value: "never sent" }] });
    expect(api.results.get("act.1")).toMatchObject({ requestId: "act.1", status: "not sent: SOURCE_SWITCHED" });
    expect(api.receipts.has("w.1")).toBe(false);
    await tick();
    // Said by the reason and the code: a newer version, never "refused" and never "its change was not saved".
    expect(api.outcomes).toEqual([
      { kind: "write", result: "withdrawn", reason: "source-switched", gesture: 2, request: "w:w.2" },
      { kind: "action", result: "not-sent", code: "SOURCE_SWITCHED", gesture: 2, request: "a:act.1" },
    ]);
    expect(api.line()).toBe("This interface was replaced by a newer version while you were using it. What you just did was not saved; try again in the new version. Nothing was sent to the agent.");
    held.release!();
    held.release = null;
    await until(() => api.receipts.has("w.1"), "the first write's own answer");
    expect(api.receipts.get("w.1")).toMatchObject({ type: "accepted", revision: 1 });
    await sleep(300);
    // Answered once each; nothing but the first write ever left; no server refusal was made up for the second.
    expect(sentIds()).toEqual(["w.1"]);
    expect(api.receipts.get("w.2")).toMatchObject({ type: "withdrawn" });
    expect(api.outcomes.filter((o) => o.request === "w:w.2")).toHaveLength(1);
    expect(api.outcomes.some((o) => o.result === "denied" || o.result === "conflict")).toBe(false);
  });

  it("a click of the RE-BOUND surface made while an old request is still out: when the old answer arrives the new click is not silently lost. It is sent, or it is reported withdrawn with the bridge's structured reason and its draft; never a made-up refusal of the server, never sent re-based", async () => {
    api = await setup();
    await queueBehindHeldWrite(api);
    api.surface.preview();
    api.surface.source(1);
    api.click(api.write("w.5", "fifth", "of the new binding"));
    await sleep(100);
    expect(sentIds()).toEqual(["w.1"]);
    held.release!();
    held.release = null;
    await until(() => api.receipts.has("w.5"), "the new click's answer");
    await sleep(300);
    // What this head does: the old answer (accepted, a state the new click was not made on) withdraws the new click, and SAYS so.
    expect(api.receipts.get("w.1")).toMatchObject({ type: "accepted", revision: 1 });
    expect(api.receipts.get("w.5")).toMatchObject({ type: "withdrawn", operationId: "w.5", reason: "concurrent-state", draftOperations: [{ op: "set", key: "fifth", value: "of the new binding" }], revision: 1, state: { first: "sent" } });
    expect(api.outcomes.filter((o) => o.request === "w:w.5")).toEqual([{ kind: "write", result: "withdrawn", reason: "concurrent-state", gesture: 3, request: "w:w.5" }]);
    // Not sent, under any envelope; nothing of it at the server; no refusal or conflict of the server's was made up for it.
    expect(sentIds()).toEqual(["w.1"]);
    expect(api.read()).toMatchObject({ revision: 1, state: { first: "sent" } });
    expect(api.outcomes.some((o) => o.request === "w:w.5" && (o.result === "denied" || o.result === "conflict"))).toBe(false);
    // The block says it, by the same sentence as the session's withdrawal for that reason.
    expect(api.line()).toBe("That change was not saved: the saved state was updated first, and the interface now shows what is saved. Nothing was sent to the agent.");
    // The person does it again on the state as it is: sent and saved.
    await until(() => api.surface.stateRevision === 1, "the saved state at the surface");
    api.click(api.write("w.6", "fifth", "of the new binding"));
    await until(() => api.receipts.has("w.6"), "the repeated click's answer");
    expect(api.receipts.get("w.6")).toMatchObject({ type: "accepted", revision: 2, state: { first: "sent", fifth: "of the new binding" } });
  });

  it("a held write withdrawn by entering a preview is reported as 'withdrawn' with its draft, like one withdrawn by a source switch", async () => {
    api = await setup();
    await queueBehindHeldWrite(api);
    api.surface.preview();
    expect(api.receipts.get("w.2")).toMatchObject({ type: "withdrawn", operationId: "w.2", draftOperations: [{ op: "set", key: "second", value: "never sent" }] });
  });

  it("the first attempt of a write got no answer (it is uncertain), then the surface becomes a preview: what waited behind it is withdrawn, and the bridge sends nothing again by itself", async () => {
    api = await setup();
    api.surface.source(1);
    broken.next = 1;
    api.click(api.write("w.1", "first", "unknown fate"));
    api.click(api.write("w.2", "second", "queued"), api.ask("act.1"));
    await until(() => api.receipts.get("w.1")?.type === "uncertain", "the first write to be uncertain");
    expect(requests).toHaveLength(1);
    api.surface.preview();
    expect(api.receipts.get("w.2")).toMatchObject({ type: "withdrawn", reason: "source-switched", draftOperations: [{ op: "set", key: "second", value: "queued" }] });
    expect(api.results.get("act.1")).toMatchObject({ status: "not sent: SOURCE_UNBOUND" });
    // The first write is still what it was: unanswered, under its id.
    expect(api.receipts.get("w.1")).toMatchObject({ type: "uncertain", operationId: "w.1" });
    await sleep(1200);
    // Not repeated by itself (asking again is the person's "Check again" on a bound surface), and nothing else left.
    expect(requests).toHaveLength(1);
    expect(requests[0]!.input).toMatchObject({ operationId: "w.1", sourceRevision: 1 });
    expect(api.read()?.revision ?? 0).toBe(0);
  });
});
