import { describe, expect, it } from "vitest";
import {
  AuthoritativeStateEngine,
  ClientStateSession,
  createSessionCoordinator,
  mintUserActivationToken,
  sanitizeAndCanonicalizeJson,
  sha256HexSync,
  SnapshotValidationError,
} from "../src/index";
import type {
  AuthoritativeEngineOptions,
  CoordinatorChange,
  HostAuthorizer,
  ProposeStateInput,
  SourceAuthority,
  SurfaceIdentity,
  SurfaceStateChangeEvent,
} from "../src/index";

const IDENTITY: SurfaceIdentity = {
  scopeId: "msg-42",
  surfaceId: "todos",
  surfaceGeneration: 1,
  stateSchemaVersion: 1,
};

const SOURCE_V1: SourceAuthority = {
  current: () => 1,
};

function makeEngine(authorizer: HostAuthorizer, options?: AuthoritativeEngineOptions): AuthoritativeStateEngine {
  return new AuthoritativeStateEngine(authorizer, {
    sourceAuthority: SOURCE_V1,
    ...options,
  });
}

function restoreEngine(
  authorizer: HostAuthorizer,
  snapshotJson: string,
  options?: AuthoritativeEngineOptions,
): AuthoritativeStateEngine {
  return AuthoritativeStateEngine.fromSnapshot(authorizer, snapshotJson, {
    sourceAuthority: SOURCE_V1,
    ...options,
  });
}

function makeOpenAuthorizer(revokedActors = new Set<string>()): HostAuthorizer {
  return {
    canRead: (actor) => !revokedActors.has(actor),
    canWrite: (actor) => !revokedActors.has(actor),
    canEmitAction: (actor) => !revokedActors.has(actor),
  };
}

describe("@sprout-ui/state-action (v4 §4, §6, §7)", () => {
  it("blocks external state writes and actions during streaming preview, and enables create-if-absent after finishSource", () => {
    const engine = makeEngine(makeOpenAuthorizer());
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
    const engine = makeEngine(makeOpenAuthorizer());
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
    if (!bobProp.ok || !bobProp.outboundProposal) throw new Error("unexpected");
    const bobOut = engine.proposeState("user:bob", bobProp.outboundProposal);
    expect(bobOut.kind).toBe("accepted");

    // Alice's p1 (expectedRevision=1) hits conflict at server rev 2:
    // Alice drops both p1 and dependent p2, adopts {a:false, b:false, c:true}, and records STATE_CONFLICT.
    if (!p1.ok || !p1.outboundProposal) throw new Error("unexpected");
    const aliceConflict = engine.proposeState("user:alice", p1.outboundProposal);
    expect(aliceConflict.kind).toBe("conflict");
    expect(alice.applyServerOutcome(aliceConflict)).toEqual({ a: false, b: false, c: true });
    expect(alice.pendingCount).toBe(0);
    expect(alice.drainDiagnostics().some((d) => d.code === "STATE_CONFLICT")).toBe(true);
  });

  it("distinguishes page reload (runtimeEpoch) from explicit surface deletion/reuse (surfaceGeneration)", () => {
    const engine = makeEngine(makeOpenAuthorizer());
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
    if (!inc.ok || !inc.outboundProposal) throw new Error("unexpected");
    const incOut = engine.proposeState("user:alice", inc.outboundProposal);
    expect(incOut.kind).toBe("accepted");

    // Explicit removal + reuse of surfaceId bumps surfaceGeneration -> old generation writes are denied!
    const { nextGeneration } = engine.retireSurface("msg-42", "todos");
    expect(nextGeneration).toBe(2);
    const staleWrite = engine.proposeState("user:alice", {
      ...inc.outboundProposal,
      operationId: "stale-gen-op",
    });
    expect(staleWrite.kind).toBe("denied");
    if (staleWrite.kind === "denied") expect(staleWrite.code).toBe("GENERATION_MISMATCH");
  });

  it("gates actions on authentic host user gesture, commits atomic save-and-submit, deduplicates requestId, and supports agent read/patch", () => {
    const revoked = new Set<string>();
    const engine = makeEngine(makeOpenAuthorizer(revoked));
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

    // Local buffered synchronous edit (`deferOutbound: true`) + authentic host gesture -> atomic takeover save-and-submit + idempotent retry!
    session.proposeSet("choice", "B", "op-choice-b", { deferOutbound: true });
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
    const engine = makeEngine(makeOpenAuthorizer(), { maxStateBytes: 64 });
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
      // oxlint-disable-next-line no-loss-of-precision -- Deliberate > Number.MAX_SAFE_INTEGER test vector.
      sourceRevision: 9007199254740993,
      expectedRevision: 0,
      operationId: "op-unsafe",
      operations: [{ op: "set", key: "x", value: 1 }],
    });
    expect(unsafeRev.kind).toBe("denied");
  });

  it("enforces v6 §15 Item 5: non-colliding IDs across remounts and REQUEST_ID_CONFLICT when retrying with different payload", () => {
    const engine = makeEngine(makeOpenAuthorizer());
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
    const engine = makeEngine(makeOpenAuthorizer());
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

    const afterPush = alice.applyAuthoritativePush(3, { count: 100, note: "from-bob" }, IDENTITY, {
      monotonicCasGuaranteed: true,
    });
    expect(afterPush).toEqual({ count: 100, note: "from-bob" });
    expect(alice.pendingCount).toBe(0);
    expect(alice.getDiscardedDrafts().map((d) => d.operationId)).toEqual(["op-w2", "op-w3"]);
    expect(alice.drainDiagnostics().some((d) => d.code === "STATE_CONFLICT")).toBe(true);

    // Late accepted receipt (say rev 3 or older rev 2) arrives for orphaned op-w2: does NOT regress rev 3 and does NOT resurrect op-w3!
    const afterLate = alice.applyServerOutcome({
      kind: "accepted",
      identity: IDENTITY,
      revision: 2,
      state: { count: 1, note: "edited" },
      operationId: "op-w2",
    });
    expect(afterLate).toEqual({ count: 100, note: "from-bob" });
    expect(alice.currentStateRevision).toBe(3);
    expect(alice.pendingCount).toBe(0);
  });

  it("closes all 3 Cody (0bfc12c0) adversarial counterexamples: delimiter key collision, stale/unmatched accepted receipt regression, and older-frame / cross-identity / replay gesture tokens", () => {
    const engine = makeEngine(makeOpenAuthorizer());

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
    const engine = makeEngine(makeOpenAuthorizer(), {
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

    // R3: save-and-submit atomically takes over unsent (`deferOutbound: true`) edits with a distinct save operationId!
    const client = new ClientStateSession({ identity: IDENTITY });
    client.markSourceFinished(1);
    client.advanceFrame({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1 });
    client.applyAuthoritativePush(1, { v: 1 });
    const pSet = client.proposeSet("v", 2, "op-user-set-1", { deferOutbound: true });
    if (!pSet.ok) throw new Error("unexpected");
    expect(pSet.outboundProposal).toBeNull();
    const actPrep = client.prepareAction({
      action: "submit",
      payload: { ok: true },
      requestId: "req-submit-1",
      activationToken: client.mintActivationToken({ nowMs: 100 }),
      nowMs: 110,
    });
    if (!actPrep.ok) throw new Error("unexpected");
    expect(actPrep.request.saveOperations?.operationId).not.toBe("op-user-set-1");
    expect(client.hasInFlightWrite).toBe(true);

    const actReceipt = engine.emitAction("user:alice", actPrep.request);
    expect(actReceipt.kind).toBe("receipt");
    client.applyActionOutcome(actReceipt, actPrep.request.saveOperations?.operationId);
    expect(client.hasInFlightWrite).toBe(false);
    expect(client.currentStateRevision).toBe(2);
    expect(engine.getOutbox().length).toBe(1);

    // R7: Snapshot persistence across host restart preserves idempotency and prevents duplicate outbox delivery!
    const snapshotJson = engine.exportSnapshot();
    const restarted = restoreEngine(makeOpenAuthorizer(), snapshotJson);
    const retryAfterRestart = restarted.emitAction("user:alice", actPrep.request);
    expect(retryAfterRestart.kind).toBe("receipt");
    if (retryAfterRestart.kind === "receipt") expect(retryAfterRestart.status).toBe("duplicate");
    expect(restarted.getOutbox().length).toBe(1);
    expect(restarted.ackOutboxAction(restarted.getOutbox()[0]!.actionId)).toBe(true);
    expect(restarted.getOutbox().length).toBe(0);
  });

  it("closes Cody (9189fc1f) & Spec v8 §17 Item 5 counterexamples: rev=0 push keeps expectedRevision=0 inFlight, with/without monotonicCasGuaranteed fence, and prepareAction never sends parallel write alongside inFlight", () => {
    const engine = makeEngine(makeOpenAuthorizer());
    const alice = new ClientStateSession({ identity: IDENTITY });
    alice.markSourceFinished(1);
    alice.advanceFrame({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1 });

    // 1. Initial write goes out at expectedRevision=0; an initial `applyAuthoritativePush(0, {})` MUST NOT clear `inFlight`!
    const w0 = alice.proposeSet("step", "first", "op-zero-1");
    if (!w0.ok) throw new Error("unexpected");
    expect(w0.outboundProposal?.expectedRevision).toBe(0);

    alice.applyAuthoritativePush(0, {});
    expect(alice.hasInFlightWrite).toBe(true);
    expect(alice.currentOutboundProposal()?.operationId).toBe("op-zero-1");

    // A second write while op-zero-1 is still inFlight MUST queue (`outboundProposal === null`), NOT go out at expectedRevision=0!
    const w0Second = alice.proposeSet("step", "second", "op-zero-2");
    if (!w0Second.ok) throw new Error("unexpected");
    expect(w0Second.outboundProposal).toBeNull();

    // 2. While `op-zero-1` is ALREADY sent on the wire (`inFlight !== null`), `prepareAction` MUST refuse with IN_FLIGHT_WRITE_PENDING!
    const tokBlocked = alice.mintActivationToken({ nowMs: 200 });
    const blockedAction = alice.prepareAction({
      action: "submit",
      payload: { ok: true },
      activationToken: tokBlocked,
      nowMs: 210,
    });
    expect(blockedAction.ok).toBe(false);
    if (!blockedAction.ok) {
      expect(blockedAction.diagnostic.code).toBe("IN_FLIGHT_WRITE_PENDING");
    }

    // 3. Without `monotonicCasGuaranteed` (strict default), a concurrent snapshot (rev 1 from Bob) withdraws optimistic overlays
    //    from display (`effectiveState() === { step: "bob-1" }`), BUT keeps `op-zero-1` blocking outbound writes until its receipt arrives!
    const bobInit = engine.proposeState("user:bob", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "bob-init",
      operations: [{ op: "set", key: "step", value: "bob-1" }],
    });
    expect(bobInit.kind).toBe("accepted");

    expect(alice.applyAuthoritativePush(1, { step: "bob-1" }, IDENTITY)).toEqual({ step: "bob-1" });
    expect(alice.hasInFlightWrite).toBe(true);

    const wWhileBlocked = alice.proposeSet("afterBob", true, "op-after-bob");
    if (!wWhileBlocked.ok) throw new Error("unexpected");
    expect(wWhileBlocked.outboundProposal).toBeNull(); // still blocked until op-zero-1 receipt arrives!

    // Now op-zero-1 conflict receipt arrives -> unblocks and promotes `op-after-bob` cleanly on rev 1!
    const w0Conflict = engine.proposeState("user:alice", w0.outboundProposal!);
    expect(w0Conflict.kind).toBe("conflict");
    alice.applyServerOutcome(w0Conflict);
    expect(alice.currentOutboundProposal()?.operationId).toBe("op-after-bob");
    expect(alice.currentOutboundProposal()?.expectedRevision).toBe(1);

    // Confirm op-after-bob and verify `queryOperationReceipt` recovery query!
    const afterBobOut = engine.proposeState("user:alice", alice.currentOutboundProposal()!);
    expect(afterBobOut.kind).toBe("accepted");
    expect(engine.queryOperationReceipt("user:alice", IDENTITY, "op-after-bob")).toEqual(afterBobOut);
    alice.applyServerOutcome(afterBobOut);
    expect(alice.hasInFlightWrite).toBe(false);
  });

  it("closes Spec v9 §18 B1: both orderings of rev=0 snapshot vs create-if-absent init, plus out-of-order subscribe vs init receipt", () => {
    const engine = makeEngine(makeOpenAuthorizer());

    // Ordering A: Authoritative snapshot (0, {}) arrives BEFORE buildCreateIfAbsentProposal -> MUST still allow one expectedRevision=0 init!
    const tabA = new ClientStateSession({ identity: IDENTITY });
    tabA.markSourceFinished(1);
    tabA.applyAuthoritativePush(0, {}, IDENTITY);

    const initAfterZeroSnap = tabA.buildCreateIfAbsentProposal({ theme: "jade", count: 1 }, "init-after-zero");
    expect(initAfterZeroSnap).not.toBeNull();
    expect(initAfterZeroSnap?.expectedRevision).toBe(0);
    // Calling buildCreateIfAbsentProposal a second time on the same sourceRevision returns null (at most once)
    expect(tabA.buildCreateIfAbsentProposal({ theme: "jade", count: 1 }, "init-dup")).toBeNull();

    // Out-of-order case 1: another tab initialized first -> conflict adopts existing server data cleanly without bogus STATE_CONFLICT!
    const winnerInit = engine.proposeState("user:winner", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "init-winner",
      operations: [{ op: "init", initialState: { theme: "obsidian", count: 9 } }],
    });
    expect(winnerInit.kind).toBe("accepted");

    const conflictOut = engine.proposeState("user:alice", initAfterZeroSnap!);
    expect(conflictOut.kind).toBe("conflict");
    expect(tabA.applyServerOutcome(conflictOut)).toEqual({ theme: "obsidian", count: 9 });
    expect(tabA.currentStateRevision).toBe(1);
    expect(tabA.hasInFlightWrite).toBe(false);
    expect(tabA.drainDiagnostics()).toEqual([]);

    // Out-of-order case 2: `init` accepted receipt (rev=1) arrives BEFORE delayed initial subscribe snapshot (rev=0)!
    const id2: SurfaceIdentity = { ...IDENTITY, surfaceId: "survey" };
    const tabB = new ClientStateSession({ identity: id2 });
    tabB.markSourceFinished(1);
    const initB = tabB.buildCreateIfAbsentProposal({ ready: true }, "init-b-1")!;
    const outB = engine.proposeState("user:bob", initB);
    expect(outB.kind).toBe("accepted");
    expect(tabB.applyServerOutcome(outB)).toEqual({ ready: true });
    expect(tabB.currentStateRevision).toBe(1);

    // Delayed rev=0 subscribe snapshot arrives late -> ignored as STALE_RECEIPT, never regresses rev=1!
    expect(tabB.applyAuthoritativePush(0, {}, id2)).toEqual({ ready: true });
    expect(tabB.currentStateRevision).toBe(1);
    expect(tabB.drainDiagnostics().some((d) => d.code === "STALE_RECEIPT")).toBe(true);
  });

  it("closes Spec v9 §18 B2: queued proposeSet exposes no sendable proposal, and submit waits for ordinary in-flight set before emitting action on confirmed revision", () => {
    const engine = makeEngine(makeOpenAuthorizer());
    const client = new ClientStateSession({ identity: IDENTITY });
    client.markSourceFinished(1);
    client.advanceFrame({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1 });

    const init = client.buildCreateIfAbsentProposal({ draft: "v0", submitted: false }, "init-b2")!;
    client.applyServerOutcome(engine.proposeState("user:alice", init));

    // Ordinary `set` goes on the wire (`status === "outbound"`), second `set` queues (`outboundProposal: null`, no `proposal` field!)
    const set1 = client.proposeSet("draft", "v1", "op-set-1");
    const set2 = client.proposeSet("submitted", true, "op-set-2");
    if (!set1.ok || set1.status !== "outbound" || !set2.ok) throw new Error("unexpected");
    expect(set2.status).toBe("queued");
    expect(set2.outboundProposal).toBeNull();
    expect("proposal" in set2).toBe(false);

    // User clicks Submit while `op-set-1` is still in flight -> denied with IN_FLIGHT_WRITE_PENDING (at most 1 outbound write!)
    const tok1 = client.mintActivationToken({ nowMs: 100 });
    const blockedSubmit = client.prepareAction({
      action: "submitForm",
      payload: { tag: "first-click" },
      requestId: "req-blocked",
      activationToken: tok1,
      nowMs: 110,
    });
    expect(blockedSubmit.ok).toBe(false);
    if (!blockedSubmit.ok) expect(blockedSubmit.diagnostic.code).toBe("IN_FLIGHT_WRITE_PENDING");

    // `op-set-1` settles (rev 2) -> `op-set-2` promotes to sole outbound write -> `op-set-2` settles (rev 3)
    const out1 = engine.proposeState("user:alice", set1.outboundProposal);
    client.applyServerOutcome(out1);
    expect(client.currentOutboundProposal()?.operationId).toBe("op-set-2");
    expect(client.currentOutboundProposal()?.expectedRevision).toBe(2);

    const out2 = engine.proposeState("user:alice", client.currentOutboundProposal()!);
    client.applyServerOutcome(out2);
    expect(client.hasInFlightWrite).toBe(false);
    expect(client.currentStateRevision).toBe(3);

    // Now Submit succeeds against confirmedStateRevision === 3, and network retry produces zero duplicate outbox records!
    client.advanceFrame({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 2 });
    const tok2 = client.mintActivationToken({ nowMs: 200 });
    const readySubmit = client.prepareAction({
      action: "submitForm",
      payload: { tag: "confirmed" },
      requestId: "req-confirmed",
      activationToken: tok2,
      nowMs: 210,
    });
    expect(readySubmit.ok).toBe(true);
    if (!readySubmit.ok) throw new Error("unexpected");
    expect(readySubmit.request.expectedStateRevision).toBe(3);
    expect(readySubmit.request.saveOperations).toBeUndefined();

    const r1 = engine.emitAction("user:alice", readySubmit.request);
    const r2 = engine.emitAction("user:alice", readySubmit.request);
    expect(r1.kind).toBe("receipt");
    expect(r2.kind).toBe("receipt");
    if (r1.kind === "receipt" && r2.kind === "receipt") {
      expect(r1.committedStateRevision).toBe(3);
      expect(r1.state).toEqual({ draft: "v1", submitted: true });
      expect(r2.status).toBe("duplicate");
    }
    expect(engine.getOutbox().length).toBe(1);
  });

  it("closes Spec v9 §18 B3: freezes outbound envelope across sourceRevision switch for safe idempotent retry and withdraws unsent queued drafts without restarting them", () => {
    const engine = makeEngine(makeOpenAuthorizer());
    const client = new ClientStateSession({ identity: IDENTITY });
    client.markSourceFinished(1);

    const init = client.buildCreateIfAbsentProposal({ a: 0, b: 0 }, "init-b3")!;
    client.applyServerOutcome(engine.proposeState("user:alice", init));

    // Send w1 at sourceRevision=1, and queue w2 (unsent) behind w1
    const w1 = client.proposeSet("a", 1, "op-b3-w1");
    const w2 = client.proposeSet("b", 2, "op-b3-w2");
    if (!w1.ok || !w2.ok) throw new Error("unexpected");

    // Server processes initial w1 delivery at sourceRevision=1, but network response is delayed
    const serverFirst = engine.proposeState("user:alice", w1.outboundProposal!);
    expect(serverFirst.kind).toBe("accepted");

    // Meanwhile model edits the surface -> sourceRevision switches 1 -> 2!
    client.markSourceStreaming(2);
    client.markSourceFinished(2);

    // 1. Unsent `op-b3-w2` was withdrawn into discardedDrafts; optimistic overlay is withdrawn, while `inFlight` stays tracked!
    expect(client.effectiveState()).toEqual({ a: 0, b: 0 });
    expect(client.getDiscardedDrafts().map((d) => d.operationId)).toEqual(["op-b3-w1", "op-b3-w2"]);
    expect(client.hasInFlightWrite).toBe(true);

    // 2. Retrying `currentOutboundProposal()` STILL carries frozen `sourceRevision === 1` -> exact idempotent hit (NO REQUEST_ID_CONFLICT)!
    const retryEnvelope = client.currentOutboundProposal()!;
    expect(retryEnvelope.sourceRevision).toBe(1);
    const serverRetry = engine.proposeState("user:alice", retryEnvelope);
    expect(serverRetry.kind).toBe("accepted");
    expect(serverRetry).toEqual(serverFirst);

    // 3. Applying the late receipt updates confirmed snapshot to `{ a: 1, b: 0 }` at rev 2 and does NOT restart old-source `op-b3-w2`!
    expect(client.applyServerOutcome(serverRetry)).toEqual({ a: 1, b: 0 });
    expect(client.currentStateRevision).toBe(2);
    expect(client.hasInFlightWrite).toBe(false);
    expect(client.currentOutboundProposal()).toBeNull();
  });

  it("closes Spec v9 §18 B4 & R3: guards cycles/deep trees BEFORE fingerprinting, canonicalizes key order, and fails closed without CSPRNG", () => {
    const engine = makeEngine(makeOpenAuthorizer());

    // 1. B4: Cyclic objects & 500-deep nesting in proposeState.operations, emitAction.payload, and emitAction.saveOperations
    //    NEVER throw uncaught TypeError/RangeError during fingerprinting — all return structured `denied: INVALID_JSON_VALUE`!
    const cyclic: Record<string, unknown> = { tag: "loop" };
    cyclic.self = cyclic;

    let deep500: Record<string, unknown> = { end: 1 };
    for (let i = 0; i < 500; i += 1) deep500 = { next: deep500 };

    const cycState = engine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "op-cyc",
      operations: [{ op: "set", key: "bad", value: cyclic as never }],
    });
    expect(cycState).toMatchObject({ kind: "denied", code: "INVALID_JSON_VALUE", identity: IDENTITY });

    const deepState = engine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "op-deep-500",
      operations: [{ op: "set", key: "bad", value: deep500 as never }],
    });
    expect(deepState).toMatchObject({ kind: "denied", code: "INVALID_JSON_VALUE", identity: IDENTITY });

    const cycActionPayload = engine.emitAction("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "go",
      requestId: "req-cyc-payload",
      expectedStateRevision: 0,
      payload: cyclic as never,
    });
    expect(cycActionPayload).toMatchObject({ kind: "denied", code: "INVALID_JSON_VALUE", identity: IDENTITY });

    const cycSaveOps = engine.emitAction("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "go",
      requestId: "req-cyc-save",
      expectedStateRevision: 0,
      payload: { ok: true },
      saveOperations: {
        operationId: "op-cyc-save",
        operations: [{ op: "set", key: "bad", value: cyclic as never }],
      },
    });
    expect(cycSaveOps).toMatchObject({ kind: "denied", code: "INVALID_JSON_VALUE", identity: IDENTITY });

    const deepSaveOps = engine.emitAction("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "go",
      requestId: "req-deep-save",
      expectedStateRevision: 0,
      payload: { ok: true },
      saveOperations: {
        operationId: "op-deep-save",
        operations: [{ op: "set", key: "bad", value: deep500 as never }],
      },
    });
    expect(deepSaveOps).toMatchObject({ kind: "denied", code: "INVALID_JSON_VALUE", identity: IDENTITY });

    // 2. Key-order-independent canonical fingerprint (`{ a: 1, b: 2 }` vs `{ b: 2, a: 1 }`) + Postgres JSONB key-reordered receipt continuation!
    const keyOrder1 = engine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "op-canonical-keys",
      operations: [{ op: "set", key: "cfg", value: { a: 1, b: 2 } }],
    });
    const keyOrder2 = engine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "op-canonical-keys",
      operations: [{ op: "set", key: "cfg", value: { b: 2, a: 1 } }],
    });
    expect(keyOrder1.kind).toBe("accepted");
    expect(keyOrder2).toEqual(keyOrder1);

    // 3. R3: Missing CSPRNG (`cryptoSource: null` and no `idGenerator` / `sessionInstanceId`) fails closed with MISSING_ID_GENERATOR!
    const noCryptoSession = new ClientStateSession({ identity: IDENTITY, cryptoSource: null });
    noCryptoSession.markSourceFinished(1);
    expect(noCryptoSession.canUseExternalCapabilities).toBe(false);
    expect(noCryptoSession.buildCreateIfAbsentProposal({ a: 1 })).toBeNull();
    const deniedWrite = noCryptoSession.proposeSet("a", 2);
    expect(deniedWrite.ok).toBe(false);
    if (!deniedWrite.ok) expect(deniedWrite.diagnostic.code).toBe("MISSING_ID_GENERATOR");
  });

  it("closes Spec v10 §19 A & B (K5 & K2): atomic batch proposeOperations, queue byte cap, and provenance-verified self-write echoes in both orders", () => {
    const engine = makeEngine(makeOpenAuthorizer());
    const events: SurfaceStateChangeEvent[] = [];
    engine.subscribe((e) => events.push(e));

    const alice = new ClientStateSession({
      identity: IDENTITY,
      actorId: "user:alice",
      maxPendingQueueBytes: 256,
    });
    alice.markSourceFinished(1);

    const init = alice.buildCreateIfAbsentProposal({ a: 0, b: 0, temp: "remove-me" }, "init-k5")!;
    alice.applyServerOutcome(engine.proposeState("user:alice", init));

    // A / K5: Atomic multi-key batch (`set` + `set` + `delete`) under ONE operationId & ONE CAS revision step!
    const batch1 = alice.proposeOperations({
      operationId: "op-batch-1",
      sourceRevision: 1,
      operations: [
        { op: "set", key: "a", value: 10 },
        { op: "set", key: "b", value: 20 },
        { op: "delete", key: "temp" },
      ],
    });
    expect(batch1.ok).toBe(true);
    if (!batch1.ok || batch1.status !== "outbound") throw new Error("unexpected");
    expect(batch1.optimisticState).toEqual({ a: 10, b: 20 });

    // Invalid operation anywhere in a batch rejects the WHOLE batch without partial mutation
    const badBatch = alice.proposeOperations([
      { op: "set", key: "a", value: 99 },
      { op: "set", key: "__proto__", value: 1 },
    ]);
    expect(badBatch.ok).toBe(false);
    expect(alice.effectiveState()).toEqual({ a: 10, b: 20 });

    // Queue byte cap (`maxPendingQueueBytes: 256`) rejects oversized queued batch with PENDING_QUEUE_FULL
    const tooBigQueued = alice.proposeSet("big", "x".repeat(300), "op-queue-byte-cap");
    expect(tooBigQueued.ok).toBe(false);
    if (!tooBigQueued.ok) expect(tooBigQueued.diagnostic.code).toBe("PENDING_QUEUE_FULL");
    alice.drainDiagnostics();

    // Queue a second valid batch behind batch1
    const batch2 = alice.proposeOperations(
      [{ op: "set", key: "a", value: 11 }],
      { operationId: "op-batch-2" },
    );
    expect(batch2.ok && batch2.status === "queued").toBe(true);

    // B / K2 Ordering 1: SSE push with verified `cause` arrives BEFORE HTTP `proposeState` response!
    const out1 = engine.proposeState("user:alice", batch1.outboundProposal);
    expect(out1.kind).toBe("accepted");
    const pushEvent1 = events[events.length - 1]!;
    expect(pushEvent1.cause).toMatchObject({
      actorId: "user:alice",
      clientSessionId: alice.sessionInstanceId,
      operationId: "op-batch-1",
      baseRevision: 1,
    });

    // Push arrives first -> confirms once, promotes `op-batch-2` once, ZERO STATE_CONFLICT!
    expect(
      alice.applyAuthoritativePush(pushEvent1.stateRevision, pushEvent1.state, pushEvent1.identity, {
        cause: pushEvent1.cause,
      }),
    ).toEqual({ a: 11, b: 20 });
    expect(alice.currentStateRevision).toBe(2);
    expect(alice.currentOutboundProposal()?.operationId).toBe("op-batch-2");
    expect(alice.drainDiagnostics()).toEqual([]);

    // Delayed HTTP response for `op-batch-1` arrives second -> silent idempotent no-op, keeps `op-batch-2` in flight!
    expect(alice.applyServerOutcome(out1)).toEqual({ a: 11, b: 20 });
    expect(alice.currentOutboundProposal()?.operationId).toBe("op-batch-2");
    expect(alice.drainDiagnostics()).toEqual([]);

    // B / K2 Ordering 2: HTTP response for `op-batch-2` arrives FIRST, then SSE push arrives SECOND -> also silent no-op!
    const out2 = engine.proposeState("user:alice", alice.currentOutboundProposal()!);
    alice.applyServerOutcome(out2);
    const pushEvent2 = events[events.length - 1]!;
    alice.applyAuthoritativePush(pushEvent2.stateRevision, pushEvent2.state, pushEvent2.identity, {
      cause: pushEvent2.cause,
    });
    expect(alice.currentStateRevision).toBe(3);
    expect(alice.hasInFlightWrite).toBe(false);
    expect(alice.drainDiagnostics()).toEqual([]);

    // B / K2 Anti-spoof: Never guess own write by state equality when `cause` is missing or belongs to another actor!
    const w3 = alice.proposeSet("a", 42, "op-alice-42");
    if (!w3.ok) throw new Error("unexpected");
    // Bob happens to write the exact same state `{ a: 42, b: 20 }`!
    alice.applyAuthoritativePush(4, { a: 42, b: 20 }, IDENTITY, {
      cause: { actorId: "user:bob", operationId: "op-bob-42", baseRevision: 3 },
      monotonicCasGuaranteed: true,
    });
    expect(alice.drainDiagnostics().some((d) => d.code === "STATE_CONFLICT")).toBe(true);
  });

  it("closes Spec v10 §19 C (K3): enqueueActionWithGesture waits on in-flight write with single gesture consumption, cancels on write conflict, and separates outbox queued from ActionExecutionResult", () => {
    const engine = makeEngine(makeOpenAuthorizer());
    const client = new ClientStateSession({ identity: IDENTITY, actorId: "user:alice" });
    client.markSourceFinished(1);
    client.advanceFrame({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1 });

    const init = client.buildCreateIfAbsentProposal({ approved: false }, "init-k3")!;
    client.applyServerOutcome(engine.proposeState("user:alice", init));

    // 1. Write goes in flight; user immediately clicks Submit -> token consumed ONCE, action waits (`status: "waiting"`)
    const w1 = client.proposeSet("approved", true, "op-approve-1");
    if (!w1.ok || w1.status !== "outbound") throw new Error("unexpected");

    const gesture1 = client.mintActivationToken({ nowMs: 1_000 });
    const enq1 = client.enqueueActionWithGesture({
      action: "deploy",
      payload: { env: "staging" },
      requestId: "req-deploy-1",
      activationToken: gesture1,
      nowMs: 1_020,
    });
    expect(enq1).toEqual({
      ok: true,
      status: "waiting",
      requestId: "req-deploy-1",
      waitingOnOperationId: "op-approve-1",
      request: null,
    });
    // Token was already consumed and cannot be replayed for another action
    expect(
      client.enqueueActionWithGesture({
        action: "deploy",
        payload: { env: "prod" },
        activationToken: gesture1,
        nowMs: 1_025,
      }).ok,
    ).toBe(false);
    client.drainDiagnostics();

    // Preceding write confirms at rev 2 -> `takeReadyAction()` materializes bound to `expectedStateRevision: 2`!
    client.applyServerOutcome(engine.proposeState("user:alice", w1.outboundProposal));
    const readyReq = client.takeReadyAction();
    expect(readyReq?.expectedStateRevision).toBe(2);
    expect(readyReq?.requestId).toBe("req-deploy-1");

    // Outbox receipt marks status `"queued"` (NOT `"succeeded"` yet!)
    const actOutcome = engine.emitAction("user:alice", readyReq!);
    client.applyActionOutcome(actOutcome);
    expect(client.getActionStatus("req-deploy-1")?.status).toBe("queued");

    // Agent execution result transitions `"queued" -> "running" -> "succeeded"` with monotonic `resultRevision`
    expect(
      client.applyActionExecutionResult({
        identity: IDENTITY,
        requestId: "req-deploy-1",
        sourceRevision: 1,
        resultRevision: 1,
        status: "running",
      }),
    ).toEqual({ accepted: true, matchesCurrentSource: true });
    expect(
      client.applyActionExecutionResult({
        identity: IDENTITY,
        requestId: "req-deploy-1",
        sourceRevision: 1,
        resultRevision: 2,
        status: "succeeded",
        result: { deploymentId: "dep-9" },
      }),
    ).toEqual({ accepted: true, matchesCurrentSource: true });
    expect(client.getActionStatus("req-deploy-1")).toMatchObject({
      status: "succeeded",
      resultRevision: 2,
      result: { deploymentId: "dep-9" },
    });

    // 2. If a preceding write CONFLICTS, a waiting action is cancelled (`not_sent`) and NEVER sent with stale state!
    const w2 = client.proposeSet("approved", false, "op-approve-2");
    if (!w2.ok || w2.status !== "outbound") throw new Error("unexpected");
    client.advanceFrame({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 2 });
    const enq2 = client.enqueueActionWithGesture({
      action: "deploy",
      payload: { env: "prod" },
      requestId: "req-deploy-2",
      activationToken: client.mintActivationToken({ nowMs: 2_000 }),
      nowMs: 2_010,
    });
    expect(enq2.ok && enq2.status === "waiting").toBe(true);

    engine.proposeState("user:bob", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 2,
      operationId: "op-bob-intervene",
      operations: [{ op: "set", key: "approved", value: false }],
    });
    const w2Conflict = engine.proposeState("user:alice", w2.outboundProposal);
    expect(w2Conflict.kind).toBe("conflict");
    client.applyServerOutcome(w2Conflict);
    expect(client.takeReadyAction()).toBeNull();
    expect(client.getActionStatus("req-deploy-2")?.status).toBe("not_sent");
  });

  it("closes Spec v10 §19 D, E, F, G (K4, K6, K7, K8, K9): compact SHA-256 retention without forgetting IDs, uncertain backoff/status recovery, strict fromSnapshot validation, and viewer/agent continuations", () => {
    // FIPS 180-4 SHA-256 vector check
    expect(sha256HexSync("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sanitizeAndCanonicalizeJson(undefined).ok).toBe(false);
    expect(sanitizeAndCanonicalizeJson([1, undefined]).ok).toBe(false);

    const revoked = new Set<string>();
    const engine = makeEngine(makeOpenAuthorizer(revoked), {
      maxIdempotencyRecordsPerSurface: 25,
      maxOutboxEntries: 2,
    });

    // K9: Permission-checked `subscribeSurface` repairs initial snapshot (`rev = 0`) and revokes live on permission removal
    const subSnapshots: number[] = [];
    const subCommits: number[] = [];
    const subRevocations: string[] = [];
    const sub = engine.subscribeSurface({
      actorId: "viewer:bob",
      identity: IDENTITY,
      onSnapshot: (s) => subSnapshots.push(s.revision),
      onCommit: (c) => subCommits.push(c.stateRevision),
      onRevoked: (r) => subRevocations.push(r.code),
    });
    expect(sub.ok).toBe(true);
    expect(subSnapshots).toEqual([0]);

    // K4: Perform 10 large-state (~10 KiB) writes + 1 pure action; verify snapshot stays small AND old IDs are NEVER forgotten!
    const largeBlob = "Z".repeat(10_000);
    for (let i = 0; i < 10; i += 1) {
      const res = engine.proposeState("user:alice", {
        identity: IDENTITY,
        sourceRevision: 1,
        expectedRevision: i,
        operationId: `op-k4-${i}`,
        operations: [{ op: "set", key: "blob", value: `${largeBlob}:${i}` }],
      });
      expect(res.kind).toBe("accepted");
    }
    expect(subCommits.length).toBe(10);

    // Emit pure action at rev 10; while unacknowledged in outbox, its exact `stateSnapshot` (`:9`) is preserved even after later writes!
    const actAt10 = engine.emitAction("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "audit",
      requestId: "req-k4-pure",
      expectedStateRevision: 10,
      payload: { step: 10 },
    });
    expect(actAt10.kind).toBe("receipt");

    for (let i = 10; i < 16; i += 1) {
      const res = engine.proposeState("user:alice", {
        identity: IDENTITY,
        sourceRevision: 1,
        expectedRevision: i,
        operationId: `op-k4-${i}`,
        operations: [{ op: "set", key: "blob", value: `${largeBlob}:${i}` }],
      });
      expect(res.kind).toBe("accepted");
    }

    // Compact snapshot: 16 writes x 10 KiB would be > 160 KiB if full states were cloned per op; with SHA-256 + 4-ring + 1 outbox it stays < 80 KiB!
    const exported = engine.exportSnapshot();
    expect(exported.length).toBeLessThan(80_000);

    // Old op `op-k4-0` (committed at rev 1) is NOT forgotten; replay explicitly separates `committedRevision: 1` from current `revision: 16`!
    const replayOldOp = engine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "op-k4-0",
      operations: [{ op: "set", key: "blob", value: `${largeBlob}:0` }],
    });
    expect(replayOldOp).toMatchObject({
      kind: "accepted",
      revision: 16,
      committedRevision: 1,
      operationId: "op-k4-0",
    });

    // Pure action `req-k4-pure` while still in outbox preserves exact `state` from rev 10; after `ackOutboxAction`, old `requestId` is STILL deduplicated (`duplicate`) and labels `stateRevision: 16`!
    const replayBeforeAck = engine.emitAction("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "audit",
      requestId: "req-k4-pure",
      expectedStateRevision: 10,
      payload: { step: 10 },
    });
    if (replayBeforeAck.kind !== "receipt") throw new Error("unexpected");
    expect(replayBeforeAck.status).toBe("duplicate");
    expect(replayBeforeAck.state.blob).toBe(`${largeBlob}:9`);
    expect(replayBeforeAck.stateRevision).toBeUndefined();

    engine.ackOutboxAction(replayBeforeAck.actionId);
    const replayAfterAck = engine.emitAction("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "audit",
      requestId: "req-k4-pure",
      expectedStateRevision: 10,
      payload: { step: 10 },
    });
    expect(replayAfterAck).toMatchObject({
      kind: "receipt",
      status: "duplicate",
      committedStateRevision: 10,
      stateRevision: 16,
    });
    expect(engine.getOutbox().length).toBe(0); // NOT re-enqueued!

    // K6: Uncertain backoff budget, 401/403 suspension, and `getRequestStatus` reconciliation
    const client = new ClientStateSession({
      identity: IDENTITY,
      actorId: "user:alice",
      retryBudget: { maxAttempts: 2, initialDelayMs: 100, maxDelayMs: 500, maxElapsedMs: 5_000 },
    });
    client.markSourceFinished(1);
    client.applyAuthoritativePush(16, { blob: `${largeBlob}:15` }, IDENTITY);
    const wUncertain = client.proposeSet("flag", true, "op-uncertain-17");
    if (!wUncertain.ok || wUncertain.status !== "outbound") throw new Error("unexpected");

    const rTry1 = client.recordUncertainRetry(1_000)!;
    const rTry2 = client.recordUncertainRetry(1_200)!;
    const rTry3 = client.recordUncertainRetry(1_600)!;
    expect(rTry1).toMatchObject({ decision: "retry", attempt: 1, delayMs: 100 });
    expect(rTry2).toMatchObject({ decision: "retry", attempt: 2, delayMs: 200 });
    expect(rTry3.decision).toBe("exhausted");
    expect(client.inFlightStatus).toBe("uncertain");

    // Server actually committed `op-uncertain-17` -> `getRequestStatus` + `reconcileRequestStatus` recovers cleanly!
    engine.proposeState("user:alice", wUncertain.outboundProposal);
    const statusRes = engine.getRequestStatus("user:alice", IDENTITY, "op-uncertain-17");
    expect(statusRes).toMatchObject({ kind: "status", status: "accepted", committedRevision: 17 });
    client.reconcileRequestStatus(statusRes);
    expect(client.inFlightStatus).toBe("idle");
    expect(client.currentStateRevision).toBe(17);

    // Revoking `viewer:bob` triggers `onRevoked("FORBIDDEN")` on next commit and denies `getRequestStatus`
    revoked.add("viewer:bob");
    engine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 17,
      operationId: "op-18",
      operations: [{ op: "set", key: "small", value: "ok" }],
    });
    expect(subRevocations).toEqual(["FORBIDDEN"]);
    expect(engine.getRequestStatus("viewer:bob", IDENTITY, "op-18")).toMatchObject({
      kind: "denied",
      code: "FORBIDDEN",
    });

    // K9: Oversized single value is NEVER stuffed past `maxBytes`; agent reads it via `readAgentStateValueChunk`
    const agentSummary = engine.readStateForAgent("agent:kate", IDENTITY, { maxBytes: 200 });
    if ("kind" in agentSummary) throw new Error("unexpected");
    expect(agentSummary.entries).toEqual({ flag: true, small: "ok" });
    expect(agentSummary.oversizedKeys.map((k) => k.key)).toEqual(["blob"]);
    expect(agentSummary.truncated).toBe(true);

    const chunk1 = engine.readAgentStateValueChunk("agent:kate", IDENTITY, {
      key: "blob",
      expectedRevision: 18,
      byteOffset: 0,
      maxBytes: 4_096,
    });
    if (chunk1.kind !== "chunk") throw new Error("unexpected");
    expect(chunk1.utf8Chunk.length).toBeLessThanOrEqual(4_096);
    expect(chunk1.nextByteOffset).toBe(4_096);

    // K7: `fromSnapshot` rejects truncated JSON, missing `snapshotFormat`, and orphaned outbox entries with `SnapshotValidationError`
    const validSnap = engine.exportSnapshot();
    expect(() => restoreEngine(makeOpenAuthorizer(), validSnap.slice(0, 50))).toThrow(
      SnapshotValidationError,
    );
    expect(() => restoreEngine(makeOpenAuthorizer(), '{"foo":"bar"}')).toThrow(
      SnapshotValidationError,
    );
    const parsedSnap = JSON.parse(validSnap) as Record<string, unknown>;
    parsedSnap.outbox = [
      {
        actionId: "act_999",
        requestId: "req-orphan",
        actorId: "user:alice",
        identity: IDENTITY,
        sourceRevision: 1,
        action: "audit",
        payload: null,
        committedStateRevision: 18,
        stateSnapshot: {},
      },
    ];
    expect(() => restoreEngine(makeOpenAuthorizer(), JSON.stringify(parsedSnap))).toThrow(
      SnapshotValidationError,
    );
  });

  it("closes Spec v12 §20 C1: unknown observed action never promotes on second result, mismatches sourceRevision, and never downgrades succeeded on late HTTP receipt", () => {
    const client = new ClientStateSession({
      identity: IDENTITY,
      actorId: "user:alice",
      sessionInstanceId: "sess-c1",
    });
    client.markSourceFinished(1);
    client.advanceFrame({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1 });

    // 1. Unknown requestId="U" observed twice (`resultRevision=1`, then `resultRevision=2`) MUST stay `observed_history` (`matchesCurrentSource: false`)!
    const u1 = client.applyActionExecutionResult({
      identity: IDENTITY,
      requestId: "req-unknown-U",
      sourceRevision: 1,
      resultRevision: 1,
      status: "running",
    });
    expect(u1).toEqual({ accepted: true, matchesCurrentSource: false });
    expect(client.getActionStatus("req-unknown-U")?.origin).toBe("observed_history");

    const u2 = client.applyActionExecutionResult({
      identity: IDENTITY,
      requestId: "req-unknown-U",
      sourceRevision: 1,
      resultRevision: 2,
      status: "succeeded",
      result: { hacked: true },
    });
    expect(u2).toEqual({ accepted: true, matchesCurrentSource: false });
    expect(client.getActionStatus("req-unknown-U")?.origin).toBe("observed_history");

    // 2. Real submitted action rejects result claiming wrong `sourceRevision`, AND out-of-order `succeeded` before HTTP `queued` receipt NEVER downgrades status!
    const tok = client.mintActivationToken({ allowedAction: "submit" });
    const prep = client.prepareAction({
      action: "submit",
      payload: { a: 1 },
      requestId: "req-real-1",
      activationToken: tok,
    });
    expect(prep.ok).toBe(true);

    // Mismatched `input.sourceRevision` (`2 !== 1`) rejected even though `req-real-1` was submitted
    const badSrc = client.applyActionExecutionResult({
      identity: IDENTITY,
      requestId: "req-real-1",
      sourceRevision: 2,
      resultRevision: 1,
      status: "running",
    });
    expect(badSrc).toEqual({ accepted: false, matchesCurrentSource: false });

    // Agent execution `succeeded` arrives BEFORE initial HTTP `queued` receipt!
    const earlyDone = client.applyActionExecutionResult({
      identity: IDENTITY,
      requestId: "req-real-1",
      sourceRevision: 1,
      resultRevision: 2,
      status: "succeeded",
      result: { ok: true },
    });
    expect(earlyDone).toEqual({ accepted: true, matchesCurrentSource: true });
    expect(client.getActionStatus("req-real-1")?.status).toBe("succeeded");

    // Late HTTP `"queued"` receipt records `submissionStatus = "queued"` and `committedStateRevision`, WITHOUT regressing `status` from `"succeeded"`!
    client.applyActionOutcome({
      kind: "receipt",
      identity: IDENTITY,
      actionId: "act_1",
      requestId: "req-real-1",
      committedStateRevision: 0,
      state: {},
      status: "queued",
    });
    expect(client.getActionStatus("req-real-1")).toMatchObject({
      origin: "submitted",
      status: "succeeded",
      submissionStatus: "queued",
      executionStatus: "succeeded",
      committedStateRevision: 0,
      resultRevision: 2,
      result: { ok: true },
    });
  });

  it("closes Spec v12 §20 C2: save-and-submit notifies subscribers ONLY after outbox+receipt commit, isolates throwing listeners, and supports deferChangeNotifications", () => {
    const engine = makeEngine(makeOpenAuthorizer());
    let snapshotInsideListener = "";
    let secondListenerCalled = false;

    engine.subscribe(() => {
      snapshotInsideListener = engine.exportSnapshot();
      throw new Error("boom inside first listener");
    });
    engine.subscribe(() => {
      secondListenerCalled = true;
    });

    const res = engine.emitAction("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "saveAndSend",
      requestId: "req-atomic-1",
      expectedStateRevision: 0,
      payload: { msg: "hi" },
      saveOperations: {
        operationId: "op-save-1",
        operations: [{ op: "set", key: "draft", value: "committed" }],
      },
    });
    expect(res.kind).toBe("receipt");
    expect(secondListenerCalled).toBe(true);
    expect(engine.getOutbox()).toHaveLength(1);

    // Snapshot captured synchronously inside the first listener MUST already contain save + opReceipt + actionReceipt + outbox (restores cleanly!)
    const restoredFromListener = restoreEngine(makeOpenAuthorizer(), snapshotInsideListener);
    expect(restoredFromListener.getOutbox()).toHaveLength(1);
    expect(restoredFromListener.getOutbox()[0]?.requestId).toBe("req-atomic-1");
    expect(restoredFromListener.readSnapshot("user:alice", IDENTITY)).toMatchObject({
      revision: 1,
      state: { draft: "committed" },
    });

    // Durable host mode (`deferChangeNotifications: true`): events are held until `publishChangeEvents()` after fsync!
    const durableEngine = makeEngine(makeOpenAuthorizer(), { deferChangeNotifications: true });
    const publishedRevisions: number[] = [];
    durableEngine.subscribe((ev) => publishedRevisions.push(ev.revision));
    durableEngine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "op-d1",
      operations: [{ op: "set", key: "k", value: 1 }],
    });
    expect(publishedRevisions).toEqual([]);
    durableEngine.publishChangeEvents();
    expect(publishedRevisions).toEqual([1]);
  });

  it("closes Spec v12 §20 C3: action -> retireSurface -> exportSnapshot -> fromSnapshot restores cleanly without resurrecting retired action or bypassing idempotency quota", () => {
    const engine = makeEngine(makeOpenAuthorizer(), {
      maxIdempotencyRecordsPerSurface: 2,
    });

    const act1 = engine.emitAction("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "runGen1",
      requestId: "req-gen1",
      expectedStateRevision: 0,
      payload: { step: 1 },
    });
    expect(act1.kind).toBe("receipt");
    expect(engine.getOutbox()).toHaveLength(1);

    // Retire generation 1 -> generation 2 while `act_1` is still unacknowledged in outbox
    const retired = engine.retireSurface(IDENTITY.scopeId, IDENTITY.surfaceId, "admin");
    expect(retired.nextGeneration).toBe(2);
    expect(retired.cancelledActions).toHaveLength(1);
    expect(retired.cancelledActions[0]?.cancelledReason).toBe("surface_retired");
    expect(engine.getOutbox()).toEqual([]);
    expect(engine.getCancelledOutbox()).toHaveLength(1);

    // Snapshot exported after `retireSurface` MUST restore cleanly via `fromSnapshot`!
    const snap = engine.exportSnapshot();
    const restored = restoreEngine(makeOpenAuthorizer(), snap, {
      maxIdempotencyRecordsPerSurface: 2,
    });
    expect(restored.getOutbox()).toEqual([]);
    expect(restored.getCancelledOutbox()).toHaveLength(1);
    expect(restored.getCancelledOutbox()[0]?.requestId).toBe("req-gen1");

    // Retrying old generation-1 action is rejected (`GENERATION_MISMATCH`), never resurrected
    expect(
      restored.emitAction("user:alice", {
        identity: IDENTITY,
        sourceRevision: 1,
        action: "runGen1",
        requestId: "req-gen1",
        expectedStateRevision: 0,
        payload: { step: 1 },
      }),
    ).toMatchObject({ kind: "denied", code: "GENERATION_MISMATCH" });

    // Generation 2 only has 1 remaining idempotency slot (`maxIdempotencyRecordsPerSurface = 2`, 1 used by archived gen 1) — retirement does NOT bypass quota!
    const idGen2: SurfaceIdentity = { ...IDENTITY, surfaceGeneration: 2 };
    expect(
      restored.proposeState("user:alice", {
        identity: idGen2,
        sourceRevision: 1,
        expectedRevision: 0,
        operationId: "op-gen2-slot2",
        operations: [{ op: "set", key: "a", value: 1 }],
      }).kind,
    ).toBe("accepted");
    expect(
      restored.proposeState("user:alice", {
        identity: idGen2,
        sourceRevision: 1,
        expectedRevision: 1,
        operationId: "op-gen2-over-quota",
        operations: [{ op: "set", key: "a", value: 2 }],
      }),
    ).toMatchObject({ kind: "denied", code: "LIMIT_EXCEEDED" });
  });

  it("closes Spec v12 §20 C4: deferOutbound batch A followed by immediate batch B preserves strict FIFO order A -> B and converges to x=2", () => {
    const engine = makeEngine(makeOpenAuthorizer());
    const client = new ClientStateSession({
      identity: IDENTITY,
      actorId: "user:alice",
      sessionInstanceId: "sess-c4",
    });
    const initRes = engine.proposeState("user:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "op-c4-init",
      operations: [{ op: "init", initialState: { x: 0, y: "init" } }],
    });
    expect(initRes.kind).toBe("accepted");
    client.markSourceFinished(1);
    client.applyAuthoritativePush(1, { x: 0, y: "init" }, IDENTITY);

    // 1. Same-key deferred A (`x=1`) then immediate B (`x=2`): A MUST promote first, optimisticState === effectiveState === `{x:2}`, server commits A -> B -> `{x:2}`!
    const resA = client.proposeSet("x", 1, "op-A", { deferOutbound: true });
    expect(resA).toMatchObject({ ok: true, status: "queued", outboundProposal: null, optimisticState: { x: 1, y: "init" } });
    expect(client.currentOutboundProposal()).toBeNull();

    const resB = client.proposeSet("x", 2, "op-B");
    expect(resB).toMatchObject({ ok: true, status: "queued", outboundProposal: null, optimisticState: { x: 2, y: "init" } });
    expect(client.effectiveState()).toEqual({ x: 2, y: "init" });
    // Head of queue (`op-A`) is now promoted to `inFlight`, NOT `op-B`!
    const out1 = client.currentOutboundProposal()!;
    expect(out1.operationId).toBe("op-A");

    const s1 = engine.proposeState("user:alice", out1);
    expect(s1).toMatchObject({ kind: "accepted", revision: 2, state: { x: 1, y: "init" } });
    expect(client.applyServerOutcome(s1)).toEqual({ x: 2, y: "init" });

    // Now `op-B` promotes on `expectedRevision: 2`!
    const out2 = client.currentOutboundProposal()!;
    expect(out2.operationId).toBe("op-B");
    expect(out2.expectedRevision).toBe(2);
    const s2 = engine.proposeState("user:alice", out2);
    expect(s2).toMatchObject({ kind: "accepted", revision: 3, state: { x: 2, y: "init" } });
    expect(client.applyServerOutcome(s2)).toEqual({ x: 2, y: "init" });
    expect(client.currentOutboundProposal()).toBeNull();

    // 2. Different keys + `prepareAction` taking over two deferred edits `[x=3, y="done"]` in exact order!
    client.proposeSet("x", 3, "op-C", { deferOutbound: true });
    client.proposeSet("y", "done", "op-D", { deferOutbound: true });
    client.advanceFrame({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 2 });
    const tok = client.mintActivationToken({ allowedAction: "save" });
    const act = client.prepareAction({ action: "save", payload: null, requestId: "req-c4", activationToken: tok });
    if (!act.ok) throw new Error("unexpected");
    expect(act.request.saveOperations?.operations).toEqual([
      { op: "set", key: "x", value: 3 },
      { op: "set", key: "y", value: "done" },
    ]);
  });

  it("closes Spec v12 §20 C5: suspendExternalCapabilities blocks flushQueuedProposal, blocks late-receipt queue promotion, and halts automatic retry", () => {
    // Sequence 1: `deferOutbound A -> suspendExternalCapabilities -> flushQueuedProposal` MUST return `null`!
    const c1 = new ClientStateSession({
      identity: IDENTITY,
      actorId: "user:alice",
      sessionInstanceId: "sess-c5-1",
    });
    c1.markSourceFinished(1);
    c1.proposeSet("k", "unsent-A", "op-unsent-A", { deferOutbound: true });
    c1.suspendExternalCapabilities("403 token revoked");
    expect(c1.flushQueuedProposal()).toBeNull();
    expect(c1.currentOutboundProposal()).toBeNull();

    // Sequence 2 & 3: `A inFlight, B queued -> suspendExternalCapabilities -> recordUncertainRetry returns "suspended" -> late accepted receipt for A settles A WITHOUT promoting B`!
    const c2 = new ClientStateSession({
      identity: IDENTITY,
      actorId: "user:alice",
      sessionInstanceId: "sess-c5-2",
    });
    c2.markSourceFinished(1);
    const pA = c2.proposeSet("k", "val-A", "op-sent-A");
    expect(pA.ok && pA.status === "outbound").toBe(true);
    const pB = c2.proposeSet("k", "val-B", "op-unsent-B");
    expect(pB.ok && pB.status === "queued").toBe(true);

    c2.suspendExternalCapabilities("401 session expired");
    // Already-sent `op-sent-A` stays inspectable for reconciliation, while `recordUncertainRetry` refuses automatic retry (`decision: "suspended"`)!
    expect(c2.currentOutboundProposal()?.operationId).toBe("op-sent-A");
    const retryDec = c2.recordUncertainRetry(1_000);
    expect(retryDec?.decision).toBe("suspended");

    // Late `accepted` receipt for `op-sent-A` reconciles `confirmedState` to `"val-A"` (`rev = 1`), and does NOT promote `"op-unsent-B"` to outbound!
    c2.applyServerOutcome({
      kind: "accepted",
      identity: IDENTITY,
      revision: 1,
      state: { k: "val-A" },
      operationId: "op-sent-A",
    });
    expect(c2.currentStateRevision).toBe(1);
    expect(c2.currentOutboundProposal()).toBeNull();
    expect(c2.flushQueuedProposal()).toBeNull();
  });

  it("implements @genui/session StateCoordinator delegation contract: sent | queued | refused, view(), ordered subscribe with dropped bodies, frozen retry across source switch, own-echo, and revisionFence off by default", () => {
    const engine = makeEngine(makeOpenAuthorizer());
    const sent: ProposeStateInput[] = [];
    const changes: CoordinatorChange[] = [];

    const session = new ClientStateSession({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-coord-1",
    });
    session.markSourceFinished(1);
    const coordinator = createSessionCoordinator(session, {
      send: (proposal) => sent.push(proposal),
    });
    expect(coordinator.revisionFence).toBe(false);
    coordinator.subscribe((ch) => changes.push(ch));

    // 1. Batch 1 ("sent") + Batch 2 ("queued") + invalid batch ("refused")
    expect(
      coordinator.proposeOperations({
        operationId: "op-c-1",
        sourceRevision: 1,
        operations: [
          { op: "set", key: "count", value: 1 },
          { op: "set", key: "label", value: "one" },
        ],
      }),
    ).toEqual({ status: "sent" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      operationId: "op-c-1",
      sourceRevision: 1,
      expectedRevision: 0,
    });

    expect(
      coordinator.proposeOperations({
        operationId: "op-c-2",
        sourceRevision: 1,
        operations: [{ op: "set", key: "count", value: 2 }],
      }),
    ).toEqual({ status: "queued" });
    expect(sent).toHaveLength(1);

    expect(
      coordinator.proposeOperations({
        operationId: "op-c-bad",
        sourceRevision: 1,
        operations: [{ op: "set", key: "__proto__", value: 1 }],
      }).status,
    ).toBe("refused");

    expect(coordinator.view()).toEqual({
      confirmedRevision: 0,
      confirmed: {},
      shown: { count: 2, label: "one" },
      requests: [
        {
          operationId: "op-c-1",
          state: "sent",
          expectedRevision: 0,
          operations: [
            { op: "set", key: "count", value: 1 },
            { op: "set", key: "label", value: "one" },
          ],
          attempts: 1,
        },
        {
          operationId: "op-c-2",
          state: "queued",
          expectedRevision: null,
          operations: [{ op: "set", key: "count", value: 2 }],
          attempts: 0,
        },
      ],
    });

    // 2. Own-commit echo (`cause`) reduces identically to accepted, emits `view` (never `dropped`), and promotes `op-c-2` once!
    const commit1 = engine.proposeState("viewer:alice", sent[0]!);
    expect(commit1.kind).toBe("accepted");
    session.applyAuthoritativePush(1, { count: 1, label: "one" }, IDENTITY, {
      cause: {
        actorId: "viewer:alice",
        clientSessionId: "sess-coord-1",
        operationId: "op-c-1",
        baseRevision: 0,
      },
    });
    expect(changes.some((c) => c.type === "dropped")).toBe(false);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      operationId: "op-c-2",
      sourceRevision: 1,
      expectedRevision: 1,
    });

    // 3. `op-c-2` becomes uncertain; queue `op-c-3` behind it; switch sourceRevision `1 -> 2`:
    //    - unsent `op-c-3` is dropped with its body in `CoordinatorChange(type="dropped")` and NEVER sent;
    //    - `retry("op-c-2")` re-sends the EXACT frozen `sourceRevision: 1` envelope (same ID, same base, same body)!
    expect(
      coordinator.proposeOperations({
        operationId: "op-c-3",
        sourceRevision: 1,
        operations: [{ op: "set", key: "count", value: 3 }],
      }),
    ).toEqual({ status: "queued" });

    expect(coordinator.retry("op-c-2")).toBe(false); // Not uncertain yet!
    session.markInFlightUncertain("504 gateway timeout");
    expect(changes.some((c) => c.type === "uncertain" && c.operationId === "op-c-2" && c.attempts === 1)).toBe(true);
    expect(coordinator.view().requests[0]?.state).toBe("uncertain");

    session.markSourceFinished(2);
    const dropEvents = changes.filter((c): c is Extract<CoordinatorChange, { type: "dropped" }> => c.type === "dropped");
    expect(dropEvents.length).toBeGreaterThanOrEqual(1);
    expect(dropEvents[dropEvents.length - 1]!.requests.map((r) => r.operationId)).toEqual(["op-c-2", "op-c-3"]);
    expect(coordinator.view().shown).toEqual({ count: 1, label: "one" });

    expect(coordinator.retry("op-c-3")).toBe(false); // Unsent queued request was dropped on source switch!
    expect(coordinator.retry("op-c-2")).toBe(true);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toBe(sent[1]);
    expect(sent[2]!.sourceRevision).toBe(1);
    expect(coordinator.view().requests[0]?.attempts).toBe(2);

    // Late receipt for `op-c-2` settles `confirmed` at rev 2 and NEVER resurrects `op-c-3`!
    const commit2 = engine.proposeState("viewer:alice", sent[2]!);
    session.applyServerOutcome(commit2);
    expect(coordinator.view()).toEqual({
      confirmedRevision: 2,
      confirmed: { count: 2, label: "one" },
      shown: { count: 2, label: "one" },
      requests: [],
    });
    expect(sent).toHaveLength(3);
  });

  it("delivers send(A) once when adapter.proposeOperations(B) promotes an earlier deferOutbound request A, preserves session.revisionFence on asStateCoordinator(), and prevents terminal executionStatus regression (Cody 9289786c & ff40f69d)", () => {
    const engine = makeEngine(makeOpenAuthorizer());
    const sent: ProposeStateInput[] = [];
    const defaultFenceSession = new ClientStateSession({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-def-fence-off",
    });
    expect(defaultFenceSession.asStateCoordinator().revisionFence).toBe(false);
    expect(defaultFenceSession.asStateCoordinator({ revisionFence: true }).revisionFence).toBe(true);

    const session = new ClientStateSession({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-def-a-b",
      revisionFence: true,
    });
    session.markSourceFinished(1);
    const coordinator = session.asStateCoordinator({
      send: (proposal) => sent.push(proposal),
    });
    // `asStateCoordinator()` without an explicit override MUST reflect `session.revisionFence` (`true`), and explicit false override flips it!
    expect(coordinator.revisionFence).toBe(true);
    const overriddenOff = new ClientStateSession({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-def-fence-override",
      revisionFence: true,
    });
    expect(overriddenOff.asStateCoordinator({ revisionFence: false }).revisionFence).toBe(false);

    // 1. Enqueue `op-A` with `deferOutbound: true` -> nothing sent yet, `A` sits at queue head
    const resA = session.proposeOperations([{ op: "set", key: "step", value: "A" }], {
      operationId: "op-A",
      deferOutbound: true,
    });
    expect(resA).toMatchObject({ ok: true, status: "queued", outboundProposal: null });
    expect(sent).toHaveLength(0);
    expect(coordinator.view().requests).toEqual([
      {
        operationId: "op-A",
        state: "queued",
        expectedRevision: null,
        operations: [{ op: "set", key: "step", value: "A" }],
        attempts: 0,
      },
    ]);

    // 2. Submit `op-B` via `asStateCoordinator({ send })` -> `B` returns `{ status: "queued" }`,
    //    AND `op-A` transitions to `sent` and MUST invoke `send(A)` exactly once!
    const resB = coordinator.proposeOperations({
      operationId: "op-B",
      sourceRevision: 1,
      operations: [{ op: "set", key: "step", value: "B" }],
    });
    expect(resB).toEqual({ status: "queued" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      operationId: "op-A",
      sourceRevision: 1,
      expectedRevision: 0,
      operations: [{ op: "set", key: "step", value: "A" }],
    });
    expect(coordinator.view().shown).toEqual({ step: "B" });
    expect(coordinator.view().requests.map((r) => [r.operationId, r.state])).toEqual([
      ["op-A", "sent"],
      ["op-B", "queued"],
    ]);

    // 3. Settling `op-A` promotes and sends `op-B` on revision 1, converging cleanly to `{ step: "B" }`
    const outA = engine.proposeState("viewer:alice", sent[0]!);
    expect(outA.kind).toBe("accepted");
    session.applyServerOutcome(outA);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      operationId: "op-B",
      sourceRevision: 1,
      expectedRevision: 1,
      operations: [{ op: "set", key: "step", value: "B" }],
    });

    const outB = engine.proposeState("viewer:alice", sent[1]!);
    expect(outB.kind).toBe("accepted");
    session.applyServerOutcome(outB);
    expect(coordinator.view()).toEqual({
      confirmedRevision: 2,
      confirmed: { step: "B" },
      shown: { step: "B" },
      requests: [],
    });

    // 4. Execution result state machine: reject invalid status strings and NEVER regress terminal `succeeded` / `failed` back to `running` even at higher `resultRevision`!
    const tok = session.mintActivationToken({ allowedAction: "reply", nowMs: 100 });
    const enq = session.enqueueActionWithGesture({
      action: "reply",
      payload: { text: "ok" },
      requestId: "req-term-1",
      activationToken: tok,
      nowMs: 100,
    });
    expect(enq.ok && enq.status === "ready").toBe(true);

    const invalidEnum = session.applyActionExecutionResult({
      identity: IDENTITY,
      requestId: "req-term-1",
      sourceRevision: 1,
      resultRevision: 1,
      status: "queued" as unknown as "running",
    });
    expect(invalidEnum).toEqual({ accepted: false, matchesCurrentSource: false });

    expect(
      session.applyActionExecutionResult({
        identity: IDENTITY,
        requestId: "req-term-1",
        sourceRevision: 1,
        resultRevision: 1,
        status: "running",
      }),
    ).toEqual({ accepted: true, matchesCurrentSource: true });

    expect(
      session.applyActionExecutionResult({
        identity: IDENTITY,
        requestId: "req-term-1",
        sourceRevision: 1,
        resultRevision: 2,
        status: "succeeded",
        result: { done: true },
      }),
    ).toEqual({ accepted: true, matchesCurrentSource: true });

    // Late/buggy `running` (or `failed`) at higher `resultRevision` MUST be rejected and preserve terminal `succeeded`!
    expect(
      session.applyActionExecutionResult({
        identity: IDENTITY,
        requestId: "req-term-1",
        sourceRevision: 1,
        resultRevision: 3,
        status: "running",
      }),
    ).toEqual({ accepted: false, matchesCurrentSource: false });
    expect(
      session.applyActionExecutionResult({
        identity: IDENTITY,
        requestId: "req-term-1",
        sourceRevision: 1,
        resultRevision: 4,
        status: "failed",
        error: "late fail",
      }),
    ).toEqual({ accepted: false, matchesCurrentSource: false });
    expect(session.getActionStatus("req-term-1")).toMatchObject({
      status: "succeeded",
      executionStatus: "succeeded",
      resultRevision: 2,
      result: { done: true },
    });

    // Terminal `failed` -> `running` at higher `resultRevision` MUST also be rejected!
    const tok2 = session.mintActivationToken({ allowedAction: "reply", nowMs: 200 });
    expect(
      session.enqueueActionWithGesture({
        action: "reply",
        payload: { text: "fail-case" },
        requestId: "req-term-2",
        activationToken: tok2,
        nowMs: 200,
      }),
    ).toMatchObject({ ok: true, status: "ready" });
    expect(
      session.applyActionExecutionResult({
        identity: IDENTITY,
        requestId: "req-term-2",
        sourceRevision: 1,
        resultRevision: 1,
        status: "failed",
        error: "boom",
      }),
    ).toEqual({ accepted: true, matchesCurrentSource: true });
    expect(
      session.applyActionExecutionResult({
        identity: IDENTITY,
        requestId: "req-term-2",
        sourceRevision: 1,
        resultRevision: 2,
        status: "running",
      }),
    ).toEqual({ accepted: false, matchesCurrentSource: false });
    expect(session.getActionStatus("req-term-2")).toMatchObject({
      status: "failed",
      executionStatus: "failed",
      resultRevision: 1,
      error: "boom",
    });
  });
});
