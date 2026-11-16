// What a block says on itself when something the person did in it was refused
// (demo/src/chat/blockNotice.ts), driven as ChatBlock drives it: the effects of each session
// result are noted as one gesture, and the receipts of the page's real host adapter, against
// a real server, are read on their way to the surface. No clock decides what belongs
// together: outcomes of one gesture seconds apart are one notice, and an independent
// interaction a moment later is another gesture.
import type { FrameResult, ResultReceipt, StateReceipt } from "@genui/session";
import { afterEach, describe, expect, it } from "vitest";
import { GestureBook, NO_NOTICE, WITHDRAWN_NEUTRAL, dismissNotice, earlierText, noticeText, outcomeOfAction, outcomeOfWrite, reduceNotice, watchAdapters } from "../../demo/src/chat/blockNotice";
import { DROP_REASONS } from "../../packages/session/src/types";
import type { NoticeState, Outcome } from "../../demo/src/chat/blockNotice";
import { createPaneHost } from "../../demo/src/hostAdapter";
import { ServerConnection } from "../../demo/src/serverClient";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import { SOURCES_AT_1, cleanDirs, ident, tempDir } from "./helpers";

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
  const server = createDemoServer({ ...SOURCES_AT_1, dataDir: tempDir(), provider: new ScriptedProvider() });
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
    host.onResult(frame(1), "finish", { revisionSpace: "authority", sourceRevision: 1 });
    let op = 0;
    return {
      outcomes, log, receipts, results,
      /** The line on the block, or null when there is none. */
      line: () => (state.notice ? noticeText(state.notice) : null),
      /** The second line, about an earlier click, or null. */
      earlier: () => (state.earlier ? earlierText(state.earlier) : null),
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
    expect(b.outcomes).toMatchObject([{ kind: "write", result: "unsupported", gesture: 1 }, { kind: "action", result: "not-sent", gesture: 1 }]);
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
    expect(b.outcomes.at(-1)).toMatchObject({ kind: "write", result: "saved", gesture: 2 });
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
    expect(b.outcomes).toMatchObject([{ kind: "action", result: "not-sent", code: "USER_ACTIVATION_REQUIRED", gesture: 1 }]);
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
    expect(slow.outcomes.map((o) => `${o.gesture}:${o.kind}:${o.result}`)).toEqual(["1:action:not-sent", "1:write:conflict"]);
    expect(slow.line()).toBe("That click was not saved: someone else changed this first, and the interface now shows what they saved. Nothing was sent to the agent.");
    expect(fast.line()).toBeNull();
    expect(read()).toMatchObject({ revision: 1, state: { note: "theirs" } });
    slow.dismiss();
    expect(slow.line()).toBeNull();
  });
});

describe("the notice's rules", () => {
  const refusedWrite = (gesture: number): Outcome => ({ gesture, kind: "write", result: "denied", code: "LIMIT_EXCEEDED" });
  const refusedAction = (gesture: number): Outcome => ({ gesture, kind: "action", result: "denied", code: "LIMIT_EXCEEDED" });
  const saved = (gesture: number): Outcome => ({ gesture, kind: "write", result: "saved" });
  const sent = (gesture: number): Outcome => ({ gesture, kind: "action", result: "sent" });
  const run = (...outcomes: Outcome[]) => outcomes.reduce(reduceNotice, NO_NOTICE);

  it("successes with nothing to say draw nothing", () => {
    expect(run(saved(1)).notice).toBeNull();
    expect(run(saved(1), sent(1), saved(2)).notice).toBeNull();
    expect(dismissNotice(NO_NOTICE)).toBe(NO_NOTICE);
    const state = run(saved(1));
    expect(reduceNotice(state, saved(1))).toBe(state);
  });

  it("the gesture decides, never the time: the same gesture's outcomes are one notice in any order; another gesture's success clears, its refusal replaces", () => {
    const text = "That click was not saved: the server is at a limit and takes no more changes for now. What you entered was put back to what is saved. Nothing was sent to the agent.";
    const notSent: Outcome = { gesture: 1, kind: "action", result: "not-sent", code: "WRITE_NOT_SAVED" };
    expect(noticeText(run(refusedWrite(1), notSent).notice!)).toBe(text);
    expect(noticeText(run(notSent, refusedWrite(1)).notice!)).toBe(text);
    // The same gesture's success is told with it, whichever came first.
    expect(noticeText(run(refusedWrite(1), sent(1)).notice!)).toContain("The agent was still told about the click.");
    expect(noticeText(run(sent(1), refusedWrite(1)).notice!)).toContain("The agent was still told about the click.");
    expect(noticeText(run(refusedAction(1), saved(1)).notice!)).toMatch(/^Your change was saved, but the agent was not told/);
    expect(noticeText(run(saved(1), refusedAction(1)).notice!)).toMatch(/^Your change was saved, but the agent was not told/);
    // Another gesture: its success clears what was said...
    expect(run(refusedAction(1), saved(2)).notice).toBeNull();
    expect(run(refusedWrite(1), sent(2)).notice).toBeNull();
    // ...and a save of an EARLIER gesture is not credited to a later one's failure.
    expect(noticeText(run(saved(1), refusedAction(2)).notice!)).toMatch(/^Nothing was sent to the agent/);
    // ...its refusal is the new notice, alone.
    const later = run(refusedWrite(1), refusedAction(2));
    expect(later.notice).toMatchObject({ gesture: 2, write: null, action: "limit" });
    expect(noticeText(later.notice!)).toBe("Nothing was sent to the agent: the server is at a limit. Try again later. What is saved in this interface was not changed.");
  });

  it("every sentence says what became of the input and whether the agent was told, without a code", () => {
    const writes: Outcome[] = [{ gesture: 1, kind: "write", result: "unsupported", code: "UNSUPPORTED_CAPABILITY" }, { gesture: 1, kind: "write", result: "conflict" }, refusedWrite(1), { gesture: 1, kind: "write", result: "denied", code: "STATE_DENIED" }];
    const actions: Outcome[] = [{ gesture: 1, kind: "action", result: "not-sent", code: "STALE_ACTIVATION_TOKEN" }, { gesture: 1, kind: "action", result: "not-sent", code: "WRITE_NOT_SAVED" }, { gesture: 1, kind: "action", result: "conflict" }, refusedAction(1), { gesture: 1, kind: "action", result: "denied", code: "INVALID_JSON_VALUE" }];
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

describe("answers that arrive out of order", () => {
  const refusedWrite = (gesture: number): Outcome => ({ gesture, kind: "write", result: "unsupported", code: "UNSUPPORTED_CAPABILITY" });
  const refusedAction = (gesture: number): Outcome => ({ gesture, kind: "action", result: "denied", code: "LIMIT_EXCEEDED" });
  const saved = (gesture: number): Outcome => ({ gesture, kind: "write", result: "saved" });
  const sent = (gesture: number): Outcome => ({ gesture, kind: "action", result: "sent" });
  const run = (...outcomes: Outcome[]) => outcomes.reduce(reduceNotice, NO_NOTICE);
  const lines = (state: NoticeState) => [state.notice ? noticeText(state.notice) : null, state.earlier ? earlierText(state.earlier) : null];
  const EARLIER_WRITE = "An earlier change was not saved: this interface tried something this page does not support.";
  const EARLIER_ACTION = "An earlier request was not sent to the agent: the server is at a limit. Try again later.";

  it("A is not answered yet, B succeeds, then A is refused: A is not the current failure; it is said as an earlier one", () => {
    const state = run(saved(2), refusedWrite(1));
    expect(state.latest).toBe(2);
    expect(state.notice).toBeNull();
    expect(lines(state)).toEqual([null, EARLIER_WRITE]);
    expect(lines(state)[1]).not.toMatch(CODE);
    // The rest of A's requests, as they come: each said by itself; a late success of A says nothing.
    expect(lines(reduceNotice(state, refusedAction(1)))).toEqual([null, `${EARLIER_WRITE} Its request to the agent was not sent either.`]);
    expect(reduceNotice(state, sent(1))).toBe(state);
    expect(lines(run(saved(2), refusedAction(1)))).toEqual([null, EARLIER_ACTION]);
  });

  it("B is refused, then A succeeds late: B's failure is still what the block says", () => {
    const refused = run(refusedWrite(2));
    const state = reduceNotice(refused, saved(1));
    expect(state).toBe(refused);
    expect(reduceNotice(refused, sent(1))).toBe(refused);
    expect(lines(state)).toEqual(["That change was not saved: this interface tried something this page does not support. What you entered was put back to what is saved. Nothing was sent to the agent.", null]);
    // A's late success is not credited to B either ("your change was saved, but...").
    expect(noticeText(run(refusedAction(2), saved(1)).notice!)).toMatch(/^Nothing was sent to the agent/);
    // And A refused late beside B's failure: two lines, each its own gesture's.
    expect(lines(run(refusedWrite(2), refusedAction(1)))).toEqual([expect.stringContaining("That change was not saved"), EARLIER_ACTION]);
  });

  it("three gestures interleaved: the notice is always the latest heard of; older ones answer late beside it, the oldest only in Details; a newer one starts over", () => {
    // A (1), B (2) and C (3) are out. B is refused first.
    let state = run(refusedWrite(2));
    expect(lines(state)).toEqual([expect.stringContaining("That change was not saved"), null]);
    // C, made after B, is saved: B's failure is over.
    state = reduceNotice(state, saved(3));
    expect([state.latest, ...lines(state)]).toEqual([3, null, null]);
    // B's action is refused late: an earlier line, not C's result.
    state = reduceNotice(state, refusedAction(2));
    expect(lines(state)).toEqual([null, EARLIER_ACTION]);
    // A, older than B, is refused later still: B's line stays the earlier line (A's end is in Details).
    expect(reduceNotice(state, refusedWrite(1))).toBe(state);
    // C's own action is refused: that is the notice, told with C's saved write; B's line is still beside it.
    state = reduceNotice(state, refusedAction(3));
    expect(lines(state)).toEqual(["Your change was saved, but the agent was not told: the server is at a limit. Try again later.", EARLIER_ACTION]);
    // B's last answer comes in: nothing changes.
    expect(reduceNotice(state, saved(2))).toBe(state);
    // Dismissed: both lines go, and a late answer after that is still late.
    const dismissed = dismissNotice(state);
    expect(lines(dismissed)).toEqual([null, null]);
    expect(lines(reduceNotice(dismissed, saved(2)))).toEqual([null, null]);
    expect(lines(reduceNotice(dismissed, refusedWrite(2)))).toEqual([null, EARLIER_WRITE]);
    // D (4) works: everything said before is over.
    state = reduceNotice(state, sent(4));
    expect([state.latest, ...lines(state)]).toEqual([4, null, null]);
    // Which is the latest is the order they were MADE in, not heard in: 3, then 1 and 2 late.
    expect(run(refusedWrite(3), saved(1), sent(2)).notice).toMatchObject({ gesture: 3 });
  });

  it("over a real server: a slow write (A) is still out when a later click (B) is refused; A's conflict then comes as an earlier line, and a late success clears nothing", async () => {
    const { block } = await setup();
    const other = await block("mate");
    const b = await block("you", 400);
    const REFUSED = expect.stringContaining("That change was not saved: this interface tried something");
    // A: a slow write of one key. Meanwhile someone else writes, so A will lose.
    b.dispatch({ write: [["note", "mine"]] });
    other.dispatch({ write: [["note", "theirs"]] });
    await until(() => other.receipts.length === 1, "the other viewer's write");
    // B: a click that this page refuses at once (two keys). It is the latest.
    b.dispatch({ write: [["a", 1], ["b", 2]] });
    expect(b.outcomes.map((o) => `${o.gesture}:${o.result}`)).toEqual(["2:unsupported"]);
    expect([b.line(), b.earlier()]).toEqual([REFUSED, null]);
    // A's answer arrives after B's: a conflict. B's line stands, A's is beside it as an earlier one.
    await until(() => b.outcomes.length === 2, "the slow write's answer");
    expect(b.outcomes.map((o) => `${o.gesture}:${o.result}`)).toEqual(["2:unsupported", "1:conflict"]);
    expect([b.line(), b.earlier()]).toEqual([REFUSED, "An earlier change was not saved: someone else changed this first, and the interface now shows what they saved."]);

    // C: another slow write, which will be saved. D, made after it, is refused at once.
    b.dispatch({ write: [["later", "kept"]] });
    b.dispatch({ write: [["c", 1], ["d", 2]] });
    expect(b.outcomes.at(-1)).toMatchObject({ gesture: 4, result: "unsupported" });
    await until(() => b.outcomes.length === 4, "the slow write that is saved");
    expect(b.outcomes.at(-1)).toMatchObject({ gesture: 3, result: "saved" });
    // C's late success cleared nothing: D's failure is still what the block says (A's old line went when D came).
    expect([b.line(), b.earlier()]).toEqual([REFUSED, null]);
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
    expect(book.of("write", "many-999")).toBe(1005);
    // Numbered in the order they were made.
    expect(book.of("write", "many-998")).toBe(1004);
  });

  it("a request that comes again under the same id (a retry) keeps the gesture it was first given, also beside new requests", () => {
    const book = new GestureBook();
    book.note([{ type: "proposeState", operationId: "op-1" }, { type: "emitAction", requestId: "req-1" }]);
    book.note([{ type: "proposeState", operationId: "op-2" }]);
    // The session emits op-1 again (a retry), alone and then in a result with a new request.
    book.note([{ type: "proposeState", operationId: "op-1" }]);
    expect(book.of("write", "op-1")).toBe(1);
    book.note([{ type: "proposeState", operationId: "op-1" }, { type: "emitAction", requestId: "req-3" }]);
    expect(book.of("write", "op-1")).toBe(1);
    expect(book.of("action", "req-1")).toBe(1);
    expect(book.of("write", "op-2")).toBe(2);
    // The retries made no gestures of their own: the new request is the third.
    expect(book.of("action", "req-3")).toBe(3);
    // A request nobody noted is a gesture of its own, the same one each time it is asked for.
    expect(book.of("write", "loose")).toBe(4);
    expect(book.of("write", "loose")).toBe(4);
  });

  it("the adapter settles whose request it is when it starts: a reply that re-enters synchronously and writes the book does not change it", () => {
    const told: Outcome[] = [];
    const book = new GestureBook();
    const inner = {
      // Answers at once, inside the call.
      proposeState: (effect: { operationId: string }, reply: (receipt: StateReceipt) => void) => reply({ type: "denied", operationId: effect.operationId, code: "STATE_DENIED" }),
      emitAction: (effect: { requestId: string }, reply: (receipt: ResultReceipt) => void) => reply({ requestId: effect.requestId, status: "not sent: USER_ACTIVATION_REQUIRED" }),
    };
    const watched = watchAdapters(inner as never, book, (outcome) => void told.push(outcome)) as unknown as typeof inner;
    // Never noted (as with a bridge that executes an effect before the result is handed on): its own gesture, made at the start.
    watched.proposeState({ type: "proposeState", operationId: "op-loose" } as never, () => {
      // The surface, re-entered by the receipt, hands on another result, and its requests are made meanwhile.
      book.note([{ type: "proposeState", operationId: "op-next" }, { type: "emitAction", requestId: "req-next" }]);
      watched.emitAction({ requestId: "req-next" }, () => undefined);
    });
    expect(told.map((o) => `${o.gesture}:${o.kind}`)).toEqual(["2:action", "1:write"]);
    // The reducer, given them in that order of arrival: the later gesture is the notice, the first an earlier line.
    const state = told.reduce(reduceNotice, NO_NOTICE);
    expect(state.notice).toMatchObject({ gesture: 2, action: "gesture", write: null });
    expect(state.earlier).toMatchObject({ gesture: 1, write: "refused" });
  });

  it("a write's receipt says how it ended; no answer yet and a snapshot say nothing", () => {
    const state = {};
    expect(outcomeOfWrite({ type: "accepted", operationId: "o", revision: 1, state })).toEqual({ kind: "write", result: "saved" });
    expect(outcomeOfWrite({ type: "conflict", operationId: "o", revision: 1, state })).toEqual({ kind: "write", result: "conflict" });
    // One code, two refusals: of a write with several keys it is this page's ("unsupported"), of a one-key write the server's.
    expect(outcomeOfWrite({ type: "denied", operationId: "o", code: "UNSUPPORTED_CAPABILITY" }, 2)).toEqual({ kind: "write", result: "unsupported", code: "UNSUPPORTED_CAPABILITY" });
    expect(outcomeOfWrite({ type: "denied", operationId: "o", code: "UNSUPPORTED_CAPABILITY" })).toEqual({ kind: "write", result: "denied", code: "UNSUPPORTED_CAPABILITY" });
    expect(outcomeOfWrite({ type: "denied", operationId: "o", code: "STALE_EVENT" }, 1)).toEqual({ kind: "write", result: "denied", code: "STALE_EVENT" });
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
    expect(told).toEqual([{ gesture: 1, request: "w:op-1", kind: "write", result: "denied", code: "STATE_DENIED" }, { gesture: 1, request: "a:req-1", kind: "action", result: "denied", code: "LIMIT_EXCEEDED" }]);
  });
});

describe("the server's source authority, said on the block", () => {
  const one = (outcome: Omit<Outcome, "gesture">) => noticeText(reduceNotice(NO_NOTICE, { ...outcome, gesture: 1 } as Outcome).notice!);
  const REPLACED = "This interface was replaced by a newer version while you were using it. What you just did was not saved; try again in the new version.";
  const CANNOT = "This interface cannot save changes right now.";

  it("STALE_EVENT is 'replaced by a newer version'; UNSUPPORTED_CAPABILITY of a one-key write, and a stale write that no new version explains, are 'cannot save right now'", () => {
    expect(one({ kind: "write", result: "denied", code: "STALE_EVENT" })).toBe(`${REPLACED} Nothing was sent to the agent.`);
    expect(one({ kind: "write", result: "denied", code: "UNSUPPORTED_CAPABILITY" })).toBe(`${CANNOT} What you entered was put back to what is saved. Nothing was sent to the agent.`);
    expect(one({ kind: "write", result: "denied", code: "STALE_EVENT_NOT_REPLACED" })).toBe(`${CANNOT} What you entered was put back to what is saved. Nothing was sent to the agent.`);
    // The page's own refusal of a write with several keys keeps its own words.
    expect(one({ kind: "write", result: "unsupported", code: "UNSUPPORTED_CAPABILITY" })).toContain("this interface tried something this page does not support");
    for (const code of ["STALE_EVENT", "UNSUPPORTED_CAPABILITY", "STALE_EVENT_NOT_REPLACED"]) expect(one({ kind: "write", result: "denied", code })).not.toMatch(CODE);
  });

  it("the same two for an action, and with the write of the same click", () => {
    expect(one({ kind: "action", result: "denied", code: "STALE_EVENT" })).toBe("Nothing was sent to the agent: this interface was replaced by a newer version while you were using it. Try again in the new version. What is saved in this interface was not changed.");
    expect(one({ kind: "action", result: "denied", code: "UNSUPPORTED_CAPABILITY" })).toBe("Nothing was sent to the agent: this interface cannot send requests right now. What is saved in this interface was not changed.");
    const both = [{ gesture: 1, kind: "write", result: "denied", code: "STALE_EVENT" }, { gesture: 1, kind: "action", result: "not-sent", code: "WRITE_NOT_SAVED" }] as Outcome[];
    expect(noticeText(both.reduce(reduceNotice, NO_NOTICE).notice!)).toBe(`${REPLACED} Nothing was sent to the agent.`);
    // Said late, beside a newer click's result: as an earlier one's.
    const late = [{ gesture: 2, kind: "write", result: "saved" }, { gesture: 1, kind: "write", result: "denied", code: "STALE_EVENT" }] as Outcome[];
    expect(earlierText(late.reduce(reduceNotice, NO_NOTICE).earlier!)).toBe("An earlier change was not saved: this interface was replaced by a newer version first.");
  });

  it("a refusal for want of a published source (the page's bridge answers PREVIEW_NOT_FINISHED) is said as 'still being written'", () => {
    const told = [{ gesture: 1, ...outcomeOfWrite({ type: "denied", operationId: "op-1", code: "PREVIEW_NOT_FINISHED" })! }, { gesture: 1, ...outcomeOfAction({ requestId: "req-1", status: "not sent: PREVIEW_NOT_FINISHED" })! }] as Outcome[];
    expect(noticeText(told.reduce(reduceNotice, NO_NOTICE).notice!)).toBe("That click was not saved: this interface is still being written, and nothing is saved or sent until it is finished. What you entered was put back to what is saved. Nothing was sent to the agent.");
    expect(one({ kind: "action", result: "not-sent", code: "PREVIEW_NOT_FINISHED" })).toContain("this interface is still being written");
  });
});

describe("a change the session withdrew before it was sent, by the session's reason", () => {
  const withdrawn = (reason: string | undefined, gesture = 1): Outcome => ({ gesture, kind: "write", result: "withdrawn", reason });
  const said = (reason: string | undefined) => noticeText(reduceNotice(NO_NOTICE, withdrawn(reason)).notice!);
  const REPLACED = "This interface was replaced by a newer version while you were using it. What you just did was not saved; try again in the new version. Nothing was sent to the agent.";
  const CONFLICT = "That change was not saved: someone else changed this first, and the interface now shows what they saved. Nothing was sent to the agent.";

  it("each of the session's four reasons has its sentence, and the page knows every reason the session has", () => {
    const sentences: Record<string, string> = {
      "source-switched": REPLACED,
      "concurrent-state": CONFLICT,
      conflict: CONFLICT,
      denied: "That change was not saved: the change before it was refused, so this one was never sent. What you entered was put back to what is saved. Nothing was sent to the agent.",
    };
    expect(Object.keys(sentences).sort()).toEqual([...DROP_REASONS].sort());
    for (const reason of DROP_REASONS) {
      expect(said(reason)).toBe(sentences[reason]);
      expect(said(reason)).not.toMatch(CODE);
      expect(said(reason)).not.toBe(WITHDRAWN_NEUTRAL);
    }
  });

  it("a missing or unknown reason is said neutrally, and never as a replacement", () => {
    expect(WITHDRAWN_NEUTRAL).toBe("Your change here was withdrawn; it was not saved.");
    for (const reason of [undefined, "", "something-the-session-may-say-one-day", "replaced", "toString", "__proto__", "Source-Switched"]) {
      expect(said(reason)).toBe(WITHDRAWN_NEUTRAL);
      expect(said(reason)).not.toContain("replaced");
    }
    // Said late beside a newer click's result, it is neutral too.
    const late = [{ gesture: 2, kind: "write", result: "saved" } as Outcome, withdrawn("no-such-reason", 1)].reduce(reduceNotice, NO_NOTICE);
    expect(earlierText(late.earlier!)).toBe("An earlier change was not saved: it was withdrawn.");
  });

  it("it is a refusal like any other for the rules: it clears with the next click that works, merges with its own click's action, and does not clear a newer result", () => {
    const state = reduceNotice(NO_NOTICE, withdrawn("concurrent-state", 3));
    expect(reduceNotice(state, { gesture: 4, kind: "write", result: "saved" }).notice).toBeNull();
    expect(reduceNotice(state, { gesture: 2, kind: "write", result: "saved" })).toBe(state);
    expect(noticeText([withdrawn("source-switched", 1), { gesture: 1, kind: "action", result: "not-sent", code: "STALE_EVENT" } as Outcome].reduce(reduceNotice, NO_NOTICE).notice!)).toBe(REPLACED);
    // Entries of one result, told under one gesture: one notice, the first reason's.
    expect(noticeText([withdrawn("concurrent-state", 5), withdrawn("no-such-reason", 5)].reduce(reduceNotice, NO_NOTICE).notice!)).toBe(CONFLICT);
  });
});
