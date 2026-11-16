// What a block says on itself when something the person did in it was refused
// (demo/src/chat/blockNotice.ts), driven as ChatBlock drives it: the effects of each session
// result are noted as one gesture, and the receipts of the page's real host adapter, against
// a real server, are read on their way to the surface. No clock decides what belongs
// together: outcomes of one gesture seconds apart are one notice, and an independent
// interaction a moment later is another gesture.
import type { FrameResult, ResultReceipt, StateReceipt } from "@genui/session";
import { afterEach, describe, expect, it } from "vitest";
import { GestureBook, NO_NOTICE, dismissNotice, noticeText, outcomeOfAction, outcomeOfWrite, reduceNotice, watchAdapters } from "../../demo/src/chat/blockNotice";
import type { NoticeState, Outcome } from "../../demo/src/chat/blockNotice";
import { createPaneHost } from "../../demo/src/hostAdapter";
import { ServerConnection } from "../../demo/src/serverClient";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import { cleanDirs, ident, tempDir } from "./helpers";

const servers: DemoServer[] = [];
const stops: (() => void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (test: () => boolean, what: string) => {
  const deadline = Date.now() + 8000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
};
const frame = (frameRevision: number) => ({ status: "ready", frame: { envelope: { sourceRevision: 1, runtimeEpoch: 1, frameRevision } } }) as unknown as FrameResult;
/** A sentence for a person: no wire code in it. */
const CODE = /[A-Z]{2,}_[A-Z]/;

type Write = { write: [string, unknown][] };
type Action = { action: string };

async function setup() {
  const server = createDemoServer({ dataDir: tempDir(), provider: new ScriptedProvider() });
  servers.push(server);
  const { url } = await server.listen(0);
  const identity = ident("ui-1", "channel");
  const read = () => server.app.read("viewer:test", identity);
  /** A block as ChatBlock has it: the pane host, its adapters watched, the gestures noted from each result. */
  const block = async (name: string, latency = 0) => {
    const connection = new ServerConnection(url, server.accessToken);
    let live = false;
    stops.push(connection.connect(identity.scopeId, name, () => undefined, (status) => void (live = status === "live")));
    await until(() => live, "the connection");
    let state: NoticeState = NO_NOTICE;
    const outcomes: Outcome[] = [];
    const log: string[] = [];
    const host = createPaneHost({ connection, identity, viewerId: name, latency: () => latency, log: (entry) => void log.push(entry.what) });
    stops.push(() => host.dispose());
    const book = new GestureBook();
    const adapters = watchAdapters(host.adapters, book, (outcome) => {
      outcomes.push(outcome);
      state = reduceNotice(state, outcome);
    });
    const receipts: StateReceipt[] = [];
    const results: ResultReceipt[] = [];
    adapters.subscribeState!(identity.surfaceId, () => undefined);
    let listener: ((event: { isTrusted: boolean }) => void) | null = null;
    host.attach({ addEventListener: (_: string, handler: typeof listener) => void (listener = handler), removeEventListener: () => undefined } as unknown as HTMLElement);
    host.onResult(frame(1), "finish");
    let op = 0;
    return {
      outcomes, log, receipts, results,
      /** The line on the block, or null when there is none. */
      line: () => (state.notice ? noticeText(state.notice) : null),
      dismiss: () => void (state = dismissNotice(state)),
      /** A real input event in the block. */
      gesture: () => listener!({ isTrusted: true }),
      /** ONE session result with these effects, as the surface hands it on: its onResult first, then each effect to its adapter. */
      dispatch(...requests: (Write | Action)[]) {
        const effects = requests.map((request) =>
          "write" in request
            ? { type: "proposeState" as const, surfaceId: identity.surfaceId, surfaceGeneration: 1, sourceRevision: 1, operationId: `${name}.${++op}`, baseRevision: 0, operations: request.write.map(([key, value]) => ({ op: "set" as const, key, value: value as never })) }
            : { type: "emitAction" as const, surfaceId: identity.surfaceId, surfaceGeneration: 1, sourceRevision: 1, action: "reply", requestId: request.action, expectedStateRevision: 0, payload: { text: "summarize" } });
        book.note(effects);
        for (const effect of effects) {
          if (effect.type === "proposeState") adapters.proposeState!(effect, (r) => receipts.push(r));
          else adapters.emitAction!(effect, (r) => results.push(r));
        }
      },
    };
  };
  return { server, read, block };
}

describe("a refused interaction is said on the block (real server, the page's host adapter, receipts read on their way)", () => {
  it("Submit that writes two keys and calls the agent: the write is refused, the action is not sent, one line says both; an independent write 100 ms later clears it", async () => {
    const { block, read } = await setup();
    const b = await block("you");
    expect(b.line()).toBeNull();

    // setSavedNote(note); setSubmitted(true); raft.reply(...) in one handler, as in the report.
    b.dispatch({ write: [["savedNote", "my text"], ["submitted", true]] }, { action: "req-1" });
    expect(b.receipts).toMatchObject([{ type: "denied", code: "UNSUPPORTED_CAPABILITY" }]);
    expect(b.results).toMatchObject([{ status: expect.stringContaining("not sent") }]);
    expect(b.outcomes).toMatchObject([{ kind: "write", result: "unsupported", gesture: "g1" }, { kind: "action", result: "not-sent", gesture: "g1" }]);
    const line = b.line()!;
    expect(line).toBe("That click was not saved: this interface tried something this page does not support. What you entered was put back to what is saved. Nothing was sent to the agent.");
    expect(line).not.toMatch(CODE);
    // The code is still where it was: in the log that "Details" shows.
    expect(b.log.join("\n")).toContain("UNSUPPORTED_CAPABILITY");
    expect(read()?.revision ?? 0).toBe(0);

    // A moment later the person does something else, which this page can save: the line goes.
    await sleep(100);
    b.dispatch({ write: [["savedNote", "my text"]] });
    await until(() => b.receipts.length === 2, "the write");
    expect(b.receipts[1]).toMatchObject({ type: "accepted", revision: 1 });
    expect(b.outcomes.at(-1)).toMatchObject({ kind: "write", result: "saved", gesture: "g2" });
    expect(b.line()).toBeNull();
  });

  it("the same refused write with an action that DID reach the agent says that the agent was told; a write alone says nothing was sent", async () => {
    const { block, server } = await setup();
    const b = await block("you");
    b.gesture();
    b.dispatch({ write: [["a", 1], ["b", 2]] }, { action: "req-1" });
    expect(b.line()).toBe("That change was not saved: this interface tried something this page does not support. What you entered was put back to what is saved. Nothing was sent to the agent.");
    await until(() => b.results.length === 1, "the action's receipt");
    expect(b.results[0]).toMatchObject({ status: "queued for the agent" });
    expect(b.line()).toBe("That click was not saved: this interface tried something this page does not support. What you entered was put back to what is saved. The agent was still told about the click.");
    await server.app.idle();
  });

  it("an action fails, and an independent write succeeds 100 ms later: the old failure is cleared, not retold as 'saved, but the agent was not told'", async () => {
    const { block, read } = await setup();
    const b = await block("you");
    // No gesture of this pane stands behind it.
    b.dispatch({ action: "req-none" });
    expect(b.outcomes).toMatchObject([{ kind: "action", result: "not-sent", code: "USER_ACTIVATION_REQUIRED", gesture: "g1" }]);
    expect(b.line()).toBe("Nothing was sent to the agent: the page could not tie the request to your click. Try it once more. What is saved in this interface was not changed.");
    expect(b.line()).not.toMatch(CODE);

    await sleep(100);
    b.dispatch({ write: [["note", "something else"]] });
    await until(() => b.receipts.length === 1, "the write");
    expect(b.receipts[0]).toMatchObject({ type: "accepted" });
    expect(b.line()).toBeNull();
    expect(read()).toMatchObject({ state: { note: "something else" } });
  });

  it("an action that is sent clears an earlier failure; ONE handler that saves a key and whose action is refused says that the change was saved and the agent was not told", async () => {
    const { block, server, read } = await setup();
    const b = await block("you");
    b.dispatch({ action: "req-none" });
    expect(b.line()).toContain("Nothing was sent to the agent");
    // A real click: the action is accepted, the line goes.
    b.gesture();
    b.dispatch({ action: "req-1" });
    await until(() => b.results.length === 2, "the receipt");
    expect(b.results[1]).toMatchObject({ status: "queued for the agent" });
    expect(b.line()).toBeNull();
    await server.app.idle();

    // One handler: a key is saved, the agent is called without a gesture behind it.
    b.dispatch({ write: [["note", "kept"]] }, { action: "req-2" });
    // The action's refusal is known at once, the write's answer comes after it.
    expect(b.line()).toContain("Nothing was sent to the agent");
    await until(() => b.receipts.length === 1, "the write");
    expect(b.line()).toBe("Your change was saved, but the agent was not told: the page could not tie the request to your click. Try it once more.");
    expect(read()).toMatchObject({ state: { note: "kept" } });
    b.dispatch({ write: [["note", "kept, and more"]] });
    await until(() => b.receipts.length === 2, "the next write");
    expect(b.line()).toBeNull();
  });

  it("one click whose two outcomes arrive 3 s apart is still one notice (a slow write that loses to someone else's, after its action was refused at once)", async () => {
    const { block, read } = await setup();
    const fast = await block("mate");
    const slow = await block("you", 3000);
    const began = Date.now();
    slow.dispatch({ write: [["note", "mine"]] }, { action: "req-1" });
    expect(slow.line()).toContain("Nothing was sent to the agent: the page could not tie the request to your click");
    // Meanwhile the other viewer writes, in a gesture of their own block.
    fast.dispatch({ write: [["note", "theirs"]] });
    await until(() => fast.receipts.length === 1, "the other viewer's write");
    await until(() => slow.receipts.length === 1, "the slow write's answer");
    expect(Date.now() - began).toBeGreaterThanOrEqual(2900);
    expect(slow.receipts[0]).toMatchObject({ type: "conflict", state: { note: "theirs" } });
    expect(slow.outcomes.map((o) => `${o.gesture}:${o.kind}:${o.result}`)).toEqual(["g1:action:not-sent", "g1:write:conflict"]);
    expect(slow.line()).toBe("That click was not saved: someone else changed this first, and the interface now shows what they saved. Nothing was sent to the agent.");
    expect(fast.line()).toBeNull();
    expect(read()).toMatchObject({ revision: 1, state: { note: "theirs" } });
    slow.dismiss();
    expect(slow.line()).toBeNull();
  });
});

describe("the notice's rules", () => {
  const refusedWrite = (gesture: string): Outcome => ({ gesture, kind: "write", result: "denied", code: "LIMIT_EXCEEDED" });
  const refusedAction = (gesture: string): Outcome => ({ gesture, kind: "action", result: "denied", code: "LIMIT_EXCEEDED" });
  const saved = (gesture: string): Outcome => ({ gesture, kind: "write", result: "saved" });
  const sent = (gesture: string): Outcome => ({ gesture, kind: "action", result: "sent" });
  const run = (...outcomes: Outcome[]) => outcomes.reduce(reduceNotice, NO_NOTICE);

  it("successes with nothing to say draw nothing", () => {
    expect(run(saved("g1")).notice).toBeNull();
    expect(run(saved("g1"), sent("g1"), saved("g2")).notice).toBeNull();
    expect(dismissNotice(NO_NOTICE)).toBe(NO_NOTICE);
    const state = run(saved("g1"));
    expect(reduceNotice(state, saved("g1"))).toBe(state);
  });

  it("the gesture decides, never the time: the same gesture's outcomes are one notice in any order; another gesture's success clears, its refusal replaces", () => {
    const text = "That click was not saved: the server is at a limit and takes no more changes for now. What you entered was put back to what is saved. Nothing was sent to the agent.";
    const notSent: Outcome = { gesture: "g1", kind: "action", result: "not-sent", code: "WRITE_NOT_SAVED" };
    expect(noticeText(run(refusedWrite("g1"), notSent).notice!)).toBe(text);
    expect(noticeText(run(notSent, refusedWrite("g1")).notice!)).toBe(text);
    // The same gesture's success is told with it, whichever came first.
    expect(noticeText(run(refusedWrite("g1"), sent("g1")).notice!)).toContain("The agent was still told about the click.");
    expect(noticeText(run(sent("g1"), refusedWrite("g1")).notice!)).toContain("The agent was still told about the click.");
    expect(noticeText(run(refusedAction("g1"), saved("g1")).notice!)).toMatch(/^Your change was saved, but the agent was not told/);
    expect(noticeText(run(saved("g1"), refusedAction("g1")).notice!)).toMatch(/^Your change was saved, but the agent was not told/);
    // Another gesture: its success clears what was said...
    expect(run(refusedAction("g1"), saved("g2")).notice).toBeNull();
    expect(run(refusedWrite("g1"), sent("g2")).notice).toBeNull();
    // ...and a save of an EARLIER gesture is not credited to a later one's failure.
    expect(noticeText(run(saved("g1"), refusedAction("g2")).notice!)).toMatch(/^Nothing was sent to the agent/);
    // ...its refusal is the new notice, alone.
    const later = run(refusedWrite("g1"), refusedAction("g2"));
    expect(later.notice).toMatchObject({ gesture: "g2", write: null, action: "limit" });
    expect(noticeText(later.notice!)).toBe("Nothing was sent to the agent: the server is at a limit. Try again later. What is saved in this interface was not changed.");
  });

  it("every sentence says what became of the input and whether the agent was told, without a code", () => {
    const writes: Outcome[] = [{ gesture: "g1", kind: "write", result: "unsupported", code: "UNSUPPORTED_CAPABILITY" }, { gesture: "g1", kind: "write", result: "conflict" }, refusedWrite("g1"), { gesture: "g1", kind: "write", result: "denied", code: "STATE_DENIED" }];
    const actions: Outcome[] = [{ gesture: "g1", kind: "action", result: "not-sent", code: "STALE_ACTIVATION_TOKEN" }, { gesture: "g1", kind: "action", result: "not-sent", code: "WRITE_NOT_SAVED" }, { gesture: "g1", kind: "action", result: "conflict" }, refusedAction("g1"), { gesture: "g1", kind: "action", result: "denied", code: "INVALID_JSON_VALUE" }];
    for (const write of writes) {
      const text = noticeText(run(write).notice!);
      expect(text).toMatch(/was not saved: .+\. Nothing was sent to the agent\.$/);
      expect(text).not.toMatch(CODE);
      for (const action of actions) {
        const both = noticeText(run(write, action).notice!);
        expect(both).toMatch(/^That click was not saved: .+ Nothing was sent to the agent\.$/);
        expect(both).not.toMatch(CODE);
      }
    }
    for (const action of actions) {
      const text = noticeText(run(action).notice!);
      expect(text).toMatch(/^Nothing was sent to the agent: .+ What is saved in this interface was not changed\.$/);
      expect(text).not.toMatch(CODE);
    }
  });
});

describe("outcomes from what any state bridge gives: a result's effects and the receipts", () => {
  it("the effects of one result are one gesture; a request that was never noted is its own; the book stays small", () => {
    const book = new GestureBook();
    book.note([{ type: "proposeState", operationId: "op-1" }, { type: "emitAction", requestId: "req-1" }, { type: "navigate" }]);
    book.note([]);
    book.note(undefined);
    book.note([{ type: "initState", operationId: "init-1" }]);
    book.note([{ type: "proposeState", operationId: "op-2" }]);
    expect(book.of("write", "op-1")).toBe(book.of("action", "req-1"));
    expect(book.of("write", "op-2")).not.toBe(book.of("write", "op-1"));
    // An operation id and a request id that happen to be equal are different requests.
    expect(book.of("action", "op-1")).not.toBe(book.of("write", "op-1"));
    expect(book.of("write", "never")).not.toBe(book.of("write", "never-2"));
    for (let i = 0; i < 1000; i++) book.note([{ type: "proposeState", operationId: `many-${i}` }]);
    expect((book as unknown as { byRequest: Map<string, string> }).byRequest.size).toBeLessThanOrEqual(256);
    expect(book.of("write", "many-999")).toBe("g1002");
  });

  it("a write's receipt says how it ended; no answer yet and a snapshot say nothing", () => {
    const state = {};
    expect(outcomeOfWrite({ type: "accepted", operationId: "o", revision: 1, state })).toEqual({ kind: "write", result: "saved" });
    expect(outcomeOfWrite({ type: "conflict", operationId: "o", revision: 1, state })).toEqual({ kind: "write", result: "conflict" });
    expect(outcomeOfWrite({ type: "denied", operationId: "o", code: "UNSUPPORTED_CAPABILITY" })).toEqual({ kind: "write", result: "unsupported", code: "UNSUPPORTED_CAPABILITY" });
    expect(outcomeOfWrite({ type: "denied", operationId: "o", code: "LIMIT_EXCEEDED" })).toEqual({ kind: "write", result: "denied", code: "LIMIT_EXCEEDED" });
    expect(outcomeOfWrite({ type: "uncertain", operationId: "o" })).toBeNull();
    expect(outcomeOfWrite({ type: "snapshot", revision: 1, state })).toBeNull();
  });

  it("an action's receipt is read only as far as it is sure: the words of a refusal, the words or the revision of an acceptance, else nothing", () => {
    const at = { requestId: "r" };
    expect(outcomeOfAction({ ...at, status: "queued for the agent", committedStateRevision: 2 })).toEqual({ kind: "action", result: "sent" });
    expect(outcomeOfAction({ ...at, status: "duplicate (already queued)", committedStateRevision: 2 })).toEqual({ kind: "action", result: "sent" });
    expect(outcomeOfAction({ ...at, status: "accepted", committedStateRevision: 0 })).toEqual({ kind: "action", result: "sent" });
    expect(outcomeOfAction({ ...at, status: "not sent: STALE_ACTIVATION_TOKEN" })).toEqual({ kind: "action", result: "not-sent", code: "STALE_ACTIVATION_TOKEN" });
    expect(outcomeOfAction({ ...at, status: "not sent: the change it was made with was not saved" })).toEqual({ kind: "action", result: "not-sent", code: "WRITE_NOT_SAVED" });
    // A conflict carries the present revision too: it is still not an acceptance.
    expect(outcomeOfAction({ ...at, status: "conflict: the state changed first; not sent", committedStateRevision: 3 })).toEqual({ kind: "action", result: "conflict" });
    expect(outcomeOfAction({ ...at, status: "denied: LIMIT_EXCEEDED" })).toEqual({ kind: "action", result: "denied", code: "LIMIT_EXCEEDED" });
    expect(outcomeOfAction({ ...at, status: "something this page has not heard of" })).toBeNull();
  });

  it("watched adapters hand every receipt on unchanged, tell the outcome after it, and leave the initialisation alone", () => {
    const order: string[] = [];
    const told: Outcome[] = [];
    const book = new GestureBook();
    book.note([{ type: "proposeState", operationId: "op-1" }, { type: "emitAction", requestId: "req-1" }]);
    const inner = {
      proposeState: (effect: { type: string; operationId: string }, reply: (receipt: StateReceipt) => void) => reply(effect.type === "initState" ? { type: "snapshot", revision: 0, state: {}, operationId: effect.operationId } : { type: "denied", operationId: effect.operationId, code: "STATE_DENIED" }),
      emitAction: (effect: { requestId: string }, reply: (receipt: ResultReceipt) => void) => reply({ requestId: effect.requestId, status: "denied: LIMIT_EXCEEDED" }),
      openLink: () => void order.push("link"),
    };
    const watched = watchAdapters(inner as never, book, (outcome) => {
      order.push(`told ${outcome.kind}`);
      told.push(outcome);
    }) as unknown as typeof inner;
    watched.proposeState({ type: "initState", operationId: "init-1" }, () => void order.push("init reply"));
    watched.proposeState({ type: "proposeState", operationId: "op-1" }, (receipt) => void order.push(`reply ${receipt.type}`));
    watched.emitAction({ requestId: "req-1" }, (receipt) => void order.push(`reply ${receipt.status}`));
    watched.openLink();
    expect(order).toEqual(["init reply", "reply denied", "told write", "reply denied: LIMIT_EXCEEDED", "told action", "link"]);
    expect(told).toEqual([{ gesture: "g1", kind: "write", result: "denied", code: "STATE_DENIED" }, { gesture: "g1", kind: "action", result: "denied", code: "LIMIT_EXCEEDED" }]);
  });
});
