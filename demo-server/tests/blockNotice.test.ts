// What a block says on itself when something the person did in it was refused
// (demo/src/chat/blockNotice.ts), driven as ChatBlock drives it: the effects of each session
// result are noted as one gesture, and the receipts of the page's real host adapter, against
// a real server, are read on their way to the surface. No clock decides what belongs
// together: outcomes of one gesture seconds apart are one notice, and an independent
// interaction a moment later is another gesture.
import type { FrameResult, ResultReceipt, StateReceipt } from "@genui/session";
import { afterEach, describe, expect, it } from "vitest";
import { ACCESS_CAUSES, accessWords } from "../../demo/src/access";
import { composerStatus } from "../../demo/src/chat/composer";
import type { AccessCause } from "../../demo/src/serverClient";
import { LOCAL_DROP_REASONS } from "@sprout-ui/state-action";
import { ACCESS_REFUSED_CODE, ACTION_UNCONFIRMED, CHECK_NO_ACCESS, CHECK_STOPPED, GestureBook, INIT_REFUSED, INIT_UNCONFIRMED, NO_NOTICE, WITHDRAWN_NEUTRAL, checkResultOf, checkWords, dismissNotice, earlierText, noticeText, outcomeOfEvent, notSentCode, reduceNotice, trackAdapters } from "../../demo/src/chat/blockNotice";
import { DROP_REASONS, UNSPECIFIED_DROP_REASON, isDropReason } from "../../packages/session/src/types";
import type { NoticeState, Outcome } from "../../demo/src/chat/blockNotice";
import { createPaneHost } from "../../demo/src/hostAdapter";
import { ServerConnection } from "../../demo/src/serverClient";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import { SOURCES_AT_1, cleanDirs, ident, tempDir } from "./helpers";
import { driveSurface } from "./paneDriver";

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
const _frame = (frameRevision: number) => ({ status: "ready", frame: { envelope: { sourceRevision: 1, runtimeEpoch: 1, frameRevision } } }) as unknown as FrameResult;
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
  /** A block as ChatBlock has it: the pane's bridge, its account of each request turned into the notice, the gestures noted from each result. */
  const block = async (name: string, latency = 0) => {
    const connection = new ServerConnection(url, server.accessToken);
    let live = false;
    stops.push(connection.connect(identity.scopeId, name, () => undefined, (status) => void (live = status === "live")));
    await until(() => live, "the connection");
    let state: NoticeState = NO_NOTICE;
    const outcomes: Outcome[] = [];
    const log: string[] = [];
    const book = new GestureBook();
    const host = createPaneHost({ connection, identity, viewerId: name, latency: () => latency, log: (entry) => void log.push(entry.what), onOutcome: (event) => queueMicrotask(() => {
      const outcome = outcomeOfEvent(event, book);
      if (!outcome) return;
      outcomes.push(outcome);
      state = reduceNotice(state, outcome);
    }) });
    stops.push(() => host.dispose());
    const surface = driveSurface(host, identity, (effects) => book.note(effects));
    surface.source(1);
    const receipts: StateReceipt[] = [];
    const results: ResultReceipt[] = [];
    let op = 0;
    return {
      outcomes, log, receipts, results, surface, host,
      /** The line on the block, or null when there is none. */
      line: () => (state.notice ? noticeText(state.notice) : null),
      /** The second line, about an earlier click, or null. */
      earlier: () => (state.earlier ? earlierText(state.earlier) : null),
      dismiss: () => void (state = dismissNotice(state)),
      /** A real input event in the block. */
      gesture: () => surface.gesture(),
      /** ONE dispatch with these effects, as the surface hands it on: its result first, then each effect to its adapter. */
      dispatch(...requests: (Write | Action)[]) {
        surface.dispatch(...requests.map((request) => ("write" in request ? { write: request.write, id: `${name}.${++op}`, reply: (r: StateReceipt) => void receipts.push(r) } : { action: "summarize", id: request.action, reply: (r: ResultReceipt) => void results.push(r) })));
      },
    };
  };
  return { server, read, block };
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("a refused interaction is said on the block (real server, the page's bridge, its own account of each request)", () => {
  it("Submit that writes two keys and calls the agent WORKS: saved and sent together, and the block says nothing", async () => {
    const { block, read, server } = await setup();
    const b = await block("you");
    // setSavedNote(note); setSubmitted(true); raft.reply(...) in one handler, as in the report that started this.
    b.gesture();
    b.dispatch({ write: [["savedNote", "my text"], ["submitted", true]] }, { action: "req-1" });
    await until(() => b.receipts.length === 1 && b.results.length === 1, "the answers");
    expect(b.receipts[0]).toMatchObject({ type: "accepted", revision: 1 });
    expect(b.results[0]).toMatchObject({ status: "queued for the agent" });
    await tick();
    expect(b.outcomes).toMatchObject([{ kind: "write", result: "saved", gesture: 1 }, { kind: "action", result: "sent", gesture: 1 }]);
    expect(b.line()).toBeNull();
    await server.app.idle();
    expect(read()).toMatchObject({ state: { savedNote: "my text", submitted: true } });
  });

  it("the same click WITHOUT a gesture behind it: the keys are saved (a write needs none), the agent is not told, and one line says both; an independent write 100 ms later clears it", async () => {
    const { block, read } = await setup();
    const b = await block("you");
    b.dispatch({ write: [["savedNote", "my text"], ["submitted", true]] }, { action: "req-1" });
    await until(() => b.receipts.length === 1 && b.results.length === 1, "the answers");
    expect(b.receipts[0]).toMatchObject({ type: "accepted", revision: 1 });
    expect(b.results[0]).toMatchObject({ status: "not sent: USER_ACTIVATION_REQUIRED" });
    await tick();
    expect(b.outcomes.map((o) => `${o.gesture}:${o.kind}:${o.result}`).sort()).toEqual(["1:action:not-sent", "1:write:saved"]);
    const line = b.line()!;
    expect(line).toBe("Your change was saved, but the agent was not told: the page could not tie the request to your click. Try it once more.");
    expect(line).not.toMatch(CODE);
    expect(read()).toMatchObject({ revision: 1, state: { savedNote: "my text", submitted: true } });

    await sleep(100);
    b.dispatch({ write: [["savedNote", "my text, again"]] });
    await until(() => b.receipts.length === 2, "the write");
    expect(b.receipts[1]).toMatchObject({ type: "accepted", revision: 2 });
    await tick();
    expect(b.outcomes.at(-1)).toMatchObject({ kind: "write", result: "saved", gesture: 2 });
    expect(b.line()).toBeNull();
  });

  it("an action fails, and an independent write succeeds 100 ms later: the old failure is cleared, not retold as 'saved, but the agent was not told'", async () => {
    const { block, read } = await setup();
    const b = await block("you");
    // No gesture of this pane stands behind it.
    b.dispatch({ action: "req-none" });
    await tick();
    expect(b.outcomes).toMatchObject([{ kind: "action", result: "not-sent", code: "USER_ACTIVATION_REQUIRED", gesture: 1 }]);
    expect(b.line()).toBe("Nothing was sent to the agent: the page could not tie the request to your click. Try it once more. What is saved in this interface was not changed.");
    expect(b.line()).not.toMatch(CODE);

    await sleep(100);
    b.dispatch({ write: [["note", "something else"]] });
    await until(() => b.receipts.length === 1, "the write");
    expect(b.receipts[0]).toMatchObject({ type: "accepted" });
    await tick();
    expect(b.line()).toBeNull();
    expect(read()).toMatchObject({ state: { note: "something else" } });
  });

  it("an action that is sent clears an earlier failure", async () => {
    const { block, server } = await setup();
    const b = await block("you");
    b.dispatch({ action: "req-none" });
    await tick();
    expect(b.line()).toContain("Nothing was sent to the agent");
    // A real click: the action is accepted, the line goes.
    b.gesture();
    b.dispatch({ action: "req-1" });
    await until(() => b.results.length === 2, "the receipt");
    expect(b.results[1]).toMatchObject({ status: "queued for the agent" });
    await tick();
    expect(b.line()).toBeNull();
    await server.app.idle();
  });

  it("one click whose answer comes 3 s later is still one notice, and a later click's result is not mixed into it", async () => {
    const { block, read } = await setup();
    const fast = await block("mate");
    const slow = await block("you", 3000);
    const began = Date.now();
    // One handler: a key and the agent (a real click). It will lose to the other viewer's write.
    slow.gesture();
    slow.dispatch({ write: [["note", "mine"]] }, { action: "req-1" });
    fast.dispatch({ write: [["note", "theirs"]] });
    await until(() => fast.receipts.length === 1, "the other viewer's write");
    await until(() => slow.receipts.length === 1 && slow.results.length === 1, "the slow click's answers");
    expect(Date.now() - began).toBeGreaterThanOrEqual(2900);
    expect(slow.receipts[0]).toMatchObject({ type: "conflict", state: { note: "theirs" } });
    await tick();
    expect(new Set(slow.outcomes.map((o) => o.gesture))).toEqual(new Set([1]));
    expect(slow.line()).toBe("That click was not saved: the saved state was updated first, and the interface now shows what is saved. Nothing was sent to the agent.");
    expect(fast.line()).toBeNull();
    expect(read()).toMatchObject({ revision: 1, state: { note: "theirs" } });
    slow.dismiss();
    expect(slow.line()).toBeNull();
  });

  it("an action handed over without an answer is UNCONFIRMED (not 'not sent'); asked again as the same request it is confirmed, and the agent was told once", async () => {
    const { block, server } = await setup();
    const b = await block("you");
    // The server takes the action; its answer never reaches the page.
    const realFetch = globalThis.fetch;
    const bodies: string[] = [];
    let lose = 1;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (!String(input).endsWith("/api/action")) return realFetch(input as string, init);
      bodies.push(String(init?.body));
      const answer = await realFetch(input as string, init);
      if (lose-- > 0) {
        await answer.arrayBuffer();
        throw new TypeError("the connection broke before the answer arrived");
      }
      return answer;
    }) as typeof fetch;
    try {
      b.gesture();
      b.dispatch({ action: "req-1" });
      await until(() => b.results.length === 1, "the answer that says no answer");
      expect(b.results[0]).toMatchObject({ requestId: "req-1", uncertain: true });
      await tick();
      expect(b.outcomes).toMatchObject([{ kind: "action", result: "uncertain", gesture: 1 }]);
      expect(b.line()).toBe(ACTION_UNCONFIRMED);
      expect(b.line()).not.toMatch(/not sent|failed/i);
      await server.app.idle();
      expect(server.app.conversation("channel")).toHaveLength(1);

      // "Check again": the same request (id, body, gesture). The server answers that it has it.
      const again: ResultReceipt[] = [];
      expect(b.host.retryAction("req-1", (receipt) => again.push(receipt as ResultReceipt)).ok).toBe(true);
      await until(() => again.length === 1, "the answer to the same request");
      expect(again[0]!.status).toMatch(/^(queued|duplicate)/);
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toBe(bodies[0]);
      await tick();
      // Confirmed: the line goes. And the agent was told once, not twice.
      expect(b.line()).toBeNull();
      await server.app.idle();
      expect(server.app.conversation("channel")).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
    }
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
    const writes: Outcome[] = [{ gesture: 1, kind: "write", result: "conflict" }, refusedWrite(1), { gesture: 1, kind: "write", result: "denied", code: "STATE_DENIED" }, { gesture: 1, kind: "write", result: "denied", code: "SOURCE_UNBOUND" }];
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
  const refusedWrite = (gesture: number): Outcome => ({ gesture, kind: "write", result: "denied", code: "STATE_DENIED" });
  const refusedAction = (gesture: number): Outcome => ({ gesture, kind: "action", result: "denied", code: "LIMIT_EXCEEDED" });
  const saved = (gesture: number): Outcome => ({ gesture, kind: "write", result: "saved" });
  const sent = (gesture: number): Outcome => ({ gesture, kind: "action", result: "sent" });
  const run = (...outcomes: Outcome[]) => outcomes.reduce(reduceNotice, NO_NOTICE);
  const lines = (state: NoticeState) => [state.notice ? noticeText(state.notice) : null, state.earlier ? earlierText(state.earlier) : null];
  const EARLIER_WRITE = "An earlier change was not saved: the server refused it.";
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
    expect(lines(state)).toEqual(["That change was not saved: the server refused it. What you entered was put back to what is saved. Nothing was sent to the agent.", null]);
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
    const REFUSED = "Nothing was sent to the agent: the page could not tie the request to your click. Try it once more. What is saved in this interface was not changed.";
    // A: a slow write of one key. Meanwhile someone else writes, so A will lose.
    b.dispatch({ write: [["note", "mine"]] });
    other.dispatch({ write: [["note", "theirs"]] });
    await until(() => other.receipts.length === 1, "the other viewer's write");
    // B: a click the page refuses at once (the agent is asked with no gesture behind it). It is the latest.
    b.dispatch({ action: "req-b" });
    await tick();
    expect(b.outcomes.map((o) => `${o.gesture}:${o.result}`)).toEqual(["2:not-sent"]);
    expect([b.line(), b.earlier()]).toEqual([REFUSED, null]);
    // A's answer arrives after B's: a conflict. B's line stands, A's is beside it as an earlier one.
    await until(() => b.outcomes.length === 2, "the slow write's answer");
    expect(b.outcomes.map((o) => `${o.gesture}:${o.result}`)).toEqual(["2:not-sent", "1:conflict"]);
    expect([b.line(), b.earlier()]).toEqual([REFUSED, "An earlier change was not saved: the saved state was updated first, and the interface now shows what is saved."]);

    // C: another slow write, which will be saved. D, made after it, is refused at once.
    b.dispatch({ write: [["later", "kept"]] });
    b.dispatch({ action: "req-d" });
    await tick();
    expect(b.outcomes.at(-1)).toMatchObject({ gesture: 4, result: "not-sent" });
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

  it("the bridge's account of a request becomes an outcome by its result and code alone: no words are read, and what is not known is not guessed", () => {
    const book = new GestureBook();
    book.note([{ type: "proposeState", operationId: "op-1" }, { type: "emitAction", requestId: "req-1" }]);
    expect(outcomeOfEvent({ kind: "write", operationId: "op-1", result: "saved" }, book)).toEqual({ kind: "write", result: "saved", gesture: 1, request: "w:op-1" });
    expect(outcomeOfEvent({ kind: "write", operationId: "op-1", result: "conflict", code: "STATE_CONFLICT" }, book)).toEqual({ kind: "write", result: "conflict", gesture: 1, request: "w:op-1" });
    expect(outcomeOfEvent({ kind: "write", operationId: "op-1", result: "denied", code: "STALE_EVENT" }, book)).toEqual({ kind: "write", result: "denied", code: "STALE_EVENT", gesture: 1, request: "w:op-1" });
    // The bridge's word "unsupported" is a denial with that code: said by the code (the server has no source for the interface).
    const unsupported = outcomeOfEvent({ kind: "write", operationId: "op-1", result: "unsupported", code: "UNSUPPORTED_CAPABILITY" }, book)!;
    expect(unsupported).toMatchObject({ kind: "write", result: "denied", code: "UNSUPPORTED_CAPABILITY" });
    expect(noticeText(reduceNotice(NO_NOTICE, unsupported).notice!)).toMatch(/^This interface cannot save changes right now\./);
    // A write without an answer is the surface's own to say (its "unconfirmed" note with the retry): no line here.
    expect(outcomeOfEvent({ kind: "write", operationId: "op-1", result: "uncertain", code: "STATE_UNCERTAIN" }, book)).toBeNull();
    expect(outcomeOfEvent({ kind: "action", requestId: "req-1", result: "sent" }, book)).toEqual({ kind: "action", result: "sent", gesture: 1, request: "a:req-1" });
    expect(outcomeOfEvent({ kind: "action", requestId: "req-1", result: "not-sent", code: "WRITE_NOT_SAVED" }, book)).toEqual({ kind: "action", result: "not-sent", code: "WRITE_NOT_SAVED", gesture: 1, request: "a:req-1" });
    expect(outcomeOfEvent({ kind: "action", requestId: "req-1", result: "denied", code: "LIMIT_EXCEEDED" }, book)).toMatchObject({ kind: "action", result: "denied", code: "LIMIT_EXCEEDED" });
    expect(outcomeOfEvent({ kind: "action", requestId: "req-1", result: "uncertain", code: "RESULT_UNCONFIRMED" }, book)).toMatchObject({ kind: "action", result: "uncertain" });
    // A result this page has not heard of: nothing is said.
    expect(outcomeOfEvent({ kind: "write", operationId: "op-1", result: "something-new" }, book)).toBeNull();
    expect(outcomeOfEvent({ kind: "action", requestId: "req-1", result: "something-new" }, book)).toBeNull();
    // A request that was never noted is its own gesture.
    expect(outcomeOfEvent({ kind: "write", operationId: "loose", result: "saved" }, book)).toMatchObject({ gesture: 2 });
  });

  it("an unconfirmed action is a line of its own kind; its later answer under the same request replaces it (confirmed: gone; refused: said)", () => {
    const uncertain: Outcome = { gesture: 1, kind: "action", result: "uncertain", code: "RESULT_UNCONFIRMED", request: "a:req-1" };
    const state = reduceNotice(NO_NOTICE, uncertain);
    expect(noticeText(state.notice!)).toBe(ACTION_UNCONFIRMED);
    expect(ACTION_UNCONFIRMED).not.toMatch(/not sent|failed/i);
    expect(reduceNotice(state, { gesture: 1, kind: "action", result: "sent" }).notice).toBeNull();
    expect(noticeText(reduceNotice(state, { gesture: 1, kind: "action", result: "denied", code: "LIMIT_EXCEEDED" }).notice!)).toMatch(/^Nothing was sent to the agent: the server is at a limit/);
    // Beside a newer click's result it is an earlier line, and is replaced there too.
    const beside = [uncertain, { gesture: 2, kind: "write", result: "denied", code: "LIMIT_EXCEEDED" } as Outcome, uncertain].reduce(reduceNotice, NO_NOTICE);
    expect(earlierText(beside.earlier!)).toBe("An earlier request to the agent is still unconfirmed.");
    expect(reduceNotice(beside, { gesture: 1, kind: "action", result: "sent" }).earlier).toBeNull();
  });

  it("tracked adapters hand every receipt on unchanged and note which requests are unanswered: a write until a final receipt, an action until one that is not 'uncertain'; the initialisation is not a person's request", () => {
    const seen: string[] = [];
    const inner = {
      proposeState: (effect: { type: string; operationId: string }, reply: (receipt: StateReceipt) => void) => {
        if (effect.type === "initState") return reply({ type: "snapshot", revision: 0, state: {}, operationId: effect.operationId });
        reply({ type: "uncertain", operationId: effect.operationId });
        reply({ type: "accepted", operationId: effect.operationId, revision: 1, state: {} });
      },
      emitAction: (effect: { requestId: string }, reply: (receipt: ResultReceipt) => void) => {
        reply({ requestId: effect.requestId, status: "uncertain: RESULT_UNCONFIRMED", uncertain: true } as ResultReceipt);
        reply({ requestId: effect.requestId, status: "queued for the agent", committedStateRevision: 1 });
      },
      openLink: () => void seen.push("link"),
    };
    const tracked = trackAdapters(inner as never, { started: (request) => void seen.push(`started ${request}`), answered: (request) => void seen.push(`answered ${request}`) }) as unknown as typeof inner;
    tracked.proposeState({ type: "initState", operationId: "init-1" }, (receipt) => void seen.push(`reply ${receipt.type}`));
    tracked.proposeState({ type: "proposeState", operationId: "op-1" }, (receipt) => void seen.push(`reply ${receipt.type}`));
    tracked.emitAction({ requestId: "req-1" }, (receipt) => void seen.push(`reply ${receipt.status}`));
    tracked.openLink();
    expect(seen).toEqual(["reply snapshot", "started w:op-1", "reply uncertain", "answered w:op-1", "reply accepted", "started a:req-1", "reply uncertain: RESULT_UNCONFIRMED", "answered a:req-1", "reply queued for the agent", "link"]);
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

  it("a refusal for want of a published source (the bridge is unbound: SOURCE_UNBOUND, or PREVIEW_NOT_FINISHED) is said as 'still being written'", () => {
    for (const code of ["SOURCE_UNBOUND", "PREVIEW_NOT_FINISHED"]) {
      const told = [{ gesture: 1, kind: "write", result: "denied", code }, { gesture: 1, kind: "action", result: "denied", code }] as Outcome[];
      expect(noticeText(told.reduce(reduceNotice, NO_NOTICE).notice!)).toBe("That click was not saved: this interface is still being written, and nothing is saved or sent until it is finished. What you entered was put back to what is saved. Nothing was sent to the agent.");
      expect(one({ kind: "action", result: "not-sent", code })).toContain("this interface is still being written");
    }
  });
});

describe("the bridge's own withdrawals and its codes for 'not sent', through the same mapping", () => {
  const through = (events: Parameters<typeof outcomeOfEvent>[0][]) => {
    const book = new GestureBook();
    return events.map((event) => outcomeOfEvent(event, book)!).reduce(reduceNotice, NO_NOTICE);
  };
  it("a write the bridge withdrew is said by its reason with the SAME sentence as the session's withdrawal for that reason; an unknown reason neutrally", () => {
    for (const reason of [...DROP_REASONS, "something-new", undefined]) {
      const bridge = through([{ kind: "write", operationId: "w.1", result: "withdrawn", ...(reason === undefined ? {} : { reason }) }]);
      const session = reduceNotice(NO_NOTICE, { gesture: 1, kind: "write", result: "withdrawn", reason });
      expect(noticeText(bridge.notice!), String(reason)).toBe(noticeText(session.notice!));
    }
    expect(noticeText(through([{ kind: "write", operationId: "w.1", result: "withdrawn", reason: "something-new" }]).notice!)).toBe(WITHDRAWN_NEUTRAL);
    // Never as the server's word.
    expect(noticeText(through([{ kind: "write", operationId: "w.1", result: "withdrawn", reason: "denied" }]).notice!)).not.toContain("the server refused it");
  });

  it("an action not sent because of a source switch (SOURCE_SWITCHED) is said as 'replaced by a newer version', and what was saved is a separate statement", () => {
    const alone = through([{ kind: "action", requestId: "act.1", result: "not-sent", code: "SOURCE_SWITCHED" }]);
    expect(noticeText(alone.notice!)).toBe("Nothing was sent to the agent: this interface was replaced by a newer version while you were using it. Try again in the new version. What is saved in this interface was not changed.");
    // The change of the same click WAS saved (answered late): told as saved, and the action's reason stays its own.
    const book = new GestureBook();
    book.note([{ type: "proposeState", operationId: "w.1" }, { type: "emitAction", requestId: "act.1" }]);
    const both = [{ kind: "action" as const, requestId: "act.1", result: "not-sent", code: "SOURCE_SWITCHED" }, { kind: "write" as const, operationId: "w.1", result: "saved" }].map((event) => outcomeOfEvent(event, book)!).reduce(reduceNotice, NO_NOTICE);
    expect(noticeText(both.notice!)).toBe("Your change was saved, but the agent was not told: this interface was replaced by a newer version while you were using it. Try again in the new version.");
    expect(noticeText(both.notice!)).not.toContain("was not saved");
  });

  it("refused locally while the page's access is refused (the code ChatBlock gives it): 'not sent, no access', never 'the server refused it'", () => {
    const write = reduceNotice(NO_NOTICE, { gesture: 1, kind: "write", result: "denied", code: ACCESS_REFUSED_CODE });
    expect(noticeText(write.notice!)).toBe("That change was not saved: the server does not accept this page's access token, so it was not sent. What you entered was put back to what is saved. Nothing was sent to the agent.");
    for (const result of ["not-sent", "denied"] as const) {
      const action = reduceNotice(NO_NOTICE, { gesture: 1, kind: "action", result, code: ACCESS_REFUSED_CODE });
      expect(noticeText(action.notice!)).toBe("Nothing was sent to the agent: the server does not accept this page's access token. What is saved in this interface was not changed.");
    }
    // FORBIDDEN that is the server's own denial (the page is accepted) stays what it is.
    expect(noticeText(reduceNotice(NO_NOTICE, { gesture: 1, kind: "write", result: "denied", code: "FORBIDDEN" }).notice!)).toContain("the server refused it");
  });

  it("FORBIDDEN is 'not sent' only for a request that never left the page (refused in the bridge before the transport, `local`; or never put on the wire by the pane's record), and WHY is the cause the bridge froze on that event; a sent request's FORBIDDEN is the server's refusal", () => {
    const one = (event: Parameters<typeof outcomeOfEvent>[0], facts?: Parameters<typeof outcomeOfEvent>[2]) => outcomeOfEvent(event, new GestureBook(), facts)!;
    const write = { kind: "write" as const, operationId: "w.1", result: "denied", code: "FORBIDDEN" };
    const action = { kind: "action" as const, requestId: "a.1", result: "not-sent", code: "FORBIDDEN" };
    // Sent (the pane's record), not local: the server's word. No facts given: nothing is rewritten.
    expect(one(write, { sent: true }).code).toBe("FORBIDDEN");
    expect(one({ ...action, result: "denied" }, { sent: true }).code).toBe("FORBIDDEN");
    expect(one(write).code).toBe("FORBIDDEN");
    // Refused in the bridge before the transport, suspended for want of authentication (the event's own frozen cause).
    expect(one({ ...write, local: true, suspensionCause: "authentication" }, { sent: true }).code).toBe(ACCESS_REFUSED_CODE);
    expect(one({ ...action, local: true, suspensionCause: "authentication" }).code).toBe(ACCESS_REFUSED_CODE);
    // Each cause has its own code; one that is none of the bridge's words is not trusted.
    expect(one({ ...write, local: true, suspensionCause: "authorization" }).code).toBe(notSentCode("authorization"));
    expect(one({ ...write, local: true, suspensionCause: "host-policy" }).code).toBe(notSentCode("host-policy"));
    for (const suspensionCause of ["unknown", "Authentication", "token", ""]) expect(one({ ...write, local: true, suspensionCause }).code).toBe(notSentCode(null));
    // `local` (or "never sent") says THAT it did not leave, never WHY: with no cause on the event it is not "wrong access token".
    for (const facts of [undefined, {}, { sent: false }]) {
      expect(one({ ...write, local: true }, facts).code).toBe(notSentCode(null));
      expect(one({ ...write, local: true }, facts).code).not.toBe(ACCESS_REFUSED_CODE);
    }
    expect(one(write, { sent: false }).code).toBe(notSentCode(null));
    // `local` on another code changes nothing; an unanswered request stays unanswered, with its code.
    expect(one({ ...write, code: "SOURCE_UNBOUND", local: true }, { sent: false }).code).toBe("SOURCE_UNBOUND");
    expect(one({ kind: "action", requestId: "a.1", result: "uncertain", code: "FORBIDDEN", local: true, suspensionCause: "authentication" }, { sent: false })).toMatchObject({ result: "uncertain", code: "FORBIDDEN" });
  });

  it("WHICH withdrawal it was comes from the reason alone: 'source-unbound' (the interface lost its source) is 'can't save right now; not sent', never 'replaced by a newer version'; 'source-switched' is the replacement; the page's own surface state is not consulted", () => {
    const withdrawnBy = (reason: string) => outcomeOfEvent({ kind: "write" as const, operationId: "w.1", result: "withdrawn", reason }, new GestureBook())!;
    const UNBOUND = "This interface can't save right now; this change was not sent. Nothing was sent to the agent.";
    expect(withdrawnBy("source-unbound")).toMatchObject({ result: "withdrawn", reason: "source-unbound" });
    expect(noticeText(reduceNotice(NO_NOTICE, withdrawnBy("source-unbound")).notice!)).toBe(UNBOUND);
    // It claims neither a newer version nor that the change was kept anywhere.
    expect(UNBOUND).not.toMatch(/replaced|newer|version|kept|draft|saved,/);
    expect(noticeText(reduceNotice(NO_NOTICE, withdrawnBy("source-switched")).notice!)).toBe("This interface was replaced by a newer version while you were using it. What you just did was not saved; try again in the new version. Nothing was sent to the agent.");
    // The same sentence from the session's feeder (the reason as the session hands it on).
    expect(noticeText(reduceNotice(NO_NOTICE, { gesture: 1, kind: "write", result: "withdrawn", reason: "source-unbound" }).notice!)).toBe(UNBOUND);
    // Said late, beside a newer click's result.
    const late = [{ gesture: 2, kind: "write", result: "saved" } as Outcome, { gesture: 1, kind: "write", result: "withdrawn", reason: "source-unbound" } as Outcome].reduce(reduceNotice, NO_NOTICE);
    expect(earlierText(late.earlier!)).toBe("An earlier change was not saved: this interface could not save then, and the change was not sent.");
    // With the request to the agent of the same click (the bridge's SOURCE_UNBOUND): one sentence.
    const book = new GestureBook();
    book.note([{ type: "proposeState", operationId: "w.1" }, { type: "emitAction", requestId: "a.1" }]);
    const both = [outcomeOfEvent({ kind: "write", operationId: "w.1", result: "withdrawn", reason: "source-unbound" }, book)!, outcomeOfEvent({ kind: "action", requestId: "a.1", result: "not-sent", code: "SOURCE_UNBOUND" }, book)!].reduce(reduceNotice, NO_NOTICE);
    expect(noticeText(both.notice!)).toBe(UNBOUND);
    // Every reason the bridge has has a sentence of its own (whether or not the session's own guard knows the reason).
    for (const reason of LOCAL_DROP_REASONS) expect(noticeText(reduceNotice(NO_NOTICE, withdrawnBy(reason)).notice!), reason).not.toBe(WITHDRAWN_NEUTRAL);
  });

  it("WHY a request was not sent is said by the cause frozen on its event: the access token only for 'authentication'; 'authorization' is no permission; 'host-policy' is the host's origin rule; unknown (or none) is neutral", () => {
    const said = (kind: "write" | "action", cause: AccessCause | null) => {
      const event = kind === "write" ? { kind, operationId: "w.1", result: "denied", code: "FORBIDDEN", local: true } : { kind, requestId: "a.1", result: "not-sent", code: "FORBIDDEN", local: true };
      return noticeText(reduceNotice(NO_NOTICE, outcomeOfEvent({ ...event, ...(cause === null ? {} : { suspensionCause: cause }) }, new GestureBook())!).notice!);
    };
    const put = " What you entered was put back to what is saved. Nothing was sent to the agent.";
    const kept = " What is saved in this interface was not changed.";
    expect(said("write", "authentication")).toBe(`That change was not saved: the server does not accept this page's access token, so it was not sent.${put}`);
    expect(said("write", "authorization")).toBe(`That change was not saved: this page has no permission to change this, so it was not sent.${put}`);
    expect(said("write", "host-policy")).toBe(`That change was not saved: the host does not allow this page to submit from here, so it was not sent.${put}`);
    expect(said("write", "unknown")).toBe(`That change was not saved: this can't be submitted right now, so it was not sent.${put}`);
    expect(said("write", null)).toBe(said("write", "unknown"));
    expect(said("action", "authentication")).toBe(`Nothing was sent to the agent: the server does not accept this page's access token.${kept}`);
    expect(said("action", "authorization")).toBe(`Nothing was sent to the agent: this page has no permission to ask from here.${kept}`);
    expect(said("action", "host-policy")).toBe(`Nothing was sent to the agent: the host does not allow this page to submit from here.${kept}`);
    expect(said("action", "unknown")).toBe(`Nothing was sent to the agent: this can't be submitted right now.${kept}`);
    expect(said("action", null)).toBe(said("action", "unknown"));
    // The token / the link is spoken of for one cause only, in every place the page speaks (access.ts).
    expect(ACCESS_CAUSES.slice().sort()).toEqual(["authentication", "authorization", "host-policy", "unknown"]);
    for (const cause of ACCESS_CAUSES) {
      const all = Object.values(accessWords(cause)).join(" ");
      expect(/token|address the server printed/.test(all), cause).toBe(cause === "authentication");
      // None of them says that the server refused the change or the request itself.
      expect(all, cause).not.toMatch(/the server refused it/);
    }
    expect(accessWords(null)).toBe(accessWords("unknown"));
    // The composer.
    const composer = (accessCause: AccessCause | null) => composerStatus({ hasToken: true, link: "live", agentBusy: false, sending: false, text: "hello", accessRefused: true, accessCause }).reason;
    expect(composer("authentication")).toBe("This link's access token was not accepted, so nothing can be sent. Open the page again with the address the server printed.");
    expect(composer("authorization")).toBe("This page has no permission to send here, so nothing can be sent.");
    expect(composer("host-policy")).toBe("The host does not allow this page to submit from here, so nothing can be sent.");
    expect(composer("unknown")).toBe("This can't be submitted right now; nothing was sent.");
    expect(composer(null)).toBe(composer("unknown"));
  });

  it("the interface's own initialisation is told apart from the person's requests: unanswered, answered, refused, with the bridge's code; it is never counted as a change of the person", () => {
    const heard: string[] = [];
    const calls: string[] = [];
    let reply: (receipt: unknown) => void = () => undefined;
    const tracked = trackAdapters({ proposeState: (_effect: unknown, give: (receipt: unknown) => void) => void (reply = give) } as never, {
      started: (request) => void calls.push(`started ${request}`),
      answered: (request) => void calls.push(`answered ${request}`),
      unsure: (request) => void calls.push(`unsure ${request}`),
      init: (operationId, how, code, _cause, local) => void heard.push(`${operationId}:${how}${code ? `:${code}` : ""}${local ? ":local" : ""}`),
    });
    const passed: unknown[] = [];
    (tracked as unknown as { proposeState(effect: unknown, reply: (receipt: unknown) => void): void }).proposeState({ type: "initState", operationId: "i.1" }, (receipt) => passed.push(receipt));
    reply({ type: "uncertain", operationId: "i.1" });
    reply({ type: "uncertain", operationId: "i.1", code: "RETRY_BUDGET_EXHAUSTED" });
    reply({ type: "uncertain", operationId: "i.1", code: "FORBIDDEN" });
    reply({ type: "denied", operationId: "i.1", code: "STALE_EVENT", local: true });
    reply({ type: "denied", operationId: "i.1", code: "STALE_EVENT" });
    reply({ type: "snapshot", operationId: "i.1", revision: 1, state: {} });
    expect(heard).toEqual(["i.1:handed", "i.1:unsure", "i.1:unsure:RETRY_BUDGET_EXHAUSTED", "i.1:unsure:FORBIDDEN", "i.1:refused:STALE_EVENT:local", "i.1:refused:STALE_EVENT", "i.1:settled"]);
    // Every receipt went on to the surface unchanged, and none of it was booked as a request of the person.
    expect(passed).toHaveLength(6);
    expect(calls).toEqual([]);
    // The words: nothing is claimed as saved, and a reload is not named as the way.
    expect(INIT_UNCONFIRMED).toBe("Unconfirmed: the server has not confirmed this interface's starting state. What you change here is not sent or saved until it has. Check again to ask the server for it.");
    expect(INIT_REFUSED).toBe("The server refused the request for this interface's starting state, so nothing was saved by it. What you change here is no longer held back.");
    for (const words of [INIT_UNCONFIRMED, INIT_REFUSED]) {
      expect(words).not.toMatch(/reload/i);
      // "nothing was saved" and "not sent or saved" are the only uses of the word.
      expect(words.replace("nothing was saved", "").replace("not sent or saved", "")).not.toMatch(/saved/);
    }
    expect(checkWords("init", "stopped")).toBe(CHECK_STOPPED);
    expect(checkWords("init", "no-access", "authorization")).toBe(checkWords("write", "no-access", "authorization"));
    expect(checkWords("init", "cannot")).toBe(checkWords("write", "cannot"));
  });

  it("the result of 'Check again' is read from the bridge's code", () => {
    expect(checkResultOf("RETRY_BUDGET_EXHAUSTED")).toBe("stopped");
    expect(checkResultOf("FORBIDDEN")).toBe("no-access");
    expect(checkResultOf("STALE_RECEIPT")).toBe("cannot");
    for (const code of ["STATE_UNCERTAIN", "RESULT_UNCONFIRMED", undefined, "anything"]) expect(checkResultOf(code)).toBe("still");
    expect(checkWords("write", "stopped")).toBe(CHECK_STOPPED);
    expect(checkWords("action", "stopped")).toBe(CHECK_STOPPED);
    // "no-access" is said by the cause; the token only for "authentication".
    expect(checkWords("action", "no-access", "authentication")).toBe(CHECK_NO_ACCESS);
    expect(checkWords("action", "no-access", "authentication")).toContain("does not accept this page's access token");
    expect(checkWords("write", "no-access", "authorization")).toBe("Still unconfirmed. It cannot be checked right now: this page has no permission here. Nothing was sent again.");
    expect(checkWords("write", "no-access", "host-policy")).toBe("Still unconfirmed. It cannot be checked right now: the host does not allow this page to ask from here. Nothing was sent again.");
    for (const cause of ["unknown", null, undefined] as const) expect(checkWords("action", "no-access", cause)).toBe("Still unconfirmed. It cannot be checked right now. Nothing was sent again.");
    expect(checkWords("write", "cannot")).toContain("reload the page");
  });
});

describe("a change the session withdrew before it was sent, by the session's reason", () => {
  const withdrawn = (reason: string | undefined, gesture = 1): Outcome => ({ gesture, kind: "write", result: "withdrawn", reason });
  const said = (reason: string | undefined) => noticeText(reduceNotice(NO_NOTICE, withdrawn(reason)).notice!);
  const REPLACED = "This interface was replaced by a newer version while you were using it. What you just did was not saved; try again in the new version. Nothing was sent to the agent.";
  const CONFLICT = "That change was not saved: the saved state was updated first, and the interface now shows what is saved. Nothing was sent to the agent.";

  it("every reason the bridge or the session can give has its sentence: the page knows each of them", () => {
    const sentences: Record<string, string> = {
      "source-switched": REPLACED,
      "source-unbound": "This interface can't save right now; this change was not sent. Nothing was sent to the agent.",
      "concurrent-state": CONFLICT,
      conflict: CONFLICT,
      denied: "That change was not saved: the change before it was refused, so this one was never sent. What you entered was put back to what is saved. Nothing was sent to the agent.",
    };
    // The bridge's list is the wider one; whatever the session's list has is among these.
    expect(Object.keys(sentences).sort()).toEqual([...LOCAL_DROP_REASONS].sort());
    for (const reason of DROP_REASONS) expect(Object.keys(sentences), reason).toContain(reason);
    for (const reason of LOCAL_DROP_REASONS) {
      expect(said(reason)).toBe(sentences[reason]);
      expect(said(reason)).not.toMatch(CODE);
      expect(said(reason)).not.toBe(WITHDRAWN_NEUTRAL);
    }
  });

  it("no sentence of the block says WHO changed the saved state first: not for a withdrawal, not for a server conflict, not in the earlier line, not for an action", () => {
    const outcomes: Outcome[] = [
      withdrawn("concurrent-state"), withdrawn("conflict"),
      { gesture: 1, kind: "write", result: "conflict" },
      { gesture: 1, kind: "action", result: "conflict" },
    ];
    for (const outcome of outcomes) {
      const now = noticeText(reduceNotice(NO_NOTICE, outcome).notice!);
      const late = earlierText([{ gesture: 2, kind: "write", result: "saved" } as Outcome, outcome].reduce(reduceNotice, NO_NOTICE).earlier!);
      for (const text of [now, late]) expect(text).not.toMatch(/someone|somebody|another (person|viewer|user)|they |their /i);
    }
    expect(noticeText(reduceNotice(NO_NOTICE, { gesture: 1, kind: "write", result: "conflict" }).notice!)).toBe(CONFLICT);
    expect(earlierText([{ gesture: 2, kind: "write", result: "saved" } as Outcome, withdrawn("concurrent-state", 1)].reduce(reduceNotice, NO_NOTICE).earlier!)).toBe("An earlier change was not saved: the saved state was updated first, and the interface now shows what is saved.");
    expect(noticeText(reduceNotice(NO_NOTICE, { gesture: 1, kind: "action", result: "conflict" }).notice!)).toBe("Nothing was sent to the agent: what it was based on changed first. Look at the interface as it is now and try again. What is saved in this interface was not changed.");
    // The click whose change lost and whose action went through: still no actor.
    expect(noticeText([{ gesture: 1, kind: "write", result: "conflict" } as Outcome, { gesture: 1, kind: "action", result: "sent" } as Outcome].reduce(reduceNotice, NO_NOTICE).notice!)).toBe("That click was not saved: the saved state was updated first, and the interface now shows what is saved. The agent was still told about the click.");
  });

  it("a missing or unknown reason is said neutrally, and never as a replacement", () => {
    expect(WITHDRAWN_NEUTRAL).toBe("Your change here was withdrawn; it was not saved.");
    expect(UNSPECIFIED_DROP_REASON).toBe("unspecified");
    for (const reason of [undefined, "", UNSPECIFIED_DROP_REASON, "something-the-session-may-say-one-day", "replaced", "toString", "__proto__", "Source-Switched"]) {
      expect(isDropReason(reason)).toBe(false);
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
