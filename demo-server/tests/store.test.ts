// The state side of the demo host: compare-and-set, create-if-absent, idempotent ids
// bound to their body, identities that must not collide, stale requests, and the durable
// file (restart, failed write, unreadable file).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_ACTOR, DurabilityError } from "../src/app";
import type { ServerEvent } from "../src/wire";
import { A, B, cleanDirs, ident, init, makeApp, set, tempDir } from "./helpers";

afterEach(cleanDirs);

describe("compare-and-set", () => {
  it("accepts a write on the current revision and answers a stale one with the snapshot", () => {
    const app = makeApp(tempDir());
    const id = ident();
    expect(app.read(A, id)).toEqual({ identity: id, revision: 0, state: {} });
    expect(app.propose(A, set(id, "a1", 0, "x", 1))).toMatchObject({ kind: "accepted", revision: 1, state: { x: 1 } });
    // B computed on revision 0 too: not applied, the confirmed state comes back.
    expect(app.propose(B, set(id, "b1", 0, "y", 2))).toMatchObject({ kind: "conflict", revision: 1, state: { x: 1 } });
    expect(app.propose(B, set(id, "b2", 1, "y", 2))).toMatchObject({ kind: "accepted", revision: 2, state: { x: 1, y: 2 } });
    expect(app.read(A, id)).toMatchObject({ revision: 2, state: { x: 1, y: 2 } });
  });

  it("creates only if absent: the second init gets the existing state and overwrites nothing", () => {
    const app = makeApp(tempDir());
    const id = ident();
    expect(app.propose(A, init(id, "a-init", { done: {}, note: "from A" }))).toMatchObject({ kind: "accepted", revision: 1 });
    expect(app.propose(B, init(id, "b-init", { done: {}, note: "from B" }))).toMatchObject({ kind: "conflict", revision: 1, state: { note: "from A" } });
    expect(app.read(A, id)!.state).toEqual({ done: {}, note: "from A" });
    // init is not a general set: on a later revision it is refused, not treated as a conflict to retry.
    expect(app.propose(B, { ...init(id, "b-init-2", { note: "x" }), expectedRevision: 1 })).toMatchObject({ kind: "denied" });
    expect(app.read(A, id)!.revision).toBe(1);
  });

  it("an id is idempotent and bound to its body", () => {
    const app = makeApp(tempDir());
    const id = ident();
    const first = app.propose(A, set(id, "op", 0, "x", 1));
    // The same request again (a retry): the stored outcome, no second revision.
    expect(app.propose(A, set(id, "op", 0, "x", 1))).toEqual(first);
    expect(app.read(A, id)!.revision).toBe(1);
    // The same id with another value, key or base revision: refused, never "accepted".
    expect(app.propose(A, set(id, "op", 0, "x", 2))).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    expect(app.propose(A, set(id, "op", 0, "y", 1))).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    expect(app.propose(A, set(id, "op", 1, "x", 1))).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    // Another actor's id of the same text is another request.
    expect(app.propose(B, set(id, "op", 1, "z", 9))).toMatchObject({ kind: "accepted", revision: 2 });
    expect(app.read(A, id)!.state).toEqual({ x: 1, z: 9 });
  });

  it("a stale second write is a conflict and the replay of the first id is the same receipt", () => {
    // What a client that wrongly released its in-flight write could send (two writes on revision 0).
    const app = makeApp(tempDir());
    const id = ident();
    const first = app.propose(A, set(id, "first", 0, "x", "first"));
    expect(app.propose(A, set(id, "second", 0, "x", "second"))).toMatchObject({ kind: "conflict", revision: 1, state: { x: "first" } });
    expect(app.propose(A, set(id, "first", 0, "x", "first"))).toEqual(first);
    expect(app.read(A, id)).toMatchObject({ revision: 1, state: { x: "first" } });
  });

  it("several operations in one request are ONE batch: all at the expected revision or none, one revision, one idempotency record", () => {
    const app = makeApp(tempDir());
    const id = ident();
    const events: ServerEvent[] = [];
    app.subscribe("msg-1", (event) => events.push(event));
    const batch = (operationId: string, expectedRevision: number, pairs: [string, unknown][]) => ({ identity: id, sourceRevision: 1, expectedRevision, operationId, operations: pairs.map(([key, value]) => ({ op: "set" as const, key, value: value as never })) });
    const first = app.propose(A, batch("b1", 0, [["x", 1], ["y", 2], ["x", 3]]));
    // One revision for the three operations, applied in order (the later x wins); one push.
    expect(first).toMatchObject({ kind: "accepted", revision: 1, state: { x: 3, y: 2 } });
    expect(events.filter((e) => e.type === "snapshot")).toHaveLength(1);
    // The retry of the batch is the stored receipt; the id with another batch is refused.
    expect(app.propose(A, batch("b1", 0, [["x", 1], ["y", 2], ["x", 3]]))).toEqual(first);
    expect(app.propose(A, batch("b1", 0, [["x", 1], ["y", 2]]))).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    expect(app.propose(A, batch("b1", 0, [["y", 2], ["x", 1], ["x", 3]]))).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    // A batch on an old revision: a conflict, none of its keys written.
    expect(app.propose(B, batch("b2", 0, [["a", 1], ["b", 2]]))).toMatchObject({ kind: "conflict", revision: 1, state: { x: 3, y: 2 } });
    // One operation of a batch is not acceptable (a reserved key; a state that would be too large): nothing of the batch is applied.
    expect(app.propose(B, batch("b3", 1, [["a", 1], ["__proto__", 2], ["c", 3]]))).toMatchObject({ kind: "denied" });
    expect(app.propose(B, batch("b4", 1, [["a", 1], ["big", "x".repeat(70_000)]]))).toMatchObject({ kind: "denied", code: "PAYLOAD_TOO_LARGE" });
    expect(app.read(A, id)).toEqual({ identity: id, revision: 1, state: { x: 3, y: 2 } });
    expect(events.filter((e) => e.type === "snapshot")).toHaveLength(1);
    // A refused batch left no idempotency record behind: its id can carry a valid batch.
    expect(app.propose(B, batch("b3", 1, [["a", 1], ["c", 3]]))).toMatchObject({ kind: "accepted", revision: 2, state: { x: 3, y: 2, a: 1, c: 3 } });
  });

  it("identities whose joined text would be equal do not share a record", () => {
    const app = makeApp(tempDir());
    const one = ident("c", "a::b");
    const two = ident("b::c", "a");
    app.propose(A, set(one, "o1", 0, "who", "one"));
    app.propose(A, set(two, "o2", 0, "who", "two"));
    app.propose(A, set(two, "o3", 1, "more", true));
    expect(app.read(A, one)).toMatchObject({ revision: 1, state: { who: "one" } });
    expect(app.read(A, two)).toMatchObject({ revision: 2, state: { who: "two", more: true } });
  });

  it("refuses another generation, reserved keys and an oversized state", () => {
    const app = makeApp(tempDir());
    const id = ident();
    app.propose(A, set(id, "o1", 0, "x", 1));
    expect(app.propose(A, set(ident("todos", "msg-1", 2), "o2", 0, "x", 2))).toMatchObject({ kind: "denied", code: "GENERATION_MISMATCH" });
    expect(app.read(A, ident("todos", "msg-1", 2))).toBeNull();
    expect(app.propose(A, set(id, "o3", 1, "__proto__", 1))).toMatchObject({ kind: "denied" });
    expect(app.propose(A, set(id, "o4", 1, "big", "x".repeat(70_000)))).toMatchObject({ kind: "denied", code: "PAYLOAD_TOO_LARGE" });
    expect(app.propose("stranger", set(id, "o5", 1, "x", 3))).toMatchObject({ kind: "denied", code: "FORBIDDEN" });
    expect(app.read(A, id)).toMatchObject({ revision: 1, state: { x: 1 } });
  });

  it("pushes each new revision once, with the write it came from", () => {
    const app = makeApp(tempDir());
    const id = ident();
    const events: ServerEvent[] = [];
    app.subscribe("msg-1", (event) => events.push(event));
    app.propose(A, set(id, "o1", 0, "x", 1));
    app.propose(A, set(id, "o1", 0, "x", 1)); // a retry: no second push
    app.propose(B, set(id, "o2", 0, "x", 2)); // a conflict: no push
    // `committed` depends on whether the platform syncs the data directory: committedRecord.test.ts covers it.
    const snapshots = events.filter((e) => e.type === "snapshot");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ type: "snapshot", identity: id, revision: 1, state: { x: 1 }, origin: { actorId: A, operationId: "o1" } });
    // A viewer that connects later gets the current snapshot first, and nothing for another scope.
    const late: ServerEvent[] = [];
    app.subscribe("msg-1", (event) => late.push(event));
    expect(late.map((e) => e.type)).toEqual(["hello", "snapshot"]);
    const other: ServerEvent[] = [];
    app.subscribe("msg-2", (event) => other.push(event));
    expect(other.map((e) => e.type)).toEqual(["hello"]);
  });
});

describe("the durable file", () => {
  it("a new process has the state, the revision and the idempotency records", () => {
    const dir = tempDir();
    const id = ident();
    const before = makeApp(dir);
    const first = before.propose(A, set(id, "o1", 0, "x", 1));
    before.propose(A, set(id, "o2", 1, "y", 2));
    before.kill();

    const after = makeApp(dir);
    expect(after.read(A, id)).toMatchObject({ revision: 2, state: { x: 1, y: 2 } });
    expect(after.propose(A, set(id, "o1", 0, "x", 1))).toEqual(first);
    expect(after.propose(A, set(id, "o1", 0, "x", 5))).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    expect(after.propose(B, set(id, "o3", 1, "z", 3))).toMatchObject({ kind: "conflict", revision: 2 });
    expect(after.propose(B, set(id, "o4", 2, "z", 3))).toMatchObject({ kind: "accepted", revision: 3 });
  });

  it("a failed write is not answered from memory: the change is undone and nothing is pushed", () => {
    const dir = tempDir();
    const id = ident();
    let fail = false;
    const app = makeApp(dir, { failWrite: () => fail });
    app.propose(A, set(id, "o1", 0, "x", 1));
    const events: ServerEvent[] = [];
    app.subscribe("msg-1", (event) => events.push(event));
    events.length = 0;
    fail = true;
    expect(() => app.propose(A, set(id, "o2", 1, "x", 2))).toThrow(DurabilityError);
    expect(app.read(A, id)).toMatchObject({ revision: 1, state: { x: 1 } });
    expect(events).toEqual([]);
    fail = false;
    // The same id again is a first attempt, not a stored success.
    expect(app.propose(A, set(id, "o2", 1, "x", 2))).toMatchObject({ kind: "accepted", revision: 2 });
    expect(JSON.parse(readFileSync(join(dir, "sprout-demo.json"), "utf8")).format).toBe(1);
  });

  it("does not start empty over a file it cannot read", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "sprout-demo.json"), '{"format":1,"engine":"{}"');
    expect(() => makeApp(dir)).toThrow(/cannot be loaded/);
  });

  it("the agent's tools write as another actor through the same compare-and-set", async () => {
    const app = makeApp(tempDir());
    const id = ident();
    app.propose(A, set(id, "o1", 0, "done", { "Draft the spec": true }));
    const events: ServerEvent[] = [];
    app.subscribe("msg-1", (event) => events.push(event));
    const receipt = app.action(A, { identity: id, sourceRevision: 1, action: "summarize", requestId: "r1", expectedStateRevision: 1, payload: null }, { sessionInstanceId: "s", runtimeEpoch: 1, frameRevision: 1 });
    expect(receipt.outcome).toMatchObject({ kind: "receipt", status: "queued", committedStateRevision: 1 });
    await app.idle();
    const pushes = events.filter((e) => e.type === "snapshot" && e.origin !== null);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ revision: 2, origin: { actorId: AGENT_ACTOR }, state: { summary: "1 done (Draft the spec)" } });
  });
});
