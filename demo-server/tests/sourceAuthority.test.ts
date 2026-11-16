// The source fence: the state engine takes a NEW write, action or agent patch only when its
// `sourceRevision` is the one THIS HOST holds for the surface (src/app.ts, sourceRevisionOf),
// and none at all for a surface the host holds no source for. Reads, and a retry of a
// request that was accepted before, are never fenced.
//
// A chat message's interface: its message's `sourceRevision`. A surface of the one-message
// page: the block a turn wrote for it (`host.sources`). Nothing here gives the server an
// outside authority (helpers' SOURCES_AT_1), except where a test says so.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue, SurfaceIdentity } from "@sprout-ui/state-action";
import { afterEach, describe, expect, it } from "vitest";
import { DemoApp } from "../src/app";
import { COUNTER_SOURCE, TODO_SOURCE, TODO_SOURCE_REVISED } from "../src/cannedSources";
import type { ModelProvider, ToolResult, TurnIo, TurnRequest } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import type { ChatAgentMessage } from "../src/wire";
import { A, B, GESTURE, cleanDirs, ident, tempDir } from "./helpers";

const SCOPE = "channel-1";
const FILE = "sprout-demo.json";
const servers: DemoServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});
const block = (id: string, source: string) => `Here.\n\n\`\`\`genui id=${id}\n${source.endsWith("\n") ? source : `${source}\n`}\`\`\`\n`;
const none = new AbortController().signal;

/** A host with an agent that does what the test says, and NO outside source authority. */
function host(dir = tempDir()) {
  const agent: { run: (turn: TurnRequest, io: TurnIo) => void | Promise<void> } = { run: (_turn, io) => io.text("ok") };
  const turns: TurnRequest[] = [];
  const provider: ModelProvider = { name: "scripted", model: null, runTurn: async (turn, io) => (turns.push(turn), agent.run(turn, io)) };
  const app = new DemoApp({ dataDir: dir, provider });
  const say = (prompt: string, id: string, target?: string) => app.generate(A, { viewerId: "a", prompt }, () => undefined, none, { scopeId: SCOPE, clientMessageId: id, delivery: "stream", ...(target ? { target: { messageId: target } } : {}) });
  const owner = (surfaceId = "ui-1") => app.messages(SCOPE).find((m): m is ChatAgentMessage => m.kind === "agent" && m.surface?.surfaceId === surfaceId)!;
  const write = (identity: SurfaceIdentity, operationId: string, sourceRevision: number, expectedRevision: number, key: string, value: JsonValue, actor = A) =>
    app.propose(actor, { identity, sourceRevision, expectedRevision, operationId, operations: expectedRevision === 0 ? [{ op: "init", initialState: { [key]: value } }] : [{ op: "set", key, value }] });
  const action = (identity: SurfaceIdentity, requestId: string, sourceRevision: number, expectedStateRevision: number, more: Record<string, unknown> = {}) =>
    app.action(A, { identity, sourceRevision, action: "reply", requestId, expectedStateRevision, payload: { text: "summarize" }, ...more } as never, GESTURE).outcome;
  /** The first message with its interface ui-1 at source revision 1. */
  const first = async () => {
    agent.run = (_turn, io) => io.text(block("ui-1", TODO_SOURCE));
    await say("a to-do list", "m-0000001");
    agent.run = (_turn, io) => io.text("ok");
    return owner().surface!;
  };
  /** A message about ui-1 that sends a new version of it: source revision + 1. */
  const revise = async (id: string, source = TODO_SOURCE_REVISED) => {
    agent.run = (_turn, io) => io.text(block("ui-1", source));
    await say("change it", id, owner().id);
    agent.run = (_turn, io) => io.text("ok");
  };
  return { dir, app, agent, turns, say, owner, write, action, first, revise };
}
/** What the file holds of the engine: the surface's record and the outbox. */
const onDisk = (dir: string) => {
  const file = JSON.parse(readFileSync(join(dir, FILE), "utf8")) as { engine: string; host: { known: string[]; sources?: Record<string, { sourceRevision: number; source: string }> } };
  const engine = JSON.parse(file.engine) as { outbox: { actionId: string }[]; records: { tupleKey: string; revision: number; state: Record<string, unknown>; opResults: [string, unknown][]; actionReceipts: [string, unknown][] }[] };
  return { host: file.host, outbox: engine.outbox.map((entry) => entry.actionId), record: (surfaceId: string) => engine.records.find((r) => r.tupleKey === JSON.stringify([SCOPE, surfaceId])) ?? null };
};
/** Everything a refused request must leave as it was. */
const footprint = (h: ReturnType<typeof host>, identity: SurfaceIdentity) => {
  const disk = onDisk(h.dir);
  const record = disk.record(identity.surfaceId);
  return JSON.stringify({ file: readFileSync(join(h.dir, FILE), "utf8"), state: h.app.read(A, identity), writes: record?.opResults.length, actions: record?.actionReceipts.length, outbox: disk.outbox, known: disk.host.known, turns: h.turns.length });
};

describe("a chat message's interface: the authority is its message's sourceRevision", () => {
  it("no source yet (a message being written, an answer without an interface): readable, and no write is taken", async () => {
    const h = host();
    // While the answer is written its surface exists (the message has it) and has no source.
    const during: unknown[] = [];
    h.agent.run = async (turn, io) => {
      const identity = h.owner().surface!;
      expect(h.owner()).toMatchObject({ status: "running", sourceRevision: 0 });
      expect(h.app.sourceRevision(identity)).toBeNull();
      during.push(h.app.read(B, identity), h.write(identity, "op-early", 1, 0, "a", 1), h.write(identity, "op-early-0", 0, 0, "a", 1), h.action(identity, "req-early", 1, 0));
      // The agent's own patch of it too: there is nothing published to patch for yet.
      during.push(await io.tools.patchState(turn.surfaceId!, "note", "seeded", 0));
      io.text(block("ui-1", TODO_SOURCE));
    };
    await h.say("a to-do list", "m-0000001");
    expect(during[0]).toMatchObject({ revision: 0, state: {} });
    for (const refused of during.slice(1, 4)) expect(refused).toMatchObject({ kind: "denied", code: "UNSUPPORTED_CAPABILITY" });
    expect(during[4]).toMatchObject({ ok: false, error: expect.stringContaining("UNSUPPORTED_CAPABILITY") });
    const identity = h.owner().surface!;
    expect(onDisk(h.dir).record("ui-1")).toBeNull();
    expect(onDisk(h.dir).outbox).toEqual([]);
    // Published with the answer's end: revision 1. The ids that were refused are free: nothing was recorded for them.
    expect(h.app.sourceRevision(identity)).toBe(1);
    expect(h.write(identity, "op-early", 1, 0, "a", 1)).toMatchObject({ kind: "accepted", revision: 1 });

    // An answer in words has a surface identity and never a source.
    h.agent.run = (_turn, io) => io.text("Just words.");
    await h.say("just say something", "m-0000002");
    const words = h.app.messages(SCOPE).at(-1) as ChatAgentMessage;
    expect(words).toMatchObject({ status: "done", sourceRevision: 0 });
    expect(h.app.sourceRevision(words.surface!)).toBeNull();
    expect(h.write(words.surface!, "op-words", 1, 0, "a", 1)).toMatchObject({ kind: "denied", code: "UNSUPPORTED_CAPABILITY" });
    expect(h.app.read(A, words.surface!)).toMatchObject({ revision: 0 });
    // A surface nobody knows, and another generation of a known one.
    expect(h.write(ident("ui-9", SCOPE), "op-9", 1, 0, "a", 1)).toMatchObject({ kind: "denied", code: "UNSUPPORTED_CAPABILITY" });
    expect(h.app.sourceRevision({ ...identity, surfaceGeneration: 2 })).toBeNull();
  });

  it("after the switch to revision 2: a NEW id from revision 1 or 3 is refused with no side effect, revision 2 commits", async () => {
    const h = host();
    const identity = await h.first();
    expect(h.write(identity, "op-1", 1, 0, "note", "one")).toMatchObject({ kind: "accepted", revision: 1 });
    await h.revise("m-0000002");
    expect(h.owner()).toMatchObject({ sourceRevision: 2, source: TODO_SOURCE_REVISED });
    expect(h.app.sourceRevision(identity)).toBe(2);

    const before = footprint(h, identity);
    for (const stale of [1, 3, 0]) {
      expect([stale, h.write(identity, `op-new-${stale}`, stale, 1, "note", "stale")]).toMatchObject([stale, { kind: "denied", code: "STALE_EVENT" }]);
      expect([stale, h.action(identity, `req-new-${stale}`, stale, 1)]).toMatchObject([stale, { kind: "denied", code: "STALE_EVENT" }]);
    }
    await h.app.idle();
    // No record, no outbox entry, no turn, the state and its revision as they were, not one byte written.
    expect(footprint(h, identity)).toBe(before);
    expect(h.app.read(A, identity)).toMatchObject({ revision: 1, state: { note: "one" } });

    // The current revision commits; and an id that was refused was never used.
    expect(h.write(identity, "op-new-1", 2, 1, "note", "two")).toMatchObject({ kind: "accepted", revision: 2 });
    expect(h.action(identity, "req-new-1", 2, 2)).toMatchObject({ kind: "receipt", status: "queued", actionId: "act_1" });
    await h.app.idle();
    expect(h.app.read(A, identity)).toMatchObject({ revision: 2, state: { note: "two" } });
  });

  it("a request that SUCCEEDED under revision 1, sent again after the switch, is still its own receipt", async () => {
    const h = host();
    const identity = await h.first();
    const init = h.write(identity, "op-1", 1, 0, "note", "one");
    const set = h.write(identity, "op-2", 1, 1, "note", "two");
    expect([init.kind, set.kind]).toEqual(["accepted", "accepted"]);
    const queued = h.action(identity, "req-1", 1, 2);
    expect(queued).toMatchObject({ kind: "receipt", status: "queued", actionId: "act_1" });
    await h.app.idle();
    expect(h.turns.filter((turn) => turn.kind === "action")).toHaveLength(1);

    await h.revise("m-0000002");
    // The publication: the saved state and its revision are what they were, and so is every record.
    expect(h.app.read(A, identity)).toMatchObject({ revision: 2, state: { note: "two" } });
    const before = footprint(h, identity);

    // The old ids, with their old bodies (source revision 1): their old answers, nothing new.
    expect(h.write(identity, "op-1", 1, 0, "note", "one")).toEqual(init);
    expect(h.write(identity, "op-2", 1, 1, "note", "two")).toEqual(set);
    expect(h.action(identity, "req-1", 1, 2)).toMatchObject({ kind: "receipt", status: "duplicate", actionId: "act_1", committedStateRevision: 2 });
    await h.app.idle();
    // Not rewritten, not queued a second time, not delivered again.
    expect(footprint(h, identity)).toBe(before);
    expect(h.turns.filter((turn) => turn.kind === "action")).toHaveLength(1);
    // The same ids "moved" to the new revision are other requests under a used id: refused as that.
    expect(h.write(identity, "op-2", 2, 1, "note", "two")).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    expect(h.action(identity, "req-1", 2, 2)).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    expect(footprint(h, identity)).toBe(before);
  });

  it("save-and-submit from a stale revision: refused whole, the state and the outbox unchanged", async () => {
    const h = host();
    const identity = await h.first();
    expect(h.write(identity, "op-1", 1, 0, "note", "one")).toMatchObject({ kind: "accepted" });
    await h.revise("m-0000002");
    const before = footprint(h, identity);
    const save = { saveOperations: { operationId: "save-1", operations: [{ op: "set", key: "note", value: "saved" }] } };
    expect(h.action(identity, "req-save", 1, 1, save)).toMatchObject({ kind: "denied", code: "STALE_EVENT" });
    await h.app.idle();
    expect(footprint(h, identity)).toBe(before);
    // From the current revision: the save and the action, together.
    expect(h.action(identity, "req-save", 2, 1, save)).toMatchObject({ kind: "receipt", status: "queued", committedStateRevision: 2 });
    await h.app.idle();
    expect(h.app.read(A, identity)!.state).toMatchObject({ note: "saved" });
    // And from a surface without a source: nothing either.
    await h.say("just say something", "m-0000003");
    const words = (h.app.messages(SCOPE).at(-1) as ChatAgentMessage).surface!;
    expect(h.action(words, "req-save-2", 1, 0, { saveOperations: { operationId: "save-2", operations: [{ op: "init", initialState: { a: 1 } }] } })).toMatchObject({ kind: "denied", code: "UNSUPPORTED_CAPABILITY" });
    expect(h.app.read(A, words)).toMatchObject({ revision: 0, state: {} });
  });

  it("a publication and a write, in both orders: each is judged against the revision that is in the file when it commits", async () => {
    const h = host();
    const identity = await h.first();
    expect(h.write(identity, "op-1", 1, 0, "note", "one")).toMatchObject({ kind: "accepted" });

    // The answer that will publish revision 2 is being written. Until its end the revision is 1.
    const order: string[] = [];
    h.agent.run = (_turn, io) => {
      // WRITE, THEN PUBLICATION: a write of revision 1 commits; one that claims revision 2 is early.
      order.push(`during: authority ${h.app.sourceRevision(identity)}`);
      order.push(`write@1 ${h.write(identity, "op-before", 1, 1, "note", "before").kind}`);
      order.push(`write@2 ${(h.write(identity, "op-early", 2, 2, "note", "early") as { code?: string }).code}`);
      io.text(block("ui-1", TODO_SOURCE_REVISED));
    };
    await h.say("change it", "m-0000002", h.owner().id);
    // PUBLICATION, THEN WRITE: the same kind of write from revision 1 is late now.
    order.push(`after: authority ${h.app.sourceRevision(identity)}`);
    order.push(`write@1 ${(h.write(identity, "op-after", 1, 2, "note", "after") as { code?: string }).code}`);
    order.push(`write@2 ${h.write(identity, "op-after-2", 2, 2, "note", "after").kind}`);
    expect(order).toEqual(["during: authority 1", "write@1 accepted", "write@2 STALE_EVENT", "after: authority 2", "write@1 STALE_EVENT", "write@2 accepted"]);
    // The write that came first is kept under the new version: state 3 revisions, nothing lost.
    expect(h.app.read(A, identity)).toMatchObject({ revision: 3, state: { note: "after" } });
    // The file agrees with memory about both at every commit: what a restart reads.
    const again = new DemoApp({ dataDir: h.dir, provider: { name: "scripted", model: null, runTurn: async () => undefined } });
    expect(again.sourceRevision(identity)).toBe(2);
    expect(again.read(A, identity)).toMatchObject({ revision: 3 });
  });

  it("a publication that could not be saved is taken back with everything else: the revision stays, and so does what it takes", async () => {
    const dir = tempDir();
    let fail = false;
    const agent = { text: block("ui-1", TODO_SOURCE) };
    const app = new DemoApp({ dataDir: dir, provider: { name: "scripted", model: null, runTurn: async (_turn, io) => io.text(agent.text) }, failWrite: () => fail });
    const say = (id: string, target?: string) => app.generate(A, { viewerId: "a", prompt: "x" }, () => undefined, none, { scopeId: SCOPE, clientMessageId: id, delivery: "stream", ...(target ? { target: { messageId: target } } : {}) });
    await say("m-0000001");
    const owner = () => app.messages(SCOPE).find((m): m is ChatAgentMessage => m.kind === "agent" && m.source !== undefined)!;
    const identity = owner().surface!;
    agent.text = block("ui-1", TODO_SOURCE_REVISED);
    // The turn's first commit works, its last (the publication) does not.
    const provider = app.provider as { runTurn: ModelProvider["runTurn"] };
    const run = provider.runTurn;
    provider.runTurn = async (turn, io) => {
      await run(turn, io);
      fail = true;
    };
    await say("m-0000002", owner().id);
    fail = false;
    expect(owner()).toMatchObject({ sourceRevision: 1, source: TODO_SOURCE });
    expect(app.sourceRevision(identity)).toBe(1);
    expect(app.propose(A, { identity, sourceRevision: 2, expectedRevision: 0, operationId: "op-2", operations: [{ op: "init", initialState: { a: 1 } }] })).toMatchObject({ kind: "denied", code: "STALE_EVENT" });
    expect(app.propose(A, { identity, sourceRevision: 1, expectedRevision: 0, operationId: "op-1", operations: [{ op: "init", initialState: { a: 1 } }] })).toMatchObject({ kind: "accepted" });
  });

  it("a restart reads the authority from the file: the message's revision, not anything a request says", async () => {
    const h = host();
    const identity = await h.first();
    expect(h.write(identity, "op-1", 1, 0, "note", "one")).toMatchObject({ kind: "accepted" });
    await h.revise("m-0000002");
    await h.revise("m-0000003", `${TODO_SOURCE_REVISED}\n// three`);
    const next = host(h.dir);
    expect(next.owner()).toMatchObject({ sourceRevision: 3 });
    expect(next.app.sourceRevision(identity)).toBe(3);
    for (const stale of [1, 2, 4]) expect(next.write(identity, `op-r-${stale}`, stale, 1, "note", "x")).toMatchObject({ kind: "denied", code: "STALE_EVENT" });
    expect(next.write(identity, "op-1", 1, 0, "note", "one")).toMatchObject({ kind: "accepted", revision: 1, state: { note: "one" } });
    expect(next.write(identity, "op-r-3", 3, 1, "note", "three")).toMatchObject({ kind: "accepted", revision: 2 });
  });
});

describe("the agent's own patch is for the revision the surface is at when the patch is made", () => {
  it("an action accepted under revision 1 whose turn runs after revision 2 was published patches as revision 2", async () => {
    const h = host();
    const identity = await h.first();
    expect(h.write(identity, "op-1", 1, 0, "done", {})).toMatchObject({ kind: "accepted" });
    // The action is accepted while the answer that publishes revision 2 is being written: its turn runs after it.
    const results: ToolResult[] = [];
    h.agent.run = (turn, io) => {
      if (turn.kind === "generate") {
        expect(h.action(identity, "req-1", 1, 1)).toMatchObject({ kind: "receipt", status: "queued" });
        io.text(block("ui-1", TODO_SOURCE_REVISED));
        return;
      }
      return (async () => {
        expect(h.app.sourceRevision(identity)).toBe(2);
        const read = await io.tools.readState("ui-1");
        results.push(read, await io.tools.patchState("ui-1", "summary", "nothing done", read.revision as number));
        io.text("Saved.");
      })();
    };
    await h.say("change it", "m-0000002", h.owner().id);
    await h.app.idle();
    expect(results).toMatchObject([{ ok: true, revision: 1 }, { ok: true, kind: "accepted", revision: 2 }]);
    expect(h.app.read(A, identity)).toMatchObject({ revision: 2, state: { summary: "nothing done" } });
    expect(h.app.messages(SCOPE).at(-1)).toMatchObject({ kind: "agent", status: "done", text: "Saved." });
  });

  it("an action turn that itself publishes a new version: its patches are of the old revision, a viewer's next write of the new one", async () => {
    const h = host();
    const identity = await h.first();
    expect(h.write(identity, "op-1", 1, 0, "done", {})).toMatchObject({ kind: "accepted" });
    const results: ToolResult[] = [];
    h.agent.run = async (turn, io) => {
      if (turn.kind !== "action") return;
      results.push(await io.tools.patchState("ui-1", "summary", "from the turn", 1));
      // The new version goes out with the turn's END: until then the surface is at revision 1.
      io.text(block("ui-1", TODO_SOURCE_REVISED));
      expect(h.app.sourceRevision(identity)).toBe(1);
      expect(h.write(identity, "op-meanwhile", 1, 2, "note", "meanwhile")).toMatchObject({ kind: "accepted", revision: 3 });
    };
    expect(h.action(identity, "req-1", 1, 1, { payload: { text: "restyle" } })).toMatchObject({ kind: "receipt", status: "queued" });
    await h.app.idle();
    expect(results).toMatchObject([{ ok: true, kind: "accepted", revision: 2 }]);
    expect(h.owner()).toMatchObject({ sourceRevision: 2, source: TODO_SOURCE_REVISED });
    // The state the turn and the reader wrote is kept under the new version, at its revision.
    expect(h.app.read(A, identity)).toMatchObject({ revision: 3, state: { summary: "from the turn", note: "meanwhile" } });
    expect(h.write(identity, "op-old", 1, 3, "note", "old")).toMatchObject({ kind: "denied", code: "STALE_EVENT" });
    expect(h.write(identity, "op-new", 2, 3, "note", "new")).toMatchObject({ kind: "accepted", revision: 4 });
    // The turn delivered again (as after a crash before its end was saved) would get its patch from the journal:
    // the record of the patch is the one of revision 1, and is still there.
    expect(JSON.stringify(onDisk(h.dir).record("ui-1")!.opResults.map(([key]) => key))).toContain("agent:demo:act_1:patch:1");
  });
});

describe("the one-message page: the authority is the block a turn wrote for the surface (host.sources)", () => {
  const identity = ident("editor-block", "demo-message-1");
  const page = (dir = tempDir()) => {
    const agent = { chunks: [block("editor-block", TODO_SOURCE)] };
    const during: (() => void)[] = [];
    const provider: ModelProvider = {
      name: "scripted",
      model: null,
      runTurn: async (_turn, io) => {
        for (const chunk of agent.chunks) {
          io.text(chunk);
          during.shift()?.();
        }
      },
    };
    const app = new DemoApp({ dataDir: dir, provider });
    const generate = () => app.generate(A, { viewerId: "a", prompt: "x", surface: { identity } }, () => undefined, none);
    const init = (operationId: string, sourceRevision: number) => app.propose(A, { identity, sourceRevision, expectedRevision: app.read(A, identity)?.revision ?? 0, operationId, operations: (app.read(A, identity)?.revision ?? 0) === 0 ? [{ op: "init", initialState: { n: 1 } }] : [{ op: "set", key: "n", value: operationId }] });
    return { dir, app, agent, during, generate, init };
  };

  it("no turn wrote it: readable, no write; a first block is revision 1, while it grows too; a replacement is the next", async () => {
    const p = page();
    expect(p.app.sourceRevision(identity)).toBeNull();
    expect(p.init("op-0", 1)).toMatchObject({ kind: "denied", code: "UNSUPPORTED_CAPABILITY" });
    expect(p.app.read(A, identity)).toMatchObject({ revision: 0, state: {} });

    // The block arrives in pieces (the last one cuts a line and the closing fence): a plain append keeps the revision.
    const whole = block("editor-block", TODO_SOURCE);
    const cut = whole.indexOf("export default");
    p.agent.chunks = [whole.slice(0, cut), whole.slice(cut, cut + 30), whole.slice(cut + 30, whole.length - 3), whole.slice(whole.length - 3)];
    const seen: unknown[] = [];
    p.during.push(
      () => seen.push(p.app.sourceRevision(identity), p.init("op-1", 1).kind),
      () => seen.push(p.app.sourceRevision(identity), p.init("op-2", 1).kind),
      () => seen.push(p.app.sourceRevision(identity)),
    );
    await p.generate();
    expect(seen).toEqual([1, "accepted", 1, "accepted", 1]);
    expect(p.app.sourceRevision(identity)).toBe(1);
    expect(onDisk(p.dir).host.sources).toEqual({ [JSON.stringify(["demo-message-1", "editor-block"])]: { surfaceGeneration: 1, sourceRevision: 1, source: TODO_SOURCE.endsWith("\n") ? TODO_SOURCE : `${TODO_SOURCE}\n` } });

    // The same source again: the same revision. Another source: the next one; the saved state and its records stay.
    p.agent.chunks = [whole];
    await p.generate();
    expect(p.app.sourceRevision(identity)).toBe(1);
    p.agent.chunks = [block("editor-block", COUNTER_SOURCE)];
    await p.generate();
    expect(p.app.sourceRevision(identity)).toBe(2);
    expect(p.app.read(A, identity)).toMatchObject({ revision: 2 });
    expect(p.init("op-3", 1)).toMatchObject({ kind: "denied", code: "STALE_EVENT" });
    // The write of revision 1 that was accepted while the block grew, sent again as it was: its receipt.
    expect(p.app.propose(A, { identity, sourceRevision: 1, expectedRevision: 1, operationId: "op-2", operations: [{ op: "set", key: "n", value: "op-2" }] })).toMatchObject({ kind: "accepted", revision: 2 });
    expect(p.app.read(A, identity)).toMatchObject({ revision: 2 });
    expect(p.init("op-3", 2)).toMatchObject({ kind: "accepted", revision: 3 });

    // A restart: from the file.
    const again = page(p.dir);
    expect(again.app.sourceRevision(identity)).toBe(2);
    expect(again.init("op-4", 1)).toMatchObject({ kind: "denied", code: "STALE_EVENT" });
    expect(again.init("op-4", 2)).toMatchObject({ kind: "accepted", revision: 4 });
  });

  it("the outside authority is asked only for a surface this host has no record of, and never overrides one", async () => {
    const dir = tempDir();
    const asked: string[] = [];
    const app = new DemoApp({ dataDir: dir, provider: { name: "scripted", model: null, runTurn: async (_turn, io) => io.text(block("ui-1", TODO_SOURCE)) }, externalSourceAuthority: (surface) => (asked.push(surface.surfaceId), 7) });
    await app.generate(A, { viewerId: "a", prompt: "x" }, () => undefined, none, { scopeId: SCOPE, clientMessageId: "m-0000001", delivery: "stream" });
    const mine = (app.messages(SCOPE).at(-1) as ChatAgentMessage).surface!;
    expect(app.sourceRevision(mine)).toBe(1);
    expect(asked).toEqual([]);
    expect(app.sourceRevision(ident("elsewhere", SCOPE))).toBe(7);
    expect(asked).toEqual(["elsewhere"]);
  });
});

describe("over HTTP a refusal of the fence is an outcome like every other denial: 200, `denied`, its code", () => {
  it("STALE_EVENT and UNSUPPORTED_CAPABILITY for a write and for an action; the read works", async () => {
    const h = host();
    const identity = await h.first();
    const server = createDemoServer({ dataDir: tempDir(), provider: { name: "scripted", model: null, runTurn: async (_turn, io) => io.text(block("ui-1", TODO_SOURCE)) } });
    servers.push(server);
    const { url } = await server.listen(0);
    const headers = { "content-type": "application/json", "x-sprout-token": server.accessToken };
    const post = async (path: string, body: unknown) => {
      const response = await fetch(url + path, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: response.status, body: (await response.json()) as any };
    };
    const sent = await post("/api/chat/send", { viewerId: "a", scopeId: SCOPE, clientMessageId: "m-0000001", text: "a to-do list" });
    expect(sent.status).toBe(200);
    await server.app.idle();
    const write = (surface: SurfaceIdentity, operationId: string, sourceRevision: number) => post("/api/state/propose", { viewerId: "a", input: { identity: surface, sourceRevision, expectedRevision: 0, operationId, operations: [{ op: "init", initialState: { a: 1 } }] } });
    const act = (surface: SurfaceIdentity, requestId: string, sourceRevision: number) => post("/api/action", { viewerId: "a", input: { identity: surface, sourceRevision, action: "reply", requestId, expectedStateRevision: 0, payload: { text: "summarize" } }, gesture: GESTURE });
    const answers = [await write(identity, "op-stale", 2), await act(identity, "req-stale", 2), await write(ident("ui-9", SCOPE), "op-none", 1), await act(ident("ui-9", SCOPE), "req-none", 1)];
    expect(answers.map((answer) => [answer.status, answer.body.outcome.kind, answer.body.outcome.code])).toEqual([[200, "denied", "STALE_EVENT"], [200, "denied", "STALE_EVENT"], [200, "denied", "UNSUPPORTED_CAPABILITY"], [200, "denied", "UNSUPPORTED_CAPABILITY"]]);
    for (const surfaceId of ["ui-1", "ui-9"]) {
      const read = await fetch(`${url}/api/state?viewerId=a&scopeId=${SCOPE}&surfaceId=${surfaceId}&surfaceGeneration=1&stateSchemaVersion=1`, { headers });
      expect([surfaceId, read.status, ((await read.json()) as any).snapshot.revision]).toEqual([surfaceId, 200, 0]);
    }
    expect((await write(identity, "op-ok", 1)).body.outcome).toMatchObject({ kind: "accepted", revision: 1 });
  });
});
