import { describe, expect, it } from "vitest";
import {
  AuthoritativeStateEngine,
  attachDomActivation,
  buildSurfaceAgentContext,
  buildSurfaceAgentContextList,
  createSurfaceHostBridge,
  detectEngineSnapshotFormat,
  isActionDenialCode,
  isStateDenialCode,
  migrateLegacyEngineSnapshot,
  migrateLegacyV1SnapshotToV2,
  resolveAgentSurfaceAccess,
  tryBuildSurfaceAgentContext,
} from "../src";
import type {
  BridgeActionEffect,
  BridgeFrameResultLike,
  BridgeInteractionOutcomeEvent,
  BridgeResultReceipt,
  BridgeStateEffect,
  BridgeStateReceipt,
  DomActivationElementLike,
  DomActivationEventLike,
  EmitActionInput,
  EmitActionOutcome,
  HostAuthorizer,
  ProposeStateInput,
  ProposeStateOutcome,
  SourceAuthority,
  SurfaceIdentity,
} from "../src";

const IDENTITY: SurfaceIdentity = {
  scopeId: "channel-1",
  surfaceId: "ui-weekly",
  surfaceGeneration: 1,
  stateSchemaVersion: 1,
};

const AUTHORIZER: HostAuthorizer = {
  canRead: (actorId, id) => id.scopeId === "channel-1" && actorId !== "intruder",
  canWrite: (actorId, id) => id.scopeId === "channel-1" && actorId !== "readonly-viewer",
  canEmitAction: (actorId, id) => id.scopeId === "channel-1" && actorId !== "readonly-viewer",
};

function makeFrameResult(
  status: string,
  frameRevision: number,
  effects: BridgeFrameResultLike["effects"] = [],
  opts?: { sourceRevision?: number; runtimeEpoch?: number; stateRevision?: number },
): BridgeFrameResultLike {
  return {
    changed: true,
    status,
    frame: {
      envelope: {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        sourceRevision: opts?.sourceRevision ?? 1,
        stateRevision: opts?.stateRevision ?? 0,
        runtimeEpoch: opts?.runtimeEpoch ?? 1,
        frameRevision,
      },
    },
    effects,
  };
}

const SOURCE_V1: SourceAuthority = {
  current: () => 1,
};

describe("createSurfaceHostBridge & attachDomActivation", () => {
  it("coalesces multi-key proposeState + emitAction from a single dispatch into atomic saveOperations", async () => {
    const engine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: SOURCE_V1 });
    const stateCalls: ProposeStateInput[] = [];
    const actionCalls: Array<{ input: EmitActionInput; frameRevision: number }> = [];
    const outcomes: BridgeInteractionOutcomeEvent[] = [];

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-atomic-00000001",
      onInteractionOutcome: (ev) => outcomes.push(ev),
      transport: {
        async sendStateProposal(input) {
          stateCalls.push(input);
          return engine.proposeState("viewer:alice", input);
        },
        async sendAction(input, gesture) {
          actionCalls.push({ input, frameRevision: gesture.frameRevision });
          return engine.emitAction("viewer:alice", input);
        },
      },
    });

    // Surface finishes loading at frameRevision 3
    bridge.onResult(makeFrameResult("ready", 3), "finish");

    // Authentic user click on frameRevision 3
    bridge.notifyTrustedGesture();

    // Guest handler mutates TWO shared keys (`savedNote` + `submitted`) AND calls `raft.reply`,
    // producing optimistic frameRevision 4 on the dispatch result:
    const proposeEffect: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "guest-op-1",
      baseRevision: 0,
      operations: [
        { op: "set", key: "savedNote", value: "All green" },
        { op: "set", key: "submitted", value: true },
      ],
    };
    const actionEffect: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "guest-req-1",
      expectedStateRevision: 0,
      payload: { text: "Weekly summary submitted" },
    };

    const dispatchResult = makeFrameResult("ready", 4, [proposeEffect, actionEffect]);
    bridge.onResult(dispatchResult, "dispatch");

    const stateReceipts: BridgeStateReceipt[] = [];
    const actionReceipts: BridgeResultReceipt[] = [];

    bridge.adapters.proposeState(proposeEffect, (r) => stateReceipts.push(r));
    bridge.adapters.emitAction!(actionEffect, (r) => actionReceipts.push(r));

    await new Promise((r) => setTimeout(r, 0));

    // Zero separate /state HTTP calls — committed atomically via `sendAction` with `saveOperations`!
    expect(stateCalls).toHaveLength(0);
    expect(actionCalls).toHaveLength(1);
    expect(actionCalls[0]!.frameRevision).toBe(3);
    expect(actionCalls[0]!.input.saveOperations?.operations).toEqual([
      { op: "set", key: "savedNote", value: "All green" },
      { op: "set", key: "submitted", value: true },
    ]);

    expect(stateReceipts).toEqual([
      {
        surfaceId: "ui-weekly",
        surfaceGeneration: 1,
        type: "accepted",
        operationId: "guest-op-1",
        revision: 1,
        state: { savedNote: "All green", submitted: true },
      },
    ]);
    expect(actionReceipts).toEqual([
      {
        surfaceId: "ui-weekly",
        surfaceGeneration: 1,
        requestId: "guest-req-1",
        status: "queued for the agent",
        committedStateRevision: 1,
        state: { savedNote: "All green", submitted: true },
      },
    ]);

    // Both outcomes share the exact same monotonic `dispatchSeq`
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]!.dispatchSeq).toBe(outcomes[1]!.dispatchSeq);
    expect(outcomes.map((o) => `${o.kind}:${o.result}`)).toEqual(["write:saved", "action:sent"]);
    bridge.dispose();
  });

  it("handles synchronous state receipt re-entry mid-effects without STALE_ACTIVATION_TOKEN and aborts action when write is denied", async () => {
    const actionCalls: EmitActionInput[] = [];
    let shouldDenyWrite = true;

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-reentry-000001",
      transport: {
        atomicSaveWithAction: false,
        async sendStateProposal(input): Promise<ProposeStateOutcome> {
          if (shouldDenyWrite) {
            return {
              kind: "denied",
              identity: IDENTITY,
              code: "LIMIT_EXCEEDED",
              message: "Quota reached",
              operationId: input.operationId,
            };
          }
          return {
            kind: "accepted",
            identity: IDENTITY,
            revision: input.expectedRevision + 1,
            state: { note: "ok", done: true },
            operationId: input.operationId,
          };
        },
        async sendAction(input): Promise<EmitActionOutcome> {
          actionCalls.push(input);
          return {
            kind: "receipt",
            identity: IDENTITY,
            actionId: "act_1",
            requestId: input.requestId,
            committedStateRevision: input.expectedStateRevision,
            state: { note: "ok", done: true },
            status: "queued",
          };
        },
      },
    });

    bridge.onResult(makeFrameResult("ready", 3), "finish");

    // 1. Pre-flight denial (e.g. oversized state) synchronously re-enters `onResult(..., "state")` at frame 5
    //    BEFORE `handleEffect` reaches `emitAction` in the same loop!
    bridge.notifyTrustedGesture();
    const oversizedPropose: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "op-oversized",
      baseRevision: 0,
      operations: [{ op: "set", key: "huge", value: "x".repeat(80_000) }],
    };
    const pairedAction1: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-aborted-1",
      expectedStateRevision: 0,
      payload: { text: "submit" },
    };

    bridge.onResult(makeFrameResult("ready", 4, [oversizedPropose, pairedAction1]), "dispatch");

    const stateReceipts1: BridgeStateReceipt[] = [];
    const actionReceipts1: BridgeResultReceipt[] = [];

    // Simulate SproutSurface synchronous re-entry inside `reply`:
    bridge.adapters.proposeState(oversizedPropose, (r) => {
      stateReceipts1.push(r);
      bridge.onResult(makeFrameResult("ready", 5), "state");
    });
    bridge.adapters.emitAction!(pairedAction1, (r) => actionReceipts1.push(r));

    expect(stateReceipts1[0]).toMatchObject({ type: "denied", code: "PAYLOAD_TOO_LARGE" });
    // Action MUST be aborted as WRITE_NOT_SAVED (never STALE_ACTIVATION_TOKEN, and never sent!)
    expect(actionReceipts1).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "req-aborted-1",
        status: "not sent: WRITE_NOT_SAVED",
      },
    ]);
    expect(actionCalls).toHaveLength(0);

    // 2. Server-side write denial in split mode (`atomicSaveWithAction: false`) also aborts the waiting action
    bridge.notifyTrustedGesture();
    const serverDeniedPropose: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "op-server-deny",
      baseRevision: 0,
      operations: [{ op: "set", key: "note", value: "hi" }],
    };
    const pairedAction2: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-aborted-2",
      expectedStateRevision: 0,
      payload: { text: "submit 2" },
    };

    bridge.onResult(makeFrameResult("ready", 6, [serverDeniedPropose, pairedAction2]), "dispatch");
    const actionReceipts2: BridgeResultReceipt[] = [];
    bridge.adapters.proposeState(serverDeniedPropose, () => {
      bridge.onResult(makeFrameResult("ready", 7), "state");
    });
    bridge.adapters.emitAction!(pairedAction2, (r) => actionReceipts2.push(r));
    await new Promise((r) => setTimeout(r, 0));

    expect(actionReceipts2).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "req-aborted-2",
        status: "not sent: WRITE_NOT_SAVED",
      },
    ]);
    expect(actionCalls).toHaveLength(0);

    // 3. When split-mode write succeeds (even with re-entrant `onResult(..., "state")` advancing frame to 9),
    //    the paired action proceeds with `expectedStateRevision: 1` and NO `STALE_ACTIVATION_TOKEN`!
    shouldDenyWrite = false;
    bridge.notifyTrustedGesture();
    const goodPropose: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "op-good-split",
      baseRevision: 0,
      operations: [
        { op: "set", key: "note", value: "ok" },
        { op: "set", key: "done", value: true },
      ],
    };
    const pairedAction3: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-good-3",
      expectedStateRevision: 0,
      payload: { text: "submit 3" },
    };

    bridge.onResult(makeFrameResult("ready", 8, [goodPropose, pairedAction3]), "dispatch");
    const actionReceipts3: BridgeResultReceipt[] = [];
    bridge.adapters.proposeState(goodPropose, () => {
      bridge.onResult(makeFrameResult("ready", 9, [], { stateRevision: 1 }), "state");
    });
    bridge.adapters.emitAction!(pairedAction3, (r) => actionReceipts3.push(r));
    await new Promise((r) => setTimeout(r, 10));

    expect(actionCalls).toHaveLength(1);
    expect(actionCalls[0]!.expectedStateRevision).toBe(1);
    expect(actionReceipts3[0]?.status).toBe("queued for the agent");
    bridge.dispose();
  });

  it("never leaks gesture credentials to a second click, duplicate action in one click, timer tick, or untrusted DOM event", async () => {
    let sentActions = 0;
    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      sessionInstanceId: "sess-gesture-000001",
      transport: {
        async sendStateProposal(input) {
          return { kind: "accepted", identity: IDENTITY, revision: 1, state: {}, operationId: input.operationId };
        },
        async sendAction(input) {
          sentActions += 1;
          return {
            kind: "receipt",
            identity: IDENTITY,
            actionId: `act_${sentActions}`,
            requestId: input.requestId,
            committedStateRevision: 0,
            state: {},
            status: "queued",
          };
        },
      },
    });

    const listeners = new Map<string, (e: DomActivationEventLike) => void>();
    const fakeElement: DomActivationElementLike = {
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      removeEventListener(type) {
        listeners.delete(type);
      },
    };
    const detach = attachDomActivation(bridge, fakeElement);
    bridge.onResult(makeFrameResult("ready", 2), "finish");

    // 1. Untrusted synthetic click (`isTrusted: false`) mints NO token
    listeners.get("click")!({ isTrusted: false, type: "click", button: 0 });
    const untrustedAction: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-untrusted",
      expectedStateRevision: 0,
      payload: { text: "forged" },
    };
    bridge.onResult(makeFrameResult("ready", 2, [untrustedAction]), "dispatch");
    const receipts: BridgeResultReceipt[] = [];
    bridge.adapters.emitAction!(untrustedAction, (r) => receipts.push(r));
    expect(receipts.pop()?.status).toBe("not sent: USER_ACTIVATION_REQUIRED");
    expect(sentActions).toBe(0);

    // 2. One trusted click with TWO `emitAction` calls: first succeeds, second is refused as STALE_ACTIVATION_TOKEN
    listeners.get("pointerdown")!({ isTrusted: true, type: "pointerdown", button: 0 });
    const a1: BridgeActionEffect = { ...untrustedAction, requestId: "req-first" };
    const a2: BridgeActionEffect = { ...untrustedAction, requestId: "req-second" };
    bridge.onResult(makeFrameResult("ready", 3, [a1, a2]), "dispatch");
    bridge.adapters.emitAction!(a1, (r) => receipts.push(r));
    bridge.adapters.emitAction!(a2, (r) => receipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(Object.fromEntries(receipts.map((r) => [r.requestId, r.status]))).toEqual({
      "req-first": "queued for the agent",
      "req-second": "not sent: STALE_ACTIVATION_TOKEN",
    });
    expect(sentActions).toBe(1);
    receipts.length = 0;

    // 3. Subsequent dispatch without a new gesture cannot borrow the prior click
    const a3: BridgeActionEffect = { ...untrustedAction, requestId: "req-no-gesture-2" };
    bridge.onResult(makeFrameResult("ready", 3, [a3]), "dispatch");
    bridge.adapters.emitAction!(a3, (r) => receipts.push(r));
    expect(receipts.pop()?.status).toBe("not sent: USER_ACTIVATION_REQUIRED");

    // 4. Timer `tick` emitting `emitAction` is refused even if a gesture happened just before `tick`
    listeners.get("keydown")!({ isTrusted: true, type: "keydown", key: "Enter" });
    const tickAction: BridgeActionEffect = { ...untrustedAction, requestId: "req-from-timer" };
    bridge.onResult(makeFrameResult("ready", 4, [tickAction]), "tick");
    bridge.adapters.emitAction!(tickAction, (r) => receipts.push(r));
    expect(receipts.pop()?.status).toBe("not sent: USER_ACTIVATION_REQUIRED");
    expect(sentActions).toBe(1);

    detach();
    expect(listeners.size).toBe(0);
    bridge.dispose();
  });

  it("supports uncertainAfterMs timeout, same-operationId retryState(), revision 0 push filtering, and own-echo dedup", async () => {
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;
    let resolveFirstAttempt!: (outcome: ProposeStateOutcome) => void;
    const sentProposals: ProposeStateInput[] = [];
    let pushHandler: ((push: { identity: SurfaceIdentity; revision: number; state: { count: number }; origin?: { actorId?: string; operationId: string } }) => void) | null = null;

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:bob",
      sessionInstanceId: "sess-uncertain-0001",
      uncertainAfterMs: 5_000,
      scheduler: {
        setTimer(cb) {
          const id = nextTimerId++;
          timers.set(id, cb);
          return id;
        },
        clearTimer(id) {
          timers.delete(id as number);
        },
      },
      transport: {
        sendStateProposal(input) {
          sentProposals.push(input);
          if (sentProposals.length === 1) {
            return new Promise<ProposeStateOutcome>((resolve) => {
              resolveFirstAttempt = resolve;
            });
          }
          return Promise.resolve({
            kind: "accepted",
            identity: IDENTITY,
            revision: 1,
            state: { count: 1 },
            operationId: input.operationId,
          });
        },
        subscribeStatePush(listener) {
          pushHandler = listener;
          return () => {
            pushHandler = null;
          };
        },
      },
    });

    const pushedSnapshots: BridgeStateReceipt[] = [];
    bridge.adapters.subscribeState(IDENTITY.surfaceId, (r) => pushedSnapshots.push(r));
    bridge.onResult(makeFrameResult("ready", 1), "finish");

    const op: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "op-slow-1",
      baseRevision: 0,
      operations: [{ op: "set", key: "count", value: 1 }],
    };
    bridge.onResult(makeFrameResult("ready", 2, [op]), "dispatch");
    const receipts: BridgeStateReceipt[] = [];
    bridge.adapters.proposeState(op, (r) => receipts.push(r));

    // A revision=0 push while `op-slow-1` is in flight MUST NOT cancel it or emit a snapshot receipt
    pushHandler!({ identity: IDENTITY, revision: 0, state: { count: 0 } });
    expect(pushedSnapshots).toHaveLength(0);
    expect(bridge.session.inFlightStatus).toBe("in-flight");

    // Fire the 5000ms uncertain deadline
    for (const cb of Array.from(timers.values())) cb();
    expect(bridge.session.inFlightStatus).toBe("uncertain");
    expect(receipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "uncertain",
        operationId: "op-slow-1",
        reason: "No response within 5000ms",
      },
    ]);

    // Even after a sourceRevision switch to 2, `retryState()` re-sends the exact frozen sourceRevision=1 proposal!
    bridge.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 2, runtimeEpoch: 2 }), "finish");
    const retryReceipts: BridgeStateReceipt[] = [];
    bridge.adapters.proposeState(op, (r) => retryReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));

    expect(sentProposals).toHaveLength(2);
    expect(sentProposals[1]).toEqual(sentProposals[0]);
    expect(retryReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "accepted",
        operationId: "op-slow-1",
        revision: 1,
        state: { count: 1 },
      },
    ]);

    // Own-echo push for `op-slow-1` is ignored; stale first attempt resolving later is ignored
    pushHandler!({
      identity: IDENTITY,
      revision: 1,
      state: { count: 1 },
      origin: { actorId: "viewer:bob", operationId: "op-slow-1" },
    });
    resolveFirstAttempt({
      kind: "accepted",
      identity: IDENTITY,
      revision: 1,
      state: { count: 1 },
      operationId: "op-slow-1",
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(pushedSnapshots).toHaveLength(0);

    // Genuine foreign push at revision 2 IS delivered to `subscribeState`
    pushHandler!({
      identity: IDENTITY,
      revision: 2,
      state: { count: 99 },
      origin: { actorId: "viewer:carol", operationId: "op-carol-2" },
    });
    expect(pushedSnapshots).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        revision: 2,
        state: { count: 99 },
      },
    ]);
    bridge.dispose();
  });
});

describe("buildSurfaceAgentContext & resolveAgentSurfaceAccess", () => {
  it("enforces exact final serialized JSON UTF-8 byte budget (including escapes & metadata) and reports omitted fields", () => {
    const encoder = new TextEncoder();
    const engine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: SOURCE_V1 });
    engine.proposeState("viewer:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "op-ctx-1",
      operations: [
        { op: "init", initialState: { alpha: "short", beta: "quote:\" newline:\n emoji:😀".repeat(25), gamma: "tail".repeat(60) } },
      ],
    });

    // Unauthorized actor is denied even when `ownSurfaceId` is null (`readOnly` never grants access!)
    const denied = tryBuildSurfaceAgentContext({
      engine,
      actorId: "intruder",
      identity: IDENTITY,
      sourceRevision: 1,
      ownSurfaceId: null,
    });
    expect(denied).toEqual({
      ok: false,
      code: "FORBIDDEN",
      message: expect.stringContaining("read permission"),
    });

    // Tight byte cap (900 UTF-8 bytes) with multi-byte + heavily JSON-escaped strings
    const entry = buildSurfaceAgentContext({
      engine,
      actorId: "agent:kate",
      identity: IDENTITY,
      sourceRevision: 2,
      messageSeq: 42,
      ownSurfaceId: "other-surface",
      source: 'export default function Demo() { return <Text>{"你好😀\\n\\"escaped\\""}</Text>; }\n'.repeat(20),
      maxBytes: 900,
    });

    const actualUtf8Bytes = encoder.encode(JSON.stringify(entry)).byteLength;
    expect(entry.serializedBytes).toBe(actualUtf8Bytes);
    expect(actualUtf8Bytes).toBeLessThanOrEqual(900);
    expect(entry.isBoundTarget).toBe(false);
    expect(entry.readOnly).toBe(true);
    expect(entry.untrustedDataNotice).toBe("UNTRUSTED_GUEST_STATE_DATA");
    expect(entry.sourceTruncated).toBe(true);
    expect(entry.omittedSourceChars).toBeGreaterThan(0);
    expect(entry.stateTruncated).toBe(true);
    expect(entry.omittedStateKeys.length).toBeGreaterThan(0);

    // Multi-surface list prioritizes `ownSurfaceId` and stays strictly within `maxTotalBytes`
    const list = buildSurfaceAgentContextList({
      ownSurfaceId: "ui-target",
      maxTotalBytes: 1_200,
      items: [
        {
          identity: { ...IDENTITY, surfaceId: "ui-older-1" },
          sourceRevision: 1,
          stateRevision: 1,
          state: { big: "x".repeat(600) },
          source: "export default () => <Text>older 1</Text>;",
        },
        {
          identity: { ...IDENTITY, surfaceId: "ui-target" },
          sourceRevision: 3,
          stateRevision: 2,
          state: { ok: true },
          source: "export default () => <Text>bound target</Text>;",
        },
        {
          identity: { ...IDENTITY, surfaceId: "ui-older-2" },
          sourceRevision: 1,
          stateRevision: 1,
          state: { extra: "y".repeat(600) },
          source: "export default () => <Text>older 2</Text>;",
        },
      ],
    });

    const listActualBytes = encoder.encode(JSON.stringify(list)).byteLength;
    expect(list.serializedBytes).toBe(listActualBytes);
    expect(listActualBytes).toBeLessThanOrEqual(1_200);
    expect(list.surfaces[0]?.identity.surfaceId).toBe("ui-target");
    expect(list.surfaces[0]?.isBoundTarget).toBe(true);
    expect(list.omittedSurfaceIds.length).toBeGreaterThan(0);
    expect(list.truncated).toBe(true);
  });

  it("enforces scope lookup for read and bound-surface-only guard for write in resolveAgentSurfaceAccess", () => {
    const otherInScope: SurfaceIdentity = { ...IDENTITY, surfaceId: "ui-other" };
    const foreignScope: SurfaceIdentity = { ...IDENTITY, scopeId: "channel-secret", surfaceId: "ui-secret" };
    const lookup = (id: string) =>
      id === "ui-other" ? otherInScope : id === "ui-secret" ? foreignScope : null;

    // Read bound surface by default
    expect(
      resolveAgentSurfaceAccess({
        mode: "read",
        scopeId: "channel-1",
        boundSurface: IDENTITY,
        lookupInScope: lookup,
      }),
    ).toEqual({ ok: true, identity: IDENTITY });

    // Read another surface in the same scope
    expect(
      resolveAgentSurfaceAccess({
        mode: "read",
        scopeId: "channel-1",
        requestedSurfaceId: "ui-other",
        boundSurface: IDENTITY,
        lookupInScope: lookup,
      }),
    ).toEqual({ ok: true, identity: otherInScope });

    // Cross-scope read is FORBIDDEN
    expect(
      resolveAgentSurfaceAccess({
        mode: "read",
        scopeId: "channel-1",
        requestedSurfaceId: "ui-secret",
        boundSurface: IDENTITY,
        lookupInScope: lookup,
      }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });

    // Write to unbound surface in same scope is FORBIDDEN
    expect(
      resolveAgentSurfaceAccess({
        mode: "write",
        scopeId: "channel-1",
        requestedSurfaceId: "ui-other",
        boundSurface: IDENTITY,
        lookupInScope: lookup,
      }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });

    // Write when no surface is bound to turn is FORBIDDEN
    expect(
      resolveAgentSurfaceAccess({
        mode: "write",
        scopeId: "channel-1",
        requestedSurfaceId: "ui-weekly",
        boundSurface: null,
        lookupInScope: lookup,
      }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });

    // Write to exact bound surface succeeds
    expect(
      resolveAgentSurfaceAccess({
        mode: "write",
        scopeId: "channel-1",
        requestedSurfaceId: "ui-weekly",
        boundSurface: IDENTITY,
        lookupInScope: lookup,
      }),
    ).toEqual({ ok: true, identity: IDENTITY });
  });
});

describe("detectEngineSnapshotFormat & migrateLegacyV1SnapshotToV2", () => {
  const legacySnapshotObj = {
    actionSeq: 2,
    outbox: [
      {
        actionId: "act_2",
        requestId: "req-save-submit-2",
        actorId: "viewer:alice",
        identity: IDENTITY,
        sourceRevision: 1,
        action: "reply",
        payload: { text: "ship it" },
        committedStateRevision: 2,
        stateSnapshot: { count: 1, note: "ready" },
      },
    ],
    records: [
      {
        tupleKey: JSON.stringify([IDENTITY.scopeId, IDENTITY.surfaceId]),
        surfaceGeneration: 1,
        stateSchemaVersion: 1,
        revision: 2,
        state: { count: 1, note: "ready" },
        updatedByActor: "viewer:alice",
        opResults: [
          [
            JSON.stringify(["viewer:alice", "op-init-1"]),
            {
              fingerprint: JSON.stringify({
                actorId: "viewer:alice",
                identity: IDENTITY,
                sourceRevision: 1,
                expectedRevision: 0,
                operations: [{ op: "init", initialState: { count: 1, note: "" } }],
              }),
              outcome: {
                kind: "accepted",
                identity: IDENTITY,
                revision: 1,
                state: { count: 1, note: "" },
                operationId: "op-init-1",
              },
            },
          ],
          [
            JSON.stringify(["viewer:alice", "op-save-2"]),
            {
              fingerprint: JSON.stringify({
                actorId: "viewer:alice",
                identity: IDENTITY,
                sourceRevision: 1,
                expectedRevision: 1,
                operations: [{ op: "set", key: "note", value: "ready" }],
              }),
              outcome: {
                kind: "accepted",
                identity: IDENTITY,
                revision: 2,
                state: { count: 1, note: "ready" },
                operationId: "op-save-2",
              },
            },
          ],
        ],
        actionReceipts: [
          [
            JSON.stringify(["viewer:alice", "req-done-1"]),
            {
              fingerprint: JSON.stringify({
                actorId: "viewer:alice",
                identity: IDENTITY,
                sourceRevision: 1,
                action: "reply",
                expectedStateRevision: 1,
                payload: { text: "first ping" },
                saveOperations: null,
              }),
              outcome: {
                kind: "receipt",
                actionId: "act_1",
                requestId: "req-done-1",
                committedStateRevision: 1,
                state: { count: 1, note: "" },
                status: "queued",
              },
            },
          ],
          [
            JSON.stringify(["viewer:alice", "req-save-submit-2"]),
            {
              fingerprint: JSON.stringify({
                actorId: "viewer:alice",
                identity: IDENTITY,
                sourceRevision: 1,
                action: "reply",
                expectedStateRevision: 1,
                payload: { text: "ship it" },
                saveOperations: {
                  operationId: "op-save-2",
                  operations: [{ op: "set", key: "note", value: "ready" }],
                },
              }),
              outcome: {
                kind: "receipt",
                actionId: "act_2",
                requestId: "req-save-submit-2",
                committedStateRevision: 2,
                state: { count: 1, note: "ready" },
                status: "queued",
              },
            },
          ],
        ],
      },
    ],
  };

  it("distinguishes legacy-v1, v2, and corrupted/mixed snapshots without permissive fallback", () => {
    const legacyJson = JSON.stringify(legacySnapshotObj);
    expect(detectEngineSnapshotFormat(legacyJson)).toBe("legacy-v1");

    const migrated = migrateLegacyV1SnapshotToV2(legacyJson);
    expect(migrated.ok).toBe(true);
    if (!migrated.ok) return;

    expect(detectEngineSnapshotFormat(migrated.snapshotJson)).toBe("v2");
    // Passing an already-V2 snapshot into legacy migration is refused
    expect(migrateLegacyV1SnapshotToV2(migrated.snapshotJson).ok).toBe(false);

    // Corrupted V2 or mixed version envelope is classified as "invalid" and refused
    const mixed = JSON.stringify({ ...legacySnapshotObj, version: 2 });
    expect(detectEngineSnapshotFormat(mixed)).toBe("invalid");
    expect(migrateLegacyV1SnapshotToV2(mixed).ok).toBe(false);

    // Tampered outbox without matching actionReceipt is refused
    const orphanOutbox = JSON.stringify({
      ...legacySnapshotObj,
      outbox: [
        ...legacySnapshotObj.outbox,
        {
          ...legacySnapshotObj.outbox[0]!,
          actionId: "act_99",
          requestId: "req-missing",
        },
      ],
      actionSeq: 99,
    });
    expect(migrateLegacyV1SnapshotToV2(orphanOutbox)).toMatchObject({
      ok: false,
      error: expect.stringContaining("lacks matching surface actionReceipt"),
    });
  });

  it("preserves idempotent replays, rejects mutated intent, and keeps pending outbox & actionSeq intact after V1->V2 migration", () => {
    const migrated = migrateLegacyV1SnapshotToV2(JSON.stringify(legacySnapshotObj));
    expect(migrated.ok).toBe(true);
    if (!migrated.ok) return;

    const engine = AuthoritativeStateEngine.fromSnapshot(AUTHORIZER, migrated.snapshotJson);
    expect(engine.getOutbox()).toHaveLength(1);
    expect(engine.getOutbox()[0]?.actionId).toBe("act_2");

    // 1. Replaying historical write `op-init-1` with identical intent returns accepted at historical state (revision 1) WITHOUT advancing surface revision!
    const replayInit = engine.proposeState("viewer:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "op-init-1",
      operations: [{ op: "init", initialState: { note: "", count: 1 } }], // reversed key order canonicalizes identically!
    });
    expect(replayInit).toEqual({
      kind: "accepted",
      identity: IDENTITY,
      revision: 1,
      state: { count: 1, note: "" },
      operationId: "op-init-1",
    });
    expect(engine.readSnapshot("viewer:alice", IDENTITY)).toMatchObject({
      revision: 2,
      state: { count: 1, note: "ready" },
    });

    // 2. Replaying `op-init-1` with mutated value MUST fail with REQUEST_ID_CONFLICT
    const mutatedInit = engine.proposeState("viewer:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "op-init-1",
      operations: [{ op: "init", initialState: { count: 999, note: "" } }],
    });
    expect(mutatedInit).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });

    // 3. Replaying completed action `req-done-1` returns duplicate receipt WITHOUT re-queuing in outbox
    const replayDoneAct = engine.emitAction("viewer:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-done-1",
      expectedStateRevision: 1,
      payload: { text: "first ping" },
    });
    expect(replayDoneAct).toEqual({
      kind: "receipt",
      identity: IDENTITY,
      actionId: "act_1",
      requestId: "req-done-1",
      committedStateRevision: 1,
      state: { count: 1, note: "" },
      status: "duplicate",
    });
    expect(engine.getOutbox()).toHaveLength(1);

    // 4. Replaying atomic save-and-submit action `req-save-submit-2` returns duplicate receipt; mutating payload fails with REQUEST_ID_CONFLICT
    const replaySaveAct = engine.emitAction("viewer:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-save-submit-2",
      expectedStateRevision: 1,
      payload: { text: "ship it" },
      saveOperations: {
        operationId: "op-save-2",
        operations: [{ op: "set", key: "note", value: "ready" }],
      },
    });
    expect(replaySaveAct).toMatchObject({
      kind: "receipt",
      actionId: "act_2",
      status: "duplicate",
      committedStateRevision: 2,
    });

    const mutatedAct = engine.emitAction("viewer:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-save-submit-2",
      expectedStateRevision: 1,
      payload: { text: "different text" },
      saveOperations: {
        operationId: "op-save-2",
        operations: [{ op: "set", key: "note", value: "ready" }],
      },
    });
    expect(mutatedAct).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });

    // 5. Before host restores `SourceAuthority`, migrated engine allows reads & idempotent replays above,
    //    but refuses new writes/actions with UNSUPPORTED_CAPABILITY; once authority is bound, `act_3` commits!
    expect(engine.ackOutboxAction("act_2")).toBe(true);
    const beforeAuthority = engine.emitAction("viewer:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-new-3",
      expectedStateRevision: 2,
      payload: { text: "next turn" },
    });
    expect(beforeAuthority).toMatchObject({ kind: "denied", code: "UNSUPPORTED_CAPABILITY" });
    expect(engine.getOutbox()).toHaveLength(0);

    engine.setSourceAuthority(SOURCE_V1);
    const nextAct = engine.emitAction("viewer:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-new-3",
      expectedStateRevision: 2,
      payload: { text: "next turn" },
    });
    expect(nextAct).toMatchObject({ kind: "receipt", actionId: "act_3", status: "queued" });

    // Canonical `migrateLegacyEngineSnapshot` entry point returns `{ ok: true, snapshot }` or `{ ok: false, reason }`
    const canonicalMigrated = migrateLegacyEngineSnapshot(JSON.stringify(legacySnapshotObj));
    expect(canonicalMigrated).toEqual({ ok: true, snapshot: migrated.snapshotJson });
    expect(migrateLegacyEngineSnapshot(migrated.snapshotJson)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("cannot be migrated as legacy V1"),
    });
  });
});

describe("AuthoritativeStateEngine SourceAuthority fence (Spec v27 §35)", () => {
  it("refuses new writes, actions, save-and-submit, and agent patches with UNSUPPORTED_CAPABILITY when authority is missing or unregistered while keeping reads available and leaving zero empty records", () => {
    const noAuthorityEngine = new AuthoritativeStateEngine(AUTHORIZER);

    expect(isStateDenialCode("UNSUPPORTED_CAPABILITY")).toBe(true);
    expect(isStateDenialCode("STALE_EVENT")).toBe(true);
    expect(isActionDenialCode("UNSUPPORTED_CAPABILITY")).toBe(true);
    expect(isActionDenialCode("STALE_EVENT")).toBe(true);

    // Ordinary reads succeed on unconfigured authority
    expect(noAuthorityEngine.readSnapshot("viewer:alice", IDENTITY)).toMatchObject({
      kind: "snapshot",
      revision: 0,
      state: {},
    });
    expect(noAuthorityEngine.readStateForAgent("viewer:alice", IDENTITY)).toMatchObject({
      revision: 0,
      entries: {},
    });
    expect(noAuthorityEngine.getRequestStatus("viewer:alice", IDENTITY, "op-missing")).toMatchObject({
      kind: "status",
      status: "unknown",
      currentRevision: 0,
    });

    // Neither 0 nor 1 is defaulted when authority is omitted or returns null/undefined
    for (const candidateRev of [0, 1]) {
      expect(
        noAuthorityEngine.proposeState("viewer:alice", {
          identity: IDENTITY,
          sourceRevision: candidateRev,
          expectedRevision: 0,
          operationId: `op-unconf-${candidateRev}`,
          operations: [{ op: "init", initialState: { ready: true } }],
        }),
      ).toMatchObject({ kind: "denied", code: "UNSUPPORTED_CAPABILITY" });

      expect(
        noAuthorityEngine.emitAction("viewer:alice", {
          identity: IDENTITY,
          sourceRevision: candidateRev,
          action: "reply",
          requestId: `req-unconf-${candidateRev}`,
          expectedStateRevision: 0,
          payload: { text: "hi" },
          saveOperations: {
            operationId: `save-unconf-${candidateRev}`,
            operations: [{ op: "set", key: "draft", value: "x" }],
          },
        }),
      ).toMatchObject({ kind: "denied", code: "UNSUPPORTED_CAPABILITY" });

      expect(
        noAuthorityEngine.agentPatchState("agent:bot", {
          identity: IDENTITY,
          sourceRevision: candidateRev,
          expectedRevision: 0,
          operationId: `patch-unconf-${candidateRev}`,
          updates: { summary: "none" },
        }),
      ).toMatchObject({ kind: "denied", code: "UNSUPPORTED_CAPABILITY" });
    }

    // Zero empty surface records, zero state commits, zero outbox entries created!
    expect(JSON.parse(noAuthorityEngine.exportSnapshot())).toMatchObject({
      actionSeq: 0,
      outbox: [],
      records: [],
    });

    // Registered map where another surface exists, but `IDENTITY` is unregistered (`undefined` / `null`)
    const partialAuthority = new AuthoritativeStateEngine(AUTHORIZER, {
      sourceAuthority: {
        current: (id) => (id.surfaceId === "other-surface" ? 1 : null),
      },
    });
    expect(
      partialAuthority.proposeState("viewer:alice", {
        identity: IDENTITY,
        sourceRevision: 1,
        expectedRevision: 0,
        operationId: "op-unregistered",
        operations: [{ op: "set", key: "k", value: 1 }],
      }),
    ).toMatchObject({ kind: "denied", code: "UNSUPPORTED_CAPABILITY" });
    expect(JSON.parse(partialAuthority.exportSnapshot()).records).toEqual([]);
  });

  it("enforces exact equality against authoritative sourceRevision=2: rejects bypassed source=1 & source=3 without side effects, keeps source=1 accepted replays idempotent, and blocks relabeling or saveOperations partial commits", () => {
    const FRESH_SURFACE: SurfaceIdentity = {
      scopeId: "channel-1",
      surfaceId: "ui-fresh-v2",
      surfaceGeneration: 1,
      stateSchemaVersion: 1,
    };

    const authoritativeRevs = new Map<string, number>([
      [IDENTITY.surfaceId, 1],
      [FRESH_SURFACE.surfaceId, 2],
    ]);
    const authority: SourceAuthority = {
      current: (id) => authoritativeRevs.get(id.surfaceId) ?? null,
    };
    const engine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: authority });

    // First, on FRESH_SURFACE (authoritative = 2, no state record yet):
    // Bypassed requests at source=1 (stale) and source=3 (future) MUST fail with STALE_EVENT and create NO empty record!
    for (const wrongSource of [1, 3]) {
      expect(
        engine.proposeState("viewer:alice", {
          identity: FRESH_SURFACE,
          sourceRevision: wrongSource,
          expectedRevision: 0,
          operationId: `fresh-op-${wrongSource}`,
          operations: [{ op: "init", initialState: { v: wrongSource } }],
        }),
      ).toMatchObject({ kind: "denied", code: "STALE_EVENT" });

      expect(
        engine.emitAction("viewer:alice", {
          identity: FRESH_SURFACE,
          sourceRevision: wrongSource,
          action: "reply",
          requestId: `fresh-req-${wrongSource}`,
          expectedStateRevision: 0,
          payload: { v: wrongSource },
          saveOperations: {
            operationId: `fresh-save-${wrongSource}`,
            operations: [{ op: "set", key: "v", value: wrongSource }],
          },
        }),
      ).toMatchObject({ kind: "denied", code: "STALE_EVENT" });
    }
    expect(JSON.parse(engine.exportSnapshot()).records).toEqual([]);
    expect(engine.getOutbox()).toEqual([]);

    // Now on IDENTITY at sourceRevision = 1: accept initial write + save-and-submit action
    const committedOpV1: ProposeStateInput = {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "op-v1-accepted",
      operations: [{ op: "init", initialState: { count: 10, draft: "v1" } }],
    };
    const firstWrite = engine.proposeState("viewer:alice", committedOpV1);
    expect(firstWrite).toEqual({
      kind: "accepted",
      identity: IDENTITY,
      revision: 1,
      state: { count: 10, draft: "v1" },
      operationId: "op-v1-accepted",
    });

    const committedActV1: EmitActionInput = {
      identity: IDENTITY,
      sourceRevision: 1,
      action: "submit",
      requestId: "req-v1-accepted",
      expectedStateRevision: 1,
      payload: { reason: "confirm-v1" },
      saveOperations: {
        operationId: "save-v1-accepted",
        operations: [{ op: "set", key: "draft", value: "submitted-v1" }],
      },
    };
    const firstAct = engine.emitAction("viewer:alice", committedActV1);
    expect(firstAct).toMatchObject({
      kind: "receipt",
      actionId: "act_1",
      requestId: "req-v1-accepted",
      committedStateRevision: 2,
      state: { count: 10, draft: "submitted-v1" },
      status: "queued",
    });
    expect(engine.getOutbox()).toHaveLength(1);

    // Host publishes non-prefix source replacement: authoritative sourceRevision advances 1 -> 2!
    // Compatible state stays at revision 2 without bumping revision or clearing outbox/dedup records.
    authoritativeRevs.set(IDENTITY.surfaceId, 2);
    expect(engine.readSnapshot("viewer:alice", IDENTITY)).toMatchObject({
      revision: 2,
      state: { count: 10, draft: "submitted-v1" },
    });
    expect(engine.getOutbox()).toHaveLength(1);
    expect(engine.getOutbox()[0]?.sourceRevision).toBe(1);

    // 1. Bypassed NEW requests at source=1 (stale) and source=3 (future) — EVEN WITH exact current expectedRevision=2 —
    //    are refused with STALE_EVENT and leave state/revision/outbox completely unchanged!
    for (const wrongSource of [1, 3]) {
      expect(
        engine.proposeState("viewer:alice", {
          identity: IDENTITY,
          sourceRevision: wrongSource,
          expectedRevision: 2,
          operationId: `bypass-op-src-${wrongSource}`,
          operations: [{ op: "set", key: "count", value: 999 }],
        }),
      ).toMatchObject({ kind: "denied", code: "STALE_EVENT" });

      expect(
        engine.emitAction("viewer:alice", {
          identity: IDENTITY,
          sourceRevision: wrongSource,
          action: "submit",
          requestId: `bypass-act-src-${wrongSource}`,
          expectedStateRevision: 2,
          payload: { hijack: true },
          saveOperations: {
            operationId: `bypass-save-src-${wrongSource}`,
            operations: [{ op: "set", key: "draft", value: "hijacked" }],
          },
        }),
      ).toMatchObject({ kind: "denied", code: "STALE_EVENT" });

      expect(
        engine.agentPatchState("agent:bot", {
          identity: IDENTITY,
          sourceRevision: wrongSource,
          expectedRevision: 2,
          operationId: `bypass-patch-src-${wrongSource}`,
          updates: { count: -1 },
        }),
      ).toMatchObject({ kind: "denied", code: "STALE_EVENT" });
    }
    expect(engine.readSnapshot("viewer:alice", IDENTITY)).toMatchObject({
      revision: 2,
      state: { count: 10, draft: "submitted-v1" },
    });
    expect(engine.getOutbox()).toHaveLength(1);

    // 2. Retrying ALREADY-ACCEPTED source=1 operationId & requestId with exact original intent succeeds idempotently
    //    without bumping state revision or queuing a second outbox entry!
    const replayWriteV1 = engine.proposeState("viewer:alice", committedOpV1);
    expect(replayWriteV1).toEqual(firstWrite);

    const replayActV1 = engine.emitAction("viewer:alice", committedActV1);
    expect(replayActV1).toMatchObject({
      kind: "receipt",
      actionId: "act_1",
      requestId: "req-v1-accepted",
      committedStateRevision: 2,
      state: { count: 10, draft: "submitted-v1" },
      status: "duplicate",
    });
    expect(engine.getOutbox()).toHaveLength(1);

    // 3. Reusing the old ID while relabeling `sourceRevision: 2` OR changing payload/ops fails with REQUEST_ID_CONFLICT!
    expect(
      engine.proposeState("viewer:alice", {
        ...committedOpV1,
        sourceRevision: 2,
      }),
    ).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    expect(
      engine.emitAction("viewer:alice", {
        ...committedActV1,
        sourceRevision: 2,
      }),
    ).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });

    // 4. New requests at authoritative `sourceRevision = 2` commit cleanly!
    const writeV2 = engine.proposeState("viewer:alice", {
      identity: IDENTITY,
      sourceRevision: 2,
      expectedRevision: 2,
      operationId: "op-v2-clean",
      operations: [{ op: "set", key: "count", value: 11 }],
    });
    expect(writeV2).toMatchObject({
      kind: "accepted",
      revision: 3,
      state: { count: 11, draft: "submitted-v1" },
    });

    const patchV2 = engine.agentPatchState("agent:bot", {
      identity: IDENTITY,
      sourceRevision: 2,
      expectedRevision: 3,
      operationId: "patch-v2-clean",
      updates: { agentNote: "ack" },
    });
    expect(patchV2).toMatchObject({
      kind: "accepted",
      revision: 4,
      state: { count: 11, draft: "submitted-v1", agentNote: "ack" },
    });
  });

  it("covers both transactional orderings of source publish (1 -> 2) vs source=1 write, restart authority reload, and hostBridge cross-endpoint STALE_EVENT / UNSUPPORTED_CAPABILITY reception", async () => {
    // Order A: write(source=1) acquires host lock first, then publish(1 -> 2) runs under same lock
    {
      let hostSourceRev = 1;
      const engineA = new AuthoritativeStateEngine(AUTHORIZER, {
        sourceAuthority: { current: () => hostSourceRev },
      });
      const w1 = engineA.proposeState("viewer:alice", {
        identity: IDENTITY,
        sourceRevision: 1,
        expectedRevision: 0,
        operationId: "order-a-w1",
        operations: [{ op: "init", initialState: { step: 1 } }],
      });
      expect(w1.kind).toBe("accepted");

      // Source replacement publishes 1 -> 2: state stays at rev 1, dedup preserved
      hostSourceRev = 2;
      expect(engineA.readSnapshot("viewer:alice", IDENTITY)).toMatchObject({
        revision: 1,
        state: { step: 1 },
      });
      // Late new source=1 write after publish fails STALE_EVENT
      expect(
        engineA.proposeState("viewer:alice", {
          identity: IDENTITY,
          sourceRevision: 1,
          expectedRevision: 1,
          operationId: "order-a-late-v1",
          operations: [{ op: "set", key: "step", value: 99 }],
        }),
      ).toMatchObject({ kind: "denied", code: "STALE_EVENT" });
      // New source=2 write builds on preserved state rev 1 -> rev 2
      expect(
        engineA.proposeState("viewer:alice", {
          identity: IDENTITY,
          sourceRevision: 2,
          expectedRevision: 1,
          operationId: "order-a-w2",
          operations: [{ op: "set", key: "step", value: 2 }],
        }),
      ).toMatchObject({ kind: "accepted", revision: 2, state: { step: 2 } });
    }

    // Order B: publish(1 -> 2) acquires host lock first, then in-flight write(source=1) arrives
    {
      let hostSourceRev: number | null = 1;
      // Publish happens first inside host transaction lock
      hostSourceRev = 2;
      const engineB = new AuthoritativeStateEngine(AUTHORIZER, {
        sourceAuthority: { current: () => hostSourceRev },
      });
      const rejectedV1 = engineB.proposeState("viewer:alice", {
        identity: IDENTITY,
        sourceRevision: 1,
        expectedRevision: 0,
        operationId: "order-b-w1",
        operations: [{ op: "init", initialState: { step: 1 } }],
      });
      expect(rejectedV1).toMatchObject({ kind: "denied", code: "STALE_EVENT" });
      expect(JSON.parse(engineB.exportSnapshot()).records).toEqual([]);

      // Commit at source=2, export snapshot, and simulate host restart
      expect(
        engineB.emitAction("viewer:alice", {
          identity: IDENTITY,
          sourceRevision: 2,
          action: "reply",
          requestId: "order-b-act-v2",
          expectedStateRevision: 0,
          payload: { ok: true },
          saveOperations: {
            operationId: "order-b-save-v2",
            operations: [{ op: "init", initialState: { step: 20 } }],
          },
        }),
      ).toMatchObject({ kind: "receipt", actionId: "act_1", committedStateRevision: 1 });

      const snap = engineB.exportSnapshot();
      // Restart 1: host failed to recover source metadata (`current` -> null) => readable, historical outbox intact, new writes UNSUPPORTED_CAPABILITY
      const restartedMissingMeta = AuthoritativeStateEngine.fromSnapshot(AUTHORIZER, snap, {
        sourceAuthority: { current: () => null },
      });
      expect(restartedMissingMeta.readSnapshot("viewer:alice", IDENTITY)).toMatchObject({
        revision: 1,
        state: { step: 20 },
      });
      expect(restartedMissingMeta.getOutbox()).toHaveLength(1);
      expect(
        restartedMissingMeta.proposeState("viewer:alice", {
          identity: IDENTITY,
          sourceRevision: 2,
          expectedRevision: 1,
          operationId: "after-restart-no-meta",
          operations: [{ op: "set", key: "step", value: 21 }],
        }),
      ).toMatchObject({ kind: "denied", code: "UNSUPPORTED_CAPABILITY" });

      // Restart 2: host reloads persistent source metadata (`current` -> 2) => source=2 writes accepted, source=1 refused STALE_EVENT
      const restartedWithMeta = AuthoritativeStateEngine.fromSnapshot(AUTHORIZER, snap, {
        sourceAuthority: { current: () => 2 },
      });
      expect(
        restartedWithMeta.proposeState("viewer:alice", {
          identity: IDENTITY,
          sourceRevision: 1,
          expectedRevision: 1,
          operationId: "after-restart-stale",
          operations: [{ op: "set", key: "step", value: 21 }],
        }),
      ).toMatchObject({ kind: "denied", code: "STALE_EVENT" });
      expect(
        restartedWithMeta.proposeState("viewer:alice", {
          identity: IDENTITY,
          sourceRevision: 2,
          expectedRevision: 1,
          operationId: "after-restart-ok",
          operations: [{ op: "set", key: "step", value: 21 }],
        }),
      ).toMatchObject({ kind: "accepted", revision: 2, state: { step: 21 } });
    }

    // Cross-endpoint reception through `createSurfaceHostBridge`:
    // Client is still on sourceRevision=1 when server advances sourceAuthority to 2 (STALE_EVENT) or loses authority (UNSUPPORTED_CAPABILITY)
    let serverAuthRev: number | null = 2;
    const bridgeEngine = new AuthoritativeStateEngine(AUTHORIZER, {
      sourceAuthority: { current: () => serverAuthRev },
    });
    const outcomes: BridgeInteractionOutcomeEvent[] = [];
    const diagnostics: string[] = [];
    const stateReceipts: BridgeStateReceipt[] = [];
    const actionReceipts: BridgeResultReceipt[] = [];

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-fence-00000001",
      onInteractionOutcome: (ev) => outcomes.push(ev),
      onDiagnostic: (d) => diagnostics.push(`${d.phase}:${d.code}`),
      transport: {
        async sendStateProposal(input) {
          return bridgeEngine.proposeState("viewer:alice", input);
        },
        async sendAction(input) {
          return bridgeEngine.emitAction("viewer:alice", input);
        },
      },
    });

    bridge.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 1 }), "finishSource");

    // 1. Atomic save-and-submit from client at sourceRevision=1 hits server at sourceRevision=2 -> STALE_EVENT
    bridge.notifyTrustedGesture();
    const staleDispatchEffects = [
      {
        type: "proposeState",
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        sourceRevision: 1,
        operationId: "client-stale-op",
        baseRevision: 0,
        operations: [{ op: "set", key: "note", value: "stale" }],
      } satisfies BridgeStateEffect,
      {
        type: "emitAction",
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        sourceRevision: 1,
        action: "reply",
        requestId: "client-stale-act",
        expectedStateRevision: 0,
        payload: { text: "stale click" },
      } satisfies BridgeActionEffect,
    ] as const;
    bridge.onResult(makeFrameResult("ready", 2, staleDispatchEffects, { sourceRevision: 1 }), "dispatch");
    bridge.adapters.proposeState(staleDispatchEffects[0], (r) => stateReceipts.push(r));
    bridge.adapters.emitAction!(staleDispatchEffects[1], (r) => actionReceipts.push(r));
    await Promise.resolve();
    await Promise.resolve();

    expect(stateReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "denied",
        operationId: "client-stale-op",
        code: "STALE_EVENT",
      },
    ]);
    expect(actionReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "client-stale-act",
        status: "denied: STALE_EVENT",
      },
    ]);
    expect(bridge.session.getActionStatus("client-stale-act")).toMatchObject({
      status: "denied",
      submissionStatus: "denied",
      code: "STALE_EVENT",
    });

    // 2. Server authority becomes unavailable (`null`) -> standalone write receives `UNSUPPORTED_CAPABILITY` (`result: "unsupported"`)
    serverAuthRev = null;
    const unsupWrite: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "client-unsup-op",
      baseRevision: 0,
      operations: [{ op: "set", key: "note", value: "no-auth" }],
    };
    bridge.onResult(makeFrameResult("ready", 3, [unsupWrite], { sourceRevision: 1 }), "dispatch");
    bridge.adapters.proposeState(unsupWrite, (r) => stateReceipts.push(r));
    await Promise.resolve();
    await Promise.resolve();

    expect(stateReceipts[1]).toEqual({
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      type: "denied",
      operationId: "client-unsup-op",
      code: "UNSUPPORTED_CAPABILITY",
    });
    expect(outcomes).toEqual([
      { dispatchSeq: 1, kind: "write", operationId: "client-stale-op", result: "denied", code: "STALE_EVENT" },
      { dispatchSeq: 1, kind: "action", requestId: "client-stale-act", result: "denied", code: "STALE_EVENT" },
      { dispatchSeq: 2, kind: "write", operationId: "client-unsup-op", result: "unsupported", code: "UNSUPPORTED_CAPABILITY" },
    ]);
    expect(diagnostics).toContain("action:STALE_EVENT");
    expect(diagnostics).toContain("state:STALE_EVENT");
    expect(diagnostics).toContain("state:UNSUPPORTED_CAPABILITY");

    bridge.dispose();
  });
});
