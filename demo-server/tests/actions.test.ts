// Actions: what the host checks before the engine (declared name, payload shape, quota),
// what the engine checks (size, idempotent id, confirmed revision), and delivery to the
// agent across a restart.
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider } from "../src/provider";
import { ScriptedProvider } from "../src/provider";
import type { ServerEvent } from "../src/wire";
import { A, B, GESTURE, act, cleanDirs, ident, makeApp, set, tempDir } from "./helpers";

afterEach(cleanDirs);

describe("validation and quota", () => {
  it("refuses an undeclared action, a payload of another shape and an oversized one", async () => {
    const app = makeApp(tempDir());
    const id = ident();
    expect(app.action(A, act(id, "r1", 0, "deleteEverything", null), GESTURE).outcome).toMatchObject({ kind: "denied", code: "UNKNOWN_ACTION" });
    expect(app.action(A, act(id, "r2", 0, "constructor", null), GESTURE).outcome).toMatchObject({ kind: "denied", code: "UNKNOWN_ACTION" });
    expect(app.action(A, act(id, "r3", 0, "reply", { text: 5 }), GESTURE).outcome).toMatchObject({ kind: "denied", code: "INVALID_JSON_VALUE" });
    expect(app.action(A, act(id, "r4", 0, "reply", { text: "hi", admin: true }), GESTURE).outcome).toMatchObject({ kind: "denied", code: "INVALID_JSON_VALUE" });
    expect(app.action(A, act(id, "r5", 0, "reply", { text: "x".repeat(4001) }), GESTURE).outcome).toMatchObject({ kind: "denied", code: "INVALID_JSON_VALUE" });
    expect(app.action(A, act(id, "r6", 0, "summarize", { extra: 1 }), GESTURE).outcome).toMatchObject({ kind: "denied" });
    expect(app.action("agent:demo", act(id, "r7", 0), GESTURE).outcome).toMatchObject({ kind: "denied", code: "FORBIDDEN" });
    await app.idle();
    // Nothing was recorded, nobody was woken.
    expect(app.conversation("msg-1")).toEqual([]);
  });

  it("an action must stand on the confirmed revision", async () => {
    const app = makeApp(tempDir());
    const id = ident();
    app.propose(A, set(id, "o1", 0, "x", 1));
    expect(app.action(A, act(id, "r1", 0), GESTURE).outcome).toMatchObject({ kind: "conflict", currentStateRevision: 1, state: { x: 1 } });
    expect(app.action(A, act(id, "r2", 7), GESTURE).outcome).toMatchObject({ kind: "conflict", currentStateRevision: 1 });
    await app.idle();
    expect(app.conversation("msg-1")).toEqual([]);
  });

  it("a request id is idempotent, bound to its body, and wakes the agent once", async () => {
    const app = makeApp(tempDir());
    const id = ident();
    app.propose(A, set(id, "o1", 0, "x", 1));
    const first = app.action(A, act(id, "r1", 1), GESTURE).outcome;
    expect(first).toMatchObject({ kind: "receipt", status: "queued", actionId: "act_1", committedStateRevision: 1 });
    await app.idle();
    const revision = app.read(A, id)!.revision;
    expect(revision).toBe(2); // the agent's summary
    // The retry carries what the client sent the first time (it stood on revision 1).
    expect(app.action(A, act(id, "r1", 1), GESTURE).outcome).toMatchObject({ kind: "receipt", status: "duplicate", actionId: "act_1" });
    expect(app.action(A, act(id, "r1", 1, "reply", { text: "something else" }), GESTURE).outcome).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    // An id that was a state operation's cannot become an action's.
    expect(app.action(A, act(id, "o1", revision), GESTURE).outcome).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    await app.idle();
    expect(app.conversation("msg-1")).toHaveLength(1);
    expect(app.read(A, id)!.revision).toBe(revision);
  });

  it("a surface has a quota of accepted actions; a retry does not count and another surface is not affected", async () => {
    let now = 1_000_000;
    const app = makeApp(tempDir(), { now: () => now, actionQuota: { max: 2, windowMs: 60_000 } });
    const id = ident();
    const other = ident("other");
    const send = (requestId: string, identity = id) => app.action(A, act(identity, requestId, app.read(A, identity)!.revision, "reply", { text: "hello" }), GESTURE);
    expect(send("r1").status).toBe(200);
    expect(send("r2").outcome).toMatchObject({ kind: "receipt", status: "queued" });
    const third = send("r3");
    expect(third.status).toBe(429);
    expect(third.outcome).toMatchObject({ kind: "denied", code: "LIMIT_EXCEEDED" });
    expect(send("r1").outcome).toMatchObject({ kind: "receipt", status: "duplicate" });
    expect(app.action(B, act(other, "r1", 0, "reply", { text: "hello" }), GESTURE).status).toBe(200);
    now += 60_001;
    expect(send("r3").outcome).toMatchObject({ kind: "receipt", status: "queued" });
    await app.idle();
    expect(app.conversation("msg-1").map((t) => t.status)).toEqual(["done", "done", "done", "done"]);
  });
});

describe("idempotency records are never evicted", () => {
  it("a retry of an old id after many other requests is still the same receipt, also after a restart", async () => {
    const dir = tempDir();
    const id = ident();
    const app = makeApp(dir);
    const firstWrite = app.propose(A, set(id, "w-0", 0, "n", 0));
    const firstAction = app.action(A, act(id, "r-0", 1, "reply", { text: "hello 0" }), GESTURE).outcome;
    expect(firstAction).toMatchObject({ kind: "receipt", status: "queued", actionId: "act_1" });
    for (let n = 1; n <= 150; n++) expect(app.propose(B, set(id, `w-${n}`, n, "n", n)).kind).toBe("accepted");
    await app.idle();
    expect(app.conversation("msg-1")).toHaveLength(1);
    // 150 requests later: the old ids are the old requests, not new ones.
    expect(app.propose(A, set(id, "w-0", 0, "n", 0))).toEqual(firstWrite);
    expect(app.action(A, act(id, "r-0", 1, "reply", { text: "hello 0" }), GESTURE).outcome).toMatchObject({ kind: "receipt", status: "duplicate", actionId: "act_1", committedStateRevision: 1 });
    app.kill();
    const again = makeApp(dir);
    again.recover();
    expect(again.propose(A, set(id, "w-0", 0, "n", 0))).toEqual(firstWrite);
    expect(again.action(A, act(id, "r-0", 1, "reply", { text: "hello 0" }), GESTURE).outcome).toMatchObject({ kind: "receipt", status: "duplicate", actionId: "act_1" });
    expect(again.action(A, act(id, "r-0", 1, "reply", { text: "another body" }), GESTURE).outcome).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    await again.idle();
    // The pure action (it did not move the state revision) was delivered once in all of this.
    expect(again.conversation("msg-1")).toHaveLength(1);
    expect(again.read(A, id)!.revision).toBe(151);
  });

  it("at the record quota a new request is refused with a clear error; recorded ids are still answered; nothing is evicted", async () => {
    const dir = tempDir();
    const id = ident();
    const hold = { holdDeliveries: true, maxRecords: 3 };
    const app = makeApp(dir, hold);
    const w1 = app.propose(A, set(id, "w-1", 0, "x", 1));
    const w2 = app.propose(A, set(id, "w-2", 1, "x", 2));
    const r1 = app.action(A, act(id, "r-1", 2, "reply", { text: "one" }), GESTURE);
    expect([w1.kind, w2.kind, r1.outcome.kind]).toEqual(["accepted", "accepted", "receipt"]);
    // Full: a new write, a new action, on this surface or another, are refused, and say why.
    const refused = app.propose(B, set(id, "w-3", 2, "x", 3));
    expect(refused).toMatchObject({ kind: "denied", code: "LIMIT_EXCEEDED", message: expect.stringMatching(/request record is full.*nothing was evicted/) });
    expect(app.propose(A, set(ident("other"), "w-9", 0, "x", 1))).toMatchObject({ kind: "denied", code: "LIMIT_EXCEEDED" });
    const action = app.action(A, act(id, "r-2", 2, "reply", { text: "two" }), GESTURE);
    expect([action.status, action.outcome]).toMatchObject([507, { kind: "denied", code: "LIMIT_EXCEEDED" }]);
    expect(app.read(A, id)).toMatchObject({ revision: 2, state: { x: 2 } });
    // The three recorded ids keep their answers, here and in the next process.
    expect(app.propose(A, set(id, "w-1", 0, "x", 1))).toEqual(w1);
    expect(app.action(A, act(id, "r-1", 2, "reply", { text: "one" }), GESTURE).outcome).toMatchObject({ kind: "receipt", status: "duplicate", actionId: "act_1" });
    app.kill();
    const next = makeApp(dir, hold);
    expect(next.propose(A, set(id, "w-2", 1, "x", 2))).toEqual(w2);
    expect(next.propose(B, set(id, "w-3", 2, "x", 3))).toMatchObject({ kind: "denied", code: "LIMIT_EXCEEDED" });
    // The undelivered action is still in the outbox: a larger quota and a recovery deliver it, once.
    next.kill();
    const roomy = makeApp(dir, { maxRecords: 10 });
    roomy.recover();
    await roomy.idle();
    expect(roomy.conversation("msg-1")).toMatchObject([{ turnId: "act_1", status: "done" }]);
  });
});

describe("delivery to the agent across a restart", () => {
  it("accepted, then the process dies before the agent is woken: the next process delivers it once", async () => {
    const dir = tempDir();
    const id = ident();
    const first = makeApp(dir, { holdDeliveries: true });
    first.propose(A, set(id, "o1", 0, "done", { "Draft the spec": true, "Write the renderer": true }));
    const receipt = first.action(A, act(id, "r1", 1), GESTURE).outcome;
    expect(receipt).toMatchObject({ kind: "receipt", status: "queued", actionId: "act_1" });
    await first.idle();
    expect(first.conversation("msg-1")).toEqual([]); // not woken
    first.kill();

    const second = makeApp(dir);
    const events: ServerEvent[] = [];
    second.subscribe("msg-1", (event) => events.push(event));
    second.recover();
    await second.idle();
    expect(second.read(A, id)).toMatchObject({ revision: 2, state: { summary: "2 done (Draft the spec, Write the renderer)" } });
    expect(events.filter((e) => e.type === "turn-start")).toHaveLength(1);
    expect(second.conversation("msg-1")).toMatchObject([{ turnId: "act_1", status: "done", cause: { kind: "action", action: "reply", actorId: A } }]);
    // The client's retry of the same request, and one more recovery: no second turn, no second write.
    expect(second.action(A, act(id, "r1", 1), GESTURE).outcome).toMatchObject({ kind: "receipt", status: "duplicate", actionId: "act_1" });
    second.recover();
    await second.idle();
    second.kill();
    const third = makeApp(dir);
    third.recover();
    await third.idle();
    expect(third.read(A, id)!.revision).toBe(2);
    expect(third.conversation("msg-1")).toHaveLength(1);
  });

  it("the process dies in the middle of a turn, after its write: the turn runs again and does not write twice", async () => {
    const dir = tempDir();
    const id = ident();
    const scripted = new ScriptedProvider();
    let killNow: () => void = () => undefined;
    // Does the scripted turn's read and patch, then the process "dies" before the turn ends.
    const dying: ModelProvider = {
      name: "scripted",
      model: null,
      async runTurn(request, io) {
        await scripted.runTurn(request, { ...io, text: () => undefined });
        killNow();
        throw new Error("the process is gone");
      },
    };
    const first = makeApp(dir, { provider: dying });
    killNow = () => first.kill();
    first.propose(A, set(id, "o1", 0, "done", { "Draft the spec": true }));
    first.action(A, act(id, "r1", 1), GESTURE);
    await first.idle();

    const second = makeApp(dir);
    // The write of the dead turn was saved together with its journal.
    expect(second.read(A, id)).toMatchObject({ revision: 2, state: { summary: "1 done (Draft the spec)" } });
    expect(second.conversation("msg-1")).toMatchObject([{ turnId: "act_1", status: "running" }]);
    second.recover();
    await second.idle();
    expect(second.read(A, id)!.revision).toBe(2); // not 3
    const turns = second.conversation("msg-1");
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ status: "done" });
    expect(turns[0]!.text).toContain("Summary saved to todos (state revision 2)");
    expect(turns[0]!.tools).toHaveLength(2);
  });

  it("a turn that fails is recorded as failed and is not retried forever", async () => {
    const dir = tempDir();
    const id = ident();
    const failing: ModelProvider = { name: "scripted", model: null, runTurn: async () => Promise.reject(new Error("secret detail that must not be shown")) };
    const app = makeApp(dir, { provider: failing });
    app.action(A, act(id, "r1", 0), GESTURE);
    await app.idle();
    expect(app.conversation("msg-1")).toMatchObject([{ status: "failed", error: "the agent turn failed" }]);
    app.recover();
    await app.idle();
    expect(app.conversation("msg-1")).toHaveLength(1);
  });

  it("the hourly cap on model turns fails the turn with a clear message", async () => {
    const app = makeApp(tempDir(), { maxTurnsPerHour: 1 });
    const id = ident();
    app.action(A, act(id, "r1", 0, "reply", { text: "one" }), GESTURE);
    app.action(A, act(id, "r2", 0, "reply", { text: "two" }), GESTURE);
    await app.idle();
    const turns = app.conversation("msg-1");
    expect(turns.map((t) => t.status)).toEqual(["done", "failed"]);
    expect(turns[1]!.error).toMatch(/at most 1 model turns per hour/);
  });
});
