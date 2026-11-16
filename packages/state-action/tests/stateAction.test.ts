import { describe, expect, it } from "vitest";
import {
  AuthoritativeStateEngine,
  ClientStateSession,
  mintUserActivationToken,
  type HostAuthorizer,
  type SurfaceIdentity,
} from "../src/index";

const IDENTITY: SurfaceIdentity = {
  scopeId: "msg-42",
  surfaceId: "todos",
  surfaceGeneration: 1,
  stateSchemaVersion: 1,
};

function makeOpenAuthorizer(revokedActors = new Set<string>()): HostAuthorizer {
  return {
    canRead: (actor) => !revokedActors.has(actor),
    canWrite: (actor) => !revokedActors.has(actor),
    canEmitAction: (actor) => !revokedActors.has(actor),
  };
}

describe("@sprout-ui/state-action (v4 §4, §6, §7)", () => {
  it("blocks external state writes and actions during streaming preview, and enables create-if-absent after finishSource", () => {
    const engine = new AuthoritativeStateEngine(makeOpenAuthorizer());
    const alice = new ClientStateSession({ identity: IDENTITY });
    const bob = new ClientStateSession({ identity: IDENTITY });

    // Streaming preview: writes and actions are rejected without queueing delayed side effects
    const blockedWrite = alice.proposeSet("done", true, "op-preview");
    expect(blockedWrite.ok).toBe(false);
    if (!blockedWrite.ok) expect(blockedWrite.diagnostic.code).toBe("PREVIEW_NOT_FINISHED");

    const token = alice.mintActivationToken({ nowMs: 100 });
    const blockedAct = alice.prepareAction({
      action: "submit",
      payload: {},
      requestId: "req-preview",
      activationToken: token,
      nowMs: 120,
    });
    expect(blockedAct.ok).toBe(false);
    if (!blockedAct.ok) expect(blockedAct.diagnostic.code).toBe("PREVIEW_NOT_FINISHED");

    // Finish source: first browser wins expectedRevision: 0 create-if-absent; second adopts confirmed value
    alice.markSourceFinished(1);
    bob.markSourceFinished(1);

    const initA = alice.buildCreateIfAbsentProposal({ items: [false, false] }, "init-a")!;
    const initB = bob.buildCreateIfAbsentProposal({ items: [true, true] }, "init-b")!;
    const outA = engine.proposeState("user:alice", initA);
    const outB = engine.proposeState("user:bob", initB);

    expect(outA.kind).toBe("accepted");
    expect(outB.kind).toBe("conflict");

    expect(alice.applyServerOutcome(outA)).toEqual({ items: [false, false] });
    expect(bob.applyServerOutcome(outB)).toEqual({ items: [false, false] });
    expect(bob.currentStateRevision).toBe(1);
  });

  it("pipelines rapid optimistic edits without flicker and revokes dependent pending edits on server conflict", () => {
    const engine = new AuthoritativeStateEngine(makeOpenAuthorizer());
    const alice = new ClientStateSession({ identity: IDENTITY });
    const bob = new ClientStateSession({ identity: IDENTITY });
    alice.markSourceFinished(1);
    bob.markSourceFinished(1);

    const init = alice.buildCreateIfAbsentProposal({ a: false, b: false, c: false }, "init")!;
    const initOut = engine.proposeState("user:alice", init);
    alice.applyServerOutcome(initOut);
    bob.applyAuthoritativePush(1, { a: false, b: false, c: false });

    // Alice rapidly clicks a=true, then b=true before network settles
    const p1 = alice.proposeSet("a", true, "alice-1");
    const p2 = alice.proposeSet("b", true, "alice-2");
    expect(p1.ok && p2.ok).toBe(true);
    expect(alice.effectiveState()).toEqual({ a: true, b: true, c: false });
    expect(alice.pendingCount).toBe(2);

    // Meanwhile Bob already committed c=true at expectedRevision=1 -> revision becomes 2
    const bobProp = bob.proposeSet("c", true, "bob-1");
    if (!bobProp.ok) throw new Error("unexpected");
    const bobOut = engine.proposeState("user:bob", bobProp.proposal);
    expect(bobOut.kind).toBe("accepted");

    // Alice's p1 (expectedRevision=1) hits conflict at server rev 2:
    // Alice drops both p1 and dependent p2, adopts {a:false, b:false, c:true}, and records STATE_CONFLICT.
    if (!p1.ok) throw new Error("unexpected");
    const aliceConflict = engine.proposeState("user:alice", p1.proposal);
    expect(aliceConflict.kind).toBe("conflict");
    expect(alice.applyServerOutcome(aliceConflict)).toEqual({ a: false, b: false, c: true });
    expect(alice.pendingCount).toBe(0);
    expect(alice.drainDiagnostics().some((d) => d.code === "STATE_CONFLICT")).toBe(true);
  });

  it("distinguishes page reload (runtimeEpoch) from explicit surface deletion/reuse (surfaceGeneration)", () => {
    const engine = new AuthoritativeStateEngine(makeOpenAuthorizer());
    const tab1 = new ClientStateSession({ identity: IDENTITY });
    tab1.markSourceFinished(1);
    tab1.advanceFrame({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1 });
    const initOut = engine.proposeState("user:alice", tab1.buildCreateIfAbsentProposal({ count: 5 }, "init")!);
    tab1.applyServerOutcome(initOut);

    // Page reload creates a new runtimeEpoch (e.g. 2 -> 1 in fresh session) with the SAME surfaceGeneration=1: state persists!
    const reloaded = new ClientStateSession({ identity: IDENTITY });
    reloaded.markSourceFinished(1);
    reloaded.advanceFrame({ sourceRevision: 1, runtimeEpoch: 9, frameRevision: 1 });
    reloaded.applyAuthoritativePush(1, { count: 5 });
    const inc = reloaded.proposeSet("count", 6, "op-reload");
    if (!inc.ok) throw new Error("unexpected");
    const incOut = engine.proposeState("user:alice", inc.proposal);
    expect(incOut.kind).toBe("accepted");

    // Explicit removal + reuse of surfaceId bumps surfaceGeneration -> old generation writes are denied!
    const { nextGeneration } = engine.retireSurface("msg-42", "todos");
    expect(nextGeneration).toBe(2);
    const staleWrite = engine.proposeState("user:alice", {
      ...inc.proposal,
      operationId: "stale-gen-op",
    });
    expect(staleWrite.kind).toBe("denied");
    if (staleWrite.kind === "denied") expect(staleWrite.code).toBe("GENERATION_MISMATCH");
  });

  it("gates actions on authentic host user gesture, commits atomic save-and-submit, deduplicates requestId, and supports agent read/patch", () => {
    const revoked = new Set<string>();
    const engine = new AuthoritativeStateEngine(makeOpenAuthorizer(revoked));
    const session = new ClientStateSession({ identity: IDENTITY });
    session.markSourceFinished(1);
    session.advanceFrame({ sourceRevision: 1, runtimeEpoch: 3, frameRevision: 7 });

    const initOut = engine.proposeState("user:alice", session.buildCreateIfAbsentProposal({ choice: "A", extra: "x".repeat(400) }, "init")!);
    session.applyServerOutcome(initOut);

    // Forged plain object pretending to be a gesture token is rejected!
    const forged = session.prepareAction({
      action: "book",
      payload: { seats: 2 },
      requestId: "req-forged",
      activationToken: { surfaceId: "todos", runtimeEpoch: 3, frameRevision: 7, issuedAtMs: Date.now() },
    });
    expect(forged.ok).toBe(false);
    if (!forged.ok) expect(forged.diagnostic.code).toBe("USER_ACTIVATION_REQUIRED");

    // Local unconfirmed edit + authentic host gesture -> atomic save-and-submit + idempotent retry!
    session.proposeSet("choice", "B", "op-choice-b");
    const validToken = session.mintActivationToken({ nowMs: 1_000 });
    const prepared = session.prepareAction({
      action: "book",
      payload: { seats: 2 },
      requestId: "req-1",
      activationToken: validToken,
      nowMs: 1_200,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error("unexpected");

    const receipt1 = engine.emitAction("user:alice", prepared.request);
    const receipt2 = engine.emitAction("user:alice", prepared.request);
    expect(receipt1.kind).toBe("receipt");
    expect(receipt2.kind).toBe("receipt");
    if (receipt1.kind === "receipt" && receipt2.kind === "receipt") {
      expect(receipt1.status).toBe("queued");
      expect(receipt2.status).toBe("duplicate");
      expect(receipt1.committedStateRevision).toBe(2);
      expect(receipt1.state).toEqual({ choice: "B", extra: "x".repeat(400) });
    }
    expect(engine.getOutbox().length).toBe(1);

    // Agent paginated read + untrusted framing + agentPatchState
    const page1 = engine.readStateForAgent("agent:kate", IDENTITY, { maxChars: 60 });
    if ("kind" in page1) throw new Error("unexpected");
    expect(page1.untrustedDataNotice).toBe("UNTRUSTED_GUEST_STATE_DATA");
    expect(page1.truncated).toBe(true);
    expect(page1.nextCursor).toBe("extra");

    const page2 = engine.readStateForAgent("agent:kate", IDENTITY, { cursor: page1.nextCursor, maxChars: 600 });
    if ("kind" in page2) throw new Error("unexpected");
    expect(page2.truncated).toBe(false);
    expect(page2.entries).toEqual({ extra: "x".repeat(400) });

    const patched = engine.agentPatchState("agent:kate", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 2,
      operationId: "agent-patch-1",
      updates: { choice: "CONFIRMED_BY_AGENT" },
    });
    expect(patched.kind).toBe("accepted");

    // Revoking actor permission immediately blocks subsequent reads/writes/actions
    revoked.add("agent:kate");
    const afterRevoke = engine.readStateForAgent("agent:kate", IDENTITY);
    expect("kind" in afterRevoke && afterRevoke.code === "FORBIDDEN").toBe(true);
  });

  it("enforces v5 §14 boundaries: rejects reserved prototype keys, non-safe integers, UTF-8 byte overflows, and stamps state/action phases", () => {
    const engine = new AuthoritativeStateEngine(makeOpenAuthorizer(), { maxStateBytes: 64 });
    const session = new ClientStateSession({ identity: IDENTITY, maxStateBytes: 64 });
    session.markSourceFinished(1);

    // 1. Reserved prototype keys (`__proto__`, `constructor`, `prototype`) are rejected at the JSON boundary
    const protoKeyWrite = session.proposeSet("__proto__", { admin: true }, "op-proto");
    expect(protoKeyWrite.ok).toBe(false);
    if (!protoKeyWrite.ok) {
      expect(protoKeyWrite.diagnostic.code).toBe("INVALID_JSON_VALUE");
      expect(protoKeyWrite.diagnostic.phase).toBe("state");
      expect(protoKeyWrite.diagnostic.origin).toBe("host");
    }

    const nestedProto = JSON.parse('{"nested":{"__proto__":{"polluted":true}}}') as unknown;
    const nestedWrite = session.proposeSet("safeKey", nestedProto, "op-nested-proto");
    expect(nestedWrite.ok).toBe(false);

    // 2. Multibyte UTF-8 strings (e.g. 20 CJK chars = 60 UTF-8 bytes + JSON wrapper > 64 bytes, even though .length is 20!) are rejected!
    const multibyteWrite = session.proposeSet("cjk", "测".repeat(20), "op-utf8");
    expect(multibyteWrite.ok).toBe(false);
    if (!multibyteWrite.ok) expect(multibyteWrite.diagnostic.code).toBe("PAYLOAD_TOO_LARGE");

    // 3. Fractional or > Number.MAX_SAFE_INTEGER revisions are denied by AuthoritativeStateEngine without rounding
    const fractionalRev = engine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0.5,
      operationId: "op-frac",
      operations: [{ op: "set", key: "x", value: 1 }],
    });
    expect(fractionalRev.kind).toBe("denied");
    if (fractionalRev.kind === "denied") expect(fractionalRev.code).toBe("INVALID_JSON_VALUE");

    const unsafeRev = engine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 9007199254740993,
      expectedRevision: 0,
      operationId: "op-unsafe",
      operations: [{ op: "set", key: "x", value: 1 }],
    });
    expect(unsafeRev.kind).toBe("denied");
  });

  it("enforces v6 §15 Item 5: non-colliding IDs across remounts and REQUEST_ID_CONFLICT when retrying with different payload", () => {
    const engine = new AuthoritativeStateEngine(makeOpenAuthorizer());
    const mount1 = new ClientStateSession({ identity: IDENTITY });
    const mount2 = new ClientStateSession({ identity: IDENTITY });
    mount1.markSourceFinished(1);
    mount2.markSourceFinished(1);

    expect(mount1.sessionInstanceId).not.toBe(mount2.sessionInstanceId);
    const req1 = mount1.nextRequestId();
    const req2 = mount2.nextRequestId();
    expect(req1).not.toBe(req2);
    expect(req1.startsWith("todos:")).toBe(false);

    const init = mount1.buildCreateIfAbsentProposal({ count: 1 })!;
    const out1 = engine.proposeState("user:alice", init);
    expect(out1.kind).toBe("accepted");

    // Exact retry with same operationId + same body returns cached accepted outcome
    const retrySame = engine.proposeState("user:alice", init);
    expect(retrySame).toEqual(out1);

    // Reusing the SAME operationId with a DIFFERENT body is denied with REQUEST_ID_CONFLICT
    const retryDifferent = engine.proposeState("user:alice", {
      ...init,
      operations: [{ op: "init", initialState: { count: 999 } }],
    });
    expect(retryDifferent.kind).toBe("denied");
    if (retryDifferent.kind === "denied") {
      expect(retryDifferent.code).toBe("REQUEST_ID_CONFLICT");
    }

    // Same rule holds for action requestId reuse with mutated payload
    mount1.applyServerOutcome(out1);
    mount1.advanceFrame({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 2 });
    const token = mount1.mintActivationToken({ nowMs: 500 });
    const act1 = mount1.prepareAction({ action: "vote", payload: { option: "A" }, activationToken: token, nowMs: 550 });
    if (!act1.ok) throw new Error("unexpected");
    const r1 = engine.emitAction("user:alice", act1.request);
    expect(r1.kind).toBe("receipt");

    const mutatedReuse = engine.emitAction("user:alice", {
      ...act1.request,
      payload: { option: "B" },
    });
    expect(mutatedReuse.kind).toBe("denied");
    if (mutatedReuse.kind === "denied") {
      expect(mutatedReuse.code).toBe("REQUEST_ID_CONFLICT");
    }
  });

  it("enforces v6 §15 Item 6: single outbound write, same-chain continuation, no stale overlay re-application on concurrent snapshot, and safe late receipt convergence", () => {
    const engine = new AuthoritativeStateEngine(makeOpenAuthorizer());
    const alice = new ClientStateSession({ identity: IDENTITY });
    alice.markSourceFinished(1);

    const init = alice.buildCreateIfAbsentProposal({ count: 0, note: "init" }, "op-init")!;
    alice.applyServerOutcome(engine.proposeState("user:alice", init));

    // Queue two writes: ONLY the first gets `outboundProposal !== null` (single outbound write!)
    const w1 = alice.proposeSet("count", 1, "op-w1");
    const w2 = alice.proposeSet("note", "edited", "op-w2");
    if (!w1.ok || !w2.ok) throw new Error("unexpected");
    expect(w1.outboundProposal).not.toBeNull();
    expect(w2.outboundProposal).toBeNull();
    expect(alice.effectiveState()).toEqual({ count: 1, note: "edited" });

    // Accepted receipt for w1 proves same chain -> promotes w2 to active outbound write at new confirmed rev 2!
    const w1Out = engine.proposeState("user:alice", w1.outboundProposal!);
    expect(w1Out.kind).toBe("accepted");
    expect(alice.applyServerOutcome(w1Out)).toEqual({ count: 1, note: "edited" });
    const promoted = alice.currentOutboundProposal();
    expect(promoted?.operationId).toBe("op-w2");
    expect(promoted?.expectedRevision).toBe(2);

    // Queue w3 behind promoted w2, then deliver a CONCURRENT authoritative snapshot (rev 3 from Bob):
    // Alice MUST NOT auto-apply stale w2/w3 onto Bob's snapshot, MUST expose discarded drafts, and MUST handle late w2 receipt without resurrecting overlays!
    const w3 = alice.proposeSet("count", 2, "op-w3");
    if (!w3.ok) throw new Error("unexpected");
    expect(alice.effectiveState()).toEqual({ count: 2, note: "edited" });

    const afterPush = alice.applyAuthoritativePush(3, { count: 100, note: "from-bob" });
    expect(afterPush).toEqual({ count: 100, note: "from-bob" });
    expect(alice.pendingCount).toBe(0);
    expect(alice.getDiscardedDrafts().map((d) => d.operationId)).toEqual(["op-w2", "op-w3"]);
    expect(alice.drainDiagnostics().some((d) => d.code === "STATE_CONFLICT")).toBe(true);

    // Late accepted receipt (say rev 3 or older rev 2) arrives for orphaned op-w2: does NOT regress rev 3 and does NOT resurrect op-w3!
    const afterLate = alice.applyServerOutcome({
      kind: "accepted",
      revision: 2,
      state: { count: 1, note: "edited" },
      operationId: "op-w2",
    });
    expect(afterLate).toEqual({ count: 100, note: "from-bob" });
    expect(alice.currentStateRevision).toBe(3);
    expect(alice.pendingCount).toBe(0);
  });

  it("closes all 3 Cody (0bfc12c0) adversarial counterexamples: delimiter key collision, stale/unmatched accepted receipt regression, and older-frame / cross-identity / replay gesture tokens", () => {
    const engine = new AuthoritativeStateEngine(makeOpenAuthorizer());

    // 1. Delimiter collision: ("org::a", "card") vs ("org", "a::card") MUST remain isolated!
    const idA: SurfaceIdentity = { scopeId: "org::a", surfaceId: "card", surfaceGeneration: 1, stateSchemaVersion: 1 };
    const idB: SurfaceIdentity = { scopeId: "org", surfaceId: "a::card", surfaceGeneration: 1, stateSchemaVersion: 1 };

    const outA = engine.proposeState("user:alice", {
      identity: idA,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "init-a",
      operations: [{ op: "set", key: "owner", value: "A" }],
    });
    const outB = engine.proposeState("user:bob", {
      identity: idB,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "init-b",
      operations: [{ op: "set", key: "owner", value: "B" }],
    });
    expect(outA.kind).toBe("accepted");
    expect(outB.kind).toBe("accepted");

    const readA = engine.readStateForAgent("agent:kate", idA);
    const readB = engine.readStateForAgent("agent:kate", idB);
    if ("kind" in readA || "kind" in readB) throw new Error("unexpected");
    expect(readA.entries).toEqual({ owner: "A" });
    expect(readB.entries).toEqual({ owner: "B" });

    // 2. Stale / unmatched / cross-identity accepted receipt MUST NEVER regress a newer snapshot or clobber in-flight writes!
    const session = new ClientStateSession({ identity: IDENTITY });
    session.markSourceFinished(1);
    session.applyAuthoritativePush(5, { step: "authoritative-5" });

    const afterStaleRev = session.applyServerOutcome({
      kind: "accepted",
      identity: IDENTITY,
      revision: 3,
      state: { step: "stale-3" },
      operationId: "old-op",
    });
    expect(afterStaleRev).toEqual({ step: "authoritative-5" });
    expect(session.currentStateRevision).toBe(5);
    expect(session.drainDiagnostics().some((d) => d.code === "STALE_RECEIPT")).toBe(true);

    // Unmatched operationId with higher revision is ALSO rejected without mutating state (only applyAuthoritativePush updates unsolicited snapshots)
    const afterUnmatched = session.applyServerOutcome({
      kind: "accepted",
      identity: IDENTITY,
      revision: 6,
      state: { step: "spoofed-6" },
      operationId: "never-sent-op",
    });
    expect(afterUnmatched).toEqual({ step: "authoritative-5" });
    expect(session.currentStateRevision).toBe(5);

    // Foreign surface identity outcome is rejected
    const afterForeign = session.applyAuthoritativePush(9, { step: "foreign" }, idA);
    expect(afterForeign).toEqual({ step: "authoritative-5" });

    // 3. Gesture token must match exact frameRevision, full SurfaceIdentity, sessionInstanceId, valid timestamp, and is single-use!
    session.advanceFrame({ sourceRevision: 2, runtimeEpoch: 4, frameRevision: 10 });

    const olderFrameToken = mintUserActivationToken({
      identity: IDENTITY,
      sessionInstanceId: session.sessionInstanceId,
      sourceRevision: 2,
      runtimeEpoch: 4,
      frameRevision: 9, // OLDER frameRevision < 10!
      nowMs: 1_000,
    });
    const rOlder = session.prepareAction({ action: "go", payload: null, activationToken: olderFrameToken, nowMs: 1_050 });
    expect(rOlder.ok).toBe(false);
    if (!rOlder.ok) expect(rOlder.diagnostic.code).toBe("STALE_ACTIVATION_TOKEN");

    // Another mount with the exact same scope/surfaceId/generation/epoch/frameRevision is rejected via sessionInstanceId!
    const otherMountToken = mintUserActivationToken({
      identity: IDENTITY,
      sessionInstanceId: "other-mount-instance",
      sourceRevision: 2,
      runtimeEpoch: 4,
      frameRevision: 10,
      nowMs: 1_000,
    });
    const rOtherMount = session.prepareAction({ action: "go", payload: null, activationToken: otherMountToken, nowMs: 1_050 });
    expect(rOtherMount.ok).toBe(false);
    if (!rOtherMount.ok) expect(rOtherMount.diagnostic.code).toBe("STALE_ACTIVATION_TOKEN");

    // Future timestamp token (`issuedAtMs > nowMs`) is rejected!
    const futureToken = session.mintActivationToken({ nowMs: 5_000 });
    const rFuture = session.prepareAction({ action: "go", payload: null, activationToken: futureToken, nowMs: 1_050 });
    expect(rFuture.ok).toBe(false);

    const wrongGenToken = mintUserActivationToken({
      identity: { ...IDENTITY, surfaceGeneration: 2 },
      sessionInstanceId: session.sessionInstanceId,
      sourceRevision: 2,
      runtimeEpoch: 4,
      frameRevision: 10,
      nowMs: 1_000,
    });
    const rWrongGen = session.prepareAction({ action: "go", payload: null, activationToken: wrongGenToken, nowMs: 1_050 });
    expect(rWrongGen.ok).toBe(false);
    if (!rWrongGen.ok) expect(rWrongGen.diagnostic.code).toBe("GENERATION_MISMATCH");

    const exactToken = session.mintActivationToken({ nowMs: 1_000 });
    const firstUse = session.prepareAction({ action: "go", payload: { ok: 1 }, activationToken: exactToken, nowMs: 1_050 });
    expect(firstUse.ok).toBe(true);

    // Replaying the exact same consumed gesture token (e.g. from a delayed callback) is rejected!
    const secondUse = session.prepareAction({ action: "go", payload: { ok: 2 }, activationToken: exactToken, nowMs: 1_060 });
    expect(secondUse.ok).toBe(false);
    if (!secondUse.ok) expect(secondUse.diagnostic.code).toBe("STALE_ACTIVATION_TOKEN");
  });

  it("enforces v7 §16 R3 & R7: actor-scoped idempotency, distinct save-and-submit IDs, schema mismatch on pure action, payload/op quotas, init-at-0 only, unknown op rejection, deep/cyclic guard, and snapshot restart recovery", () => {
    const engine = new AuthoritativeStateEngine(makeOpenAuthorizer(), {
      maxActionPayloadBytes: 128,
      maxOperationsPerCall: 4,
    });

    // Two different actors generating the same custom operationId do NOT receive each other's cached receipt!
    const aliceInit = engine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "shared-id-1",
      operations: [{ op: "init", initialState: { v: 1 } }],
    });
    const bobSameId = engine.proposeState("user:bob", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "shared-id-1",
      operations: [{ op: "init", initialState: { v: 1 } }],
    });
    expect(aliceInit.kind).toBe("accepted");
    expect(bobSameId.kind).toBe("conflict"); // Bob hits rev 1 CAS conflict rather than spoofing Alice's receipt!

    // R7: `init` on already-initialized state (rev 1) is denied!
    const lateInit = engine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 1,
      operationId: "bad-late-init",
      operations: [{ op: "init", initialState: { v: 99 } }],
    });
    expect(lateInit.kind).toBe("denied");
    if (lateInit.kind === "denied") expect(lateInit.code).toBe("INVALID_JSON_VALUE");

    // R7: Unknown op kind at runtime (untyped JSON) is denied rather than silently ignored!
    const unknownOp = engine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 1,
      operationId: "op-unknown-kind",
      operations: [{ op: "dropAll" } as unknown as never],
    });
    expect(unknownOp.kind).toBe("denied");

    // R7: Too many operations in one proposal is denied with LIMIT_EXCEEDED
    const tooManyOps = engine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 1,
      operationId: "op-too-many",
      operations: [
        { op: "set", key: "a", value: 1 },
        { op: "set", key: "b", value: 2 },
        { op: "set", key: "c", value: 3 },
        { op: "set", key: "d", value: 4 },
        { op: "set", key: "e", value: 5 },
      ],
    });
    expect(tooManyOps.kind).toBe("denied");
    if (tooManyOps.kind === "denied") expect(tooManyOps.code).toBe("LIMIT_EXCEEDED");

    // R7: emitAction WITHOUT saveOperations still rejects stateSchemaVersion mismatch and oversized payload, and rejects empty requestId!
    const emptyReq = engine.emitAction("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "ping",
      requestId: "",
      expectedStateRevision: 1,
      payload: null,
    });
    expect(emptyReq.kind).toBe("denied");
    if (emptyReq.kind === "denied") expect(emptyReq.code).toBe("MISSING_ID_GENERATOR");

    const schemaMismatchAction = engine.emitAction("user:alice", {
      identity: { ...IDENTITY, stateSchemaVersion: 2 },
      sourceRevision: 1,
      action: "ping",
      requestId: "req-schema-2",
      expectedStateRevision: 1,
      payload: null,
    });
    expect(schemaMismatchAction.kind).toBe("denied");
    if (schemaMismatchAction.kind === "denied") expect(schemaMismatchAction.code).toBe("SCHEMA_MISMATCH");

    const hugeAction = engine.emitAction("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "ping",
      requestId: "req-huge",
      expectedStateRevision: 1,
      payload: { text: "x".repeat(200) },
    });
    expect(hugeAction.kind).toBe("denied");
    if (hugeAction.kind === "denied") expect(hugeAction.code).toBe("PAYLOAD_TOO_LARGE");

    // R7: Deep (>32) or cyclic object returns structured INVALID_JSON_VALUE instead of throwing uncaught RangeError!
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 40; i += 1) deep = { child: deep };
    const deepOutcome = engine.emitAction("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "ping",
      requestId: "req-deep",
      expectedStateRevision: 1,
      payload: deep as never,
    });
    expect(deepOutcome.kind).toBe("denied");
    if (deepOutcome.kind === "denied") expect(deepOutcome.code).toBe("INVALID_JSON_VALUE");

    // R3: save-and-submit uses a distinct save operationId rather than reusing the queued proposeSet ID!
    const client = new ClientStateSession({ identity: IDENTITY });
    client.markSourceFinished(1);
    client.advanceFrame({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1 });
    client.applyAuthoritativePush(1, { v: 1 });
    const pSet = client.proposeSet("v", 2, "op-user-set-1");
    if (!pSet.ok) throw new Error("unexpected");
    const actPrep = client.prepareAction({
      action: "submit",
      payload: { ok: true },
      requestId: "req-submit-1",
      activationToken: client.mintActivationToken({ nowMs: 100 }),
      nowMs: 110,
    });
    if (!actPrep.ok) throw new Error("unexpected");
    expect(actPrep.request.saveOperations?.operationId).not.toBe("op-user-set-1");

    const actReceipt = engine.emitAction("user:alice", actPrep.request);
    expect(actReceipt.kind).toBe("receipt");
    expect(engine.getOutbox().length).toBe(1);

    // R7: Snapshot persistence across host restart preserves idempotency and prevents duplicate outbox delivery!
    const snapshotJson = engine.exportSnapshot();
    const restarted = AuthoritativeStateEngine.fromSnapshot(makeOpenAuthorizer(), snapshotJson);
    const retryAfterRestart = restarted.emitAction("user:alice", actPrep.request);
    expect(retryAfterRestart.kind).toBe("receipt");
    if (retryAfterRestart.kind === "receipt") expect(retryAfterRestart.status).toBe("duplicate");
    expect(restarted.getOutbox().length).toBe(1);
  });
});
