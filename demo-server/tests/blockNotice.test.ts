// What a block says on itself when something the person did in it was refused
// (demo/src/chat/blockNotice.ts), fed by the page's real host adapter against a real
// server: a write that is refused, an action that does not reach the agent, and the line
// going away again with the next interaction that works, or when it is dismissed.
import type { FrameResult, ResultReceipt, StateReceipt } from "@genui/session";
import { afterEach, describe, expect, it } from "vitest";
import { NO_NOTICE, SAME_GESTURE_MS, dismissNotice, noticeText, reduceNotice } from "../../demo/src/chat/blockNotice";
import type { NoticeState } from "../../demo/src/chat/blockNotice";
import { createPaneHost } from "../../demo/src/hostAdapter";
import type { PaneInteraction } from "../../demo/src/hostAdapter";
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

async function setup() {
  const server = createDemoServer({ dataDir: tempDir(), provider: new ScriptedProvider() });
  servers.push(server);
  const { url } = await server.listen(0);
  const identity = ident("ui-1", "channel");
  const read = () => server.app.read("viewer:test", identity);
  /** A block as ChatBlock has it: the pane host, and the notice its interactions make. `clock.now`: this file's time. */
  const block = async (name: string, latency = 0) => {
    const connection = new ServerConnection(url, server.accessToken);
    let live = false;
    stops.push(connection.connect(identity.scopeId, name, () => undefined, (status) => void (live = status === "live")));
    await until(() => live, "the connection");
    const clock = { now: 10_000 };
    let state: NoticeState = NO_NOTICE;
    const interactions: PaneInteraction[] = [];
    const log: string[] = [];
    const host = createPaneHost({ connection, identity, viewerId: name, latency: () => latency, log: (entry) => void log.push(entry.what), onInteraction: (interaction) => {
      interactions.push(interaction);
      state = reduceNotice(state, interaction, clock.now);
    } });
    stops.push(() => host.dispose());
    const receipts: StateReceipt[] = [];
    const results: ResultReceipt[] = [];
    host.adapters.subscribeState!(identity.surfaceId, () => undefined);
    let listener: ((event: { isTrusted: boolean }) => void) | null = null;
    host.attach({ addEventListener: (_: string, handler: typeof listener) => void (listener = handler), removeEventListener: () => undefined } as unknown as HTMLElement);
    host.onResult(frame(1), "finish");
    let op = 0;
    return {
      clock, interactions, log, receipts, results,
      /** The line on the block, or null when there is none. */
      line: () => (state.notice ? noticeText(state.notice) : null),
      dismiss: () => void (state = dismissNotice(state)),
      gesture: () => listener!({ isTrusted: true }),
      write: (operations: [string, unknown][]) => host.adapters.proposeState!({ type: "proposeState", surfaceId: identity.surfaceId, surfaceGeneration: 1, sourceRevision: 1, operationId: `${name}.${++op}`, baseRevision: 0, operations: operations.map(([key, value]) => ({ op: "set" as const, key, value: value as never })) }, (r) => receipts.push(r)),
      action: (requestId: string) => host.adapters.emitAction!({ type: "emitAction", surfaceId: identity.surfaceId, surfaceGeneration: 1, sourceRevision: 1, action: "reply", requestId, expectedStateRevision: 0, payload: { text: "summarize" } }, (r) => results.push(r)),
    };
  };
  return { server, read, block };
}

describe("a refused interaction is said on the block (real server, the page's host adapter)", () => {
  it("Submit that writes two keys and calls the agent: the write is refused, the action is not sent, one line says both; the next write that is saved clears it", async () => {
    const { block, read } = await setup();
    const b = await block("you");
    expect(b.line()).toBeNull();

    // setSavedNote(note); setSubmitted(true); raft.reply(...) in one handler, as in the report.
    b.write([["savedNote", "my text"], ["submitted", true]]);
    b.action("req-1");
    expect(b.receipts).toMatchObject([{ type: "denied", code: "UNSUPPORTED_CAPABILITY" }]);
    expect(b.results).toMatchObject([{ status: expect.stringContaining("not sent") }]);
    expect(b.interactions).toMatchObject([{ kind: "write", result: "unsupported" }, { kind: "action", result: "not-sent" }]);
    const line = b.line()!;
    expect(line).toBe("That click was not saved: this interface tried something this page does not support. What you entered was put back to what is saved. Nothing was sent to the agent.");
    expect(line).not.toMatch(CODE);
    // The code is still where it was: in the log that "Details" shows.
    expect(b.log.join("\n")).toContain("UNSUPPORTED_CAPABILITY");
    expect(read()?.revision ?? 0).toBe(0);

    // Later the person does something this page can save: the line goes.
    b.clock.now += 4000;
    b.write([["savedNote", "my text"]]);
    await until(() => b.receipts.length === 2, "the write");
    expect(b.receipts[1]).toMatchObject({ type: "accepted", revision: 1 });
    expect(b.line()).toBeNull();
  });

  it("the same refused write with an action that DID reach the agent says that the agent was told; a write alone says nothing was sent", async () => {
    const { block, server } = await setup();
    const b = await block("you");
    b.gesture();
    b.write([["a", 1], ["b", 2]]);
    b.action("req-1");
    expect(b.line()).toBe("That change was not saved: this interface tried something this page does not support. What you entered was put back to what is saved. Nothing was sent to the agent.");
    await until(() => b.results.length === 1, "the action's receipt");
    expect(b.results[0]).toMatchObject({ status: "queued for the agent" });
    expect(b.line()).toBe("That click was not saved: this interface tried something this page does not support. What you entered was put back to what is saved. The agent was still told about the click.");
    await server.app.idle();
  });

  it("an action that is refused alone: nothing was sent and nothing saved was changed; after a saved write: the change was saved but the agent was not told; an action that is sent clears it", async () => {
    const { block, server, read } = await setup();
    const b = await block("you");
    // No gesture of this pane stands behind it.
    b.action("req-none");
    expect(b.interactions).toMatchObject([{ kind: "action", result: "not-sent", code: "USER_ACTIVATION_REQUIRED" }]);
    expect(b.line()).toBe("Nothing was sent to the agent: the page could not tie the request to your click. Try it once more. What is saved in this interface was not changed.");
    expect(b.line()).not.toMatch(CODE);

    // A real click: the action is accepted, the line goes.
    b.clock.now += 3000;
    b.gesture();
    b.action("req-1");
    await until(() => b.results.length === 2, "the receipt");
    expect(b.results[1]).toMatchObject({ status: "queued for the agent" });
    expect(b.line()).toBeNull();
    await server.app.idle();

    // A handler that saves one key and then calls the agent without a gesture behind it.
    b.clock.now += 3000;
    b.write([["note", "kept"]]);
    await until(() => b.receipts.length === 1, "the write");
    b.clock.now += 20;
    b.action("req-2");
    expect(b.line()).toBe("Your change was saved, but the agent was not told: the page could not tie the request to your click. Try it once more.");
    expect(read()).toMatchObject({ state: { note: "kept" } });
    b.dismiss();
    expect(b.line()).toBeNull();
  });

  it("a write that lost to someone else's is said (what the person just did is gone from the interface); it can be dismissed", async () => {
    const { block, read } = await setup();
    const a = await block("you");
    const late = await block("mate", 150);
    late.write([["note", "from the late one"]]);
    a.write([["note", "from the first"]]);
    await until(() => a.receipts.length === 1 && late.receipts.length === 1, "both answers");
    expect(a.receipts[0]).toMatchObject({ type: "accepted", revision: 1 });
    expect(a.line()).toBeNull();
    expect(late.receipts[0]).toMatchObject({ type: "conflict", state: { note: "from the first" } });
    expect(late.line()).toBe("That change was not saved: someone else changed this first, and the interface now shows what they saved. Nothing was sent to the agent.");
    expect(read()).toMatchObject({ revision: 1, state: { note: "from the first" } });
    late.dismiss();
    expect(late.line()).toBeNull();
  });
});

describe("the notice's rules", () => {
  const at = 1000;
  const refusedWrite: PaneInteraction = { kind: "write", result: "denied", code: "LIMIT_EXCEEDED" };
  const refusedAction: PaneInteraction = { kind: "action", result: "denied", code: "LIMIT_EXCEEDED" };

  it("successes with nothing to say change nothing that is drawn", () => {
    const saved = reduceNotice(NO_NOTICE, { kind: "write", result: "saved" }, at);
    expect(saved.notice).toBeNull();
    expect(reduceNotice(NO_NOTICE, { kind: "action", result: "sent" }, at)).toBe(NO_NOTICE);
    expect(dismissNotice(NO_NOTICE)).toBe(NO_NOTICE);
  });

  it("refusals of one gesture are one notice; a refusal later is a new one; a success later clears, a success of the same gesture does not", () => {
    let state = reduceNotice(NO_NOTICE, refusedWrite, at);
    expect(noticeText(state.notice!)).toBe("That change was not saved: the server is at a limit and takes no more changes for now. What you entered was put back to what is saved. Nothing was sent to the agent.");
    state = reduceNotice(state, { kind: "action", result: "not-sent", code: "WRITE_NOT_SAVED" }, at + 30);
    expect(state.notice).toMatchObject({ at, write: "limit", action: "write-not-saved" });
    expect(noticeText(state.notice!)).toContain("That click was not saved");
    // The same gesture's success does not take the line away...
    expect(reduceNotice(state, { kind: "write", result: "saved" }, at + 60).notice).toBe(state.notice);
    // ...the next interaction's does.
    expect(reduceNotice(state, { kind: "write", result: "saved" }, at + SAME_GESTURE_MS + 1).notice).toBeNull();
    expect(reduceNotice(state, { kind: "action", result: "sent" }, at + SAME_GESTURE_MS + 1).notice).toBeNull();
    // A refusal later replaces what was said with what happened now.
    const later = reduceNotice(state, refusedAction, at + 5000);
    expect(later.notice).toMatchObject({ at: at + 5000, write: null, action: "limit" });
    expect(noticeText(later.notice!)).toBe("Nothing was sent to the agent: the server is at a limit. Try again later. What is saved in this interface was not changed.");
  });

  it("every sentence says what became of the input and whether the agent was told, without a code", () => {
    const writes: PaneInteraction[] = [{ kind: "write", result: "unsupported", code: "UNSUPPORTED_CAPABILITY" }, { kind: "write", result: "conflict" }, refusedWrite, { kind: "write", result: "denied", code: "STATE_DENIED" }];
    const actions: PaneInteraction[] = [{ kind: "action", result: "not-sent", code: "STALE_ACTIVATION_TOKEN" }, { kind: "action", result: "not-sent", code: "WRITE_NOT_SAVED" }, { kind: "action", result: "conflict" }, refusedAction, { kind: "action", result: "denied", code: "INVALID_JSON_VALUE" }];
    for (const write of writes) {
      const text = noticeText(reduceNotice(NO_NOTICE, write, at).notice!);
      expect(text).toMatch(/was not saved: .+\. Nothing was sent to the agent\.$/);
      expect(text).not.toMatch(CODE);
      for (const action of actions) {
        const both = noticeText(reduceNotice(reduceNotice(NO_NOTICE, write, at), action, at + 1).notice!);
        expect(both).toMatch(/^That click was not saved: .+ Nothing was sent to the agent\.$/);
        expect(both).not.toMatch(CODE);
      }
    }
    for (const action of actions) {
      const text = noticeText(reduceNotice(NO_NOTICE, action, at).notice!);
      expect(text).toMatch(/^Nothing was sent to the agent: .+ What is saved in this interface was not changed\.$/);
      expect(text).not.toMatch(CODE);
    }
  });
});
