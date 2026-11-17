import { describe, expect, it } from "vitest";
import { prepare } from "../../session/dist/index.js";
import { RAFT_UI_CATALOG } from "../../catalog-raft-ui/dist/catalog.js";
import {
  AuthoritativeStateEngine,
  ClientStateSession,
  LOCAL_DROP_REASONS,
  SUSPENSION_CAUSES,
  attachDomActivation,
  buildSurfaceAgentContext,
  buildSurfaceAgentContextList,
  createSurfaceHostBridge,
  detectEngineSnapshotFormat,
  isActionDenialCode,
  isStateDenialCode,
  isSuspensionCause,
  migrateLegacyEngineSnapshot,
  migrateLegacyV1SnapshotToV2,
  mintUserActivationToken,
  resolveAgentSurfaceAccess,
  tryBuildSurfaceAgentContext,
  tryBuildSurfaceAgentContextList,
  verifyUserActivationToken,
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
  SurfaceHostGestureMeta,
  SurfaceHostPush,
  SurfaceHostTransport,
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

    // Omitted (`undefined` / `null`) vs explicit empty string `""` vs untrimmed `" ui-weekly "` (v32 §37)
    expect(
      resolveAgentSurfaceAccess({
        mode: "write",
        scopeId: "channel-1",
        requestedSurfaceId: null,
        boundSurface: IDENTITY,
        lookupInScope: lookup,
      }),
    ).toEqual({ ok: true, identity: IDENTITY });
    expect(
      resolveAgentSurfaceAccess({
        mode: "read",
        scopeId: "channel-1",
        requestedSurfaceId: "",
        boundSurface: IDENTITY,
        lookupInScope: lookup,
      }),
    ).toMatchObject({ ok: false, code: "MISSING_SURFACE_ID" });
    expect(
      resolveAgentSurfaceAccess({
        mode: "write",
        scopeId: "channel-1",
        requestedSurfaceId: "",
        boundSurface: IDENTITY,
        lookupInScope: lookup,
      }),
    ).toMatchObject({ ok: false, code: "MISSING_SURFACE_ID" });
    expect(
      resolveAgentSurfaceAccess({
        mode: "read",
        scopeId: "channel-1",
        requestedSurfaceId: " ui-weekly ",
        boundSurface: IDENTITY,
        lookupInScope: lookup,
      }),
    ).toMatchObject({ ok: false, code: "SURFACE_NOT_FOUND" });
    expect(
      resolveAgentSurfaceAccess({
        mode: "write",
        scopeId: "channel-1",
        requestedSurfaceId: " ui-weekly ",
        boundSurface: IDENTITY,
        lookupInScope: lookup,
      }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(
      resolveAgentSurfaceAccess({
        mode: "read",
        scopeId: "channel-1",
        requestedSurfaceId: "   ",
        boundSurface: IDENTITY,
        lookupInScope: lookup,
      }),
    ).toMatchObject({ ok: false, code: "SURFACE_NOT_FOUND" });
  });

  it("R1: bounds omission metadata so long omitted keys/IDs never overflow maxBytes/maxTotalBytes, and fails closed below minimum envelope", () => {
    const encoder = new TextEncoder();
    const engine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: SOURCE_V1 });
    const longKeyState: Record<string, string> = {};
    for (let i = 0; i < 8; i += 1) {
      const key = `k${i}_${'q"\\😀'.repeat(39)}`.slice(0, 200);
      longKeyState[key] = "payload-value-that-forces-dropping-keys-" + "z".repeat(120);
    }
    engine.proposeState("viewer:alice", {
      identity: IDENTITY,
      sourceRevision: 1,
      expectedRevision: 0,
      operationId: "op-r1-long-keys",
      operations: [{ op: "init", initialState: longKeyState }],
    });

    // 1. Single entry with eight ~200-char escaped/emoji keys and `maxBytes = 900`:
    //    omission list sample MUST stay bounded while `omittedStateKeyCount` reports exact 8!
    const singleRes = tryBuildSurfaceAgentContext({
      engine,
      actorId: "agent:kate",
      identity: IDENTITY,
      sourceRevision: 1,
      ownSurfaceId: IDENTITY.surfaceId,
      source: "export default () => <Text>hello</Text>;",
      maxBytes: 900,
    });
    expect(singleRes.ok).toBe(true);
    if (singleRes.ok) {
      const bytes = encoder.encode(JSON.stringify(singleRes.entry)).byteLength;
      expect(singleRes.entry.serializedBytes).toBe(bytes);
      expect(bytes).toBeLessThanOrEqual(900);
      expect(singleRes.entry.omittedStateKeyCount).toBe(8);
      expect(singleRes.entry.omittedStateKeys.length).toBeLessThan(8);
      expect(singleRes.entry.stateTruncated).toBe(true);
    }

    // 2. List with ten 100-char surface IDs and `maxTotalBytes = 512`:
    //    `omittedSurfaceIds` sample MUST stay bounded while `omittedSurfaceCount` reports exact 10!
    const manyLongItems = Array.from({ length: 10 }, (_, idx) => ({
      identity: {
        ...IDENTITY,
        surfaceId: `surf_${idx}_${"x".repeat(93)}`,
      },
      sourceRevision: 1,
      stateRevision: 1,
      state: { v: "a".repeat(400) },
      source: "export default () => <Text>item</Text>;",
    }));
    const listRes = tryBuildSurfaceAgentContextList({
      ownSurfaceId: null,
      maxTotalBytes: 512,
      items: manyLongItems,
    });
    expect(listRes.ok).toBe(true);
    if (listRes.ok) {
      const listBytes = encoder.encode(JSON.stringify(listRes.list)).byteLength;
      expect(listRes.list.serializedBytes).toBe(listBytes);
      expect(listBytes).toBeLessThanOrEqual(512);
      expect(listRes.list.omittedSurfaceCount).toBe(10);
      expect(listRes.list.omittedSurfaceIds.length).toBeLessThan(10);
      expect(listRes.list.truncated).toBe(true);
    }

    // 3. Budgets below the minimum required metadata envelope fail closed with `LIMIT_EXCEEDED` (never silently raised to 512!)
    expect(
      tryBuildSurfaceAgentContext({
        identity: IDENTITY,
        sourceRevision: 1,
        stateRevision: 0,
        state: {},
        maxBytes: 120,
      }),
    ).toEqual({
      ok: false,
      code: "LIMIT_EXCEEDED",
      message: expect.stringContaining("exceeds maxBytes (120)"),
    });
    expect(() =>
      buildSurfaceAgentContext({
        identity: IDENTITY,
        sourceRevision: 1,
        stateRevision: 0,
        state: {},
        maxBytes: 120,
      }),
    ).toThrow(/LIMIT_EXCEEDED/);

    expect(
      tryBuildSurfaceAgentContextList({
        items: [],
        maxTotalBytes: 80,
      }),
    ).toEqual({
      ok: false,
      code: "LIMIT_EXCEEDED",
      message: expect.stringContaining("exceeds maxTotalBytes (80)"),
    });
    expect(() =>
      buildSurfaceAgentContextList({
        items: [],
        maxTotalBytes: 80,
      }),
    ).toThrow(/LIMIT_EXCEEDED/);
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

describe("R2, R3, R4 & Spec v32 §37 regressions", () => {
  it("R2: commit-then-drop-response and uncertainAfterMs NEVER report 'not sent', preserve guest op correlation, and settle on same-envelope retry across source switches", async () => {
    let serverAuthRev = 1;
    const engine = new AuthoritativeStateEngine(AUTHORIZER, {
      sourceAuthority: { current: () => serverAuthRev },
    });

    const sentActions: Array<{ input: EmitActionInput; sourceRevision: number; frameRevision: number }> = [];
    const sentStateProposals: ProposeStateInput[] = [];
    const outcomes: BridgeInteractionOutcomeEvent[] = [];
    const diagnostics: string[] = [];
    let dropNextActionResponse = true;

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r2-atomic-0001",
      onInteractionOutcome: (ev) => outcomes.push(ev),
      onDiagnostic: (d) => diagnostics.push(`${d.phase}:${d.code}`),
      transport: {
        async sendStateProposal(input) {
          sentStateProposals.push(input);
          return engine.proposeState("viewer:alice", input);
        },
        async sendAction(input, gesture) {
          sentActions.push({
            input,
            sourceRevision: gesture.sourceRevision,
            frameRevision: gesture.frameRevision,
          });
          const committed = engine.emitAction("viewer:alice", input);
          if (dropNextActionResponse) {
            dropNextActionResponse = false;
            throw new Error("socket hang up after server commit");
          }
          return committed;
        },
      },
    });

    bridge.onResult(makeFrameResult("ready", 3, [], { sourceRevision: 1 }), "finish");

    // 1. Atomic `[proposeState, emitAction]` commits on the server (`revision: 1`, `outbox.length === 1`),
    //    then loses the HTTP response (`socket hang up`):
    //    MUST report `uncertain` (NEVER `not-sent` / `not sent: ...`), and preserve guest op correlation!
    bridge.notifyTrustedGesture();
    const atomicPropose: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "guest-atomic-op-1",
      baseRevision: 0,
      operations: [{ op: "set", key: "draft", value: "committed-once" }],
    };
    const atomicAction: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "guest-atomic-req-1",
      expectedStateRevision: 0,
      payload: { text: "atomic submit" },
    };

    bridge.onResult(makeFrameResult("ready", 4, [atomicPropose, atomicAction], { sourceRevision: 1 }), "dispatch");
    const stateReceipts: BridgeStateReceipt[] = [];
    const actionReceipts: BridgeResultReceipt[] = [];
    bridge.adapters.proposeState(atomicPropose, (r) => stateReceipts.push(r));
    bridge.adapters.emitAction!(atomicAction, (r) => actionReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));

    // Server already committed the state and queued the action!
    expect(engine.readSnapshot("viewer:alice", IDENTITY)).toMatchObject({
      revision: 1,
      state: { draft: "committed-once" },
    });
    expect(engine.getOutbox()).toHaveLength(1);

    // Bridge honestly reports `uncertain` for BOTH the coalesced write and the action — NEVER `not sent`!
    expect(stateReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "uncertain",
        operationId: "guest-atomic-op-1",
        reason: "socket hang up after server commit",
      },
    ]);
    expect(actionReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "guest-atomic-req-1",
        status: "uncertain: RESULT_UNCONFIRMED",
        uncertain: true,
        reason: "socket hang up after server commit",
      },
    ]);
    expect(outcomes.map((o) => `${o.kind}:${o.result}`)).toEqual(["write:uncertain", "action:uncertain"]);
    expect(bridge.session.getActionStatus("guest-atomic-req-1")).toMatchObject({
      status: "uncertain",
      submissionStatus: "uncertain",
      code: "RESULT_UNCONFIRMED",
      attempts: 1,
    });

    // 2. Now server & client advance to `sourceRevision = 2`!
    //    `Surface.retryState()` re-invokes `adapters.proposeState(atomicPropose)` with the ORIGINAL guest op ID:
    //    it MUST resend the EXACT frozen `EmitActionInput` (`sourceRevision: 1`, `saveOperations`) via `sendAction`
    //    (NEVER falling through to standalone `sendStateProposal`, and NEVER rewriting `sourceRevision` to 2!),
    //    hitting the server's idempotent dedup BEFORE the `sourceRevision=2` fence!
    serverAuthRev = 2;
    bridge.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 2, runtimeEpoch: 2 }), "finish");

    // While uncertain action is unrecovered, a new action click is blocked (`IN_FLIGHT_WRITE_PENDING`)
    bridge.notifyTrustedGesture();
    const blockedNewAction: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 2,
      action: "reply",
      requestId: "guest-blocked-while-uncertain",
      expectedStateRevision: 1,
      payload: { text: "race" },
    };
    bridge.onResult(makeFrameResult("ready", 2, [blockedNewAction], { sourceRevision: 2, runtimeEpoch: 2 }), "dispatch");
    const blockedReceipts: BridgeResultReceipt[] = [];
    bridge.adapters.emitAction!(blockedNewAction, (r) => blockedReceipts.push(r));
    expect(blockedReceipts[0]?.status).toBe("denied: IN_FLIGHT_WRITE_PENDING");

    const retriedStateReceipts: BridgeStateReceipt[] = [];
    bridge.adapters.proposeState(atomicPropose, (r) => retriedStateReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));

    expect(sentStateProposals).toHaveLength(0);
    expect(sentActions).toHaveLength(2);
    expect(sentActions[1]!.input).toEqual(sentActions[0]!.input);
    expect(sentActions[1]!.input.sourceRevision).toBe(1);
    expect(sentActions[1]!.sourceRevision).toBe(1);
    expect(retriedStateReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "accepted",
        operationId: "guest-atomic-op-1",
        revision: 1,
        state: { draft: "committed-once" },
      },
    ]);
    // Server STILL has revision 1 and ONLY 1 outbox action (zero duplicate outbox actions)!
    expect(engine.readSnapshot("viewer:alice", IDENTITY)).toMatchObject({
      revision: 1,
      state: { draft: "committed-once" },
    });
    expect(engine.getOutbox()).toHaveLength(1);
    expect(bridge.session.getActionStatus("guest-atomic-req-1")).toMatchObject({
      status: "queued",
      submissionStatus: "queued",
      committedStateRevision: 1,
      attempts: 2,
    });

    // 3. Bare `sendAction` (no `saveOperations`) commit-then-drop + `bridge.retryUncertainAction()` recovery!
    dropNextActionResponse = true;
    bridge.notifyTrustedGesture();
    const bareAction: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 2,
      action: "reply",
      requestId: "guest-bare-req-2",
      expectedStateRevision: 1,
      payload: { text: "bare action" },
    };
    bridge.onResult(makeFrameResult("ready", 3, [bareAction], { sourceRevision: 2, runtimeEpoch: 2 }), "dispatch");
    const bareReceipts: BridgeResultReceipt[] = [];
    bridge.adapters.emitAction!(bareAction, (r) => bareReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));

    expect(engine.getOutbox()).toHaveLength(2);
    expect(bareReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "guest-bare-req-2",
        status: "uncertain: RESULT_UNCONFIRMED",
        uncertain: true,
        reason: "socket hang up after server commit",
      },
    ]);

    const bareRetryReceipts: BridgeResultReceipt[] = [];
    expect(bridge.retryUncertainAction("guest-bare-req-2", (r) => bareRetryReceipts.push(r))).toBe(true);
    await new Promise((r) => setTimeout(r, 0));

    expect(bareRetryReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "guest-bare-req-2",
        status: "duplicate (already queued)",
        committedStateRevision: 1,
        state: { draft: "committed-once" },
      },
    ]);
    expect(engine.getOutbox()).toHaveLength(2);
    expect(diagnostics).toContain("action:RESULT_UNCONFIRMED");

    bridge.dispose();
  });

  it("R2: arms uncertainAfterMs on hanging sendAction and enforces bounded retryBudget", async () => {
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;
    let attemptCount = 0;

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r2-timeout-0001",
      uncertainAfterMs: 3_000,
      sessionOptions: {
        retryBudget: { maxAttempts: 1, initialDelayMs: 100, maxDelayMs: 500, maxElapsedMs: 60_000 },
      },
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
        async sendStateProposal(input) {
          return { kind: "accepted", identity: IDENTITY, revision: 1, state: {}, operationId: input.operationId };
        },
        sendAction() {
          attemptCount += 1;
          // Never settles on attempt 1 or attempt 2!
          return new Promise<EmitActionOutcome>(() => {});
        },
      },
    });

    bridge.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 1 }), "finish");
    // Clear the 0ms gesture cleanup timer when minting
    bridge.notifyTrustedGesture();
    const act: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-hang-1",
      expectedStateRevision: 0,
      payload: { text: "hang" },
    };
    bridge.onResult(makeFrameResult("ready", 2, [act], { sourceRevision: 1 }), "dispatch");
    const receipts: BridgeResultReceipt[] = [];
    bridge.adapters.emitAction!(act, (r) => receipts.push(r));
    expect(attemptCount).toBe(1);

    // Fire uncertainAfterMs timer -> transitions to `uncertain`
    for (const cb of Array.from(timers.values())) cb();
    expect(receipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "req-hang-1",
        status: "uncertain: RESULT_UNCONFIRMED",
        uncertain: true,
        reason: "No response within 3000ms",
      },
    ]);

    // Retry #1 (`maxAttempts: 1`) launches attempt 2, which also times out
    const retry1Receipts: BridgeResultReceipt[] = [];
    expect(bridge.retryUncertainAction("req-hang-1", (r) => retry1Receipts.push(r))).toBe(true);
    expect(attemptCount).toBe(2);
    for (const cb of Array.from(timers.values())) cb();
    expect(retry1Receipts[0]?.uncertain).toBe(true);

    // Retry #2 exceeds `maxAttempts: 1` -> refused (`false`), no 3rd network attempt!
    expect(bridge.retryUncertainAction("req-hang-1")).toBe(false);
    expect(attemptCount).toBe(2);
    expect(bridge.session.getActionStatus("req-hang-1")?.submissionStatus).toBe("uncertain");

    bridge.dispose();
  });

  it("R3: migrateLegacyEngineSnapshot rejects isolated saveOperations tampering on operations, sourceRevision, expectedStateRevision, or identity", () => {
    const makeBaseLegacy = (actionFpOverride?: Record<string, unknown>) => ({
      actionSeq: 2,
      outbox: [],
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
                  ...actionFpOverride,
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
    });

    // Baseline untampered migrates cleanly
    expect(migrateLegacyEngineSnapshot(JSON.stringify(makeBaseLegacy())).ok).toBe(true);

    // (a) Isolated tamper on `saveOperations.operations` (`note: "other"` while `opResults` has `"ready"`)
    expect(
      migrateLegacyEngineSnapshot(
        JSON.stringify(
          makeBaseLegacy({
            saveOperations: {
              operationId: "op-save-2",
              operations: [{ op: "set", key: "note", value: "other" }],
            },
          }),
        ),
      ),
    ).toEqual({
      ok: false,
      reason: expect.stringContaining("saveOperations"),
    });

    // (b) Isolated tamper on action's `sourceRevision` (`2` while `opResults` has `1`)
    expect(
      migrateLegacyEngineSnapshot(JSON.stringify(makeBaseLegacy({ sourceRevision: 2 }))),
    ).toEqual({
      ok: false,
      reason: expect.stringContaining("saveOperations"),
    });

    // (c) Isolated tamper on `expectedStateRevision` (action claims base 0 while `op-save-2` committed on base 1)
    expect(
      migrateLegacyEngineSnapshot(JSON.stringify(makeBaseLegacy({ expectedStateRevision: 0 }))),
    ).toEqual({
      ok: false,
      reason: expect.stringContaining("saveOperations"),
    });

    // (d) Isolated tamper on `identity` (`surfaceGeneration: 2` vs `1`)
    expect(
      migrateLegacyEngineSnapshot(
        JSON.stringify(makeBaseLegacy({ identity: { ...IDENTITY, surfaceGeneration: 2 } })),
      ),
    ).toEqual({
      ok: false,
      reason: expect.stringContaining("surfaceGeneration"),
    });
  });

  it("R4: rejects mismatched identity or operationId/requestId BEFORE consuming recovery state or publishing receipts", async () => {
    let stateCallNum = 0;
    let actionCallNum = 0;
    const outcomes: BridgeInteractionOutcomeEvent[] = [];
    const diagnostics: string[] = [];

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r4-correlate-01",
      uncertainAfterMs: 2_000,
      onInteractionOutcome: (ev) => outcomes.push(ev),
      onDiagnostic: (d) => diagnostics.push(`${d.phase}:${d.code}`),
      transport: {
        async sendStateProposal(input): Promise<ProposeStateOutcome> {
          stateCallNum += 1;
          if (stateCallNum === 1) {
            // Wrong surfaceGeneration (gen 2 delivered to gen 1 bridge)!
            return {
              kind: "accepted",
              identity: { ...IDENTITY, surfaceGeneration: 2 },
              revision: 1,
              state: { step: 1 },
              operationId: input.operationId,
            };
          }
          if (stateCallNum === 2) {
            // Wrong operationId!
            return {
              kind: "accepted",
              identity: IDENTITY,
              revision: 1,
              state: { step: 1 },
              operationId: "wrong-op-id",
            };
          }
          return {
            kind: "accepted",
            identity: IDENTITY,
            revision: 1,
            state: { step: 1 },
            operationId: input.operationId,
          };
        },
        async sendAction(input): Promise<EmitActionOutcome> {
          actionCallNum += 1;
          if (actionCallNum === 1) {
            // Wrong requestId on atomic `save+action` (even though `saveOperations` is in flight!)
            return {
              kind: "receipt",
              identity: IDENTITY,
              actionId: "act_wrong_req",
              requestId: "wrong-request-id",
              committedStateRevision: 2,
              state: { step: 1, note: "saved" },
              status: "queued",
            };
          }
          if (actionCallNum === 2) {
            // Wrong surfaceId on atomic `save+action`!
            return {
              kind: "receipt",
              identity: { ...IDENTITY, surfaceId: "ui-foreign" },
              actionId: "act_wrong_surf",
              requestId: input.requestId,
              committedStateRevision: 2,
              state: { step: 1, note: "saved" },
              status: "queued",
            };
          }
          return {
            kind: "receipt",
            identity: IDENTITY,
            actionId: "act_genuine_1",
            requestId: input.requestId,
            committedStateRevision: 2,
            state: { step: 1, note: "saved" },
            status: "queued",
          };
        },
      },
    });

    bridge.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 1 }), "finish");

    // Part A: Standalone state write ignores gen-2 and wrong-opId responses without consuming `inFlightStates`!
    const writeOp: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "op-r4-write-1",
      baseRevision: 0,
      operations: [{ op: "set", key: "step", value: 1 }],
    };
    bridge.onResult(makeFrameResult("ready", 2, [writeOp], { sourceRevision: 1 }), "dispatch");
    const writeReceipts: BridgeStateReceipt[] = [];
    bridge.adapters.proposeState(writeOp, (r) => writeReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));

    // Attempt 1 returned gen-2 -> MUST NOT settle or emit `saved`; completed invalid attempt transitions to `uncertain` (`R6-4`)!
    expect(writeReceipts).toEqual([
      expect.objectContaining({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "uncertain",
        operationId: "op-r4-write-1",
      }),
    ]);
    expect(outcomes).toEqual([
      expect.objectContaining({
        kind: "write",
        operationId: "op-r4-write-1",
        result: "uncertain",
        code: "STATE_UNCERTAIN",
      }),
    ]);
    expect(bridge.session.hasInFlightWrite).toBe(true);
    expect(bridge.session.inFlightStatus).toBe("uncertain");
    expect(diagnostics).toContain("state:GENERATION_MISMATCH");

    // Retry -> Attempt 2 returns `wrong-op-id` -> STILL MUST NOT settle, immediately `uncertain` again!
    writeReceipts.length = 0;
    outcomes.length = 0;
    bridge.adapters.proposeState(writeOp, (r) => writeReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(writeReceipts).toEqual([
      expect.objectContaining({
        type: "uncertain",
        operationId: "op-r4-write-1",
      }),
    ]);
    expect(bridge.session.hasInFlightWrite).toBe(true);
    expect(bridge.session.inFlightStatus).toBe("uncertain");
    expect(diagnostics).toContain("state:STALE_RECEIPT");

    // Retry again -> Attempt 3 returns genuine matching identity + operationId -> settles cleanly!
    writeReceipts.length = 0;
    bridge.adapters.proposeState(writeOp, (r) => writeReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(writeReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "accepted",
        operationId: "op-r4-write-1",
        revision: 1,
        state: { step: 1 },
      },
    ]);
    expect(bridge.session.currentStateRevision).toBe(1);

    // Part B: Atomic `save+action` ignores wrong-requestId and wrong-surfaceId responses without settling `saveOperations`,
    // immediately transitioning the completed attempt to `uncertain` (`R6-4`) so retry works without waiting for a timer!
    bridge.notifyTrustedGesture();
    const saveEffect: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "op-r4-coalesced-2",
      baseRevision: 1,
      operations: [{ op: "set", key: "note", value: "saved" }],
    };
    const actEffect: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-r4-atomic-2",
      expectedStateRevision: 1,
      payload: { text: "go" },
    };
    bridge.onResult(makeFrameResult("ready", 3, [saveEffect, actEffect], { sourceRevision: 1 }), "dispatch");
    const coalescedReceipts: BridgeStateReceipt[] = [];
    const atomicActReceipts: BridgeResultReceipt[] = [];
    bridge.adapters.proposeState(saveEffect, (r) => coalescedReceipts.push(r));
    bridge.adapters.emitAction!(actEffect, (r) => atomicActReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));

    // Attempt 1 returned `wrong-request-id`: NEITHER action NOR coalesced state op may settle; both become `uncertain`!
    expect(coalescedReceipts).toEqual([expect.objectContaining({ type: "uncertain", operationId: "op-r4-coalesced-2" })]);
    expect(atomicActReceipts).toEqual([expect.objectContaining({ requestId: "req-r4-atomic-2", uncertain: true })]);
    expect(bridge.session.currentStateRevision).toBe(1);
    expect(bridge.session.hasInFlightWrite).toBe(true);
    expect(bridge.session.getActionStatus("req-r4-atomic-2")?.submissionStatus).toBe("uncertain");
    bridge.dispose();

    // Deterministic check for Part B retry through `wrong-request-id` -> `surfaceGeneration: 2` -> genuine!
    const timersB = new Map<number, () => void>();
    let timerSeqB = 1;
    let actAttemptB = 0;
    const bridgeB = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r4-correlate-02",
      initialSnapshot: { revision: 1, state: { step: 1 } },
      uncertainAfterMs: 1_000,
      scheduler: {
        setTimer(cb) {
          const id = timerSeqB++;
          timersB.set(id, cb);
          return id;
        },
        clearTimer(id) {
          timersB.delete(id as number);
        },
      },
      transport: {
        async sendStateProposal(input) {
          return { kind: "accepted", identity: IDENTITY, revision: 2, state: {}, operationId: input.operationId };
        },
        async sendAction(input): Promise<EmitActionOutcome> {
          actAttemptB += 1;
          if (actAttemptB === 1) {
            return {
              kind: "receipt",
              identity: IDENTITY,
              actionId: "act_wrong_req",
              requestId: "wrong-request-id",
              committedStateRevision: 2,
              state: { step: 1, note: "saved" },
              status: "queued",
            };
          }
          if (actAttemptB === 2) {
            return {
              kind: "receipt",
              identity: { ...IDENTITY, surfaceGeneration: 2 },
              actionId: "act_wrong_gen",
              requestId: input.requestId,
              committedStateRevision: 2,
              state: { step: 1, note: "saved" },
              status: "queued",
            };
          }
          return {
            kind: "receipt",
            identity: IDENTITY,
            actionId: "act_ok",
            requestId: input.requestId,
            committedStateRevision: 2,
            state: { step: 1, note: "saved" },
            status: "queued",
          };
        },
      },
    });

    bridgeB.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 1, stateRevision: 1 }), "finish");
    bridgeB.notifyTrustedGesture();
    bridgeB.onResult(makeFrameResult("ready", 2, [saveEffect, actEffect], { sourceRevision: 1, stateRevision: 1 }), "dispatch");
    const stateRecB: BridgeStateReceipt[] = [];
    const actRecB: BridgeResultReceipt[] = [];
    bridgeB.adapters.proposeState(saveEffect, (r) => stateRecB.push(r));
    bridgeB.adapters.emitAction!(actEffect, (r) => actRecB.push(r));
    await new Promise((r) => setTimeout(r, 0));

    // Attempt 1 (`wrong-request-id`) immediately transitioned to `uncertain` without settling!
    expect(stateRecB[0]?.type).toBe("uncertain");
    expect(actRecB[0]?.uncertain).toBe(true);

    // Attempt 2 (`surfaceGeneration: 2`) is ALSO rejected without settling, returning `uncertain`!
    const stateRetry1: BridgeStateReceipt[] = [];
    bridgeB.adapters.proposeState(saveEffect, (r) => stateRetry1.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(stateRetry1[0]?.type).toBe("uncertain");

    // Attempt 3 (genuine response) settles BOTH coalesced state op and action!
    const stateRetry2: BridgeStateReceipt[] = [];
    const actRetry2: BridgeResultReceipt[] = [];
    expect(bridgeB.retryUncertainAction("req-r4-atomic-2", (r) => actRetry2.push(r))).toBe(true);
    bridgeB.adapters.proposeState(saveEffect, (r) => stateRetry2.push(r));
    await new Promise((r) => setTimeout(r, 0));

    expect(stateRetry2).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "accepted",
        operationId: "op-r4-coalesced-2",
        revision: 2,
        state: { step: 1, note: "saved" },
      },
    ]);
    expect(actRetry2).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "req-r4-atomic-2",
        status: "queued for the agent",
        committedStateRevision: 2,
        state: { step: 1, note: "saved" },
      },
    ]);
    bridgeB.dispose();
  });

  it("Spec v32 §37 & S2: never defaults to sourceRevision=1 before frame, mounts directly at revision=7, and halts queued writes/actions on preview unbind", async () => {
    const sentState: ProposeStateInput[] = [];
    const sentActions: EmitActionInput[] = [];
    let resolveW1!: (outcome: ProposeStateOutcome) => void;

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-v32-s2-000001",
      transport: {
        atomicSaveWithAction: false,
        sendStateProposal(input) {
          sentState.push(input);
          if (input.operationId === "w1-rev7") {
            return new Promise<ProposeStateOutcome>((resolve) => {
              resolveW1 = resolve;
            });
          }
          return Promise.resolve({
            kind: "accepted",
            identity: IDENTITY,
            revision: input.expectedRevision + 1,
            state: { count: 7 },
            operationId: input.operationId,
          });
        },
        async sendAction(input) {
          sentActions.push(input);
          return {
            kind: "receipt",
            identity: IDENTITY,
            actionId: "act_rev7",
            requestId: input.requestId,
            committedStateRevision: input.expectedStateRevision,
            state: { count: 7 },
            status: "queued",
          };
        },
      },
    });

    // 1. Before any committed frame: `notifyTrustedGesture()` returns `null` and `initState` is ignored (no placeholder `1`!)
    expect(bridge.notifyTrustedGesture()).toBeNull();
    const prematureInit: BridgeStateEffect = {
      type: "initState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "init-premature",
      expectedRevision: 0,
      defaults: { count: 0 },
      schemaVersion: 1,
    };
    bridge.adapters.proposeState(prematureInit, () => {});
    expect(sentState).toHaveLength(0);

    // 2. Second viewer mounts directly on persisted `sourceRevision = 7`: `initState` + writes carry `sourceRevision = 7`!
    const initRev7: BridgeStateEffect = {
      type: "initState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 7,
      operationId: "init-rev7",
      expectedRevision: 0,
      defaults: { count: 7 },
      schemaVersion: 1,
    };
    const surfaceIncarnation1 = { id: "surface-incarnation-1" };
    bridge.onResult(makeFrameResult("ready", 1, [initRev7], { sourceRevision: 7 }), "source", {
      revisionSpace: "authority",
      sourceRevision: 7,
      surface: surfaceIncarnation1,
    });
    bridge.adapters.proposeState(initRev7, () => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(sentState).toHaveLength(1);
    expect(sentState[0]!.sourceRevision).toBe(7);

    // 3. S2 & `source-unbind-api.md` assertions:
    //    (a) Hang external W1 (`w1-rev7`), queue W2 (`w2-rev7`) + waiting action (`act-waiting-rev7`),
    //    (b) Unbind into `"preview"` before W1 responds -> reports `SOURCE_UNBOUND` (NEVER `FORBIDDEN` or `STATE_CONFLICT`),
    //    (c) Second `unbindSource()` is synchronous & idempotent,
    //    (d) Late W1 response reconciles W1 without reviving W2/action and without reopening binding,
    //    (e) Ordinary late `advanceFrame` / `markSourceFinished` / `state` callbacks & retired `surfaceIncarnation1` CANNOT reopen,
    //    (f) Same-`sourceRevision` re-bind on a fresh `surfaceIncarnation2` works without inventing rev 8,
    //        keeps confirmed state, never resurrects W2/action, and rejects colliding old gesture tokens (`STALE_ACTIVATION_TOKEN`),
    //    (g) Genuinely new `sourceRevision = 8` re-bind works cleanly,
    //    (h) Never-external locally scheduled `w-delayed` (planned before transport invocation) is completely withdrawn on unbind!
    const w1: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 7,
      operationId: "w1-rev7",
      baseRevision: 1,
      operations: [{ op: "set", key: "count", value: 8 }],
    };
    bridge.onResult(makeFrameResult("ready", 2, [w1], { sourceRevision: 7, stateRevision: 1 }), "dispatch", {
      revisionSpace: "authority",
      sourceRevision: 7,
      surface: surfaceIncarnation1,
    });
    bridge.adapters.proposeState(w1, () => {});
    expect(sentState).toHaveLength(2);
    expect(sentState[1]!.operationId).toBe("w1-rev7");

    // Queue W2 + waiting action while W1 is still in flight
    bridge.notifyTrustedGesture();
    const w2: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 7,
      operationId: "w2-rev7",
      baseRevision: 2,
      operations: [{ op: "set", key: "count", value: 9 }],
    };
    const waitingAct: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 7,
      action: "reply",
      requestId: "act-waiting-rev7",
      expectedStateRevision: 1,
      payload: { text: "after w2" },
    };
    bridge.onResult(makeFrameResult("ready", 3, [w2, waitingAct], { sourceRevision: 7, stateRevision: 1 }), "dispatch", {
      revisionSpace: "authority",
      sourceRevision: 7,
      surface: surfaceIncarnation1,
    });
    const w2Receipts: BridgeStateReceipt[] = [];
    const waitingActReceipts: BridgeResultReceipt[] = [];
    bridge.adapters.proposeState(w2, (r) => w2Receipts.push(r));
    bridge.adapters.emitAction!(waitingAct, (r) => waitingActReceipts.push(r));

    // Mint a gesture token on `{ sourceRevision: 7, runtimeEpoch: 1, frameRevision: 3 }` BEFORE unbind
    const tokenBeforePreview = bridge.session.mintActivationToken({ nowMs: 500 });

    // Switch into `"preview"` space (`revisionSpace: "preview", sourceRevision: null`)!
    bridge.onResult(makeFrameResult("preview", 1, [], { sourceRevision: 1 }), "source", {
      revisionSpace: "preview",
      sourceRevision: null,
    });
    expect(bridge.session.isSourceUnbound).toBe(true);

    // Idempotent second `unbindSource()` returns empty withdrawal without duplicate receipts
    expect(bridge.session.unbindSource("duplicate unbind")).toEqual({
      withdrawnOperations: [],
      cancelledActionRequestIds: [],
    });

    // Queued W2 gets structured local `withdrawn` + draft (`R6-2` & `source-unbound`), and waiting action reports `SOURCE_UNBOUND`!
    expect(w2Receipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "withdrawn",
        operationId: "w2-rev7",
        reason: "source-unbound",
        draftOperations: [{ op: "set", key: "count", value: 9 }],
        revision: 1,
        state: { count: 7 },
      },
    ]);
    expect(waitingActReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "act-waiting-rev7",
        status: "not sent: SOURCE_UNBOUND",
      },
    ]);

    // Release external W1 -> reconciles `confirmedRevision` to 2, NEVER pumps W2 or `act-waiting-rev7`, and stays unbound!
    resolveW1({
      kind: "accepted",
      identity: IDENTITY,
      revision: 2,
      state: { count: 8 },
      operationId: "w1-rev7",
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(sentState.map((s) => s.operationId)).toEqual(["init-rev7", "w1-rev7"]);
    expect(sentActions).toHaveLength(0);
    expect(bridge.session.currentStateRevision).toBe(2);
    expect(bridge.session.isSourceUnbound).toBe(true);

    // Ordinary late `advanceFrame` / `markSourceFinished` / `state` callbacks & retired `surfaceIncarnation1` CANNOT reopen!
    bridge.session.advanceFrame({ sourceRevision: 7, runtimeEpoch: 1, frameRevision: 4 });
    bridge.session.markSourceFinished(7);
    expect(bridge.session.isSourceUnbound).toBe(true);
    expect(bridge.session.canUseExternalCapabilities).toBe(false);
    bridge.onResult(makeFrameResult("ready", 4, [], { sourceRevision: 7, stateRevision: 2 }), "state");
    expect(bridge.session.isSourceUnbound).toBe(true);
    bridge.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 7, stateRevision: 2 }), "source", {
      revisionSpace: "authority",
      sourceRevision: 7,
      surface: surfaceIncarnation1, // retired incarnation!
    });
    expect(bridge.session.isSourceUnbound).toBe(true);

    // Explicit same-`sourceRevision` re-bind on a fresh `surfaceIncarnation2` at colliding tuple `{ 7, 1, 3 }`:
    // reopens without inventing rev 8, preserves confirmed state, does NOT resurrect W2/action,
    // and STILL rejects `tokenBeforePreview` (`STALE_ACTIVATION_TOKEN`)!
    const surfaceIncarnation2 = { id: "surface-incarnation-2" };
    bridge.onResult(makeFrameResult("ready", 3, [], { sourceRevision: 7, runtimeEpoch: 1, stateRevision: 2 }), "source", {
      revisionSpace: "authority",
      sourceRevision: 7,
      surface: surfaceIncarnation2,
    });
    expect(bridge.session.isSourceUnbound).toBe(false);
    expect(bridge.session.canUseExternalCapabilities).toBe(true);
    expect(bridge.session.currentStateRevision).toBe(2);
    expect(sentState.map((s) => s.operationId)).toEqual(["init-rev7", "w1-rev7"]);
    expect(sentActions).toHaveLength(0);

    const replayAttempt = bridge.session.prepareAction({
      action: "reply",
      payload: { text: "replay" },
      activationToken: tokenBeforePreview,
      nowMs: 510,
    });
    expect(replayAttempt.ok).toBe(false);
    if (!replayAttempt.ok) {
      expect(replayAttempt.diagnostic.code).toBe("STALE_ACTIVATION_TOKEN");
    }

    // Never-external scheduled write (`plannedStates` created in `onResult("dispatch")`, `unbindSource` BEFORE `adapters.proposeState`):
    // withdrawn completely (`SOURCE_UNBOUND`), NEVER handed to `transport.sendStateProposal`!
    const wNeverExternal: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 7,
      operationId: "w-never-external",
      baseRevision: 2,
      operations: [{ op: "set", key: "count", value: 10 }],
    };
    bridge.onResult(
      makeFrameResult("ready", 4, [wNeverExternal], { sourceRevision: 7, runtimeEpoch: 1, stateRevision: 2 }),
      "dispatch",
      { revisionSpace: "authority", sourceRevision: 7, surface: surfaceIncarnation2 },
    );
    bridge.unbindSource("retired before handing to transport");
    const neverExtReceipts: BridgeStateReceipt[] = [];
    bridge.adapters.proposeState(wNeverExternal, (r) => neverExtReceipts.push(r));
    expect(neverExtReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "withdrawn",
        operationId: "w-never-external",
        reason: "source-unbound",
        draftOperations: [{ op: "set", key: "count", value: 10 }],
        revision: 2,
        state: { count: 8 },
      },
    ]);
    expect(sentState.map((s) => s.operationId)).toEqual(["init-rev7", "w1-rev7"]);
    expect(bridge.session.hasInFlightWrite).toBe(false);

    // Genuinely new `sourceRevision = 8` re-bind on `surfaceIncarnation3` succeeds and writes `sourceRevision = 8`!
    const surfaceIncarnation3 = { id: "surface-incarnation-3" };
    bridge.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 8, runtimeEpoch: 1, stateRevision: 2 }), "source", {
      revisionSpace: "authority",
      sourceRevision: 8,
      surface: surfaceIncarnation3,
    });
    const wRev8: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 8,
      operationId: "w-rev8",
      baseRevision: 2,
      operations: [{ op: "set", key: "count", value: 80 }],
    };
    bridge.onResult(makeFrameResult("ready", 2, [wRev8], { sourceRevision: 8, runtimeEpoch: 1, stateRevision: 2 }), "dispatch", {
      revisionSpace: "authority",
      sourceRevision: 8,
      surface: surfaceIncarnation3,
    });
    bridge.adapters.proposeState(wRev8, () => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(sentState.map((s) => `${s.operationId}@${s.sourceRevision}`)).toEqual([
      "init-rev7@7",
      "w1-rev7@7",
      "w-rev8@8",
    ]);

    bridge.dispose();
  });

  it("R2a: retains original emitAction callback across uncertainAfterMs so both no-retry late queued receipts and retryState() atomic recovery deliver definitive terminal results once", async () => {
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;
    let resolveSlowBareAction!: (outcome: EmitActionOutcome) => void;
    const engine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: SOURCE_V1 });
    let dropFirstAtomicResponse = true;

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r2a-terminal-001",
      uncertainAfterMs: 2_000,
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
        async sendStateProposal(input) {
          return engine.proposeState("viewer:alice", input);
        },
        async sendAction(input) {
          if (input.requestId === "req-slow-no-retry") {
            return new Promise<EmitActionOutcome>((resolve) => {
              resolveSlowBareAction = resolve;
            });
          }
          const committed = engine.emitAction("viewer:alice", input);
          if (dropFirstAtomicResponse) {
            dropFirstAtomicResponse = false;
            throw new Error("dropped response after commit");
          }
          return committed;
        },
      },
    });

    bridge.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 1 }), "finish");

    // Case 1: Pending original `sendAction` promise -> `uncertainAfterMs` deadline -> late valid `queued` receipt with NO retry!
    bridge.notifyTrustedGesture();
    const slowAct: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-slow-no-retry",
      expectedStateRevision: 0,
      payload: { text: "slow but succeeds" },
    };
    bridge.onResult(makeFrameResult("ready", 2, [slowAct], { sourceRevision: 1 }), "dispatch");
    const slowReceipts: BridgeResultReceipt[] = [];
    bridge.adapters.emitAction!(slowAct, (r) => slowReceipts.push(r));

    // Fire deadline -> original callback gets `uncertain`
    for (const cb of Array.from(timers.values())) cb();
    expect(slowReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "req-slow-no-retry",
        status: "uncertain: RESULT_UNCONFIRMED",
        uncertain: true,
        reason: "No response within 2000ms",
      },
    ]);

    // Original promise resolves WITHOUT any retry -> original callback MUST receive the definitive `queued for the agent` receipt ONCE!
    resolveSlowBareAction(engine.emitAction("viewer:alice", bridge.session.currentUncertainAction()!));
    await new Promise((r) => setTimeout(r, 0));
    expect(slowReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "req-slow-no-retry",
        status: "uncertain: RESULT_UNCONFIRMED",
        uncertain: true,
        reason: "No response within 2000ms",
      },
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "req-slow-no-retry",
        status: "queued for the agent",
        committedStateRevision: 0,
        state: {},
      },
    ]);

    // Case 2: Atomic `save+action` drops response -> recovered via `Surface.retryState()` (`adapters.proposeState`) ->
    //         BOTH original `actionReply` AND `retryStateReply` receive the definitive terminal result!
    bridge.notifyTrustedGesture();
    const saveEff: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "op-r2a-atomic",
      baseRevision: 0,
      operations: [{ op: "set", key: "savedByAtomic", value: true }],
    };
    const actEff: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-r2a-atomic",
      expectedStateRevision: 0,
      payload: { text: "atomic save+action" },
    };
    bridge.onResult(makeFrameResult("ready", 3, [saveEff, actEff], { sourceRevision: 1 }), "dispatch");
    const origStateReceipts: BridgeStateReceipt[] = [];
    const origActionReceipts: BridgeResultReceipt[] = [];
    bridge.adapters.proposeState(saveEff, (r) => origStateReceipts.push(r));
    bridge.adapters.emitAction!(actEff, (r) => origActionReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));

    expect(origStateReceipts).toHaveLength(1);
    expect(origStateReceipts[0]?.type).toBe("uncertain");
    expect(origActionReceipts).toHaveLength(1);
    expect(origActionReceipts[0]?.uncertain).toBe(true);

    // Recover via guest `retryState()` (`adapters.proposeState` with original `op-r2a-atomic`)
    const retryStateReceipts: BridgeStateReceipt[] = [];
    bridge.adapters.proposeState(saveEff, (r) => retryStateReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));

    expect(retryStateReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "accepted",
        operationId: "op-r2a-atomic",
        revision: 1,
        state: { savedByAtomic: true },
      },
    ]);
    // Original `emitAction` callback ALSO received the definitive terminal receipt once!
    expect(origActionReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "req-r2a-atomic",
        status: "uncertain: RESULT_UNCONFIRMED",
        uncertain: true,
        reason: "dropped response after commit",
      },
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "req-r2a-atomic",
        status: "duplicate (already queued)",
        committedStateRevision: 1,
        state: { savedByAtomic: true },
      },
    ]);

    bridge.dispose();
  });

  it("R4a: wrong-ID responses naming a queued write, newer conflict snapshot, or another tracked action NEVER mutate coordinator queues/state/statuses", async () => {
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;
    let w1Attempt = 0;
    let bareAct2Attempt = 0;
    const diagnostics: string[] = [];

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r4a-nomutate-001",
      uncertainAfterMs: 1_000,
      onDiagnostic: (d) => diagnostics.push(`${d.phase}:${d.code}`),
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
        atomicSaveWithAction: false,
        async sendStateProposal(input): Promise<ProposeStateOutcome> {
          if (input.operationId === "w1-active") {
            w1Attempt += 1;
            if (w1Attempt === 1) {
              // Wrong ID deliberately naming queued `w2-queued`!
              return {
                kind: "denied",
                identity: IDENTITY,
                code: "LIMIT_EXCEEDED",
                message: "forged denial naming queued w2",
                operationId: "w2-queued",
              };
            }
            if (w1Attempt === 2) {
              // Wrong ID conflict carrying a newer revision 99!
              return {
                kind: "conflict",
                identity: IDENTITY,
                revision: 99,
                state: { poisoned: true },
                operationId: "forged-conflict-op",
              };
            }
            return {
              kind: "accepted",
              identity: IDENTITY,
              revision: 1,
              state: { step: 1 },
              operationId: "w1-active",
            };
          }
          return {
            kind: "accepted",
            identity: IDENTITY,
            revision: 2,
            state: { step: 1, next: 2 },
            operationId: input.operationId,
          };
        },
        async sendAction(input): Promise<EmitActionOutcome> {
          if (input.requestId === "act-bare-2") {
            bareAct2Attempt += 1;
            if (bareAct2Attempt === 1) {
              // Wrong ID naming already-settled submitted action `act-after-w2`!
              return {
                kind: "denied",
                identity: IDENTITY,
                code: "FORBIDDEN",
                message: "forged denial naming earlier action",
                requestId: "act-after-w2",
              };
            }
          }
          return {
            kind: "receipt",
            identity: IDENTITY,
            actionId: `act_${input.requestId}`,
            requestId: input.requestId,
            committedStateRevision: input.expectedStateRevision,
            state: { step: 1, next: 2 },
            status: "queued",
          };
        },
      },
    });

    bridge.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 1 }), "finish");

    // Put `w1-active` in flight, and queue `w2-queued` + `act-after-w2` behind it!
    const w1: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "w1-active",
      baseRevision: 0,
      operations: [{ op: "set", key: "step", value: 1 }],
    };
    const w2: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "w2-queued",
      baseRevision: 1,
      operations: [{ op: "set", key: "next", value: 2 }],
    };
    const actAfterW2: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "act-after-w2",
      expectedStateRevision: 0,
      payload: { text: "depends on w2" },
    };

    // Pause w1's microtask long enough to queue w2 + actAfterW2 before w1's 1st response settles
    bridge.onResult(makeFrameResult("ready", 2, [w1], { sourceRevision: 1 }), "dispatch");
    const w1Receipts: BridgeStateReceipt[] = [];
    bridge.adapters.proposeState(w1, (r) => w1Receipts.push(r));

    bridge.notifyTrustedGesture();
    bridge.onResult(makeFrameResult("ready", 3, [w2, actAfterW2], { sourceRevision: 1 }), "dispatch");
    const w2Receipts: BridgeStateReceipt[] = [];
    const actAfterW2Receipts: BridgeResultReceipt[] = [];
    bridge.adapters.proposeState(w2, (r) => w2Receipts.push(r));
    bridge.adapters.emitAction!(actAfterW2, (r) => actAfterW2Receipts.push(r));

    await new Promise((r) => setTimeout(r, 0));

    // Attempt 1 returned `denied` naming `w2-queued`:
    // MUST NOT drop `w2-queued`, MUST NOT cancel `act-after-w2`, MUST NOT clear `w1`'s timer!
    expect(bridge.session.currentStateRevision).toBe(0);
    expect(bridge.session.effectiveState()).toEqual({ step: 1, next: 2 });
    expect(bridge.session.pendingCount).toBe(2);
    expect(bridge.session.getActionStatus("act-after-w2")?.status).toBe("waiting_for_write");
    expect(w2Receipts).toHaveLength(0);
    expect(actAfterW2Receipts).toHaveLength(0);

    // Direct coordinator calls with those same wrong-ID payloads MUST ALSO leave state/queue/action untouched!
    bridge.session.applyServerOutcome({
      kind: "denied",
      identity: IDENTITY,
      code: "LIMIT_EXCEEDED",
      message: "direct wrong-id denial naming w2",
      operationId: "w2-queued",
    });
    bridge.session.applyServerOutcome({
      kind: "conflict",
      identity: IDENTITY,
      revision: 99,
      state: { poisoned: true },
      operationId: "forged-conflict-op",
    });
    expect(bridge.session.currentStateRevision).toBe(0);
    expect(bridge.session.effectiveState()).toEqual({ step: 1, next: 2 });
    expect(bridge.session.pendingCount).toBe(2);
    expect(bridge.session.getActionStatus("act-after-w2")?.status).toBe("waiting_for_write");

    // Fire deadline -> retry w1 -> Attempt 2 returns wrong-ID `conflict` at rev 99 -> STILL untouched!
    for (const cb of Array.from(timers.values())) cb();
    expect(w1Receipts[0]?.type).toBe("uncertain");
    bridge.adapters.proposeState(w1, (r) => w1Receipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(bridge.session.currentStateRevision).toBe(0);
    expect(bridge.session.effectiveState()).toEqual({ step: 1, next: 2 });
    expect(bridge.session.pendingCount).toBe(2);

    // Fire deadline -> retry w1 -> Attempt 3 returns genuine `w1-active` accepted -> `w2-queued` promotes -> `act-after-w2` promotes and settles!
    for (const cb of Array.from(timers.values())) cb();
    bridge.adapters.proposeState(w1, (r) => w1Receipts.push(r));
    await new Promise((r) => setTimeout(r, 10));

    expect(bridge.session.currentStateRevision).toBe(2);
    expect(bridge.session.effectiveState()).toEqual({ step: 1, next: 2 });
    expect(w2Receipts[0]).toMatchObject({ type: "accepted", operationId: "w2-queued", revision: 2 });
    expect(actAfterW2Receipts[0]).toMatchObject({ requestId: "act-after-w2", status: "queued for the agent" });
    expect(bridge.session.getActionStatus("act-after-w2")?.status).toBe("queued");

    // Now test bare action `act-bare-2` receiving wrong-ID `denied` naming already-settled `act-after-w2`!
    bridge.notifyTrustedGesture();
    const actBare2: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "act-bare-2",
      expectedStateRevision: 2,
      payload: { text: "second bare" },
    };
    bridge.onResult(makeFrameResult("ready", 4, [actBare2], { sourceRevision: 1, stateRevision: 2 }), "dispatch");
    const actBare2Receipts: BridgeResultReceipt[] = [];
    bridge.adapters.emitAction!(actBare2, (r) => actBare2Receipts.push(r));
    await new Promise((r) => setTimeout(r, 0));

    // Direct coordinator call with wrong-ID naming `act-after-w2` MUST NOT overwrite `act-after-w2`'s `queued` status,
    // while `act-bare-2`'s wrong-ID transport response immediately transitioned `act-bare-2` to `uncertain` (`R6-4`)!
    bridge.session.applyActionOutcome({
      kind: "denied",
      identity: IDENTITY,
      code: "FORBIDDEN",
      message: "direct wrong-id action denial",
      requestId: "act-after-w2",
    });
    expect(bridge.session.getActionStatus("act-after-w2")?.status).toBe("queued");
    expect(bridge.session.getActionStatus("act-bare-2")?.submissionStatus).toBe("uncertain");
    expect(actBare2Receipts[0]?.uncertain).toBe(true);

    // Retry `act-bare-2` -> genuine response settles `act-bare-2` while `act-after-w2` remains `queued`!
    expect(bridge.retryUncertainAction("act-bare-2")).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(actBare2Receipts[1]).toMatchObject({ requestId: "act-bare-2", status: "queued for the agent" });
    expect(bridge.session.getActionStatus("act-after-w2")?.status).toBe("queued");
    expect(diagnostics).toContain("state:STALE_RECEIPT");
    expect(diagnostics).toContain("action:STALE_RECEIPT");

    bridge.dispose();
  });

  it("R5: >64 minted tokens and >256 retired Surface incarnations NEVER regain validity after unbind/rebind", async () => {
    const sentState: ProposeStateInput[] = [];
    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r5-eviction-001",
      transport: {
        async sendStateProposal(input) {
          sentState.push(input);
          return {
            kind: "accepted",
            identity: IDENTITY,
            revision: input.expectedRevision + 1,
            state: { ok: true },
            operationId: input.operationId,
          };
        },
        async sendAction(input) {
          return {
            kind: "receipt",
            identity: IDENTITY,
            actionId: "act_r5_ok",
            requestId: input.requestId,
            committedStateRevision: input.expectedStateRevision,
            state: { ok: true },
            status: "queued",
          };
        },
      },
    });

    const incarnations = Array.from({ length: 300 }, (_, i) => ({ incarnationIndex: i }));

    // 1. Bind `incarnations[0]` at `{ sourceRevision: 7, runtimeEpoch: 1, frameRevision: 3 }` and mint 70 (> 64) unconsumed tokens!
    bridge.onResult(
      makeFrameResult("ready", 3, [], { sourceRevision: 7, runtimeEpoch: 1 }),
      "source",
      { revisionSpace: "authority", sourceRevision: 7, surface: incarnations[0]! },
    );
    const mintedTokens = Array.from({ length: 70 }, () => bridge.session.mintActivationToken({ nowMs: 1_000 }));
    const veryFirstToken = mintedTokens[0]!;

    // 2. Cycle through 299 more incarnations (`1..299`) and retire all 300 (> 256) incarnations, ending in `unbound`!
    for (let i = 1; i < incarnations.length; i += 1) {
      bridge.onResult(
        makeFrameResult("ready", 3, [], { sourceRevision: 7, runtimeEpoch: 1 }),
        "source",
        { revisionSpace: "authority", sourceRevision: 7, surface: incarnations[i]! },
      );
      bridge.unbindSource(`retire-${i}`);
    }
    expect(bridge.session.isSourceUnbound).toBe(true);

    // 3. Delayed `source` / `finish` lifecycle callbacks from `incarnations[0]` (evicted if a 256-cap existed!)
    //    MUST remain rejected and MUST NOT rebind the bridge!
    bridge.onResult(
      makeFrameResult("ready", 3, [], { sourceRevision: 7, runtimeEpoch: 1 }),
      "source",
      { revisionSpace: "authority", sourceRevision: 7, surface: incarnations[0]! },
    );
    bridge.onResult(
      makeFrameResult("ready", 3, [], { sourceRevision: 7, runtimeEpoch: 1 }),
      "finish",
      { revisionSpace: "authority", sourceRevision: 7, surface: incarnations[0]! },
    );
    expect(bridge.session.isSourceUnbound).toBe(true);
    expect(bridge.bindSource({ sourceRevision: 7, runtimeEpoch: 1, frameRevision: 3, finished: true, surface: incarnations[0]! })).toBe(false);
    expect(bridge.session.isSourceUnbound).toBe(true);

    // 4. Legitimate fresh `currentSurface` binds with the EXACT colliding tuple `{ 7, 1, 3 }`:
    //    `veryFirstToken` (#1 of 70, still within TTL at `nowMs: 1_050`) MUST remain rejected (`STALE_ACTIVATION_TOKEN`),
    //    while a freshly minted token in the new binding succeeds!
    const currentSurface = { incarnationIndex: 300 };
    bridge.onResult(
      makeFrameResult("ready", 3, [], { sourceRevision: 7, runtimeEpoch: 1 }),
      "source",
      { revisionSpace: "authority", sourceRevision: 7, surface: currentSurface },
    );
    expect(bridge.session.isSourceUnbound).toBe(false);

    const staleAttempt = bridge.session.prepareAction({
      action: "reply",
      payload: { text: "forged-with-evicted-token-0" },
      activationToken: veryFirstToken,
      nowMs: 1_050,
    });
    expect(staleAttempt.ok).toBe(false);
    if (!staleAttempt.ok) {
      expect(staleAttempt.diagnostic.code).toBe("STALE_ACTIVATION_TOKEN");
    }

    const freshToken = bridge.session.mintActivationToken({ nowMs: 1_060 });
    const validAttempt = bridge.session.prepareAction({
      action: "reply",
      payload: { text: "legitimate" },
      activationToken: freshToken,
      nowMs: 1_070,
    });
    expect(validAttempt.ok).toBe(true);

    bridge.dispose();
  });

  it("R5b: enforces original-issuer binding revocation in exported verifyUserActivationToken and across colliding-ID sessions while preserving standalone minting", () => {
    const sharedSessionId = "shared-explicit-session-instance-id";
    const sessionA = new ClientStateSession({
      identity: IDENTITY,
      sessionInstanceId: sharedSessionId,
    });
    const sessionB = new ClientStateSession({
      identity: IDENTITY,
      sessionInstanceId: sharedSessionId,
    });

    // 1. Bind both Session A and Session B at the exact same tuple `{ sourceRevision: 7, runtimeEpoch: 1, frameRevision: 3 }`.
    sessionA.bindSource({ sourceRevision: 7, runtimeEpoch: 1, frameRevision: 3, finished: true });
    sessionB.bindSource({ sourceRevision: 7, runtimeEpoch: 1, frameRevision: 3, finished: true });

    const tokenA1 = sessionA.mintActivationToken({ nowMs: 1_000 });

    // Before unbind: exported verifier (consume: false) accepts `tokenA1`, while colliding `sessionB`
    // rejects it because `tokenA1` belongs to `sessionA`'s issuer authority!
    const preUnbindVerify = verifyUserActivationToken(tokenA1, {
      identity: IDENTITY,
      sessionInstanceId: sharedSessionId,
      sourceRevision: 7,
      runtimeEpoch: 1,
      frameRevision: 3,
      nowMs: 1_020,
      consume: false,
    });
    expect(preUnbindVerify).toEqual({ ok: true });

    const crossSessionLiveAttempt = sessionB.prepareAction({
      action: "reply",
      payload: { text: "cross-session-live" },
      activationToken: tokenA1,
      nowMs: 1_025,
    });
    expect(crossSessionLiveAttempt.ok).toBe(false);
    if (!crossSessionLiveAttempt.ok) {
      expect(crossSessionLiveAttempt.diagnostic.code).toBe("STALE_ACTIVATION_TOKEN");
    }

    // 2. Unbind Session A and also try minting a token while unbound (`tokenWhileUnbound`).
    sessionA.unbindSource("retire-binding-a");
    const tokenWhileUnbound = sessionA.mintActivationToken({ nowMs: 1_030 });

    const whileUnboundVerify = verifyUserActivationToken(tokenA1, {
      identity: IDENTITY,
      sessionInstanceId: sharedSessionId,
      sourceRevision: 7,
      runtimeEpoch: 1,
      frameRevision: 3,
      nowMs: 1_035,
      consume: false,
    });
    expect(whileUnboundVerify.ok).toBe(false);
    if (!whileUnboundVerify.ok) {
      expect(whileUnboundVerify.code).toBe("STALE_ACTIVATION_TOKEN");
    }

    // 3. Rebind Session A at the EXACT same numeric tuple `{ 7, 1, 3 }`, still well within TTL (`nowMs: 1_050`).
    sessionA.bindSource({ sourceRevision: 7, runtimeEpoch: 1, frameRevision: 3, finished: true });

    // Exported `verifyUserActivationToken(..., { consume: false })` MUST reject `tokenA1` and `tokenWhileUnbound`!
    const postRebindVerifyNonConsuming = verifyUserActivationToken(tokenA1, {
      identity: IDENTITY,
      sessionInstanceId: sharedSessionId,
      sourceRevision: 7,
      runtimeEpoch: 1,
      frameRevision: 3,
      nowMs: 1_050,
      consume: false,
    });
    expect(postRebindVerifyNonConsuming.ok).toBe(false);
    if (!postRebindVerifyNonConsuming.ok) {
      expect(postRebindVerifyNonConsuming.code).toBe("STALE_ACTIVATION_TOKEN");
    }

    const postRebindVerifyConsuming = verifyUserActivationToken(tokenA1, {
      identity: IDENTITY,
      sessionInstanceId: sharedSessionId,
      sourceRevision: 7,
      runtimeEpoch: 1,
      frameRevision: 3,
      nowMs: 1_050,
    });
    expect(postRebindVerifyConsuming.ok).toBe(false);
    if (!postRebindVerifyConsuming.ok) {
      expect(postRebindVerifyConsuming.code).toBe("STALE_ACTIVATION_TOKEN");
    }

    const unboundTokenVerifyAfterRebind = verifyUserActivationToken(tokenWhileUnbound, {
      identity: IDENTITY,
      sessionInstanceId: sharedSessionId,
      sourceRevision: 7,
      runtimeEpoch: 1,
      frameRevision: 3,
      nowMs: 1_050,
      consume: false,
    });
    expect(unboundTokenVerifyAfterRebind.ok).toBe(false);
    if (!unboundTokenVerifyAfterRebind.ok) {
      expect(unboundTokenVerifyAfterRebind.code).toBe("STALE_ACTIVATION_TOKEN");
    }

    // Colliding Session B MUST ALSO reject `tokenA1` even though Session B has the identical `sessionInstanceId` and tuple!
    const crossSessionRevokedAttempt = sessionB.prepareAction({
      action: "reply",
      payload: { text: "cross-session-revoked" },
      activationToken: tokenA1,
      nowMs: 1_050,
    });
    expect(crossSessionRevokedAttempt.ok).toBe(false);
    if (!crossSessionRevokedAttempt.ok) {
      expect(crossSessionRevokedAttempt.diagnostic.code).toBe("STALE_ACTIVATION_TOKEN");
    }

    // 4. Fresh token minted on Session A's new binding succeeds via BOTH exported verifier (`consume: false`) and `sessionA.prepareAction`!
    const tokenA2 = sessionA.mintActivationToken({ nowMs: 1_060 });
    const freshVerify = verifyUserActivationToken(tokenA2, {
      identity: IDENTITY,
      sessionInstanceId: sharedSessionId,
      sourceRevision: 7,
      runtimeEpoch: 1,
      frameRevision: 3,
      nowMs: 1_065,
      consume: false,
    });
    expect(freshVerify).toEqual({ ok: true });

    const validSessionAttempt = sessionA.prepareAction({
      action: "reply",
      payload: { text: "fresh-binding-action" },
      activationToken: tokenA2,
      nowMs: 1_070,
    });
    expect(validSessionAttempt.ok).toBe(true);

    // Once consumed by `prepareAction`, exported verifier also sees consumption!
    const postConsumeVerify = verifyUserActivationToken(tokenA2, {
      identity: IDENTITY,
      sessionInstanceId: sharedSessionId,
      sourceRevision: 7,
      runtimeEpoch: 1,
      frameRevision: 3,
      nowMs: 1_075,
      consume: false,
    });
    expect(postConsumeVerify.ok).toBe(false);
    if (!postConsumeVerify.ok) {
      expect(postConsumeVerify.code).toBe("STALE_ACTIVATION_TOKEN");
    }

    // 5. Explicit standalone `mintUserActivationToken` contract remains supported through both verifier and coordinator!
    const standaloneToken = mintUserActivationToken({
      identity: IDENTITY,
      sessionInstanceId: sharedSessionId,
      sourceRevision: 7,
      runtimeEpoch: 1,
      frameRevision: 3,
      allowedAction: "reply",
      nowMs: 1_080,
    });
    expect(
      verifyUserActivationToken(standaloneToken, {
        identity: IDENTITY,
        sessionInstanceId: sharedSessionId,
        sourceRevision: 7,
        runtimeEpoch: 1,
        frameRevision: 3,
        action: "reply",
        nowMs: 1_085,
        consume: false,
      }),
    ).toEqual({ ok: true });
    const standaloneCoordinatorAttempt = sessionA.prepareAction({
      action: "reply",
      payload: { text: "standalone-supported" },
      activationToken: standaloneToken,
      nowMs: 1_090,
    });
    expect(standaloneCoordinatorAttempt.ok).toBe(true);
  });

  it("P5-3 (#1, #2, #3): settles queued writes and waiting actions immediately at source switch with structured local-withdrawal and SOURCE_SWITCHED while keeping in-flight write receipt independent", async () => {
    const outcomes: BridgeInteractionOutcomeEvent[] = [];
    const sentStateIds: string[] = [];
    let releaseW1: ((outcome: ProposeStateOutcome) => void) | null = null;

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-p53-switch",
      onInteractionOutcome: (ev) => outcomes.push(ev),
      transport: {
        async sendStateProposal(input) {
          sentStateIds.push(`${input.operationId}@${input.sourceRevision}`);
          return await new Promise<ProposeStateOutcome>((resolve) => {
            releaseW1 = resolve;
          });
        },
        async sendAction() {
          throw new Error("Waiting action must never leave transport after source switch");
        },
      },
    });

    bridge.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 1 }), "finish");

    // 1. `w.1` goes out at `sourceRevision: 1` and its answer is held.
    const w1: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "w.1",
      baseRevision: 0,
      operations: [{ op: "set", key: "first", value: "sent" }],
    };
    const w1Receipts: BridgeStateReceipt[] = [];
    bridge.onResult(makeFrameResult("ready", 2, [w1], { sourceRevision: 1 }), "dispatch");
    bridge.adapters.proposeState(w1, (r) => w1Receipts.push(r));

    // 2. Behind `w.1`, click queues `w.2` and waiting action `act.1`.
    const w2: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "w.2",
      baseRevision: 0,
      operations: [{ op: "set", key: "second", value: "never sent" }],
    };
    const act1: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "act.1",
      expectedStateRevision: 0,
      payload: { text: "summarize" },
    };
    const w2Receipts: BridgeStateReceipt[] = [];
    const act1Receipts: BridgeResultReceipt[] = [];
    bridge.notifyTrustedGesture();
    bridge.onResult(makeFrameResult("ready", 3, [w2, act1], { sourceRevision: 1 }), "dispatch");
    bridge.adapters.proposeState(w2, (r) => w2Receipts.push(r));
    bridge.adapters.emitAction!(act1, (r) => act1Receipts.push(r));

    expect(sentStateIds).toEqual(["w.1@1"]);
    expect(w1Receipts).toHaveLength(0);
    expect(w2Receipts).toHaveLength(0);
    expect(act1Receipts).toHaveLength(0);

    // 3. Switch to `sourceRevision: 2` BEFORE `w.1` settles:
    //    `w.2` and `act.1` MUST settle synchronously at the switch decision!
    bridge.onResult(
      makeFrameResult("ready", 1, [], { sourceRevision: 2, runtimeEpoch: 2 }),
      "finish",
      { revisionSpace: "authority", sourceRevision: 2 },
    );

    expect(w2Receipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "withdrawn",
        operationId: "w.2",
        reason: "source-switched",
        draftOperations: [{ op: "set", key: "second", value: "never sent" }],
        revision: 0,
        state: {},
      },
    ]);
    expect(act1Receipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "act.1",
        status: "not sent: SOURCE_SWITCHED",
      },
    ]);
    expect(outcomes).toEqual([
      {
        dispatchSeq: 2,
        kind: "write",
        operationId: "w.2",
        result: "withdrawn",
        reason: "source-switched",
        draftOperations: [{ op: "set", key: "second", value: "never sent" }],
      },
      {
        dispatchSeq: 2,
        kind: "action",
        requestId: "act.1",
        result: "not-sent",
        code: "SOURCE_SWITCHED",
      },
    ]);
    expect(w1Receipts).toHaveLength(0);

    // 4. Now `w.1`'s late answer arrives as `accepted`: `w.1` is reported as `saved` independently,
    //    and neither `w.2` nor `act.1` receives a duplicate callback!
    releaseW1!({
      kind: "accepted",
      identity: IDENTITY,
      operationId: "w.1",
      revision: 1,
      state: { first: "sent" },
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(w1Receipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "accepted",
        operationId: "w.1",
        revision: 1,
        state: { first: "sent" },
      },
    ]);
    expect(w2Receipts).toHaveLength(1);
    expect(act1Receipts).toHaveLength(1);
    expect(sentStateIds).toEqual(["w.1@1"]);

    bridge.dispose();
  });

  it("P5-3 (#4): settles rebound click on obsolete base as structured concurrent-state withdrawal (retaining draft) when late receipt advances state, while promoting still-valid source+base click under original envelope when late receipt is denied", async () => {
    // Subcase A: Late receipt advances state (`0 -> 1`) -> `w.5` (computed on `baseRevision: 0`) is withdrawn with `concurrent-state` and draft retained!
    const outcomesA: BridgeInteractionOutcomeEvent[] = [];
    const sentA: ProposeStateInput[] = [];
    let releaseW1A: ((outcome: ProposeStateOutcome) => void) | null = null;

    const bridgeA = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-p53-rebind-a",
      onInteractionOutcome: (ev) => outcomesA.push(ev),
      transport: {
        async sendStateProposal(input) {
          sentA.push(input);
          if (input.operationId === "w.1") {
            return await new Promise<ProposeStateOutcome>((resolve) => {
              releaseW1A = resolve;
            });
          }
          throw new Error(`Unexpected outbound write ${input.operationId}`);
        },
      },
    });

    bridgeA.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 1 }), "finish", {
      revisionSpace: "authority",
      sourceRevision: 1,
    });
    const w1: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "w.1",
      baseRevision: 0,
      operations: [{ op: "set", key: "first", value: "sent" }],
    };
    bridgeA.onResult(makeFrameResult("ready", 2, [w1], { sourceRevision: 1 }), "dispatch");
    bridgeA.adapters.proposeState(w1, () => {});

    // Unbind (`preview`) and re-bind (`source(1)`) while `w.1` is still out!
    bridgeA.unbindSource("entered preview");
    bridgeA.bindSource({ sourceRevision: 1, runtimeEpoch: 2, frameRevision: 1, finished: true });

    const w5: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "w.5",
      baseRevision: 0,
      operations: [{ op: "set", key: "fifth", value: "of the new binding" }],
    };
    const w5Receipts: BridgeStateReceipt[] = [];
    bridgeA.onResult(
      makeFrameResult("ready", 2, [w5], { sourceRevision: 1, runtimeEpoch: 2 }),
      "dispatch",
      { revisionSpace: "authority", sourceRevision: 1 },
    );
    bridgeA.adapters.proposeState(w5, (r) => w5Receipts.push(r));
    expect(w5Receipts).toHaveLength(0);

    // Late `accepted` receipt for `w.1` advances state to `revision: 1` -> `w.5` MUST be answered as `withdrawn` (`concurrent-state`)!
    releaseW1A!({
      kind: "accepted",
      identity: IDENTITY,
      operationId: "w.1",
      revision: 1,
      state: { first: "sent" },
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(sentA.map((s) => s.operationId)).toEqual(["w.1"]);
    expect(w5Receipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "withdrawn",
        operationId: "w.5",
        reason: "concurrent-state",
        draftOperations: [{ op: "set", key: "fifth", value: "of the new binding" }],
        revision: 1,
        state: { first: "sent" },
      },
    ]);
    expect(outcomesA.find((o) => o.kind === "write" && o.operationId === "w.5")).toEqual({
      dispatchSeq: 2,
      kind: "write",
      operationId: "w.5",
      result: "withdrawn",
      reason: "concurrent-state",
      draftOperations: [{ op: "set", key: "fifth", value: "of the new binding" }],
    });
    bridgeA.dispose();

    // Subcase B: Switch `1 -> 2` while `w.1` is out, click `w.6` at `(sourceRevision: 2, baseRevision: 0)`,
    //            then `w.1` answers `denied` (`STALE_EVENT`, keeping `confirmedRevision === 0`):
    //            `w.6`'s source AND base are still valid, so `w.6` advances under its original frozen envelope!
    const sentB: ProposeStateInput[] = [];
    let releaseW1B: ((outcome: ProposeStateOutcome) => void) | null = null;
    const bridgeB = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-p53-rebind-b",
      transport: {
        async sendStateProposal(input) {
          sentB.push(input);
          if (input.operationId === "w.1") {
            return await new Promise<ProposeStateOutcome>((resolve) => {
              releaseW1B = resolve;
            });
          }
          return {
            kind: "accepted",
            identity: IDENTITY,
            operationId: input.operationId,
            revision: 1,
            state: { sixth: "saved-under-v2" },
          };
        },
      },
    });

    bridgeB.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 1 }), "finish", {
      revisionSpace: "authority",
      sourceRevision: 1,
    });
    bridgeB.onResult(makeFrameResult("ready", 2, [w1], { sourceRevision: 1 }), "dispatch");
    bridgeB.adapters.proposeState(w1, () => {});

    // Switch to `sourceRevision: 2` and click `w.6` while `w.1` is still out
    bridgeB.onResult(
      makeFrameResult("ready", 1, [], { sourceRevision: 2, runtimeEpoch: 2 }),
      "finish",
      { revisionSpace: "authority", sourceRevision: 2 },
    );
    const w6: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 2,
      operationId: "w.6",
      baseRevision: 0,
      operations: [{ op: "set", key: "sixth", value: "saved-under-v2" }],
    };
    const w6Receipts: BridgeStateReceipt[] = [];
    bridgeB.onResult(
      makeFrameResult("ready", 2, [w6], { sourceRevision: 2, runtimeEpoch: 2 }),
      "dispatch",
      { revisionSpace: "authority", sourceRevision: 2 },
    );
    bridgeB.adapters.proposeState(w6, (r) => w6Receipts.push(r));

    releaseW1B!({
      kind: "denied",
      identity: IDENTITY,
      operationId: "w.1",
      code: "STALE_EVENT",
      message: "sourceRevision 1 is stale",
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(sentB.map((s) => `${s.operationId}@${s.sourceRevision}:${s.expectedRevision}`)).toEqual([
      "w.1@1:0",
      "w.6@2:0",
    ]);
    expect(w6Receipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "accepted",
        operationId: "w.6",
        revision: 1,
        state: { sixth: "saved-under-v2" },
      },
    ]);
    bridgeB.dispose();
  });

  it("P5-1, P5-2 & wire-shape guard: rejects malformed/unknown-kind matching-ID outcomes, exposes FORBIDDEN & RETRY_BUDGET_EXHAUSTED on write/action retries, and re-arms frozen-envelope recovery after >30s outage", async () => {
    let clockMs = 1_000;
    const outcomes: BridgeInteractionOutcomeEvent[] = [];
    const sentActions: EmitActionInput[] = [];
    const sentStates: ProposeStateInput[] = [];
    let failTransport = true;
    let returnMalformedOnce = false;

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-p52-recovery",
      now: () => clockMs,
      sessionOptions: {
        retryBudget: {
          maxAttempts: 2,
          initialDelayMs: 100,
          maxDelayMs: 1_000,
          maxElapsedMs: 30_000,
        },
      },
      onInteractionOutcome: (ev) => outcomes.push(ev),
      transport: {
        async sendStateProposal(input) {
          sentStates.push(input);
          if (failTransport) throw new Error("503 halted");
          if (returnMalformedOnce) {
            returnMalformedOnce = false;
            return { kind: "unknown", identity: IDENTITY, operationId: input.operationId } as unknown as ProposeStateOutcome;
          }
          return {
            kind: "accepted",
            identity: IDENTITY,
            operationId: input.operationId,
            revision: 1,
            state: { note: "saved-once" },
          };
        },
        async sendAction(input) {
          sentActions.push(input);
          if (failTransport) throw new Error("503 halted");
          if (returnMalformedOnce) {
            returnMalformedOnce = false;
            return { kind: "unknown", identity: IDENTITY, requestId: input.requestId } as unknown as EmitActionOutcome;
          }
          return {
            kind: "receipt",
            identity: IDENTITY,
            actionId: "act_1",
            requestId: input.requestId,
            committedStateRevision: 1,
            state: { note: "saved-once" },
            status: "duplicate",
          };
        },
      },
    });

    bridge.onResult(makeFrameResult("ready", 1, [], { sourceRevision: 1 }), "finish");

    // 1. Standalone write hits transport failure -> uncertain -> suspend (401) -> FORBIDDEN -> resume -> >30s outage -> RETRY_BUDGET_EXHAUSTED -> rearmUncertainRecovery -> malformed matching-ID ignored -> clean recovery with SAME operationId!
    const w1: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "op-outage-1",
      baseRevision: 0,
      operations: [{ op: "set", key: "note", value: "saved-once" }],
    };
    const w1Receipts: BridgeStateReceipt[] = [];
    bridge.onResult(makeFrameResult("ready", 2, [w1], { sourceRevision: 1 }), "dispatch");
    bridge.adapters.proposeState(w1, (r) => w1Receipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(w1Receipts.at(-1)?.type).toBe("uncertain");

    // Suspend on 401 -> retry emits `FORBIDDEN` without sending or clearing uncertainty!
    bridge.suspendExternalCapabilities("401 access token rotated");
    bridge.adapters.proposeState(w1, (r) => w1Receipts.push(r));
    expect(w1Receipts.at(-1)).toMatchObject({ type: "uncertain", operationId: "op-outage-1", code: "FORBIDDEN" });
    expect(sentStates).toHaveLength(1);
    expect(bridge.rearmUncertainRecovery()).toMatchObject({ ok: false, code: "FORBIDDEN" });

    // Restore access, advance clock past 30s (`40_000ms` > `30_000ms`) -> `RETRY_BUDGET_EXHAUSTED`!
    bridge.resumeExternalCapabilities();
    clockMs = 42_000;
    bridge.adapters.proposeState(w1, (r) => w1Receipts.push(r));
    expect(w1Receipts.at(-1)).toMatchObject({
      type: "uncertain",
      operationId: "op-outage-1",
      code: "RETRY_BUDGET_EXHAUSTED",
    });
    expect(sentStates).toHaveLength(1);

    // Explicit `rearmUncertainRecovery()` re-opens window with the EXACT same frozen proposal!
    expect(bridge.rearmUncertainRecovery()).toEqual({
      ok: true,
      operationId: "op-outage-1",
      requestId: null,
    });
    failTransport = false;
    returnMalformedOnce = true;
    bridge.adapters.proposeState(w1, (r) => w1Receipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    // Malformed matching-ID `{ kind: "unknown" }` MUST NOT settle `op-outage-1`!
    expect(bridge.session.hasInFlightWrite).toBe(true);
    expect(
      bridge.session.applyServerOutcomeWithStatus({
        kind: "denied",
        identity: IDENTITY,
        operationId: "op-outage-1",
        code: "NOT_A_VALID_DENIAL_CODE" as never,
        message: "malformed denial",
      }),
    ).toEqual({ applied: false, state: { note: "saved-once" } });

    // Mark uncertain again and complete genuine recovery with exact same `op-outage-1`!
    bridge.session.markInFlightUncertain("malformed wire reply", clockMs);
    bridge.adapters.proposeState(w1, (r) => w1Receipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(sentStates.map((s) => s.operationId)).toEqual(["op-outage-1", "op-outage-1", "op-outage-1"]);
    expect(sentStates[2]).toBe(sentStates[0]);
    expect(w1Receipts.at(-1)).toMatchObject({ type: "accepted", operationId: "op-outage-1", revision: 1 });

    // 2. Action hits >30s outage + attempts exhaustion -> `retryUncertainActionWithStatus` reports `FORBIDDEN` & `RETRY_BUDGET_EXHAUSTED`, then `{ resetBudget: true }` recovers with the EXACT same `requestId`!
    failTransport = true;
    const act1: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-outage-1",
      expectedStateRevision: 1,
      payload: { text: "ping" },
    };
    const actReceipts: BridgeResultReceipt[] = [];
    bridge.notifyTrustedGesture();
    bridge.onResult(makeFrameResult("ready", 3, [act1], { sourceRevision: 1 }), "dispatch");
    bridge.adapters.emitAction!(act1, (r) => actReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(actReceipts.at(-1)?.uncertain).toBe(true);

    bridge.suspendExternalCapabilities("401 action retry");
    expect(bridge.retryUncertainActionWithStatus()).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(sentActions).toHaveLength(1);

    bridge.resumeExternalCapabilities();
    clockMs += 35_000;
    expect(bridge.retryUncertainActionWithStatus()).toMatchObject({
      ok: false,
      code: "RETRY_BUDGET_EXHAUSTED",
    });
    expect(outcomes.at(-1)).toMatchObject({
      kind: "action",
      requestId: "req-outage-1",
      result: "uncertain",
      code: "RETRY_BUDGET_EXHAUSTED",
    });

    // Malformed action wire outcome with matching `requestId` is rejected without settling!
    expect(
      bridge.session.applyActionOutcomeWithStatus({
        kind: "unknown",
        identity: IDENTITY,
        requestId: "req-outage-1",
      } as unknown as EmitActionOutcome),
    ).toMatchObject({ applied: false });

    failTransport = false;
    const restarted = bridge.retryUncertainActionWithStatus(undefined, undefined, { resetBudget: true });
    expect(restarted).toEqual({ ok: true, id: "req-outage-1", attempts: 2 });
    await new Promise((r) => setTimeout(r, 0));
    expect(sentActions.map((a) => a.requestId)).toEqual(["req-outage-1", "req-outage-1"]);
    expect(sentActions[1]).toBe(sentActions[0]);
    expect(actReceipts.at(-1)).toMatchObject({
      requestId: "req-outage-1",
      status: "duplicate (already queued)",
      committedStateRevision: 1,
    });

    bridge.dispose();
  });

  it("R6-1 & msg=d1fc4a43: enforces live suspension gate before first transport handoff across prepared state, bare action, and atomic save+action while preserving external uncertain recovery and coalescedOperationIds", async () => {
    const sentProposals: ProposeStateInput[] = [];
    const sentActions: Array<{ input: EmitActionInput; gesture: SurfaceHostGestureMeta }> = [];
    const outcomes: BridgeInteractionOutcomeEvent[] = [];
    let failExternalWriteOnce = true;

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r6-1",
      onInteractionOutcome: (ev) => outcomes.push(ev),
      transport: {
        async sendStateProposal(input) {
          sentProposals.push(input);
          if (failExternalWriteOnce) {
            failExternalWriteOnce = false;
            throw new Error("503 external outage");
          }
          return {
            kind: "accepted",
            identity: IDENTITY,
            revision: input.expectedRevision + 1,
            state: { saved: true },
            operationId: input.operationId,
          };
        },
        async sendAction(input, gesture) {
          sentActions.push({ input, gesture });
          return {
            kind: "receipt",
            identity: IDENTITY,
            actionId: "act_r6_1",
            requestId: input.requestId,
            committedStateRevision: input.saveOperations ? input.expectedStateRevision + 1 : input.expectedStateRevision,
            state: { saved: true, submitted: true },
            status: "queued",
          };
        },
      },
    });

    bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true });

    // 1. Prepared outbound state write + dependent queued write: suspend BEFORE adapter consumption!
    const prepW1: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "prep-w1",
      baseRevision: 0,
      operations: [{ op: "set", key: "draft", value: "alpha" }],
    };
    const prepW2: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "prep-w2",
      baseRevision: 0,
      operations: [{ op: "set", key: "draft2", value: "beta" }],
    };
    bridge.onResult(makeFrameResult("ready", 2, [prepW1, prepW2], { sourceRevision: 1 }), "dispatch");
    bridge.suspendExternalCapabilities("401 revoked before adapter handoff");

    const prepW1Receipts: BridgeStateReceipt[] = [];
    const prepW2Receipts: BridgeStateReceipt[] = [];
    bridge.adapters.proposeState(prepW1, (r) => prepW1Receipts.push(r));
    bridge.adapters.proposeState(prepW2, (r) => prepW2Receipts.push(r));
    expect(sentProposals).toHaveLength(0);
    expect(prepW1Receipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "denied",
        operationId: "prep-w1",
        code: "FORBIDDEN",
        local: true,
      },
    ]);
    expect(prepW2Receipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "withdrawn",
        operationId: "prep-w2",
        reason: "denied",
        draftOperations: [{ op: "set", key: "draft2", value: "beta" }],
        revision: 0,
        state: {},
      },
    ]);
    // Local intent retained in `getDiscardedDrafts`!
    expect(bridge.session.getDiscardedDrafts().map((d) => d.operationId)).toEqual(["prep-w1", "prep-w2"]);
    expect(outcomes.find((o) => o.kind === "write" && o.operationId === "prep-w1")).toMatchObject({
      result: "denied",
      code: "FORBIDDEN",
      local: true,
    });

    // 2. Resume -> prepare bare action -> suspend BEFORE `adapters.emitAction` -> zero transport calls!
    bridge.resumeExternalCapabilities();
    bridge.notifyTrustedGesture();
    const prepAct: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "prep-act-1",
      expectedStateRevision: 0,
      payload: { text: "blocked bare" },
    };
    bridge.onResult(makeFrameResult("ready", 3, [prepAct], { sourceRevision: 1 }), "dispatch");
    bridge.suspendExternalCapabilities("401 before bare action handoff");
    const prepActReceipts: BridgeResultReceipt[] = [];
    bridge.adapters.emitAction!(prepAct, (r) => prepActReceipts.push(r));
    expect(sentActions).toHaveLength(0);
    expect(prepActReceipts).toEqual([
      { surfaceId: IDENTITY.surfaceId, surfaceGeneration: 1, requestId: "prep-act-1", status: "denied: FORBIDDEN" },
    ]);
    expect(outcomes.find((o) => o.kind === "action" && o.requestId === "prep-act-1")).toMatchObject({
      result: "denied",
      code: "FORBIDDEN",
      local: true,
    });

    // 3. Resume -> prepare atomic `save+action` -> suspend directly via `bridge.session.suspendExternalCapabilities()`
    //    BEFORE adapter consumption -> live pre-handoff gate STILL blocks transport!
    bridge.resumeExternalCapabilities();
    bridge.notifyTrustedGesture();
    const prepSave: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "prep-save-op",
      baseRevision: 0,
      operations: [{ op: "set", key: "k", value: 1 }],
    };
    const prepSaveAct: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "prep-save-act",
      expectedStateRevision: 0,
      payload: { text: "blocked atomic" },
    };
    bridge.onResult(makeFrameResult("ready", 4, [prepSave, prepSaveAct], { sourceRevision: 1 }), "dispatch");
    bridge.session.suspendExternalCapabilities("direct session suspend before handoff");

    const prepSaveReceipts: BridgeStateReceipt[] = [];
    const prepSaveActReceipts: BridgeResultReceipt[] = [];
    bridge.adapters.proposeState(prepSave, (r) => prepSaveReceipts.push(r));
    bridge.adapters.emitAction!(prepSaveAct, (r) => prepSaveActReceipts.push(r));
    expect(sentProposals).toHaveLength(0);
    expect(sentActions).toHaveLength(0);
    expect(prepSaveReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "denied",
        operationId: "prep-save-op",
        code: "FORBIDDEN",
        local: true,
      },
    ]);
    expect(prepSaveActReceipts).toEqual([
      { surfaceId: IDENTITY.surfaceId, surfaceGeneration: 1, requestId: "prep-save-act", status: "denied: FORBIDDEN" },
    ]);

    // 4. Resume -> genuinely external write enters `uncertain` -> suspend & resume preserves exact frozen ID/envelope,
    //    and atomic `save+action` exposes immutable `gesture.coalescedOperationIds`!
    bridge.resumeExternalCapabilities();
    const extW1: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "ext-w1",
      baseRevision: 0,
      operations: [{ op: "set", key: "saved", value: true }],
    };
    bridge.onResult(makeFrameResult("ready", 5, [extW1], { sourceRevision: 1 }), "dispatch");
    const extW1Receipts: BridgeStateReceipt[] = [];
    bridge.adapters.proposeState(extW1, (r) => extW1Receipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(sentProposals).toHaveLength(1);
    expect(extW1Receipts[0]?.type).toBe("uncertain");

    bridge.suspendExternalCapabilities("401 while ext-w1 is already uncertain");
    // Truly external request MUST NOT be wiped or turned into a local failure!
    expect(bridge.session.inFlightStatus).toBe("uncertain");
    expect(bridge.session.currentOutboundProposal()?.operationId).toBe("ext-w1");
    bridge.adapters.proposeState(extW1, (r) => extW1Receipts.push(r));
    expect(sentProposals).toHaveLength(1);
    expect(extW1Receipts[1]).toMatchObject({ type: "uncertain", operationId: "ext-w1", code: "FORBIDDEN" });

    bridge.resumeExternalCapabilities();
    bridge.adapters.proposeState(extW1, (r) => extW1Receipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(sentProposals).toHaveLength(2);
    expect(sentProposals[1]).toBe(sentProposals[0]);
    expect(extW1Receipts[2]).toMatchObject({ type: "accepted", operationId: "ext-w1", revision: 1 });

    // Verify `gesture.coalescedOperationIds` on atomic `save+action`!
    bridge.notifyTrustedGesture();
    const coalWrite: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "guest-op-coal-1",
      baseRevision: 1,
      operations: [{ op: "set", key: "submitted", value: true }],
    };
    const coalAct: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "req-coal-1",
      expectedStateRevision: 1,
      payload: { text: "atomic ok" },
    };
    bridge.onResult(makeFrameResult("ready", 6, [coalWrite, coalAct], { sourceRevision: 1, stateRevision: 1 }), "dispatch");
    bridge.adapters.proposeState(coalWrite, () => {});
    bridge.adapters.emitAction!(coalAct, () => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(sentActions).toHaveLength(1);
    expect(sentActions[0]!.gesture.coalescedOperationIds).toEqual(["guest-op-coal-1"]);
    expect(Object.isFrozen(sentActions[0]!.gesture.coalescedOperationIds)).toBe(true);

    bridge.dispose();
  });

  it("R6-2: unifies unbindSource() and same-source streaming onto synchronous local withdrawn + draftOperations for both registered and planned-unconsumed queued writes while holding external W1", async () => {
    for (const entryPoint of ["unbind", "streaming"] as const) {
      for (const registrationMode of ["registered", "planned"] as const) {
        let releaseW1!: (outcome: ProposeStateOutcome) => void;
        const sentIds: string[] = [];
        const outcomes: BridgeInteractionOutcomeEvent[] = [];

        const bridge = createSurfaceHostBridge({
          identity: IDENTITY,
          actorId: "viewer:alice",
          sessionInstanceId: `sess-r6-2-${entryPoint}-${registrationMode}`,
          initialSnapshot: { revision: 1, state: { count: 1 } },
          onInteractionOutcome: (ev) => outcomes.push(ev),
          transport: {
            sendStateProposal(input) {
              sentIds.push(input.operationId);
              return new Promise<ProposeStateOutcome>((resolve) => {
                releaseW1 = resolve;
              });
            },
          },
        });

        bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true });

        const w1: BridgeStateEffect = {
          type: "proposeState",
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          sourceRevision: 1,
          operationId: "w1-held",
          baseRevision: 1,
          operations: [{ op: "set", key: "count", value: 2 }],
        };
        const w2: BridgeStateEffect = {
          type: "proposeState",
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          sourceRevision: 1,
          operationId: "w2-never-external",
          baseRevision: 1,
          operations: [{ op: "set", key: "count", value: 3 }],
        };

        const w1Receipts: BridgeStateReceipt[] = [];
        const w2Receipts: BridgeStateReceipt[] = [];
        bridge.onResult(makeFrameResult("ready", 2, [w1], { sourceRevision: 1, stateRevision: 1 }), "dispatch");
        bridge.adapters.proposeState(w1, (r) => w1Receipts.push(r));
        expect(sentIds).toEqual(["w1-held"]);

        bridge.onResult(makeFrameResult("ready", 3, [w2], { sourceRevision: 1, stateRevision: 1 }), "dispatch");
        if (registrationMode === "registered") {
          bridge.adapters.proposeState(w2, (r) => w2Receipts.push(r));
        }

        // Trigger source retire BEFORE releasing W1!
        if (entryPoint === "unbind") {
          bridge.unbindSource("entered unpublished preview");
        } else {
          bridge.onResult(makeFrameResult("preview", 4, [], { sourceRevision: 1, stateRevision: 1 }), "source");
        }

        if (registrationMode === "planned") {
          bridge.adapters.proposeState(w2, (r) => w2Receipts.push(r));
        }

        // Assert BEFORE releasing held W1!
        expect(w1Receipts).toHaveLength(0);
        expect(w2Receipts).toEqual([
          {
            surfaceId: IDENTITY.surfaceId,
            surfaceGeneration: 1,
            type: "withdrawn",
            operationId: "w2-never-external",
            reason: "source-unbound",
            draftOperations: [{ op: "set", key: "count", value: 3 }],
            revision: 1,
            state: { count: 1 },
          },
        ]);
        expect(outcomes).toEqual([
          expect.objectContaining({
            kind: "write",
            operationId: "w2-never-external",
            result: "withdrawn",
            reason: "source-unbound",
            draftOperations: [{ op: "set", key: "count", value: 3 }],
          }),
        ]);

        // Now release held W1 -> settles W1 independently ONCE and NEVER re-settles W2!
        releaseW1({
          kind: "accepted",
          identity: IDENTITY,
          revision: 2,
          state: { count: 2 },
          operationId: "w1-held",
        });
        await new Promise((r) => setTimeout(r, 0));

        expect(sentIds).toEqual(["w1-held"]);
        expect(w1Receipts).toEqual([
          {
            surfaceId: IDENTITY.surfaceId,
            surfaceGeneration: 1,
            type: "accepted",
            operationId: "w1-held",
            revision: 2,
            state: { count: 2 },
          },
        ]);
        expect(w2Receipts).toHaveLength(1);
        expect(outcomes.filter((o) => o.kind === "write" && o.operationId === "w2-never-external")).toHaveLength(1);

        bridge.dispose();
      }
    }
  });

  it("R6-3: enforces maxElapsedMs on default public retryUncertainWriteWithStatus(id) without explicit nowMs and renews window only via explicit resetBudget / rearmUncertainRecovery", () => {
    let clockMs = 10_000;
    const outboundLog: ProposeStateInput[] = [];
    const session = new ClientStateSession({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r6-3",
      now: () => clockMs,
      retryBudget: { maxAttempts: 4, maxElapsedMs: 30_000 },
    });
    session.asStateCoordinator({ send: (p) => outboundLog.push(p) });
    session.markSourceFinished(1);

    const p1 = session.proposeOperations([{ op: "set", key: "v", value: 1 }], {
      operationId: "op-r6-3",
      sourceRevision: 1,
    });
    expect(p1.ok).toBe(true);
    expect(outboundLog).toHaveLength(1);

    // Mark uncertain using default clock (`10_000`) -> advance past 30s (`45_000`) -> call default `retryUncertainWriteWithStatus("op-r6-3")` OMITTING `nowMs`!
    session.markInFlightUncertain("504 timeout");
    session.drainDiagnostics();
    clockMs = 45_000;

    const expiredDefault = session.retryUncertainWriteWithStatus("op-r6-3");
    expect(expiredDefault).toMatchObject({
      ok: false,
      code: "LIMIT_EXCEEDED",
    });
    expect(session.retryUncertainWrite("op-r6-3")).toBe(false);
    expect(outboundLog).toHaveLength(1);
    expect(session.drainDiagnostics().map((d) => d.code)).toContain("RETRY_BUDGET_EXHAUSTED");

    // Explicit `rearmUncertainRecovery()` (with default clock!) renews window while keeping exact frozen proposal!
    expect(session.rearmUncertainRecovery()).toEqual({
      ok: true,
      operationId: "op-r6-3",
      requestId: null,
    });
    clockMs = 50_000;
    const afterRearm = session.retryUncertainWriteWithStatus("op-r6-3");
    expect(afterRearm).toMatchObject({
      ok: true,
      attempts: 2,
    });
    expect(outboundLog).toHaveLength(2);
    expect(outboundLog[1]).toBe(outboundLog[0]);
  });

  it("R6-4 & R6-5: transitions completed malformed/uncorrelated state & action attempts to uncertain without uncertainAfterMs, and resolves split-record action retry without mutating session on failed calls", async () => {
    let writeAttempt = 0;
    let actionAttempt = 0;
    let releaseActionAttempt1!: (outcome: EmitActionOutcome) => void;
    const sentState: ProposeStateInput[] = [];
    const sentAction: EmitActionInput[] = [];

    // Note: `uncertainAfterMs` is intentionally OMITTED!
    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r6-4-5",
      transport: {
        async sendStateProposal(input): Promise<ProposeStateOutcome> {
          writeAttempt += 1;
          sentState.push(input);
          if (writeAttempt === 1) {
            return { kind: "mystery", identity: IDENTITY, operationId: input.operationId } as unknown as ProposeStateOutcome;
          }
          if (writeAttempt === 2) {
            return {
              kind: "accepted",
              // missing required `identity`!
              revision: 1,
              state: { n: 1 },
              operationId: input.operationId,
            } as unknown as ProposeStateOutcome;
          }
          return {
            kind: "accepted",
            identity: IDENTITY,
            revision: input.expectedRevision + 1,
            state: input.operationId === "w1-no-timer" ? { n: 1 } : { n: 1, m: 2 },
            operationId: input.operationId,
          };
        },
        sendAction(input): Promise<EmitActionOutcome> {
          actionAttempt += 1;
          sentAction.push(input);
          if (actionAttempt === 1) {
            return new Promise<EmitActionOutcome>((resolve) => {
              releaseActionAttempt1 = resolve;
            });
          }
          if (actionAttempt === 2) {
            return Promise.resolve({
              kind: "denied",
              requestId: input.requestId,
              code: "BOGUS_CODE",
              message: "invalid denial code",
            } as unknown as EmitActionOutcome);
          }
          return Promise.resolve({
            kind: "receipt",
            identity: IDENTITY,
            actionId: "act_r6_ok",
            requestId: input.requestId,
            committedStateRevision: input.expectedStateRevision,
            state: { n: 1, m: 2 },
            status: "queued",
          });
        },
      },
    });

    bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true });

    // Part 1 (R6-4 state, no timer): queue `w2` behind `w1`; malformed attempts 1 & 2 mark `w1` uncertain without releasing `w2`!
    const w1: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "w1-no-timer",
      baseRevision: 0,
      operations: [{ op: "set", key: "n", value: 1 }],
    };
    const w2: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "w2-queued-behind",
      baseRevision: 0,
      operations: [{ op: "set", key: "m", value: 2 }],
    };
    const w1Receipts: BridgeStateReceipt[] = [];
    const w2Receipts: BridgeStateReceipt[] = [];
    bridge.onResult(makeFrameResult("ready", 2, [w1], { sourceRevision: 1 }), "dispatch");
    bridge.adapters.proposeState(w1, (r) => w1Receipts.push(r));
    bridge.onResult(makeFrameResult("ready", 3, [w2], { sourceRevision: 1 }), "dispatch");
    bridge.adapters.proposeState(w2, (r) => w2Receipts.push(r));
    await new Promise((r) => setTimeout(r, 0));

    expect(w1Receipts).toEqual([expect.objectContaining({ type: "uncertain", operationId: "w1-no-timer" })]);
    expect(w2Receipts).toHaveLength(0);
    expect(sentState.map((s) => s.operationId)).toEqual(["w1-no-timer"]);

    // Retry #1 -> missing `identity` on `accepted` -> STILL `uncertain`, `w2` STILL held!
    bridge.adapters.proposeState(w1, (r) => w1Receipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(w1Receipts).toHaveLength(2);
    expect(w1Receipts[1]).toMatchObject({ type: "uncertain", operationId: "w1-no-timer" });
    expect(w2Receipts).toHaveLength(0);

    // Retry #2 -> valid `accepted` -> settles `w1` AND promotes `w2`!
    bridge.adapters.proposeState(w1, (r) => w1Receipts.push(r));
    await new Promise((r) => setTimeout(r, 10));
    expect(w1Receipts[2]).toMatchObject({ type: "accepted", operationId: "w1-no-timer", revision: 1 });
    expect(sentState.map((s) => s.operationId)).toEqual(["w1-no-timer", "w1-no-timer", "w1-no-timer", "w2-queued-behind"]);

    // Part 2 (R6-5 + R6-4 action):
    bridge.notifyTrustedGesture();
    const act1: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "act-r6-5",
      expectedStateRevision: 2,
      payload: { text: "split check" },
    };
    bridge.onResult(makeFrameResult("ready", 4, [act1], { sourceRevision: 1, stateRevision: 2 }), "dispatch");
    const act1Receipts: BridgeResultReceipt[] = [];
    bridge.adapters.emitAction!(act1, (r) => act1Receipts.push(r));

    // Calling `retryUncertainActionWithStatus` while still `"submitting"` (not uncertain) or with unknown ID:
    // fails cleanly with `STALE_RECEIPT` and ZERO mutation to session status, budget, or transport!
    expect(bridge.retryUncertainActionWithStatus("act-r6-5")).toMatchObject({ ok: false, code: "STALE_RECEIPT" });
    expect(bridge.retryUncertainActionWithStatus("unknown-req-id")).toMatchObject({ ok: false, code: "STALE_RECEIPT" });
    expect(bridge.session.getActionStatus("act-r6-5")?.submissionStatus).toBe("submitting");
    expect(sentAction).toHaveLength(1);

    // Split-record case (`R6-5`): mark uncertain directly via `bridge.session.markActionUncertain("act-r6-5")`!
    // `bridge.retryUncertainActionWithStatus("act-r6-5")` MUST succeed AND transmit Attempt 2!
    bridge.session.markActionUncertain("act-r6-5", "public session mark");
    const splitRetry = bridge.retryUncertainActionWithStatus("act-r6-5");
    expect(splitRetry).toEqual({ ok: true, id: "act-r6-5", attempts: 2 });
    await new Promise((r) => setTimeout(r, 0));
    expect(sentAction).toHaveLength(2);
    expect(sentAction[1]).toBe(sentAction[0]);
    // Attempt 2 returned malformed `BOGUS_CODE` denial (`R6-4` no timer) -> immediately marked `uncertain`!
    expect(bridge.session.getActionStatus("act-r6-5")?.submissionStatus).toBe("uncertain");
    expect(act1Receipts.at(-1)).toMatchObject({ requestId: "act-r6-5", uncertain: true });

    // Attempt 1's stale late promise resolution is ignored by `sendGeneration`, and Attempt 3 succeeds!
    releaseActionAttempt1({
      kind: "denied",
      identity: IDENTITY,
      code: "FORBIDDEN",
      message: "stale attempt 1",
      requestId: "act-r6-5",
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(bridge.session.getActionStatus("act-r6-5")?.submissionStatus).toBe("uncertain");

    expect(bridge.retryUncertainActionWithStatus("act-r6-5")).toEqual({ ok: true, id: "act-r6-5", attempts: 3 });
    await new Promise((r) => setTimeout(r, 0));
    expect(act1Receipts.at(-1)).toMatchObject({
      requestId: "act-r6-5",
      status: "queued for the agent",
      committedStateRevision: 2,
    });

    bridge.dispose();
  });

  it("Concurrent / duplicate initState (msg=47cee363): attaches same-identity waiters across accepted/conflict/denied/uncertain, rejects revision-0/defaults as initialized, fences foreign identity, and never revives retired incarnations", async () => {
    const runInitScenario = async (mode: "accepted" | "conflict" | "denied" | "uncertain_then_accepted") => {
      let resolveInit!: (outcome: ProposeStateOutcome) => void;
      let rejectInit!: (err: Error) => void;
      let sendCount = 0;

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: `sess-init-${mode}`,
        transport: {
          sendStateProposal(input) {
            sendCount += 1;
            if (mode === "uncertain_then_accepted" && sendCount === 2) {
              return Promise.resolve({
                kind: "accepted",
                identity: IDENTITY,
                revision: 1,
                state: { ready: true },
                operationId: input.operationId,
              });
            }
            return new Promise<ProposeStateOutcome>((resolve, reject) => {
              resolveInit = resolve;
              rejectInit = reject;
            });
          },
        },
      });

      const inc1 = { name: "inc-1" };
      const inc2 = { name: "inc-2" };
      const inc3 = { name: "inc-3" };
      bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true, surface: inc1 });

      // `revision: 0` push sets `hasFetchedSnapshot` on the coordinator, which MUST NOT be treated as initialized!
      bridge.applyPush({ identity: IDENTITY, revision: 0, state: {} });

      const init1: BridgeStateEffect = {
        type: "initState",
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        sourceRevision: 1,
        operationId: "init-1",
        expectedRevision: 0,
        defaults: { ready: true },
        schemaVersion: 1,
      };
      const init2: BridgeStateEffect = { ...init1, operationId: "init-2" };
      const initForeign: BridgeStateEffect = { ...init1, surfaceId: "ui-foreign", operationId: "init-foreign" };
      const initWrongGen: BridgeStateEffect = { ...init1, surfaceGeneration: 99, operationId: "init-wrong-gen" };

      const r1: BridgeStateReceipt[] = [];
      const r2: BridgeStateReceipt[] = [];
      const rForeign: BridgeStateReceipt[] = [];
      const rWrongGen: BridgeStateReceipt[] = [];

      bridge.adapters.proposeState(init1, (r) => r1.push(r));
      expect(sendCount).toBe(1);

      // Foreign identity / generation rejected immediately without attaching or sending!
      bridge.adapters.proposeState(initForeign, (r) => rForeign.push(r));
      bridge.adapters.proposeState(initWrongGen, (r) => rWrongGen.push(r));
      expect(rForeign).toEqual([
        {
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "denied",
          operationId: "init-foreign",
          code: "STALE_RECEIPT",
          local: true,
        },
      ]);
      expect(rWrongGen).toEqual([
        {
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "denied",
          operationId: "init-wrong-gen",
          code: "GENERATION_MISMATCH",
          local: true,
        },
      ]);
      expect(sendCount).toBe(1);

      // Mount `inc2` (retiring `inc1`) while `init-1` is still in flight!
      bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true, surface: inc2 });

      if (mode === "uncertain_then_accepted") {
        // First transition `init-1` to `uncertain`, THEN arrive `init-2` (`type: "initState"`)!
        rejectInit(new Error("init timeout"));
        await new Promise((r) => setTimeout(r, 0));
        expect(r1).toEqual([expect.objectContaining({ type: "uncertain", operationId: "init-1" })]);

        // `init-2` (`type: "initState"`) arriving while `init-1` is `uncertain` attaches as waiter AND
        // re-transmits the canonical frozen `init-1` proposal (zero fabricated `proposeState` effects)!
        bridge.adapters.proposeState(init2, (r) => r2.push(r));
        await new Promise((r) => setTimeout(r, 0));
        expect(sendCount).toBe(2);
        expect(r1.at(-1)).toEqual({
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "snapshot",
          operationId: "init-1",
          revision: 1,
          state: { ready: true },
        });
        expect(r2).toEqual([
          {
            surfaceId: IDENTITY.surfaceId,
            surfaceGeneration: 1,
            type: "snapshot",
            operationId: "init-2",
            revision: 1,
            state: { ready: true },
          },
        ]);
        bridge.dispose();
        return;
      }

      bridge.adapters.proposeState(init2, (r) => {
        r2.push(r);
        // Simulate retired `inc2` attempting to call `bridge.onResult` when late init settles!
        bridge.onResult(makeFrameResult("ready", 2, [], { sourceRevision: 1, stateRevision: 1 }), "finish", {
          revisionSpace: "authority",
          sourceRevision: 1,
          surface: inc2,
        });
      });
      expect(sendCount).toBe(1);

      // Retire `inc2` too (`bindSource` to `inc3`, then `unbindSource`!) BEFORE `init-1` answers!
      bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true, surface: inc3 });
      bridge.unbindSource("retired before init settled");
      expect(bridge.session.isSourceUnbound).toBe(true);

      if (mode === "accepted") {
        resolveInit({
          kind: "accepted",
          identity: IDENTITY,
          revision: 1,
          state: { ready: true },
          operationId: "init-1",
        });
        await new Promise((r) => setTimeout(r, 0));
        expect(r1).toEqual([
          { surfaceId: IDENTITY.surfaceId, surfaceGeneration: 1, type: "snapshot", operationId: "init-1", revision: 1, state: { ready: true } },
        ]);
        expect(r2).toEqual([
          { surfaceId: IDENTITY.surfaceId, surfaceGeneration: 1, type: "snapshot", operationId: "init-2", revision: 1, state: { ready: true } },
        ]);
        // Retired `inc2`'s callback inside `r2` MUST NOT have re-opened the unbound bridge!
        expect(bridge.session.isSourceUnbound).toBe(true);

        // Re-bind fresh `inc4` -> subsequent `init-3` answers `snapshot` immediately with ZERO new writes!
        bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 2, frameRevision: 1, finished: true, surface: { name: "inc-4" } });
        const r3: BridgeStateReceipt[] = [];
        bridge.adapters.proposeState({ ...init1, operationId: "init-3" }, (r) => r3.push(r));
        expect(sendCount).toBe(1);
        expect(r3).toEqual([
          { surfaceId: IDENTITY.surfaceId, surfaceGeneration: 1, type: "snapshot", operationId: "init-3", revision: 1, state: { ready: true } },
        ]);
      } else if (mode === "conflict") {
        resolveInit({
          kind: "conflict",
          identity: IDENTITY,
          revision: 4,
          state: { ready: false, fromPeer: 42 },
          operationId: "init-1",
        });
        await new Promise((r) => setTimeout(r, 0));
        expect(r1).toEqual([
          {
            surfaceId: IDENTITY.surfaceId,
            surfaceGeneration: 1,
            type: "snapshot",
            operationId: "init-1",
            revision: 4,
            state: { ready: false, fromPeer: 42 },
          },
        ]);
        expect(r2).toEqual([
          {
            surfaceId: IDENTITY.surfaceId,
            surfaceGeneration: 1,
            type: "snapshot",
            operationId: "init-2",
            revision: 4,
            state: { ready: false, fromPeer: 42 },
          },
        ]);
        expect(bridge.session.isSourceUnbound).toBe(true);
      } else {
        resolveInit({
          kind: "denied",
          code: "FORBIDDEN",
          message: "no write access",
          operationId: "init-1",
        } as ProposeStateOutcome);
        await new Promise((r) => setTimeout(r, 0));
        expect(r1).toEqual([
          { surfaceId: IDENTITY.surfaceId, surfaceGeneration: 1, type: "denied", operationId: "init-1", code: "FORBIDDEN" },
        ]);
        expect(r2).toEqual([
          { surfaceId: IDENTITY.surfaceId, surfaceGeneration: 1, type: "denied", operationId: "init-2", code: "FORBIDDEN" },
        ]);
        expect(bridge.session.currentStateRevision).toBe(0);
        expect(bridge.session.isSourceUnbound).toBe(true);
      }

      bridge.dispose();
    };

    await runInitScenario("accepted");
    await runInitScenario("conflict");
    await runInitScenario("denied");
    await runInitScenario("uncertain_then_accepted");
  });

  it("R6-1 (msg=266bd1cf): establishes suspension fence and completes internal plan transitions BEFORE invoking callbacks, blocking synchronous callback re-entry and isolating throwing callbacks", () => {
    const sentState: ProposeStateInput[] = [];
    const sentActions: EmitActionInput[] = [];
    const outcomes: BridgeInteractionOutcomeEvent[] = [];
    const observedSuspendedInCallbacks: boolean[] = [];

    const saveEff: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "reentry-save-1",
      baseRevision: 0,
      operations: [{ op: "set", key: "draft", value: "unsent" }],
    };
    const actEff: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "reentry-act-1",
      expectedStateRevision: 0,
      payload: { text: "must not send" },
    };
    const reenteredExtraWrite: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "reentry-extra-write-2",
      baseRevision: 0,
      operations: [{ op: "set", key: "extra", value: 1 }],
    };

    const actionReceipts: BridgeResultReceipt[] = [];
    const extraWriteReceipts: BridgeStateReceipt[] = [];
    let outcomeHookConsumedAction = false;

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r6-1-reentry",
      onDiagnostic: () => {
        observedSuspendedInCallbacks.push(bridge.session.isExternalCapabilitiesSuspended);
        throw new Error("observer failure in onDiagnostic must not break suspension fence");
      },
      onInteractionOutcome: (ev) => {
        outcomes.push(ev);
        observedSuspendedInCallbacks.push(bridge.session.isExternalCapabilitiesSuspended);
        // If `onInteractionOutcome` fires first for `reentry-save-1` and synchronously consumes `emitAction`,
        // `plannedActions` and `session` MUST ALREADY be suspended!
        if (!outcomeHookConsumedAction && ev.kind === "write" && ev.operationId === "reentry-save-1") {
          outcomeHookConsumedAction = true;
          bridge.adapters.proposeState(reenteredExtraWrite, (r) => extraWriteReceipts.push(r));
          throw new Error("observer failure in onInteractionOutcome must not prevent write reply");
        }
      },
      transport: {
        async sendStateProposal(input) {
          sentState.push(input);
          return {
            kind: "accepted",
            identity: IDENTITY,
            revision: 1,
            state: {},
            operationId: input.operationId,
          };
        },
        async sendAction(input) {
          sentActions.push(input);
          return {
            kind: "receipt",
            identity: IDENTITY,
            actionId: "act_never",
            requestId: input.requestId,
            committedStateRevision: 1,
            state: {},
            status: "queued",
          };
        },
      },
    });

    bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true });
    bridge.notifyTrustedGesture();

    // 1. Plan atomic `[proposeState, emitAction]` in `onResult("dispatch")`
    bridge.onResult(makeFrameResult("ready", 2, [saveEff, actEff], { sourceRevision: 1 }), "dispatch");

    // 2. Register the coalesced write's `reply` callback BEFORE `emitAction` is consumed;
    //    inside this write `reply`, synchronously consume the planned `emitAction` AND throw!
    const writeReceipts: BridgeStateReceipt[] = [];
    bridge.adapters.proposeState(saveEff, (r) => {
      observedSuspendedInCallbacks.push(bridge.session.isExternalCapabilitiesSuspended);
      writeReceipts.push(r);
      bridge.adapters.emitAction!(actEff, (ar) => actionReceipts.push(ar));
      throw new Error("throwing write reply must not break suspension");
    });

    // 3. Suspend with structured cause `"authentication"`: write `reply` & `onInteractionOutcome` re-enter synchronously!
    expect(() =>
      bridge.suspendExternalCapabilities({
        cause: "authentication",
        reason: "401 session expired mid-dispatch",
      }),
    ).not.toThrow();

    // ZERO transport calls across both `sendStateProposal` and `sendAction`!
    expect(sentState).toHaveLength(0);
    expect(sentActions).toHaveLength(0);
    expect(observedSuspendedInCallbacks.length).toBeGreaterThanOrEqual(3);
    expect(observedSuspendedInCallbacks.every((v) => v === true)).toBe(true);
    expect(bridge.session.isExternalCapabilitiesSuspended).toBe(true);
    expect(bridge.session.suspensionCause).toBe("authentication");

    expect(writeReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "denied",
        operationId: "reentry-save-1",
        code: "FORBIDDEN",
        local: true,
      },
    ]);
    expect(actionReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        requestId: "reentry-act-1",
        status: "denied: FORBIDDEN",
      },
    ]);
    expect(extraWriteReceipts).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "denied",
        operationId: "reentry-extra-write-2",
        code: "FORBIDDEN",
        local: true,
      },
    ]);
    expect(outcomes).toEqual([
      {
        dispatchSeq: 1,
        kind: "write",
        operationId: "reentry-save-1",
        result: "denied",
        code: "FORBIDDEN",
        local: true,
        suspensionCause: "authentication",
      },
      {
        dispatchSeq: 2,
        kind: "write",
        operationId: "reentry-extra-write-2",
        result: "denied",
        code: "FORBIDDEN",
        local: true,
        suspensionCause: "authentication",
      },
      {
        dispatchSeq: 1,
        kind: "action",
        requestId: "reentry-act-1",
        result: "denied",
        code: "FORBIDDEN",
        local: true,
        suspensionCause: "authentication",
      },
    ]);

    bridge.dispose();
  });

  it("R6-6 (msg=afe48751): recovers uncertain initial state across two real @genui/session QuickJS Surface instances without fabricated effects via both explicit retryUncertainWriteWithStatus()/coordinator.retry() and second-waiter initState arrival", async () => {
    const engineRuntime = await prepare({ sessionInstanceId: "real-session-r6-6-0001" });
    const guestSource = `
      export default function CounterCard() {
        const [theme] = useSharedState("theme", "jade");
        const [count] = useSharedState("count", 3);
        return <Text>{theme + ":" + String(count)}</Text>;
      }
    `;

    // Helper mirroring `SproutSurface` (`packages/renderer-react/src/SproutSurface.tsx:321-352`)
    const driveSurfaceResult = (
      bridge: ReturnType<typeof createSurfaceHostBridge>,
      surface: ReturnType<typeof engineRuntime.createSurface>,
      result: ReturnType<typeof surface.setSource>,
      kind: string,
    ): void => {
      bridge.onResult(result as unknown as BridgeFrameResultLike, kind);
      for (const effect of result.effects) {
        if (effect.type === "proposeState" || effect.type === "initState") {
          bridge.adapters.proposeState(effect as unknown as BridgeStateEffect, (receipt) => {
            const next = surface.applyState(receipt as never);
            driveSurfaceResult(bridge, surface, next, "state");
          });
        }
      }
    };

    // ---- Order A: Both real `Surface` instances (`s1` & `s2`) mount before Attempt 1 fails ->
    //      budget expires -> `rearmUncertainRecovery()` + `bridge.retryUncertainWriteWithStatus()` recovers BOTH! ----
    {
      let clockMs = 1_000;
      let failAttempt1 = true;
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: SOURCE_V1 });
      const sentWireProposals: ProposeStateInput[] = [];

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-r6-6-order-a",
        now: () => clockMs,
        sessionOptions: {
          retryBudget: { maxAttempts: 2, maxElapsedMs: 30_000 },
        },
        transport: {
          async sendStateProposal(input) {
            sentWireProposals.push(input);
            if (failAttempt1) {
              failAttempt1 = false;
              throw new Error("502 Bad Gateway during initial state offer");
            }
            return authEngine.proposeState("viewer:alice", input);
          },
        },
      });

      const s1 = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => clockMs },
      });
      const s2 = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => clockMs },
      });

      const res1 = s1.setSource({ revision: 1, source: guestSource, finished: true });
      const initEff1 = res1.effects.find((e) => e.type === "initState");
      expect(initEff1?.type).toBe("initState");
      driveSurfaceResult(bridge, s1, res1, "source");

      const res2 = s2.setSource({ revision: 1, source: guestSource, finished: true });
      const initEff2 = res2.effects.find((e) => e.type === "initState");
      expect(initEff2?.type).toBe("initState");
      expect(initEff2?.operationId).not.toBe(initEff1?.operationId);
      driveSurfaceResult(bridge, s2, res2, "source");

      // Only `s1`'s canonical `initState` went on the wire; `s2` attached as a waiter!
      expect(sentWireProposals).toHaveLength(1);
      const canonicalInitOpId = initEff1!.operationId;
      expect(sentWireProposals[0]!.operationId).toBe(canonicalInitOpId);

      // Wait for Attempt 1 rejection -> `session.inFlightStatus === "uncertain"`, neither surface has confirmed state yet!
      await new Promise((r) => setTimeout(r, 0));
      expect(bridge.session.inFlightStatus).toBe("uncertain");
      expect(bridge.coordinator.view().requests).toEqual([
        expect.objectContaining({
          operationId: canonicalInitOpId,
          state: "uncertain",
          expectedRevision: 0,
        }),
      ]);
      expect(s1.current()?.envelope.stateRevision).toBe(0);
      expect(s2.current()?.envelope.stateRevision).toBe(0);

      // Note: real `s1.retryState()` produces NO effects because `initState` is not in `s1.shared.out`!
      expect(s1.retryState().effects).toHaveLength(0);

      // Advance past `maxElapsedMs` (30s) -> `bridge.retryUncertainWriteWithStatus()` declines with `RETRY_BUDGET_EXHAUSTED`!
      clockMs = 40_000;
      expect(bridge.retryUncertainWriteWithStatus()).toMatchObject({
        ok: false,
        code: "RETRY_BUDGET_EXHAUSTED",
      });
      expect(sentWireProposals).toHaveLength(1);

      // Re-arm recovery window + retry via `bridge.retryUncertainWriteWithStatus()` -> resends exact frozen `canonicalInitOpId`!
      expect(bridge.rearmUncertainRecovery()).toEqual({
        ok: true,
        operationId: canonicalInitOpId,
        requestId: null,
      });
      const retryReceipts: BridgeStateReceipt[] = [];
      const retryRes = bridge.retryUncertainWriteWithStatus(undefined, (r) => retryReceipts.push(r));
      expect(retryRes).toEqual({ ok: true, id: canonicalInitOpId, attempts: 2 });
      await new Promise((r) => setTimeout(r, 0));

      expect(sentWireProposals).toHaveLength(2);
      expect(sentWireProposals[1]).toBe(sentWireProposals[0]);
      expect(sentWireProposals.map((p) => p.operationId)).toEqual([canonicalInitOpId, canonicalInitOpId]);
      expect(retryReceipts).toEqual([
        {
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "snapshot",
          operationId: canonicalInitOpId,
          revision: 1,
          state: { count: 3, theme: "jade" },
        },
      ]);
      // BOTH real QuickJS `Surface` instances reached confirmed `stateRevision === 1` with rendered tree `"jade:3"`!
      expect(s1.current()?.envelope.stateRevision).toBe(1);
      expect(s2.current()?.envelope.stateRevision).toBe(1);
      expect(JSON.stringify(s1.current()?.tree)).toContain("jade:3");
      expect(JSON.stringify(s2.current()?.tree)).toContain("jade:3");

      s1.dispose();
      s2.dispose();
      bridge.dispose();
    }

    // ---- Order B: `s1` mounts -> Attempt 1 fails (`uncertain`) -> `s2` mounts and submits real `initState`,
    //      automatically retrying canonical `s1` frozen `init` (never turning `s2`'s ID into a second `init` write)
    //      + peer commits `{ theme: "obsidian", count: 99 }` meanwhile -> `bridge.coordinator.retry(canonicalId)`
    //      reconciles conflict snapshot into BOTH `s1` & `s2` guest trees! ----
    {
      let attempt = 0;
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: SOURCE_V1 });
      const sentWireProposals: ProposeStateInput[] = [];

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-r6-6-order-b",
        transport: {
          async sendStateProposal(input) {
            attempt += 1;
            sentWireProposals.push(input);
            if (attempt <= 2) {
              throw new Error(`503 outage #${attempt}`);
            }
            return authEngine.proposeState("viewer:alice", input);
          },
        },
      });

      const s1 = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const res1 = s1.setSource({ revision: 1, source: guestSource, finished: true });
      const canonicalInitOpId = res1.effects.find((e) => e.type === "initState")!.operationId;
      driveSurfaceResult(bridge, s1, res1, "source");
      await new Promise((r) => setTimeout(r, 0));
      expect(bridge.session.inFlightStatus).toBe("uncertain");
      expect(sentWireProposals.map((p) => p.operationId)).toEqual([canonicalInitOpId]);

      // Mount `s2` while `s1`'s init is `uncertain`: `s2`'s real `initState` triggers Attempt 2 with `canonicalInitOpId` (which also fails)!
      const s2 = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const res2 = s2.setSource({ revision: 1, source: guestSource, finished: true });
      const s2InitOpId = res2.effects.find((e) => e.type === "initState")!.operationId;
      expect(s2InitOpId).not.toBe(canonicalInitOpId);
      driveSurfaceResult(bridge, s2, res2, "source");
      await new Promise((r) => setTimeout(r, 0));

      expect(sentWireProposals).toHaveLength(2);
      expect(sentWireProposals[1]).toBe(sentWireProposals[0]);
      expect(sentWireProposals.map((p) => p.operationId)).toEqual([canonicalInitOpId, canonicalInitOpId]);
      expect(bridge.session.inFlightStatus).toBe("uncertain");

      // Another viewer initializes & updates authoritative server state to `{ theme: "obsidian", count: 99 }` at revision 2!
      authEngine.proposeState("viewer:bob", {
        identity: IDENTITY,
        sourceRevision: 1,
        expectedRevision: 0,
        operationId: "bob-init-1",
        operations: [{ op: "init", initialState: { theme: "obsidian", count: 90 } }],
      });
      authEngine.proposeState("viewer:bob", {
        identity: IDENTITY,
        sourceRevision: 1,
        expectedRevision: 1,
        operationId: "bob-set-2",
        operations: [{ op: "set", key: "count", value: 99 }],
      });

      // Attempt 3 via `bridge.coordinator.retry(canonicalInitOpId)` resolves `conflict` at `revision === 2`
      // and delivers the authoritative `"obsidian:99"` snapshot to BOTH `s1` & `s2`!
      expect(bridge.coordinator.retry(canonicalInitOpId)).toBe(true);
      await new Promise((r) => setTimeout(r, 0));

      expect(sentWireProposals.map((p) => p.operationId)).toEqual([
        canonicalInitOpId,
        canonicalInitOpId,
        canonicalInitOpId,
      ]);
      expect(s1.current()?.envelope.stateRevision).toBe(2);
      expect(s2.current()?.envelope.stateRevision).toBe(2);
      expect(JSON.stringify(s1.current()?.tree)).toContain("obsidian:99");
      expect(JSON.stringify(s2.current()?.tree)).toContain("obsidian:99");

      s1.dispose();
      s2.dispose();
      bridge.dispose();
    }
  });

  it("SuspensionCause & source-unbound contract (msg=aee89242): records authorization on server RequestStatus FORBIDDEN, freezes suspensionCause at refusal decision time across cause changes/clear, and separates source-unbound from source-switched", async () => {
    expect(LOCAL_DROP_REASONS).toEqual([
      "source-switched",
      "source-unbound",
      "concurrent-state",
      "conflict",
      "denied",
    ]);
    expect(SUSPENSION_CAUSES).toEqual(["authentication", "authorization", "host-policy", "unknown"]);
    expect(isSuspensionCause("authentication")).toBe(true);
    expect(isSuspensionCause("host-policy")).toBe(true);
    expect(isSuspensionCause("bogus")).toBe(false);

    let releaseExternalWrite!: (outcome: ProposeStateOutcome) => void;
    const outcomes: BridgeInteractionOutcomeEvent[] = [];
    const sentState: ProposeStateInput[] = [];
    const sentActions: EmitActionInput[] = [];

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-suspension-cause",
      onInteractionOutcome: (ev) => outcomes.push(ev),
      transport: {
        sendStateProposal(input) {
          sentState.push(input);
          if (input.operationId === "ext-server-forbidden") {
            return new Promise<ProposeStateOutcome>((resolve) => {
              releaseExternalWrite = resolve;
            });
          }
          return Promise.resolve({
            kind: "accepted",
            identity: IDENTITY,
            revision: input.expectedRevision + 1,
            state: { ok: true },
            operationId: input.operationId,
          });
        },
        async sendAction(input) {
          sentActions.push(input);
          return {
            kind: "receipt",
            identity: IDENTITY,
            actionId: "act_ok",
            requestId: input.requestId,
            committedStateRevision: input.expectedStateRevision,
            state: { ok: true },
            status: "queued",
          };
        },
      },
    });

    bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true });

    // 1. Send `ext-server-forbidden` to transport -> then `reconcileRequestStatus` returns trusted server `FORBIDDEN`!
    const extWrite: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "ext-server-forbidden",
      baseRevision: 0,
      operations: [{ op: "set", key: "k", value: "ext" }],
    };
    bridge.onResult(makeFrameResult("ready", 2, [extWrite], { sourceRevision: 1 }), "dispatch");
    bridge.adapters.proposeState(extWrite, () => {});
    expect(sentState).toHaveLength(1);

    bridge.session.reconcileRequestStatus({
      kind: "denied",
      identity: IDENTITY,
      id: "ext-server-forbidden",
      code: "FORBIDDEN",
      message: "Member write permission revoked",
    });
    expect(bridge.session.isExternalCapabilitiesSuspended).toBe(true);
    expect(bridge.session.suspensionCause).toBe("authorization");

    // External request's own server `FORBIDDEN` settles as an EXTERNAL refusal (`local: undefined, suspensionCause: undefined`)!
    releaseExternalWrite({
      kind: "denied",
      identity: IDENTITY,
      code: "FORBIDDEN",
      message: "Server ACL denied write",
      operationId: "ext-server-forbidden",
    });
    await new Promise((r) => setTimeout(r, 0));

    const extOutcome = outcomes.find((o) => o.kind === "write" && o.operationId === "ext-server-forbidden");
    expect(extOutcome).toEqual({
      dispatchSeq: 1,
      kind: "write",
      operationId: "ext-server-forbidden",
      result: "denied",
      code: "FORBIDDEN",
    });
    expect(extOutcome && "local" in extOutcome ? extOutcome.local : undefined).toBeUndefined();
    expect(extOutcome && "suspensionCause" in extOutcome ? extOutcome.suspensionCause : undefined).toBeUndefined();

    // Subsequent local write + action while suspended from server `FORBIDDEN` carry `local: true, suspensionCause: "authorization"`!
    bridge.notifyTrustedGesture();
    const localAfterServerForbiddenWrite: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "local-authz-write",
      baseRevision: 0,
      operations: [{ op: "set", key: "k", value: "blocked" }],
    };
    const localAfterServerForbiddenAct: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "local-authz-act",
      expectedStateRevision: 0,
      payload: { text: "blocked" },
    };
    bridge.onResult(makeFrameResult("ready", 3, [localAfterServerForbiddenWrite], { sourceRevision: 1 }), "dispatch");
    bridge.adapters.proposeState(localAfterServerForbiddenWrite, () => {});

    bridge.notifyTrustedGesture();
    bridge.onResult(makeFrameResult("ready", 4, [localAfterServerForbiddenAct], { sourceRevision: 1 }), "dispatch");
    bridge.adapters.emitAction!(localAfterServerForbiddenAct, () => {});

    expect(sentState).toHaveLength(1);
    expect(sentActions).toHaveLength(0);
    expect(outcomes.find((o) => o.kind === "write" && o.operationId === "local-authz-write")).toMatchObject({
      result: "denied",
      code: "FORBIDDEN",
      local: true,
      suspensionCause: "authorization",
    });
    expect(outcomes.find((o) => o.kind === "action" && o.requestId === "local-authz-act")).toMatchObject({
      result: "denied",
      code: "FORBIDDEN",
      local: true,
      suspensionCause: "authorization",
    });

    // 2. Legacy bare string defaults to `"unknown"`; `resumeExternalCapabilities()` clears `suspensionCause` to `null`!
    bridge.resumeExternalCapabilities();
    expect(bridge.session.suspensionCause).toBeNull();
    bridge.suspendExternalCapabilities("legacy string call without cause");
    expect(bridge.session.suspensionCause).toBe("unknown");

    // 3. Freeze-at-decision-time: plans refused under `"unknown"`, `"authentication"`, and `"host-policy"`
    //    keep their exact frozen `suspensionCause` even when consumed AFTER later cause changes AND full resumption!
    const delayedUnknownWrite: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "delayed-unknown-w",
      baseRevision: 0,
      operations: [{ op: "set", key: "u", value: 1 }],
    };
    bridge.onResult(makeFrameResult("ready", 5, [delayedUnknownWrite], { sourceRevision: 1 }), "dispatch");

    // Refine/change suspension cause to `"authentication"` and decide a second write + action refusal
    bridge.suspendExternalCapabilities({ cause: "authentication", reason: "401 token expired" });
    const delayedAuthWrite: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "delayed-auth-w",
      baseRevision: 0,
      operations: [{ op: "set", key: "a", value: 1 }],
    };
    const delayedAuthAct: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "delayed-auth-act",
      expectedStateRevision: 0,
      payload: { text: "auth" },
    };
    bridge.onResult(makeFrameResult("ready", 6, [delayedAuthWrite], { sourceRevision: 1 }), "dispatch");
    bridge.onResult(makeFrameResult("ready", 7, [delayedAuthAct], { sourceRevision: 1 }), "dispatch");

    // Resume -> prepare an active plan -> suspend with `"host-policy"` -> then resume COMPLETELY (`suspensionCause === null`)!
    bridge.resumeExternalCapabilities();
    expect(bridge.session.suspensionCause).toBeNull();
    bridge.notifyTrustedGesture();
    const delayedHostPolicyWrite: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "delayed-host-policy-w",
      baseRevision: 0,
      operations: [{ op: "set", key: "hp", value: 1 }],
    };
    const delayedHostPolicyAct: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "delayed-host-policy-act",
      expectedStateRevision: 0,
      payload: { text: "hp" },
    };
    bridge.onResult(
      makeFrameResult("ready", 8, [delayedHostPolicyWrite, delayedHostPolicyAct], { sourceRevision: 1 }),
      "dispatch",
    );
    bridge.suspendExternalCapabilities({ cause: "host-policy", reason: "403 FORBIDDEN_ORIGIN" });
    bridge.resumeExternalCapabilities();
    expect(bridge.session.isExternalCapabilitiesSuspended).toBe(false);
    expect(bridge.session.suspensionCause).toBeNull();

    // Now consume ALL delayed adapter callbacks while the bridge is currently NOT suspended at all!
    bridge.adapters.proposeState(delayedUnknownWrite, () => {});
    bridge.adapters.proposeState(delayedAuthWrite, () => {});
    bridge.adapters.emitAction!(delayedAuthAct, () => {});
    bridge.adapters.proposeState(delayedHostPolicyWrite, () => {});
    bridge.adapters.emitAction!(delayedHostPolicyAct, () => {});

    expect(outcomes.find((o) => o.kind === "write" && o.operationId === "delayed-unknown-w")).toMatchObject({
      local: true,
      code: "FORBIDDEN",
      suspensionCause: "unknown",
    });
    expect(outcomes.find((o) => o.kind === "write" && o.operationId === "delayed-auth-w")).toMatchObject({
      local: true,
      code: "FORBIDDEN",
      suspensionCause: "authentication",
    });
    expect(outcomes.find((o) => o.kind === "action" && o.requestId === "delayed-auth-act")).toMatchObject({
      local: true,
      code: "FORBIDDEN",
      suspensionCause: "authentication",
    });
    expect(outcomes.find((o) => o.kind === "write" && o.operationId === "delayed-host-policy-w")).toMatchObject({
      local: true,
      code: "FORBIDDEN",
      suspensionCause: "host-policy",
    });
    expect(outcomes.find((o) => o.kind === "action" && o.requestId === "delayed-host-policy-act")).toMatchObject({
      local: true,
      code: "FORBIDDEN",
      suspensionCause: "host-policy",
    });

    // 4. Coordinator dropReason contrast: `unbindSource()` / same-rev `markSourceStreaming(1)` -> `"source-unbound"`,
    //    whereas authority `sourceRevision` replacement `1 -> 2` -> `"source-switched"`!
    const dropReasons: string[] = [];
    const coordSession = new ClientStateSession({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-drop-contrast",
    });
    coordSession.subscribeCoordinator((c) => {
      if (c.type === "dropped") dropReasons.push(c.dropReason);
    });
    coordSession.bindSource({ sourceRevision: 1, finished: true });
    coordSession.proposeSet("a", 1, "op-stream-1", { deferOutbound: true });
    coordSession.markSourceStreaming(1);
    expect(dropReasons).toEqual(["source-unbound"]);

    coordSession.markSourceFinished(1);
    coordSession.proposeSet("a", 2, "op-unbind-1", { deferOutbound: true });
    coordSession.unbindSource("unbound");
    expect(dropReasons).toEqual(["source-unbound", "source-unbound"]);

    coordSession.bindSource({ sourceRevision: 1, finished: true });
    coordSession.proposeSet("a", 3, "op-switch-1", { deferOutbound: true });
    coordSession.markSourceFinished(2);
    expect(dropReasons).toEqual(["source-unbound", "source-unbound", "source-switched"]);

    bridge.dispose();
  });

  it("R6-7 (msg=77a835cc): revalidates suspension, track identity, and disposal at final retry transport handoff across write/init and action recovery, preserving frozen uncertain requests for later reconciliation", async () => {
    // ---- 1. Standalone write + initState: one-shot `coordinator.subscribe` view observer suspends -> 0 retry transport calls,
    //         preserves frozen uncertain envelope & attempt budget -> legitimate `resumeExternalCapabilities()` reconciles exact envelope! ----
    for (const kind of ["write", "init"] as const) {
      let failAttempt1 = true;
      const sentProposals: ProposeStateInput[] = [];
      const outcomes: BridgeInteractionOutcomeEvent[] = [];

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: `sess-r6-7-${kind}-suspend`,
        sessionOptions: {
          retryBudget: { maxAttempts: 1, maxElapsedMs: 60_000 },
        },
        onInteractionOutcome: (ev) => outcomes.push(ev),
        transport: {
          async sendStateProposal(input) {
            sentProposals.push(input);
            if (failAttempt1) {
              failAttempt1 = false;
              throw new Error("502 initial outage");
            }
            return {
              kind: "accepted",
              identity: IDENTITY,
              revision: 1,
              state: { saved: true },
              operationId: input.operationId,
            };
          },
        },
      });

      bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true });
      const receipts: BridgeStateReceipt[] = [];
      const opId = kind === "init" ? "r6-7-init-1" : "r6-7-write-1";
      if (kind === "init") {
        bridge.adapters.proposeState(
          {
            type: "initState",
            surfaceId: IDENTITY.surfaceId,
            surfaceGeneration: 1,
            sourceRevision: 1,
            operationId: opId,
            expectedRevision: 0,
            defaults: { saved: true },
            schemaVersion: 1,
          },
          (r) => receipts.push(r),
        );
      } else {
        const writeEff: BridgeStateEffect = {
          type: "proposeState",
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          sourceRevision: 1,
          operationId: opId,
          baseRevision: 0,
          operations: [{ op: "set", key: "saved", value: true }],
        };
        bridge.onResult(makeFrameResult("ready", 2, [writeEff], { sourceRevision: 1 }), "dispatch");
        bridge.adapters.proposeState(writeEff, (r) => receipts.push(r));
      }

      await new Promise((r) => setTimeout(r, 0));
      expect(sentProposals).toHaveLength(1);
      expect(bridge.session.inFlightStatus).toBe("uncertain");
      const originalFrozenProposal = bridge.session.currentOutboundProposal();
      expect(originalFrozenProposal?.operationId).toBe(opId);

      // Register one-shot `coordinator.subscribe` view observer that calls `bridge.suspendExternalCapabilities(...)`!
      let firedOnce = false;
      const unsub = bridge.coordinator.subscribe((change) => {
        if (!firedOnce && change.type === "view") {
          firedOnce = true;
          bridge.suspendExternalCapabilities({
            cause: "authentication",
            reason: "401 observer suspended mid-retry",
          });
        }
      });

      const retryWhileObserverSuspends = bridge.retryUncertainWriteWithStatus();
      unsub();
      await new Promise((r) => setTimeout(r, 0));

      expect(firedOnce).toBe(true);
      expect(retryWhileObserverSuspends).toMatchObject({
        ok: false,
        code: "FORBIDDEN",
        suspensionCause: "authentication",
      });
      // ZERO additional transport calls!
      expect(sentProposals).toHaveLength(1);
      // Already-external request MUST keep its original ID, frozen proposal, uncertain status, and `maxAttempts: 1` budget!
      expect(bridge.session.inFlightStatus).toBe("uncertain");
      expect(bridge.session.currentOutboundProposal()).toBe(originalFrozenProposal);
      expect(bridge.coordinator.view().requests).toEqual([
        expect.objectContaining({
          operationId: opId,
          state: "uncertain",
          attempts: 1,
        }),
      ]);
      if (kind === "write") {
        expect(outcomes.at(-1)).toEqual({
          dispatchSeq: 1,
          kind: "write",
          operationId: opId,
          result: "uncertain",
          code: "FORBIDDEN",
          suspensionCause: "authentication",
        });
      }

      // Legitimate `resumeExternalCapabilities()` allows the single `maxAttempts: 1` retry to reconcile the EXACT frozen envelope!
      bridge.resumeExternalCapabilities();
      expect(bridge.coordinator.retry(opId)).toBe(true);
      await new Promise((r) => setTimeout(r, 0));

      expect(sentProposals).toHaveLength(2);
      expect(sentProposals[1]).toBe(originalFrozenProposal);
      expect(bridge.session.currentStateRevision).toBe(1);
      expect(receipts.at(-1)).toMatchObject({
        type: kind === "init" ? "snapshot" : "accepted",
        operationId: opId,
        revision: 1,
        state: { saved: true },
      });

      bridge.dispose();
    }

    // ---- 2. Standalone write: one-shot `coordinator.subscribe` view observer calls `bridge.dispose()` -> 0 retry transport calls! ----
    {
      const sentProposals: ProposeStateInput[] = [];
      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-r6-7-write-dispose",
        transport: {
          async sendStateProposal(input) {
            sentProposals.push(input);
            throw new Error("502 initial outage");
          },
        },
      });
      bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true });
      const writeEff: BridgeStateEffect = {
        type: "proposeState",
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        sourceRevision: 1,
        operationId: "r6-7-write-dispose-1",
        baseRevision: 0,
        operations: [{ op: "set", key: "x", value: 1 }],
      };
      bridge.onResult(makeFrameResult("ready", 2, [writeEff], { sourceRevision: 1 }), "dispatch");
      bridge.adapters.proposeState(writeEff, () => {});
      await new Promise((r) => setTimeout(r, 0));
      expect(sentProposals).toHaveLength(1);

      let disposedInObserver = false;
      bridge.coordinator.subscribe((change) => {
        if (!disposedInObserver && change.type === "view") {
          disposedInObserver = true;
          bridge.dispose();
        }
      });

      const res = bridge.retryUncertainWriteWithStatus();
      await new Promise((r) => setTimeout(r, 0));
      expect(disposedInObserver).toBe(true);
      expect(res).toMatchObject({ ok: false, code: "STALE_RECEIPT" });
      expect(sentProposals).toHaveLength(1);
    }

    // ---- 3. Atomic `save+action` recovery: one-shot `coordinator.subscribe` view observer suspends -> 0 retry transport calls,
    //         preserves `submissionStatus === "uncertain"`, frozen `EmitActionInput`, and budget -> resume reconciles exact envelope! ----
    {
      let failAttempt1 = true;
      const sentActions: Array<{ input: EmitActionInput; gesture: SurfaceHostGestureMeta }> = [];
      const outcomes: BridgeInteractionOutcomeEvent[] = [];

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-r6-7-action-suspend",
        sessionOptions: {
          retryBudget: { maxAttempts: 1, maxElapsedMs: 60_000 },
        },
        onInteractionOutcome: (ev) => outcomes.push(ev),
        transport: {
          async sendStateProposal(input) {
            return { kind: "accepted", identity: IDENTITY, revision: 1, state: {}, operationId: input.operationId };
          },
          async sendAction(input, gesture) {
            sentActions.push({ input, gesture });
            if (failAttempt1) {
              failAttempt1 = false;
              throw new Error("504 gateway timeout after server commit");
            }
            return {
              kind: "receipt",
              identity: IDENTITY,
              actionId: "act_r6_7",
              requestId: input.requestId,
              committedStateRevision: 1,
              state: { note: "atomic" },
              status: "duplicate",
            };
          },
        },
      });

      bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true });
      bridge.notifyTrustedGesture();
      const saveEff: BridgeStateEffect = {
        type: "proposeState",
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        sourceRevision: 1,
        operationId: "r6-7-guest-save-1",
        baseRevision: 0,
        operations: [{ op: "set", key: "note", value: "atomic" }],
      };
      const actEff: BridgeActionEffect = {
        type: "emitAction",
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        sourceRevision: 1,
        action: "reply",
        requestId: "r6-7-act-1",
        expectedStateRevision: 0,
        payload: { text: "ship" },
      };
      const stateReceipts: BridgeStateReceipt[] = [];
      const actionReceipts: BridgeResultReceipt[] = [];
      bridge.onResult(makeFrameResult("ready", 2, [saveEff, actEff], { sourceRevision: 1 }), "dispatch");
      bridge.adapters.proposeState(saveEff, (r) => stateReceipts.push(r));
      bridge.adapters.emitAction!(actEff, (r) => actionReceipts.push(r));
      await new Promise((r) => setTimeout(r, 0));

      expect(sentActions).toHaveLength(1);
      const originalFrozenAction = bridge.session.currentUncertainAction();
      expect(originalFrozenAction?.requestId).toBe("r6-7-act-1");
      expect(bridge.session.getActionStatus("r6-7-act-1")?.submissionStatus).toBe("uncertain");

      let suspendedInObserver = false;
      const unsub = bridge.coordinator.subscribe((change) => {
        if (!suspendedInObserver && change.type === "view") {
          suspendedInObserver = true;
          bridge.suspendExternalCapabilities({
            cause: "host-policy",
            reason: "403 FORBIDDEN_ORIGIN mid-action-retry",
          });
        }
      });

      const blockedRetry = bridge.retryUncertainActionWithStatus("r6-7-act-1");
      unsub();
      await new Promise((r) => setTimeout(r, 0));

      expect(suspendedInObserver).toBe(true);
      expect(blockedRetry).toMatchObject({
        ok: false,
        code: "FORBIDDEN",
        suspensionCause: "host-policy",
      });
      // ZERO additional transport calls!
      expect(sentActions).toHaveLength(1);
      // Action MUST remain `"uncertain"` (never stranded in `"submitting"` and never relabeled `"not_sent"` or `"denied"`)!
      expect(bridge.session.getActionStatus("r6-7-act-1")).toMatchObject({
        requestId: "r6-7-act-1",
        status: "uncertain",
        submissionStatus: "uncertain",
        attempts: 1,
      });
      expect(bridge.session.currentUncertainAction()).toBe(originalFrozenAction);
      expect(outcomes.at(-1)).toEqual({
        dispatchSeq: 1,
        kind: "action",
        requestId: "r6-7-act-1",
        result: "uncertain",
        code: "FORBIDDEN",
        suspensionCause: "host-policy",
      });

      // Legitimate `resumeExternalCapabilities()` allows the single `maxAttempts: 1` retry to reconcile the EXACT frozen request!
      bridge.resumeExternalCapabilities();
      const okRetry = bridge.retryUncertainActionWithStatus("r6-7-act-1");
      expect(okRetry).toEqual({ ok: true, id: "r6-7-act-1", attempts: 2 });
      await new Promise((r) => setTimeout(r, 0));

      expect(sentActions).toHaveLength(2);
      expect(sentActions[1]!.input).toBe(originalFrozenAction);
      expect(sentActions[1]!.gesture).toBe(sentActions[0]!.gesture);
      expect(stateReceipts.at(-1)).toMatchObject({
        type: "accepted",
        operationId: "r6-7-guest-save-1",
        revision: 1,
        state: { note: "atomic" },
      });
      expect(actionReceipts.at(-1)).toMatchObject({
        requestId: "r6-7-act-1",
        status: "duplicate (already queued)",
        committedStateRevision: 1,
      });

      bridge.dispose();
    }

    // ---- 4. Bare action recovery: one-shot `coordinator.subscribe` view observer calls `bridge.dispose()` -> 0 retry transport calls! ----
    {
      const sentActions: EmitActionInput[] = [];
      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-r6-7-action-dispose",
        transport: {
          async sendStateProposal(input) {
            return { kind: "accepted", identity: IDENTITY, revision: 1, state: {}, operationId: input.operationId };
          },
          async sendAction(input) {
            sentActions.push(input);
            throw new Error("502 initial action outage");
          },
        },
      });
      bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true });
      bridge.notifyTrustedGesture();
      const actEff: BridgeActionEffect = {
        type: "emitAction",
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        sourceRevision: 1,
        action: "reply",
        requestId: "r6-7-act-dispose-1",
        expectedStateRevision: 0,
        payload: { text: "dispose" },
      };
      bridge.onResult(makeFrameResult("ready", 2, [actEff], { sourceRevision: 1 }), "dispatch");
      bridge.adapters.emitAction!(actEff, () => {});
      await new Promise((r) => setTimeout(r, 0));
      expect(sentActions).toHaveLength(1);

      let disposedInObserver = false;
      bridge.coordinator.subscribe((change) => {
        if (!disposedInObserver && change.type === "view") {
          disposedInObserver = true;
          bridge.dispose();
        }
      });

      const res = bridge.retryUncertainActionWithStatus("r6-7-act-dispose-1");
      await new Promise((r) => setTimeout(r, 0));
      expect(disposedInObserver).toBe(true);
      expect(res).toMatchObject({ ok: false, code: "STALE_RECEIPT" });
      expect(sentActions).toHaveLength(1);
    }
  });

  it("R6-8: preserves transport method `this` receiver across initial dispatch and uncertain retry for both bare and atomic save+action class/object transports", async () => {
    class ClassMethodTransport implements SurfaceHostTransport {
      readonly endpointBase = "https://raft.example/surfaces";
      readonly stateCalls: Array<{ url: string; input: ProposeStateInput }> = [];
      readonly actionCalls: Array<{ url: string; input: EmitActionInput; gesture: SurfaceHostGestureMeta }> = [];
      failStateOnce = true;
      failActionOnce = true;
      private pushListener: ((push: SurfaceHostPush) => void) | null = null;

      async sendStateProposal(input: ProposeStateInput): Promise<ProposeStateOutcome> {
        expect(this).toBeInstanceOf(ClassMethodTransport);
        const url = `${this.endpointBase}/${input.identity.surfaceId}/state`;
        this.stateCalls.push({ url, input });
        if (this.failStateOnce) {
          this.failStateOnce = false;
          throw new Error("502 state outage");
        }
        return {
          kind: "accepted",
          identity: input.identity,
          revision: input.expectedRevision + 1,
          state: { savedVia: this.endpointBase },
          operationId: input.operationId,
        };
      }

      async sendAction(input: EmitActionInput, gesture: SurfaceHostGestureMeta): Promise<EmitActionOutcome> {
        expect(this).toBeInstanceOf(ClassMethodTransport);
        const url = `${this.endpointBase}/${input.identity.surfaceId}/actions`;
        this.actionCalls.push({ url, input, gesture });
        if (this.failActionOnce) {
          this.failActionOnce = false;
          throw new Error("502 action outage");
        }
        return {
          kind: "receipt",
          identity: input.identity,
          actionId: `act_from_${this.actionCalls.length}`,
          requestId: input.requestId,
          committedStateRevision: input.saveOperations ? input.expectedStateRevision + 1 : input.expectedStateRevision,
          state: { savedVia: this.endpointBase, acted: input.requestId },
          status: "queued",
        };
      }

      subscribeStatePush(listener: (push: SurfaceHostPush) => void): () => void {
        expect(this).toBeInstanceOf(ClassMethodTransport);
        this.pushListener = listener;
        return () => {
          if (this.pushListener === listener) {
            this.pushListener = null;
          }
        };
      }
    }

    const transport = new ClassMethodTransport();
    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r6-8-receiver",
      transport,
    });
    bridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true });

    // 1. Standalone write: initial attempt + retry both preserve `this === transport`
    const wEff: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "r6-8-w-1",
      baseRevision: 0,
      operations: [{ op: "set", key: "savedVia", value: transport.endpointBase }],
    };
    const wReceipts: BridgeStateReceipt[] = [];
    bridge.onResult(makeFrameResult("ready", 2, [wEff], { sourceRevision: 1 }), "dispatch");
    bridge.adapters.proposeState(wEff, (r) => wReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(wReceipts.at(-1)).toMatchObject({ type: "uncertain", operationId: "r6-8-w-1" });

    expect(bridge.retryUncertainWriteWithStatus("r6-8-w-1")).toEqual({
      ok: true,
      id: "r6-8-w-1",
      attempts: 2,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(wReceipts.at(-1)).toMatchObject({ type: "accepted", operationId: "r6-8-w-1", revision: 1 });
    expect(transport.stateCalls.map((c) => c.url)).toEqual([
      "https://raft.example/surfaces/ui-weekly/state",
      "https://raft.example/surfaces/ui-weekly/state",
    ]);

    // 2. Bare action: initial `sendAction` + `retryUncertainActionWithStatus` both preserve `this === transport`
    bridge.notifyTrustedGesture();
    const bareAct: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "r6-8-bare-act-1",
      expectedStateRevision: 1,
      payload: { text: "bare" },
    };
    const bareActReceipts: BridgeResultReceipt[] = [];
    bridge.onResult(makeFrameResult("ready", 3, [bareAct], { sourceRevision: 1, stateRevision: 1 }), "dispatch");
    bridge.adapters.emitAction!(bareAct, (r) => bareActReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(bareActReceipts.at(-1)).toMatchObject({
      requestId: "r6-8-bare-act-1",
      uncertain: true,
      reason: "502 action outage",
    });

    const retryBare = bridge.retryUncertainActionWithStatus("r6-8-bare-act-1", (r) => bareActReceipts.push(r));
    expect(retryBare).toEqual({ ok: true, id: "r6-8-bare-act-1", attempts: 2 });
    await new Promise((r) => setTimeout(r, 0));
    expect(bareActReceipts.at(-1)).toMatchObject({
      requestId: "r6-8-bare-act-1",
      status: "queued for the agent",
      committedStateRevision: 1,
    });
    expect(transport.actionCalls.map((c) => c.url)).toEqual([
      "https://raft.example/surfaces/ui-weekly/actions",
      "https://raft.example/surfaces/ui-weekly/actions",
    ]);
    expect(transport.actionCalls[1]!.input).toBe(transport.actionCalls[0]!.input);

    // 3. Atomic save+action: initial `sendAction` + `retryUncertainActionWithStatus` both preserve `this === transport`
    transport.failActionOnce = true;
    bridge.notifyTrustedGesture();
    const coalWrite: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "r6-8-coal-w-1",
      baseRevision: 1,
      operations: [{ op: "set", key: "acted", value: "r6-8-coal-act-1" }],
    };
    const coalAct: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "r6-8-coal-act-1",
      expectedStateRevision: 1,
      payload: { text: "atomic" },
    };
    const coalStateReceipts: BridgeStateReceipt[] = [];
    const coalActReceipts: BridgeResultReceipt[] = [];
    bridge.onResult(makeFrameResult("ready", 4, [coalWrite, coalAct], { sourceRevision: 1, stateRevision: 1 }), "dispatch");
    bridge.adapters.proposeState(coalWrite, (r) => coalStateReceipts.push(r));
    bridge.adapters.emitAction!(coalAct, (r) => coalActReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(coalActReceipts.at(-1)).toMatchObject({
      requestId: "r6-8-coal-act-1",
      uncertain: true,
      reason: "502 action outage",
    });

    const retryCoal = bridge.retryUncertainActionWithStatus("r6-8-coal-act-1", (r) => coalActReceipts.push(r));
    expect(retryCoal).toEqual({ ok: true, id: "r6-8-coal-act-1", attempts: 2 });
    await new Promise((r) => setTimeout(r, 0));
    expect(coalStateReceipts.at(-1)).toMatchObject({
      type: "accepted",
      operationId: "r6-8-coal-w-1",
      revision: 2,
    });
    expect(coalActReceipts.at(-1)).toMatchObject({
      requestId: "r6-8-coal-act-1",
      status: "queued for the agent",
      committedStateRevision: 2,
    });
    expect(transport.actionCalls).toHaveLength(4);
    expect(transport.actionCalls[3]!.input).toBe(transport.actionCalls[2]!.input);

    bridge.dispose();

    // 4. Plain-object method `SurfaceHostTransport` + plain-object `options` method `now()` owner (`this === plainTransport` & `this === bridgeOptions`)
    const plainTransport: SurfaceHostTransport & {
      endpointBase: string;
      failWriteOnce: boolean;
      failActionOnce: boolean;
      stateUrls: string[];
      actionUrls: string[];
    } = {
      endpointBase: "https://plain.raft.example/surfaces",
      failWriteOnce: true,
      failActionOnce: true,
      stateUrls: [],
      actionUrls: [],
      async sendStateProposal(input) {
        expect(this).toBe(plainTransport);
        this.stateUrls.push(`${this.endpointBase}/${input.identity.surfaceId}/state`);
        if (this.failWriteOnce) {
          this.failWriteOnce = false;
          throw new Error("plain transport write outage");
        }
        return {
          kind: "accepted",
          identity: input.identity,
          revision: input.expectedRevision + 1,
          state: { savedVia: this.endpointBase },
          operationId: input.operationId,
        };
      },
      async sendAction(input) {
        expect(this).toBe(plainTransport);
        this.actionUrls.push(`${this.endpointBase}/${input.identity.surfaceId}/actions`);
        if (this.failActionOnce) {
          this.failActionOnce = false;
          throw new Error("plain transport action outage");
        }
        return {
          kind: "receipt",
          identity: input.identity,
          actionId: `plain_act_${this.actionUrls.length}`,
          requestId: input.requestId,
          committedStateRevision: input.saveOperations ? input.expectedStateRevision + 1 : input.expectedStateRevision,
          state: { savedVia: this.endpointBase, acted: input.requestId },
          status: "queued",
        };
      },
    };
    const bridgeOptions = {
      clockOffsetMs: 1_000,
      tickCount: 0,
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r6-8-plain-obj",
      transport: plainTransport,
      now() {
        expect(this).toBe(bridgeOptions);
        this.tickCount += 1;
        return this.clockOffsetMs + this.tickCount;
      },
    };
    const plainBridge = createSurfaceHostBridge(bridgeOptions);
    plainBridge.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true });

    const plainWrite: BridgeStateEffect = {
      type: "proposeState",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      operationId: "r6-8-plain-w-1",
      baseRevision: 0,
      operations: [{ op: "set", key: "savedVia", value: plainTransport.endpointBase }],
    };
    const plainWriteReceipts: BridgeStateReceipt[] = [];
    plainBridge.onResult(makeFrameResult("ready", 2, [plainWrite], { sourceRevision: 1 }), "dispatch");
    plainBridge.adapters.proposeState(plainWrite, (r) => plainWriteReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(plainWriteReceipts.at(-1)).toMatchObject({ type: "uncertain", operationId: "r6-8-plain-w-1" });
    expect(plainBridge.retryUncertainWriteWithStatus("r6-8-plain-w-1")).toEqual({
      ok: true,
      id: "r6-8-plain-w-1",
      attempts: 2,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(plainWriteReceipts.at(-1)).toMatchObject({ type: "accepted", operationId: "r6-8-plain-w-1", revision: 1 });

    plainBridge.notifyTrustedGesture();
    const plainAct: BridgeActionEffect = {
      type: "emitAction",
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      sourceRevision: 1,
      action: "reply",
      requestId: "r6-8-plain-act-1",
      expectedStateRevision: 1,
      payload: { text: "plain-method" },
    };
    const plainActReceipts: BridgeResultReceipt[] = [];
    plainBridge.onResult(makeFrameResult("ready", 3, [plainAct], { sourceRevision: 1, stateRevision: 1 }), "dispatch");
    plainBridge.adapters.emitAction!(plainAct, (r) => plainActReceipts.push(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(plainActReceipts.at(-1)).toMatchObject({ requestId: "r6-8-plain-act-1", uncertain: true });
    expect(plainBridge.retryUncertainActionWithStatus("r6-8-plain-act-1", (r) => plainActReceipts.push(r))).toEqual({
      ok: true,
      id: "r6-8-plain-act-1",
      attempts: 2,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(plainActReceipts.at(-1)).toMatchObject({ requestId: "r6-8-plain-act-1", status: "queued for the agent" });
    expect(plainTransport.stateUrls).toEqual([
      "https://plain.raft.example/surfaces/ui-weekly/state",
      "https://plain.raft.example/surfaces/ui-weekly/state",
    ]);
    expect(plainTransport.actionUrls).toEqual([
      "https://plain.raft.example/surfaces/ui-weekly/actions",
      "https://plain.raft.example/surfaces/ui-weekly/actions",
    ]);
    expect(bridgeOptions.tickCount).toBeGreaterThan(0);
    plainBridge.dispose();
  });

  it("R6-9 (msg=054816b4): stages newer sourceRevision initState behind external uncertain old init, reconciling both never-reached-server (creating full v2 defaults before queued v2 edits) and committed-lost-answer (delivering v1 snapshot without second init)", async () => {
    const engineRuntime = await prepare();
    const guestSourceV1 = `
      export default function AppV1() {
        const [sharedNote] = useSharedState("sharedNote", "v1-default");
        const [ticked, setTicked] = useSharedState("ticked", false);
        return (
          <Stack>
            <Text>{"v1:" + sharedNote + ":" + String(ticked)}</Text>
            <Button onClick={() => setTicked(true)}>Tick</Button>
          </Stack>
        );
      }
    `;
    const guestSourceV2 = `
      export default function AppV2() {
        const [sharedNote] = useSharedState("sharedNote", "v2-default");
        const [savedNote] = useSharedState("savedNote", "v2-extra-default");
        const [ticked, setTicked] = useSharedState("ticked", false);
        return (
          <Stack>
            <Text>{"v2:" + sharedNote + ":" + savedNote + ":" + String(ticked)}</Text>
            <Button onClick={() => setTicked(true)}>Tick</Button>
          </Stack>
        );
      }
    `;

    type ButtonTreeNode = { i: string; e: { click: { h: number; e: number } } };
    const findButtonNode = (nodes: readonly unknown[]): ButtonTreeNode | null => {
      for (const n of nodes) {
        if (typeof n === "object" && n !== null) {
          const rec = n as Record<string, unknown>;
          if (rec.g === "c" && rec.t === "Button") {
            return rec as unknown as ButtonTreeNode;
          }
          if (Array.isArray(rec.c)) {
            const found = findButtonNode(rec.c);
            if (found) return found;
          }
        }
      }
      return null;
    };
    const findButtonInTree = (nodes: readonly Record<string, unknown>[]): ButtonTreeNode => {
      const found = findButtonNode(nodes);
      if (!found) throw new Error("Button not found in guest tree");
      return found;
    };

    const driveSurfaceResult = (
      bridge: ReturnType<typeof createSurfaceHostBridge>,
      surface: ReturnType<typeof engineRuntime.createSurface>,
      result: ReturnType<typeof surface.setSource>,
      kind: "source" | "dispatch",
      initStatusLog: Array<{ id: string; receipt: BridgeStateReceipt }>,
    ): void => {
      bridge.onResult(
        result as unknown as BridgeFrameResultLike,
        kind,
        result.frame
          ? { revisionSpace: "authority", sourceRevision: result.frame.envelope.sourceRevision, surface }
          : { surface },
      );
      for (const eff of result.effects) {
        if (eff.type === "initState" || eff.type === "proposeState") {
          bridge.adapters.proposeState(eff as BridgeStateEffect, (receipt) => {
            if (eff.type === "initState") {
              initStatusLog.push({ id: eff.operationId, receipt });
            }
            const applied = surface.applyState(receipt as Parameters<typeof surface.applyState>[0]);
            driveSurfaceResult(bridge, surface, applied, "source", initStatusLog);
          });
        }
      }
    };

    // ---- Order 1 ("request"): v1 `init` NEVER reached server -> source switches to v2 -> user also clicks `Tick` on v2 while
    //      init is still unconfirmed -> retry reconciles v1 (`STALE_EVENT`), immediately sends v2 `create-if-absent` with full
    //      v2 defaults (`revision: 1`), and ONLY THEN promotes the held v2 `Tick` edit (`revision: 2`)! ----
    {
      let serverSourceRev = 1;
      const dynamicAuthority: SourceAuthority = {
        current: () => serverSourceRev,
      };
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: dynamicAuthority });
      const sentWireProposals: ProposeStateInput[] = [];
      const outcomes: BridgeInteractionOutcomeEvent[] = [];
      let failInitCount = 2; // Fail v1 initial attempt AND v1 auto-retry on v2 mount so we also test user clicking `Tick` while v2 init is waiting!

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-r6-9-request-order",
        onInteractionOutcome: (ev) => outcomes.push(ev),
        transport: {
          async sendStateProposal(input) {
            sentWireProposals.push(input);
            if (input.operations[0]?.op === "init" && failInitCount > 0) {
              failInitCount -= 1;
              throw new Error("connection broke before server");
            }
            return authEngine.proposeState("viewer:alice", input);
          },
        },
      });
      const unsubEnginePush1 = authEngine.subscribe((ev) => {
        bridge.applyPush({
          identity: ev.identity,
          revision: ev.revision,
          state: ev.state,
          cause: ev.cause,
        });
      });
      const initReceipts: Array<{ id: string; receipt: BridgeStateReceipt }> = [];
      const s = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const unsubState = bridge.adapters.subscribeState(IDENTITY.surfaceId, (receipt) => {
        const applied = s.applyState(receipt as Parameters<typeof s.applyState>[0]);
        driveSurfaceResult(bridge, s, applied, "source", initReceipts);
      });

      // 1. Mount v1 -> `init1` fails before reaching server (`revision` on server is still 0)
      const r1 = s.setSource({ revision: 1, source: guestSourceV1, finished: true });
      const init1Id = r1.effects.find((e) => e.type === "initState")!.operationId;
      driveSurfaceResult(bridge, s, r1, "source", initReceipts);
      await new Promise((r) => setTimeout(r, 0));
      expect(authEngine.getRequestStatus("viewer:alice", IDENTITY, "probe")).toMatchObject({
        kind: "status",
        currentRevision: 0,
        currentState: {},
      });
      expect(initReceipts.at(-1)?.receipt).toMatchObject({ type: "uncertain", operationId: init1Id });

      // 2. Server publishes v2 (`serverSourceRev = 2`); `s` updates to v2 -> `init2` stages behind `init1` (and Attempt 2 of `init1` also fails)
      serverSourceRev = 2;
      const r2 = s.setSource({ revision: 2, source: guestSourceV2, finished: true });
      const init2Id = r2.effects.find((e) => e.type === "initState")!.operationId;
      expect(init2Id).not.toBe(init1Id);
      driveSurfaceResult(bridge, s, r2, "source", initReceipts);
      await new Promise((r) => setTimeout(r, 0));
      expect(sentWireProposals.map((p) => `${p.operationId}@${p.sourceRevision}`)).toEqual([
        `${init1Id}@1`,
        `${init1Id}@1`,
      ]);
      expect(initReceipts.some((entry) => entry.receipt.type === "denied")).toBe(false);
      expect(initReceipts.at(-1)?.receipt).toMatchObject({ type: "uncertain", operationId: init2Id });

      // 3. User clicks `Tick` on v2 WHILE initialization is STILL unconfirmed: MUST stay held in queue (not sent at rev 0!)
      const frameBeforeClick = s.current()!;
      const btn = findButtonInTree(frameBeforeClick.tree as unknown as readonly Record<string, unknown>[]);
      const clickRes = s.dispatch({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        epoch: frameBeforeClick.envelope.runtimeEpoch,
        frameRevision: frameBeforeClick.envelope.frameRevision,
        nodeId: btn.i,
        name: "click",
        handler: btn.e.click.h,
        args: [],
      });
      const editV2Id = clickRes.effects.find((e) => e.type === "proposeState")!.operationId;
      driveSurfaceResult(bridge, s, clickRes, "dispatch", initReceipts);
      await new Promise((r) => setTimeout(r, 0));
      expect(sentWireProposals).toHaveLength(2);
      expect(authEngine.getRequestStatus("viewer:alice", IDENTITY, "probe")).toMatchObject({
        kind: "status",
        currentRevision: 0,
        currentState: {},
      });

      // 4. Network recovers -> `retryUncertainWriteWithStatus()` reconciles `init1` (`STALE_EVENT`), immediately sends `init2`
      //    (`sourceRevision: 2`, full v2 defaults -> `revision: 1`), and ONLY THEN sends `editV2Id` (`expectedRevision: 1` -> `revision: 2`)!
      const manualRetry = bridge.retryUncertainWriteWithStatus(undefined, undefined, { resetBudget: true });
      expect(manualRetry).toEqual({ ok: true, id: init1Id, attempts: 2 });
      await new Promise((r) => setTimeout(r, 10));

      expect(sentWireProposals.map((p) => `${p.operationId}@src${p.sourceRevision}:exp${p.expectedRevision}:${p.operations[0]!.op}`)).toEqual([
        `${init1Id}@src1:exp0:init`,
        `${init1Id}@src1:exp0:init`,
        `${init1Id}@src1:exp0:init`,
        `${init2Id}@src2:exp0:init`,
        `${editV2Id}@src2:exp1:set`,
      ]);
      // Zero premature `denied` receipt on `initState`: settled cleanly with `snapshot`!
      expect(initReceipts.some((entry) => entry.receipt.type === "denied")).toBe(false);
      expect(initReceipts.some((entry) => entry.id === init2Id && entry.receipt.type === "snapshot")).toBe(true);
      expect(authEngine.getRequestStatus("viewer:alice", IDENTITY, "probe")).toMatchObject({
        kind: "status",
        currentRevision: 2,
        currentState: {
          sharedNote: "v2-default",
          savedNote: "v2-extra-default",
          ticked: true,
        },
      });
      expect(s.current()?.envelope.stateRevision).toBe(2);
      expect(JSON.stringify(s.current()?.tree)).toContain("v2:v2-default:v2-extra-default:true");
      expect(outcomes.find((o) => o.kind === "write" && o.operationId === editV2Id)).toMatchObject({
        result: "saved",
      });

      unsubEnginePush1();
      unsubState();
      s.dispose();
      bridge.dispose();
    }

    // ---- Order 2 ("answer"): v1 `init` COMMITTED on server at `revision: 1`, HTTP answer lost -> source switches to v2
    //      (+ tentative user click on v2 before reconciliation) -> v1 `init` retry reconciles via server idempotency (`revision: 1`),
    //      delivers `snapshot` to v2 `init` WITHOUT sending a second `init`, locally withdraws tentative edit (`concurrent-state`),
    //      and subsequent v2 click saves cleanly at `revision: 2`! ----
    {
      let serverSourceRev = 1;
      const dynamicAuthority: SourceAuthority = {
        current: () => serverSourceRev,
      };
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: dynamicAuthority });
      const sentWireProposals: ProposeStateInput[] = [];
      const outcomes: BridgeInteractionOutcomeEvent[] = [];
      let loseCommittedAnswerCount = 1;
      let failBeforeServerCount = 1;
      let suppressPush = false;

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-r6-9-answer-order",
        onInteractionOutcome: (ev) => outcomes.push(ev),
        transport: {
          async sendStateProposal(input) {
            sentWireProposals.push(input);
            if (input.operations[0]?.op === "init" && loseCommittedAnswerCount > 0) {
              loseCommittedAnswerCount -= 1;
              suppressPush = true;
              try {
                const committed = authEngine.proposeState("viewer:alice", input);
                expect(committed.kind).toBe("accepted");
              } finally {
                suppressPush = false;
              }
              throw new Error("response lost after server commit");
            }
            if (input.operations[0]?.op === "init" && failBeforeServerCount > 0) {
              failBeforeServerCount -= 1;
              throw new Error("still offline on v2 mount");
            }
            return authEngine.proposeState("viewer:alice", input);
          },
        },
      });
      const unsubEnginePush2 = authEngine.subscribe((ev) => {
        if (suppressPush) return;
        bridge.applyPush({
          identity: ev.identity,
          revision: ev.revision,
          state: ev.state,
          cause: ev.cause,
        });
      });
      const initReceipts: Array<{ id: string; receipt: BridgeStateReceipt }> = [];
      const s = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const unsubState = bridge.adapters.subscribeState(IDENTITY.surfaceId, (receipt) => {
        const applied = s.applyState(receipt as Parameters<typeof s.applyState>[0]);
        driveSurfaceResult(bridge, s, applied, "source", initReceipts);
      });

      // 1. v1 `init` commits `{ sharedNote: "v1-default", ticked: false }` at `revision: 1`, answer lost -> `uncertain`
      const r1 = s.setSource({ revision: 1, source: guestSourceV1, finished: true });
      const init1Id = r1.effects.find((e) => e.type === "initState")!.operationId;
      driveSurfaceResult(bridge, s, r1, "source", initReceipts);
      await new Promise((r) => setTimeout(r, 0));
      expect(authEngine.getRequestStatus("viewer:alice", IDENTITY, "probe")).toMatchObject({
        kind: "status",
        currentRevision: 1,
        currentState: { sharedNote: "v1-default", ticked: false },
      });
      expect(s.current()?.envelope.stateRevision).toBe(0);

      // 2. Server publishes v2 (`serverSourceRev = 2`); `s` switches to v2 while still offline -> `init2` stages behind `init1`
      serverSourceRev = 2;
      const r2 = s.setSource({ revision: 2, source: guestSourceV2, finished: true });
      const init2Id = r2.effects.find((e) => e.type === "initState")!.operationId;
      driveSurfaceResult(bridge, s, r2, "source", initReceipts);
      await new Promise((r) => setTimeout(r, 0));

      // Tentative click on v2 before `init1`'s committed state is known:
      const f2 = s.current()!;
      const btnTentative = findButtonInTree(f2.tree as unknown as readonly Record<string, unknown>[]);
      const tentativeClick = s.dispatch({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        epoch: f2.envelope.runtimeEpoch,
        frameRevision: f2.envelope.frameRevision,
        nodeId: btnTentative.i,
        name: "click",
        handler: btnTentative.e.click.h,
        args: [],
      });
      const tentativeEditId = tentativeClick.effects.find((e) => e.type === "proposeState")!.operationId;
      driveSurfaceResult(bridge, s, tentativeClick, "dispatch", initReceipts);

      // 3. Reconcile -> `init1` replays its frozen ID, hits server idempotency (`accepted` rev 1), fans out `snapshot` to `init2`,
      //    NEVER sends `init2` on wire, and withdraws `tentativeEditId` as `concurrent-state`!
      const retryRes = bridge.retryUncertainWriteWithStatus(undefined, undefined, { resetBudget: true });
      expect(retryRes).toEqual({ ok: true, id: init1Id, attempts: 2 });
      await new Promise((r) => setTimeout(r, 10));

      expect(sentWireProposals.map((p) => p.operationId)).toEqual([init1Id, init1Id, init1Id]);
      expect(initReceipts.some((entry) => entry.id === init2Id && entry.receipt.type === "snapshot")).toBe(true);
      expect(outcomes.find((o) => o.kind === "write" && o.operationId === tentativeEditId)).toMatchObject({
        result: "withdrawn",
        reason: "concurrent-state",
      });
      expect(s.current()?.envelope.stateRevision).toBe(1);
      // Confirmed `sharedNote` from v1 ("v1-default") + v2's default fallback ("v2-extra-default") + `ticked: false`!
      expect(JSON.stringify(s.current()?.tree)).toContain("v2:v1-default:v2-extra-default:false");

      // 4. Subsequent click on v2 now stands on confirmed `revision: 1` and saves cleanly at `revision: 2`!
      const fConfirmed = s.current()!;
      const btnConfirmed = findButtonInTree(fConfirmed.tree as unknown as readonly Record<string, unknown>[]);
      const postClick = s.dispatch({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        epoch: fConfirmed.envelope.runtimeEpoch,
        frameRevision: fConfirmed.envelope.frameRevision,
        nodeId: btnConfirmed.i,
        name: "click",
        handler: btnConfirmed.e.click.h,
        args: [],
      });
      driveSurfaceResult(bridge, s, postClick, "dispatch", initReceipts);
      await new Promise((r) => setTimeout(r, 10));

      expect(authEngine.getRequestStatus("viewer:alice", IDENTITY, "probe")).toMatchObject({
        kind: "status",
        currentRevision: 2,
        currentState: { sharedNote: "v1-default", ticked: true },
      });
      expect(JSON.stringify(s.current()?.tree)).toContain("v2:v1-default:v2-extra-default:true");

      unsubEnginePush2();
      unsubState();
      s.dispose();
      bridge.dispose();
    }
  });

  it("R8-1: registers staged init ownership before publishing coordinator view and revalidates source switch, unbind, and dispose inside public subscribe observers", async () => {
    const engineRuntime = await prepare();
    const guestSourceV1 = `
      export default function AppV1() {
        const [sharedNote] = useSharedState("sharedNote", "v1-default");
        return <Text>{"v1:" + sharedNote}</Text>;
      }
    `;
    const guestSourceV2 = `
      export default function AppV2() {
        const [sharedNote] = useSharedState("sharedNote", "v2-retired");
        const [v2Only] = useSharedState("v2Only", "must-never-send");
        return <Text>{"v2:" + sharedNote + ":" + v2Only}</Text>;
      }
    `;
    const guestSourceV3 = `
      export default function AppV3() {
        const [sharedNote] = useSharedState("sharedNote", "v3-default");
        const [v3Only] = useSharedState("v3Only", "v3-established");
        const [ticked, setTicked] = useSharedState("ticked", false);
        return (
          <Stack>
            <Text>{"v3:" + sharedNote + ":" + v3Only + ":" + String(ticked)}</Text>
            <Button onClick={() => setTicked(true)}>Tick</Button>
          </Stack>
        );
      }
    `;

    type ButtonTreeNode = { i: string; e: { click: { h: number; e: number } } };
    const findButtonNode = (nodes: readonly unknown[]): ButtonTreeNode | null => {
      for (const n of nodes) {
        if (typeof n === "object" && n !== null) {
          const rec = n as Record<string, unknown>;
          if (rec.g === "c" && rec.t === "Button") return rec as unknown as ButtonTreeNode;
          if (Array.isArray(rec.c)) {
            const found = findButtonNode(rec.c);
            if (found) return found;
          }
        }
      }
      return null;
    };

    const drive = (
      bridge: ReturnType<typeof createSurfaceHostBridge>,
      surface: ReturnType<typeof engineRuntime.createSurface>,
      result: ReturnType<typeof surface.setSource>,
      kind: "source" | "dispatch",
      initLog: Array<{ id: string; receipt: BridgeStateReceipt }>,
    ): void => {
      bridge.onResult(
        result as unknown as BridgeFrameResultLike,
        kind,
        result.frame
          ? { revisionSpace: "authority", sourceRevision: result.frame.envelope.sourceRevision, surface }
          : { surface },
      );
      for (const eff of result.effects) {
        if (eff.type === "initState" || eff.type === "proposeState") {
          bridge.adapters.proposeState(eff as BridgeStateEffect, (receipt) => {
            if (eff.type === "initState") {
              initLog.push({ id: eff.operationId, receipt });
            }
            const applied = surface.applyState(receipt as Parameters<typeof surface.applyState>[0]);
            drive(bridge, surface, applied, "source", initLog);
          });
        }
      }
    };

    // ---- Subcase A: Public `bridge.coordinator.subscribe` switches source `2 -> 3` (+ proposes v3 `initState`)
    //      synchronously inside v2's staging `view` callback! ----
    {
      let serverSourceRev = 1;
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, {
        sourceAuthority: { current: () => serverSourceRev },
      });
      const sentWireProposals: ProposeStateInput[] = [];
      let failInitCount = 2; // Fail v1 initial attempt AND auto-retry on v3 so we also verify explicit recovery!

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-r8-1-switch-to-v3",
        transport: {
          async sendStateProposal(input) {
            sentWireProposals.push(input);
            if (input.operations[0]?.op === "init" && failInitCount > 0) {
              failInitCount -= 1;
              throw new Error("wire down");
            }
            return authEngine.proposeState("viewer:alice", input);
          },
        },
      });
      const unsubPush = authEngine.subscribe((ev) => {
        bridge.applyPush({ identity: ev.identity, revision: ev.revision, state: ev.state, cause: ev.cause });
      });
      const initLog: Array<{ id: string; receipt: BridgeStateReceipt }> = [];
      const s = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });

      // 1. Mount v1 -> `init1` fails (`uncertain`)
      const r1 = s.setSource({ revision: 1, source: guestSourceV1, finished: true });
      const init1Id = r1.effects.find((e) => e.type === "initState")!.operationId;
      drive(bridge, s, r1, "source", initLog);
      await new Promise((r) => setTimeout(r, 0));
      expect(initLog.at(-1)?.receipt).toMatchObject({ type: "uncertain", operationId: init1Id });

      // 2. Subscribe via PUBLIC `bridge.coordinator.subscribe`: on the exact v2 staging `view`, switch to v3!
      let init2Id = "";
      let init3Id = "";
      let switchedOnStagingView = false;
      const unsubCoord = bridge.coordinator.subscribe((change) => {
        if (
          !switchedOnStagingView &&
          change.type === "view" &&
          bridge.coordinator.view().shown.v2Only === "must-never-send"
        ) {
          switchedOnStagingView = true;
          serverSourceRev = 3;
          const r3 = s.setSource({ revision: 3, source: guestSourceV3, finished: true });
          init3Id = r3.effects.find((e) => e.type === "initState")!.operationId;
          drive(bridge, s, r3, "source", initLog);
        }
      });

      serverSourceRev = 2;
      const r2 = s.setSource({ revision: 2, source: guestSourceV2, finished: true });
      init2Id = r2.effects.find((e) => e.type === "initState")!.operationId;
      drive(bridge, s, r2, "source", initLog);
      expect(switchedOnStagingView).toBe(true);

      // Obsolete never-external `init2Id` terminated IMMEDIATELY and honestly with `denied: STALE_EVENT` + `local: true`!
      expect(initLog.filter((e) => e.id === init2Id).map((e) => e.receipt)).toEqual([
        {
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "denied",
          operationId: init2Id,
          code: "STALE_EVENT",
          local: true,
        },
      ]);

      await new Promise((r) => setTimeout(r, 0));
      // Retired v2 defaults were NEVER sent!
      expect(sentWireProposals.some((p) => p.operationId === init2Id || p.sourceRevision === 2)).toBe(false);

      // 3. Network recovers -> `retryUncertainWriteWithStatus` reconciles `init1Id` (`STALE_EVENT`) and promotes `init3Id`!
      const rec = bridge.retryUncertainWriteWithStatus(undefined, undefined, { resetBudget: true });
      expect(rec).toEqual({ ok: true, id: init1Id, attempts: 2 });
      await new Promise((r) => setTimeout(r, 10));

      expect(sentWireProposals.map((p) => `${p.operationId}@src${p.sourceRevision}`)).toEqual([
        `${init1Id}@src1`,
        `${init1Id}@src1`,
        `${init1Id}@src1`,
        `${init3Id}@src3`,
      ]);
      expect(sentWireProposals.some((p) => JSON.stringify(p).includes("must-never-send"))).toBe(false);
      // Both `init1Id` and `init3Id` settled with `snapshot` of full v3 defaults!
      expect(initLog.filter((e) => e.id === init1Id).at(-1)?.receipt).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        operationId: init1Id,
        revision: 1,
        state: { sharedNote: "v3-default", v3Only: "v3-established", ticked: false },
      });
      expect(initLog.filter((e) => e.id === init3Id).at(-1)?.receipt).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        operationId: init3Id,
        revision: 1,
        state: { sharedNote: "v3-default", v3Only: "v3-established", ticked: false },
      });
      expect(JSON.stringify(s.current()?.tree)).toContain("v3:v3-default:v3-established:false");

      // Subsequent v3 click commits at revision 2
      const btn = findButtonNode(s.current()!.tree as unknown as readonly unknown[])!;
      const click = s.dispatch({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        epoch: s.current()!.envelope.runtimeEpoch,
        frameRevision: s.current()!.envelope.frameRevision,
        nodeId: btn.i,
        name: "click",
        handler: btn.e.click.h,
        args: [],
      });
      drive(bridge, s, click, "dispatch", initLog);
      await new Promise((r) => setTimeout(r, 10));
      expect(authEngine.getRequestStatus("viewer:alice", IDENTITY, "probe")).toMatchObject({
        kind: "status",
        currentRevision: 2,
        currentState: { sharedNote: "v3-default", v3Only: "v3-established", ticked: true },
      });

      unsubCoord();
      unsubPush();
      s.dispose();
      bridge.dispose();
    }

    // ---- Subcase B: Public `bridge.coordinator.subscribe` calls `bridge.unbindSource()` synchronously inside v2's staging `view`,
    //      then later re-binds `sourceRevision: 3` and recovers full v3 defaults! ----
    {
      let serverSourceRev = 1;
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, {
        sourceAuthority: { current: () => serverSourceRev },
      });
      const sentWireProposals: ProposeStateInput[] = [];
      let failInitCount = 1;

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-r8-1-unbind-on-stage",
        transport: {
          async sendStateProposal(input) {
            sentWireProposals.push(input);
            if (input.operations[0]?.op === "init" && failInitCount > 0) {
              failInitCount -= 1;
              throw new Error("wire down");
            }
            return authEngine.proposeState("viewer:alice", input);
          },
        },
      });
      const initLog: Array<{ id: string; receipt: BridgeStateReceipt }> = [];
      const s = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });

      const r1 = s.setSource({ revision: 1, source: guestSourceV1, finished: true });
      const init1Id = r1.effects.find((e) => e.type === "initState")!.operationId;
      drive(bridge, s, r1, "source", initLog);
      await new Promise((r) => setTimeout(r, 0));
      expect(sentWireProposals).toHaveLength(1);

      let unboundOnStageView = false;
      const unsubCoord = bridge.coordinator.subscribe((change) => {
        if (
          !unboundOnStageView &&
          change.type === "view" &&
          bridge.coordinator.view().shown.v2Only === "must-never-send"
        ) {
          unboundOnStageView = true;
          bridge.unbindSource("unbound inside staging view");
        }
      });

      serverSourceRev = 2;
      const r2 = s.setSource({ revision: 2, source: guestSourceV2, finished: true });
      const init2Id = r2.effects.find((e) => e.type === "initState")!.operationId;
      drive(bridge, s, r2, "source", initLog);
      expect(unboundOnStageView).toBe(true);

      // Obsolete never-external `init2Id` terminated immediately with `denied: SOURCE_UNBOUND` + `local: true`, and 0 retries fired while unbound!
      expect(initLog.filter((e) => e.id === init2Id).map((e) => e.receipt)).toEqual([
        {
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "denied",
          operationId: init2Id,
          code: "SOURCE_UNBOUND",
          local: true,
        },
      ]);
      expect(sentWireProposals).toHaveLength(1);

      // Re-bind with a fresh Surface incarnation at `sourceRevision: 3` -> recovers cleanly with full v3 defaults!
      serverSourceRev = 3;
      const s3 = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 2_000 },
      });
      const r3 = s3.setSource({ revision: 3, source: guestSourceV3, finished: true });
      const init3Id = r3.effects.find((e) => e.type === "initState")!.operationId;
      drive(bridge, s3, r3, "source", initLog);
      await new Promise((r) => setTimeout(r, 10));

      expect(sentWireProposals.map((p) => `${p.operationId}@src${p.sourceRevision}`)).toEqual([
        `${init1Id}@src1`,
        `${init1Id}@src1`,
        `${init3Id}@src3`,
      ]);
      expect(sentWireProposals.some((p) => p.operationId === init2Id)).toBe(false);
      expect(initLog.filter((e) => e.id === init3Id).at(-1)?.receipt).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        operationId: init3Id,
        revision: 1,
        state: { sharedNote: "v3-default", v3Only: "v3-established", ticked: false },
      });

      unsubCoord();
      s.dispose();
      s3.dispose();
      bridge.dispose();
    }

    // ---- Subcase C: Public `bridge.coordinator.subscribe` calls `bridge.dispose()` synchronously inside v2's staging `view`! ----
    {
      const sentWireProposals: ProposeStateInput[] = [];
      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-r8-1-dispose-on-stage",
        transport: {
          async sendStateProposal(input) {
            sentWireProposals.push(input);
            throw new Error("wire down");
          },
        },
      });
      const initLog: Array<{ id: string; receipt: BridgeStateReceipt }> = [];
      const s = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });

      const r1 = s.setSource({ revision: 1, source: guestSourceV1, finished: true });
      drive(bridge, s, r1, "source", initLog);
      await new Promise((r) => setTimeout(r, 0));
      expect(sentWireProposals).toHaveLength(1);

      let disposedOnStageView = false;
      bridge.coordinator.subscribe((change) => {
        if (
          !disposedOnStageView &&
          change.type === "view" &&
          bridge.coordinator.view().shown.v2Only === "must-never-send"
        ) {
          disposedOnStageView = true;
          bridge.dispose();
        }
      });

      const r2 = s.setSource({ revision: 2, source: guestSourceV2, finished: true });
      drive(bridge, s, r2, "source", initLog);
      await new Promise((r) => setTimeout(r, 10));

      expect(disposedOnStageView).toBe(true);
      // Zero resurrected tracks or extra wire calls after `dispose()`!
      expect(sentWireProposals).toHaveLength(1);
      expect(bridge.retryUncertainWriteWithStatus()).toEqual({
        ok: false,
        code: "STALE_RECEIPT",
        message: "Host bridge is disposed",
      });
      s.dispose();
    }
  });

  it("R8-2: retains promoted v2 staged init across public view-observer suspension at old STALE_EVENT receipt, blocks pause leaks, withdraws queued ordinary edits, and establishes full v2 defaults upon resume / Check again", async () => {
    const engineRuntime = await prepare();
    const guestSourceV1 = `
      export default function AppV1() {
        const [sharedNote] = useSharedState("sharedNote", "v1-default");
        const [ticked, setTicked] = useSharedState("ticked", false);
        return (
          <Stack>
            <Text>{"v1:" + sharedNote + ":" + String(ticked)}</Text>
            <Button onClick={() => setTicked(true)}>Tick</Button>
          </Stack>
        );
      }
    `;
    const guestSourceV2 = `
      export default function AppV2() {
        const [sharedNote] = useSharedState("sharedNote", "v2-default");
        const [savedNote] = useSharedState("savedNote", "v2-extra-default");
        const [ticked, setTicked] = useSharedState("ticked", false);
        return (
          <Stack>
            <Text>{"v2:" + sharedNote + ":" + savedNote + ":" + String(ticked)}</Text>
            <Button onClick={() => setTicked(true)}>Tick</Button>
          </Stack>
        );
      }
    `;

    type ButtonTreeNode = { i: string; e: { click: { h: number; e: number } } };
    const findButtonNode = (nodes: readonly unknown[]): ButtonTreeNode | null => {
      for (const n of nodes) {
        if (typeof n === "object" && n !== null) {
          const rec = n as Record<string, unknown>;
          if (rec.g === "c" && rec.t === "Button") return rec as unknown as ButtonTreeNode;
          if (Array.isArray(rec.c)) {
            const found = findButtonNode(rec.c);
            if (found) return found;
          }
        }
      }
      return null;
    };

    const drive = (
      bridge: ReturnType<typeof createSurfaceHostBridge>,
      surface: ReturnType<typeof engineRuntime.createSurface>,
      result: ReturnType<typeof surface.setSource>,
      kind: "source" | "dispatch",
      receiptsLog: Array<{ id: string; kind: "init" | "write"; receipt: BridgeStateReceipt }>,
    ): void => {
      bridge.onResult(
        result as unknown as BridgeFrameResultLike,
        kind,
        result.frame
          ? { revisionSpace: "authority", sourceRevision: result.frame.envelope.sourceRevision, surface }
          : { surface },
      );
      for (const eff of result.effects) {
        if (eff.type === "initState" || eff.type === "proposeState") {
          bridge.adapters.proposeState(eff as BridgeStateEffect, (receipt) => {
            receiptsLog.push({
              id: eff.operationId,
              kind: eff.type === "initState" ? "init" : "write",
              receipt,
            });
            const applied = surface.applyState(receipt as Parameters<typeof surface.applyState>[0]);
            drive(bridge, surface, applied, "source", receiptsLog);
          });
        }
      }
    };

    let serverSourceRev = 1;
    const authEngine = new AuthoritativeStateEngine(AUTHORIZER, {
      sourceAuthority: { current: () => serverSourceRev },
    });
    const sentWireProposals: ProposeStateInput[] = [];
    const outcomes: BridgeInteractionOutcomeEvent[] = [];
    let failOldInitCount = 2; // Fail v1 initial attempt AND v1 auto-retry on v2 mount
    let failPromotedV2Once = true; // Also fail v2's first wire attempt on resume so we verify explicit "Check again" recovery too!

    const bridge = createSurfaceHostBridge({
      identity: IDENTITY,
      actorId: "viewer:alice",
      sessionInstanceId: "sess-r8-2-pause-on-promotion",
      onInteractionOutcome: (ev) => outcomes.push(ev),
      transport: {
        async sendStateProposal(input) {
          sentWireProposals.push(input);
          if (input.sourceRevision === 1 && failOldInitCount > 0) {
            failOldInitCount -= 1;
            throw new Error("v1 wire failure before server");
          }
          if (input.sourceRevision === 2 && input.operations[0]?.op === "init" && failPromotedV2Once) {
            failPromotedV2Once = false;
            throw new Error("v2 transient wire glitch after resume");
          }
          return authEngine.proposeState("viewer:alice", input);
        },
      },
    });
    const unsubPush = authEngine.subscribe((ev) => {
      bridge.applyPush({ identity: ev.identity, revision: ev.revision, state: ev.state, cause: ev.cause });
    });
    const receiptsLog: Array<{ id: string; kind: "init" | "write"; receipt: BridgeStateReceipt }> = [];
    const s = engineRuntime.createSurface({
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: IDENTITY.surfaceGeneration,
      catalog: RAFT_UI_CATALOG,
      adapters: { state: true, action: false, navigation: false },
      host: { now: () => 1_000 },
    });

    // 1. Mount v1 -> `init1Id` fails before reaching server (`uncertain`, server revision 0)
    const r1 = s.setSource({ revision: 1, source: guestSourceV1, finished: true });
    const init1Id = r1.effects.find((e) => e.type === "initState")!.operationId;
    drive(bridge, s, r1, "source", receiptsLog);
    await new Promise((r) => setTimeout(r, 0));

    // 2. Switch to v2 -> `init2Id` stages behind `init1Id` (whose auto-retry also fails before server)
    serverSourceRev = 2;
    const r2 = s.setSource({ revision: 2, source: guestSourceV2, finished: true });
    const init2Id = r2.effects.find((e) => e.type === "initState")!.operationId;
    drive(bridge, s, r2, "source", receiptsLog);
    await new Promise((r) => setTimeout(r, 0));
    expect(sentWireProposals.map((p) => p.operationId)).toEqual([init1Id, init1Id]);

    // 3. Queue an ordinary user edit (`editV2Id`) behind unconfirmed initialization on v2
    const btnBefore = findButtonNode(s.current()!.tree as unknown as readonly unknown[])!;
    const clickBefore = s.dispatch({
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: IDENTITY.surfaceGeneration,
      epoch: s.current()!.envelope.runtimeEpoch,
      frameRevision: s.current()!.envelope.frameRevision,
      nodeId: btnBefore.i,
      name: "click",
      handler: btnBefore.e.click.h,
      args: [],
    });
    const editV2Id = clickBefore.effects.find((e) => e.type === "proposeState")!.operationId;
    drive(bridge, s, clickBefore, "dispatch", receiptsLog);
    expect(s.pendingOperations().map((p) => p.operationId)).toEqual([editV2Id]);

    // 4. Register PUBLIC `bridge.coordinator.subscribe` observer that suspends at the EXACT promotion `view`
    //    when `init1Id`'s `STALE_EVENT` promotes `init2Id` to `currentOutboundProposal()`!
    let suspendedAtPromotion = false;
    const unsubCoord = bridge.coordinator.subscribe((change) => {
      if (
        !suspendedAtPromotion &&
        change.type === "view" &&
        bridge.session.currentOutboundProposal()?.operationId === init2Id
      ) {
        suspendedAtPromotion = true;
        bridge.suspendExternalCapabilities({
          cause: "authorization",
          reason: "Revoked permission right as v2 init promoted",
        });
      }
    });

    // 5. Reconcile `init1Id` -> server returns `STALE_EVENT` -> triggers promotion `view` -> suspends BEFORE `init2Id` hits wire!
    const retryOld = bridge.retryUncertainWriteWithStatus(undefined, undefined, { resetBudget: true });
    expect(retryOld).toEqual({ ok: true, id: init1Id, attempts: 2 });
    await new Promise((r) => setTimeout(r, 10));

    expect(suspendedAtPromotion).toBe(true);
    // ZERO v2 or ordinary-edit requests crossed the pause!
    expect(sentWireProposals.map((p) => p.operationId)).toEqual([init1Id, init1Id, init1Id]);
    expect(authEngine.getRequestStatus("viewer:alice", IDENTITY, "probe")).toMatchObject({
      kind: "status",
      currentRevision: 0,
      currentState: {},
    });

    // Queued ordinary edit (`editV2Id`) settled synchronously via local `withdrawn` (`reason: "denied"`)!
    expect(receiptsLog.filter((e) => e.id === editV2Id).map((e) => e.receipt)).toEqual([
      {
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "withdrawn",
        operationId: editV2Id,
        reason: "denied",
        draftOperations: [{ op: "set", key: "ticked", value: true }],
        revision: 0,
        state: {},
      },
    ]);
    expect(outcomes.find((o) => o.kind === "write" && o.operationId === editV2Id)).toMatchObject({
      result: "withdrawn",
      reason: "denied",
    });
    expect(s.pendingOperations()).toEqual([]);
    expect(JSON.stringify(s.current()?.tree)).toContain("v2:v2-default:v2-extra-default:false");

    // Both `init1Id` and `init2Id` waiters received decision-frozen `FORBIDDEN` (`authorization`) uncertainty (no premature `denied`)!
    expect(receiptsLog.some((e) => e.kind === "init" && e.receipt.type === "denied")).toBe(false);
    expect(receiptsLog.filter((e) => e.id === init1Id).at(-1)?.receipt).toMatchObject({
      type: "uncertain",
      operationId: init1Id,
      code: "FORBIDDEN",
      suspensionCause: "authorization",
    });
    expect(receiptsLog.filter((e) => e.id === init2Id).at(-1)?.receipt).toMatchObject({
      type: "uncertain",
      operationId: init2Id,
      code: "FORBIDDEN",
      suspensionCause: "authorization",
    });

    // "Check again" while STILL paused declines with `FORBIDDEN` + `suspensionCause: "authorization"`, sending 0 requests!
    expect(bridge.retryUncertainWriteWithStatus(undefined, undefined, { resetBudget: true })).toEqual({
      ok: false,
      code: "FORBIDDEN",
      message: expect.stringContaining(init2Id),
      suspensionCause: "authorization",
    });
    expect(sentWireProposals).toHaveLength(3);

    // Even a second suspension changing cause while paused (`"host-policy"`) preserves the staged v2 init!
    bridge.suspendExternalCapabilities({ cause: "host-policy", reason: "Origin rule while paused" });
    expect(bridge.retryUncertainWriteWithStatus(undefined, undefined, { resetBudget: true })).toEqual({
      ok: false,
      code: "FORBIDDEN",
      message: expect.stringContaining(init2Id),
      suspensionCause: "host-policy",
    });
    expect(sentWireProposals).toHaveLength(3);

    // 6. Resume external capabilities -> promotes `init2Id`! First wire attempt glitches -> `uncertain` ->
    //    explicit "Check again" (`retryUncertainWriteWithStatus`) resends the SAME `init2Id` and commits full v2 defaults!
    bridge.resumeExternalCapabilities();
    await new Promise((r) => setTimeout(r, 10));
    expect(sentWireProposals.map((p) => p.operationId)).toEqual([init1Id, init1Id, init1Id, init2Id]);
    expect(receiptsLog.filter((e) => e.id === init2Id).at(-1)?.receipt).toMatchObject({
      type: "uncertain",
      operationId: init2Id,
      reason: "v2 transient wire glitch after resume",
    });

    const checkAgainV2 = bridge.retryUncertainWriteWithStatus(undefined, undefined, { resetBudget: true });
    expect(checkAgainV2).toEqual({ ok: true, id: init2Id, attempts: 2 });
    await new Promise((r) => setTimeout(r, 10));

    expect(sentWireProposals.map((p) => `${p.operationId}@src${p.sourceRevision}:exp${p.expectedRevision}`)).toEqual([
      `${init1Id}@src1:exp0`,
      `${init1Id}@src1:exp0`,
      `${init1Id}@src1:exp0`,
      `${init2Id}@src2:exp0`,
      `${init2Id}@src2:exp0`,
    ]);
    // Every waiter (`init1Id` AND `init2Id`) settled terminally with `snapshot` carrying complete v2 defaults!
    const expectedV2Defaults = {
      sharedNote: "v2-default",
      savedNote: "v2-extra-default",
      ticked: false,
    };
    expect(receiptsLog.filter((e) => e.id === init1Id).at(-1)?.receipt).toEqual({
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      type: "snapshot",
      operationId: init1Id,
      revision: 1,
      state: expectedV2Defaults,
    });
    expect(receiptsLog.filter((e) => e.id === init2Id).at(-1)?.receipt).toEqual({
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: 1,
      type: "snapshot",
      operationId: init2Id,
      revision: 1,
      state: expectedV2Defaults,
    });
    expect(authEngine.getRequestStatus("viewer:alice", IDENTITY, "probe")).toMatchObject({
      kind: "status",
      currentRevision: 1,
      currentState: expectedV2Defaults,
    });
    expect(s.current()?.envelope.stateRevision).toBe(1);
    expect(JSON.stringify(s.current()?.tree)).toContain("v2:v2-default:v2-extra-default:false");

    // 7. Subsequent user click on v2 saves cleanly on top of complete v2 defaults at `revision: 2`!
    const btnAfter = findButtonNode(s.current()!.tree as unknown as readonly unknown[])!;
    const clickAfter = s.dispatch({
      surfaceId: IDENTITY.surfaceId,
      surfaceGeneration: IDENTITY.surfaceGeneration,
      epoch: s.current()!.envelope.runtimeEpoch,
      frameRevision: s.current()!.envelope.frameRevision,
      nodeId: btnAfter.i,
      name: "click",
      handler: btnAfter.e.click.h,
      args: [],
    });
    drive(bridge, s, clickAfter, "dispatch", receiptsLog);
    await new Promise((r) => setTimeout(r, 10));

    expect(authEngine.getRequestStatus("viewer:alice", IDENTITY, "probe")).toMatchObject({
      kind: "status",
      currentRevision: 2,
      currentState: {
        sharedNote: "v2-default",
        savedNote: "v2-extra-default",
        ticked: true,
      },
    });
    expect(JSON.stringify(s.current()?.tree)).toContain("v2:v2-default:v2-extra-default:true");

    unsubCoord();
    unsubPush();
    s.dispose();
    bridge.dispose();
  });

  it("R8-3: preserves genuinely external write & init ownership when an invalid-body outcome triggers onDiagnostic/onLog suspension, blocking pause leaks and reconciling the same frozen request after resume", async () => {
    const engineRuntime = await prepare();

    // ---- Subcase A: Ordinary `proposeState` write commits on server, transport returns matching ID/identity with invalid accepted body,
    //      and public `onDiagnostic` callback suspends the bridge! ----
    {
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: SOURCE_V1 });
      const sentWireProposals: ProposeStateInput[] = [];
      const outcomes: BridgeInteractionOutcomeEvent[] = [];
      let corruptWriteBodyOnce = true;
      let suspendedInOnDiagnostic = false;
      let bridgeRef!: ReturnType<typeof createSurfaceHostBridge>;

      bridgeRef = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-r8-3-ordinary-write",
        onInteractionOutcome: (ev) => outcomes.push(ev),
        onDiagnostic: (diag) => {
          if (!suspendedInOnDiagnostic && diag.code === "STALE_RECEIPT") {
            suspendedInOnDiagnostic = true;
            bridgeRef.suspendExternalCapabilities({
              cause: "authorization",
              reason: "Suspended inside onDiagnostic on invalid state outcome body",
            });
          }
        },
        transport: {
          async sendStateProposal(input) {
            sentWireProposals.push(input);
            const committed = authEngine.proposeState("viewer:alice", input);
            if (corruptWriteBodyOnce) {
              corruptWriteBodyOnce = false;
              // Correct operationId + identity, invalid accepted revision/state body!
              return {
                kind: "accepted",
                identity: IDENTITY,
                operationId: input.operationId,
                revision: -1,
                state: null as unknown as Record<string, never>,
              };
            }
            return committed;
          },
        },
      });
      bridgeRef.bindSource({ sourceRevision: 1, runtimeEpoch: 1, frameRevision: 1, finished: true });

      const writeEff: BridgeStateEffect = {
        type: "proposeState",
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        sourceRevision: 1,
        operationId: "r8-3-write-op-1",
        baseRevision: 0,
        operations: [{ op: "set", key: "note", value: "committed-on-first-try" }],
      };
      const writeReceipts: BridgeStateReceipt[] = [];
      bridgeRef.onResult(makeFrameResult("ready", 2, [writeEff], { sourceRevision: 1 }), "dispatch");
      bridgeRef.adapters.proposeState(writeEff, (r) => writeReceipts.push(r));
      await new Promise((r) => setTimeout(r, 0));

      expect(suspendedInOnDiagnostic).toBe(true);
      expect(sentWireProposals).toHaveLength(1);
      // Server actually committed at revision 1, while bridge preserved the external request as `uncertain`!
      expect(authEngine.getRequestStatus("viewer:alice", IDENTITY, "r8-3-write-op-1")).toMatchObject({
        kind: "status",
        status: "accepted",
        currentRevision: 1,
        currentState: { note: "committed-on-first-try" },
      });
      expect(bridgeRef.session.inFlightStatus).toBe("uncertain");
      expect(bridgeRef.session.isCurrentOutboundHandedToTransport).toBe(true);
      expect(bridgeRef.session.currentOutboundProposal()?.operationId).toBe("r8-3-write-op-1");
      expect(writeReceipts).toEqual([
        {
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "uncertain",
          operationId: "r8-3-write-op-1",
          reason: 'Rejected invalid state outcome shape for "r8-3-write-op-1"',
        },
      ]);
      expect(outcomes.some((o) => o.result === "denied" || o.result === "withdrawn")).toBe(false);

      // Nothing crosses the pause; retry while paused declines with FORBIDDEN + frozen `authorization` cause!
      expect(bridgeRef.retryUncertainWriteWithStatus("r8-3-write-op-1")).toEqual({
        ok: false,
        code: "FORBIDDEN",
        message: expect.stringContaining("r8-3-write-op-1"),
        suspensionCause: "authorization",
      });
      expect(sentWireProposals).toHaveLength(1);

      // Resume preserves the uncertain external request for explicit reconciliation with its EXACT frozen envelope!
      bridgeRef.resumeExternalCapabilities();
      expect(bridgeRef.session.inFlightStatus).toBe("uncertain");
      expect(sentWireProposals).toHaveLength(1);

      const retried = bridgeRef.retryUncertainWriteWithStatus("r8-3-write-op-1", (r) => writeReceipts.push(r));
      expect(retried).toEqual({ ok: true, id: "r8-3-write-op-1", attempts: 2 });
      await new Promise((r) => setTimeout(r, 0));

      expect(sentWireProposals).toHaveLength(2);
      expect(sentWireProposals[1]).toBe(sentWireProposals[0]);
      expect(writeReceipts.at(-1)).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "accepted",
        operationId: "r8-3-write-op-1",
        revision: 1,
        state: { note: "committed-on-first-try" },
      });
      bridgeRef.dispose();
    }

    // ---- Subcase B: Real QuickJS `Surface` `initState` commits on server, transport returns matching ID/identity with
    //      invalid denied code/message body, and public `onLog` callback suspends the bridge! ----
    {
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: SOURCE_V1 });
      const sentWireProposals: ProposeStateInput[] = [];
      let corruptInitBodyOnce = true;
      let suspendedInOnLog = false;
      let bridgeRef!: ReturnType<typeof createSurfaceHostBridge>;

      bridgeRef = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-r8-3-init-state",
        onLog: (entry) => {
          if (!suspendedInOnLog && entry.code === "STALE_RECEIPT") {
            suspendedInOnLog = true;
            bridgeRef.suspendExternalCapabilities({
              cause: "host-policy",
              reason: "Suspended inside onLog on invalid init outcome body",
            });
          }
        },
        transport: {
          async sendStateProposal(input) {
            sentWireProposals.push(input);
            const committed = authEngine.proposeState("viewer:alice", input);
            if (corruptInitBodyOnce) {
              corruptInitBodyOnce = false;
              // Correct operationId + identity, invalid denied code!
              return {
                kind: "denied",
                identity: IDENTITY,
                operationId: input.operationId,
                code: "NOT_A_VALID_DENIAL_CODE" as never,
                message: "corrupted proxy denial",
              };
            }
            return committed;
          },
        },
      });

      const guestSrc = `
        export default function App() {
          const [sharedNote] = useSharedState("sharedNote", "init-preserved");
          const [ticked, setTicked] = useSharedState("ticked", false);
          return (
            <Stack>
              <Text>{sharedNote + ":" + String(ticked)}</Text>
              <Button onClick={() => setTicked(true)}>Tick</Button>
            </Stack>
          );
        }
      `;
      const s = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const initReceipts: BridgeStateReceipt[] = [];
      const r1 = s.setSource({ revision: 1, source: guestSrc, finished: true });
      const initId = r1.effects.find((e) => e.type === "initState")!.operationId;
      bridgeRef.onResult(r1 as unknown as BridgeFrameResultLike, "source", {
        revisionSpace: "authority",
        sourceRevision: 1,
        surface: s,
      });
      for (const eff of r1.effects) {
        if (eff.type === "initState") {
          bridgeRef.adapters.proposeState(eff as BridgeStateEffect, (receipt) => {
            initReceipts.push(receipt);
            s.applyState(receipt as Parameters<typeof s.applyState>[0]);
          });
        }
      }
      await new Promise((r) => setTimeout(r, 0));

      expect(suspendedInOnLog).toBe(true);
      expect(sentWireProposals).toHaveLength(1);
      expect(bridgeRef.session.inFlightStatus).toBe("uncertain");
      expect(bridgeRef.session.isCurrentOutboundHandedToTransport).toBe(true);
      expect(bridgeRef.session.currentOutboundProposal()?.operationId).toBe(initId);
      expect(initReceipts).toEqual([
        {
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "uncertain",
          operationId: initId,
          reason: `Rejected invalid state outcome shape for "${initId}"`,
        },
      ]);

      // Nothing crosses the pause; retry while paused declines with FORBIDDEN + frozen `host-policy` cause!
      expect(bridgeRef.retryUncertainWriteWithStatus(undefined, undefined, { resetBudget: true })).toEqual({
        ok: false,
        code: "FORBIDDEN",
        message: expect.stringContaining(initId),
        suspensionCause: "host-policy",
      });
      expect(sentWireProposals).toHaveLength(1);

      // Resume + retry reconciles the SAME `initId` frozen request and settles with `snapshot` at `revision: 1`!
      bridgeRef.resumeExternalCapabilities();
      expect(sentWireProposals).toHaveLength(1);
      const retryInit = bridgeRef.retryUncertainWriteWithStatus(undefined, undefined, { resetBudget: true });
      expect(retryInit).toEqual({ ok: true, id: initId, attempts: 2 });
      await new Promise((r) => setTimeout(r, 10));

      expect(sentWireProposals).toHaveLength(2);
      expect(sentWireProposals[1]).toBe(sentWireProposals[0]);
      expect(initReceipts.at(-1)).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        operationId: initId,
        revision: 1,
        state: { sharedNote: "init-preserved", ticked: false },
      });
      expect(s.current()?.envelope.stateRevision).toBe(1);

      s.dispose();
      bridgeRef.dispose();
    }
  });

  it("msg=b0855d52: settles pure create-if-absent init with snapshot on CAS-fenced applyPush (retiring track, timer, and retry listeners while isolating late responses and never settling ordinary writes or actions), and preserves uncertain auto-recheck when revisionFence is false unless self-push provenance matches", async () => {
    const engineRuntime = await prepare();

    const guestSource = `export default function Counter() {
      const [count, setCount] = useSharedState("count", 0);
      const [label] = useSharedState("label", "ready");
      return (
        <Stack>
          <Text>{label + ":" + String(count)}</Text>
          <Button onClick={() => setCount(count + 1)}>Inc</Button>
          <Button onClick={() => raft.reply("ping:" + String(count))}>Send</Button>
        </Stack>
      );
    }`;

    type TreeElement = { i: string; t: string; c: readonly unknown[]; e: Record<string, { h: number }> };
    const findButtons = (nodes: readonly unknown[]): TreeElement[] => {
      const out: TreeElement[] = [];
      for (const n of nodes) {
        if (!n || typeof n !== "object") continue;
        const el = n as TreeElement;
        if (el.t === "Button" && el.e?.click) out.push(el);
        if (Array.isArray(el.c)) out.push(...findButtons(el.c));
      }
      return out;
    };

    const drive = (
      b: ReturnType<typeof createSurfaceHostBridge>,
      s: ReturnType<typeof engineRuntime.createSurface>,
      res: ReturnType<typeof s.setSource>,
      kind: "source" | "dispatch" | "state",
      initMap: Map<string, BridgeStateReceipt[]>,
      writeMap: Map<string, BridgeStateReceipt[]>,
      actionMap: Map<string, BridgeResultReceipt[]>,
    ) => {
      if (kind === "dispatch") b.notifyTrustedGesture();
      b.onResult(
        res as unknown as BridgeFrameResultLike,
        kind,
        res.frame
          ? { revisionSpace: "authority", sourceRevision: res.frame.envelope.sourceRevision, surface: s }
          : { surface: s },
      );
      for (const eff of res.effects) {
        if (eff.type === "initState" || eff.type === "proposeState") {
          b.adapters.proposeState(eff as BridgeStateEffect, (receipt) => {
            const target = eff.type === "initState" ? initMap : writeMap;
            const list = target.get(eff.operationId) ?? [];
            list.push(receipt);
            target.set(eff.operationId, list);
            const applied = s.applyState(receipt as Parameters<typeof s.applyState>[0]);
            drive(b, s, applied, "state", initMap, writeMap, actionMap);
          });
        } else if (eff.type === "emitAction") {
          b.adapters.emitAction!(eff as BridgeActionEffect, (receipt) => {
            const list = actionMap.get(eff.requestId) ?? [];
            list.push(receipt);
            actionMap.set(eff.requestId, list);
            const applied = s.applyResult(receipt as Parameters<typeof s.applyResult>[0]);
            drive(b, s, applied, "state", initMap, writeMap, actionMap);
          });
        }
      }
    };

    // ---- Subcase A: `revisionFence: true` retires pure `init` on validated `revision > 0` push,
    //      isolates late `init` replies, rejects invalid/older/rev-0/foreign pushes, and NEVER settles ordinary writes or actions! ----
    {
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: { current: () => 1 } });
      const viewer1Wire: ProposeStateInput[] = [];
      let resolveDelayedInit1!: (outcome: ProposeStateOutcome) => void;
      let failOrdinaryWriteOnce = false;
      let holdActionPromise = false;
      let releaseHeldAction!: () => void;

      const bridge1 = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-b0855d52-fence-v1",
        revisionFence: true,
        uncertainAfterMs: 10,
        transport: {
          sendStateProposal(input) {
            viewer1Wire.push(input);
            if (input.operations[0]?.op === "init") {
              return new Promise<ProposeStateOutcome>((resolve) => {
                resolveDelayedInit1 = resolve;
              });
            }
            if (failOrdinaryWriteOnce) {
              failOrdinaryWriteOnce = false;
              return Promise.reject(new Error("ordinary write lost"));
            }
            return Promise.resolve(authEngine.proposeState("viewer:alice", input));
          },
          sendAction(input) {
            if (holdActionPromise) {
              const realOutcome = authEngine.emitAction("viewer:alice", input);
              return new Promise<EmitActionOutcome>((resolve) => {
                releaseHeldAction = () => resolve(realOutcome);
              });
            }
            return Promise.resolve(authEngine.emitAction("viewer:alice", input));
          },
        },
      });
      const init1Map = new Map<string, BridgeStateReceipt[]>();
      const write1Map = new Map<string, BridgeStateReceipt[]>();
      const action1Map = new Map<string, BridgeResultReceipt[]>();
      const s1 = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: true, navigation: false },
        host: { now: () => 1_000 },
      });
      const unsub1 = bridge1.adapters.subscribeState(IDENTITY.surfaceId, (snap) => {
        const applied = s1.applyState(snap as Parameters<typeof s1.applyState>[0]);
        drive(bridge1, s1, applied, "state", init1Map, write1Map, action1Map);
      });

      const r1 = s1.setSource({ revision: 1, source: guestSource, finished: true });
      const init1Id = r1.effects.find((e) => e.type === "initState")!.operationId;
      drive(bridge1, s1, r1, "source", init1Map, write1Map, action1Map);
      expect(viewer1Wire).toHaveLength(1);

      // Let `init1Id` enter `uncertain` and attach a live `retryResultListener` whose retry attempt also hangs!
      await new Promise((r) => setTimeout(r, 25));
      expect(init1Map.get(init1Id)).toEqual([
        expect.objectContaining({ type: "uncertain", operationId: init1Id }),
      ]);
      const fencedRetryListeners: BridgeStateReceipt[] = [];
      const hangingRetry = bridge1.retryUncertainWriteWithStatus(undefined, (rec) => fencedRetryListeners.push(rec));
      expect(hangingRetry).toEqual({ ok: true, id: init1Id, attempts: 2 });
      expect(viewer1Wire).toHaveLength(2);

      // Negative guards: rev 0, foreign identity, wrong generation, wrong schema, and invalid JSON state MUST NOT settle `init1Id`!
      expect(bridge1.applyPush({ identity: IDENTITY, revision: 0, state: {} })).toBeNull();
      expect(
        bridge1.applyPush({
          identity: { ...IDENTITY, surfaceId: "other-surface" },
          revision: 1,
          state: { count: 99, label: "foreign" },
        }),
      ).toBeNull();
      expect(
        bridge1.applyPush({
          identity: { ...IDENTITY, surfaceGeneration: 2 },
          revision: 1,
          state: { count: 99, label: "wrong-gen" },
        }),
      ).toBeNull();
      expect(
        bridge1.applyPush({
          identity: { ...IDENTITY, stateSchemaVersion: 2 },
          revision: 1,
          state: { count: 99, label: "wrong-schema" },
        }),
      ).toBeNull();
      expect(
        bridge1.applyPush({
          identity: IDENTITY,
          revision: 1,
          state: null as unknown as Record<string, never>,
        }),
      ).toBeNull();
      expect(
        bridge1.applyPush({
          identity: IDENTITY,
          revision: 1,
          state: { count: Number.NaN } as unknown as Record<string, never>,
        }),
      ).toBeNull();
      expect(
        bridge1.applyPush({
          identity: IDENTITY,
          revision: 1,
          state: { count: undefined } as unknown as Record<string, never>,
        }),
      ).toBeNull();
      expect(init1Map.get(init1Id)).toHaveLength(1);
      expect(bridge1.session.currentStateRevision).toBe(0);

      // Viewer 2 (`viewer:bob`) initializes the surface on `authEngine` (`revision: 1`)!
      const bobInitOutcome = authEngine.proposeState("viewer:bob", {
        identity: IDENTITY,
        sourceRevision: 1,
        expectedRevision: 0,
        operationId: "bob-init-1",
        operations: [{ op: "init", initialState: { count: 0, label: "ready" } }],
      });
      expect(bobInitOutcome).toMatchObject({ kind: "accepted", revision: 1 });

      // Push arrives at Viewer 1!
      const pushedSnap = bridge1.applyPush({
        identity: IDENTITY,
        revision: 1,
        state: { count: 0, label: "ready" },
        origin: { actorId: "viewer:bob", operationId: "bob-init-1" },
      });
      expect(pushedSnap).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        revision: 1,
        state: { count: 0, label: "ready" },
      });

      // `init1Id` settled with `snapshot` (NEVER `accepted`!), and its bridge track + live retry listener + retry state are retired!
      expect(init1Map.get(init1Id)?.at(-1)).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        operationId: init1Id,
        revision: 1,
        state: { count: 0, label: "ready" },
      });
      expect(fencedRetryListeners).toEqual([
        {
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "snapshot",
          operationId: init1Id,
          revision: 1,
          state: { count: 0, label: "ready" },
        },
      ]);
      expect(init1Map.get(init1Id)?.some((r) => r.type === "accepted")).toBe(false);
      // Waiting past `uncertainAfterMs` confirms the hanging retry's timer was retired cleanly without firing a late `uncertain` receipt!
      await new Promise((r) => setTimeout(r, 25));
      expect(init1Map.get(init1Id)).toHaveLength(2);
      expect(fencedRetryListeners).toHaveLength(1);
      expect(bridge1.retryUncertainWriteWithStatus()).toMatchObject({
        ok: false,
        code: "STALE_RECEIPT",
      });
      expect(viewer1Wire).toHaveLength(2);

      // Viewer 1's subsequent edit sends ONCE (`expectedRevision: 1`) and saves at `revision: 2`!
      const [incBtn1] = findButtons(s1.current()!.tree as unknown as readonly unknown[]);
      const click1 = s1.dispatch({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        epoch: s1.current()!.envelope.runtimeEpoch,
        frameRevision: s1.current()!.envelope.frameRevision,
        nodeId: incBtn1!.i,
        name: "click",
        handler: incBtn1!.e.click!.h,
        args: [],
      });
      const edit1Id = click1.effects.find((e) => e.type === "proposeState")!.operationId;
      drive(bridge1, s1, click1, "dispatch", init1Map, write1Map, action1Map);
      await new Promise((r) => setTimeout(r, 10));

      expect(viewer1Wire).toHaveLength(3);
      expect(viewer1Wire[2]).toMatchObject({
        operationId: edit1Id,
        expectedRevision: 1,
        operations: [{ op: "set", key: "count", value: 1 }],
      });
      expect(write1Map.get(edit1Id)).toEqual([
        {
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "accepted",
          operationId: edit1Id,
          revision: 2,
          state: { count: 1, label: "ready" },
        },
      ]);

      // Older push (`revision: 1`) is ignored (`null`) and changes nothing
      expect(
        bridge1.applyPush({
          identity: IDENTITY,
          revision: 1,
          state: { count: 0, label: "ready" },
        }),
      ).toBeNull();

      // Late arrival of `init1Id`'s original HTTP response (`conflict` or even `accepted` at rev 1) neither rolls back state nor re-settles!
      const init1CountBeforeLate = init1Map.get(init1Id)!.length;
      resolveDelayedInit1({
        kind: "conflict",
        identity: IDENTITY,
        operationId: init1Id,
        revision: 1,
        state: { count: 0, label: "ready" },
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(init1Map.get(init1Id)).toHaveLength(init1CountBeforeLate);
      expect(bridge1.session.currentStateRevision).toBe(2);
      expect(bridge1.coordinator.view().confirmed).toEqual({ count: 1, label: "ready" });
      expect(JSON.stringify(s1.current()?.tree)).toContain("ready:1");

      // Guard: Ordinary write (`!isInit`) is NEVER settled by a foreign push even when `revisionFence: true`!
      failOrdinaryWriteOnce = true;
      const [incBtn2] = findButtons(s1.current()!.tree as unknown as readonly unknown[]);
      const click2 = s1.dispatch({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        epoch: s1.current()!.envelope.runtimeEpoch,
        frameRevision: s1.current()!.envelope.frameRevision,
        nodeId: incBtn2!.i,
        name: "click",
        handler: incBtn2!.e.click!.h,
        args: [],
      });
      const edit2Id = click2.effects.find((e) => e.type === "proposeState")!.operationId;
      drive(bridge1, s1, click2, "dispatch", init1Map, write1Map, action1Map);
      await new Promise((r) => setTimeout(r, 0));
      expect(write1Map.get(edit2Id)).toEqual([
        expect.objectContaining({ type: "uncertain", operationId: edit2Id }),
      ]);

      // Bob commits `revision: 3` on `authEngine` and pushes `revision: 3` to Viewer 1
      const bobWrite3 = authEngine.proposeState("viewer:bob", {
        identity: IDENTITY,
        sourceRevision: 1,
        expectedRevision: 2,
        operationId: "bob-write-3",
        operations: [{ op: "set", key: "count", value: 50 }],
      });
      expect(bobWrite3).toMatchObject({ kind: "accepted", revision: 3 });
      bridge1.applyPush({
        identity: IDENTITY,
        revision: 3,
        state: { count: 50, label: "ready" },
        origin: { actorId: "viewer:bob", operationId: "bob-write-3" },
      });

      // `edit2Id` was NOT settled by the push (`write1Map.get(edit2Id)` still has only `uncertain`), and `s1.retryState()` reconciles it honestly as `conflict`!
      expect(write1Map.get(edit2Id)).toHaveLength(1);
      const retryFrame = s1.retryState();
      drive(bridge1, s1, retryFrame, "state", init1Map, write1Map, action1Map);
      await new Promise((r) => setTimeout(r, 10));
      expect(write1Map.get(edit2Id)?.at(-1)).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "conflict",
        operationId: edit2Id,
        revision: 3,
        state: { count: 50, label: "ready" },
      });

      // Guard: Uncertain `emitAction` is NEVER settled by a foreign push even when `revisionFence: true`!
      holdActionPromise = true;
      const [, sendBtn] = findButtons(s1.current()!.tree as unknown as readonly unknown[]);
      const actClick = s1.dispatch({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        epoch: s1.current()!.envelope.runtimeEpoch,
        frameRevision: s1.current()!.envelope.frameRevision,
        nodeId: sendBtn!.i,
        name: "click",
        handler: sendBtn!.e.click!.h,
        args: [],
      });
      const actReqId = actClick.effects.find((e) => e.type === "emitAction")!.requestId;
      drive(bridge1, s1, actClick, "dispatch", init1Map, write1Map, action1Map);
      await new Promise((r) => setTimeout(r, 25));
      expect(action1Map.get(actReqId)).toEqual([
        expect.objectContaining({ requestId: actReqId, uncertain: true }),
      ]);
      const bobWrite4 = authEngine.proposeState("viewer:bob", {
        identity: IDENTITY,
        sourceRevision: 1,
        expectedRevision: 3,
        operationId: "bob-write-4",
        operations: [{ op: "set", key: "count", value: 60 }],
      });
      expect(bobWrite4).toMatchObject({ kind: "accepted", revision: 4 });
      bridge1.applyPush({
        identity: IDENTITY,
        revision: 4,
        state: { count: 60, label: "ready" },
        origin: { actorId: "viewer:bob", operationId: "bob-write-4" },
      });
      expect(action1Map.get(actReqId)).toHaveLength(1);
      releaseHeldAction();
      await new Promise((r) => setTimeout(r, 10));
      expect(action1Map.get(actReqId)?.at(-1)).toMatchObject({
        requestId: actReqId,
        status: "queued for the agent",
      });

      unsub1();
      s1.dispose();
      bridge1.dispose();
    }

    // ---- Subcase B: Default `revisionFence: false` preserves `init` uncertainty across identical-state foreign push
    //      (recovering via bounded `retryUncertainWriteWithStatus`), while correlating provenance-verified self-push! ----
    {
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: { current: () => 1 } });
      const wireCalls: ProposeStateInput[] = [];
      let dropFirstInit = true;

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-b0855d52-nofence",
        uncertainAfterMs: 10,
        transport: {
          sendStateProposal(input) {
            wireCalls.push(input);
            if (dropFirstInit && input.operations[0]?.op === "init") {
              dropFirstInit = false;
              return new Promise<ProposeStateOutcome>(() => {});
            }
            return Promise.resolve(authEngine.proposeState("viewer:alice", input));
          },
        },
      });
      expect(bridge.coordinator.revisionFence).toBe(false);

      const initMap = new Map<string, BridgeStateReceipt[]>();
      const writeMap = new Map<string, BridgeStateReceipt[]>();
      const actionMap = new Map<string, BridgeResultReceipt[]>();
      const s = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const unsub = bridge.adapters.subscribeState(IDENTITY.surfaceId, (snap) => {
        const applied = s.applyState(snap as Parameters<typeof s.applyState>[0]);
        drive(bridge, s, applied, "state", initMap, writeMap, actionMap);
      });

      const r1 = s.setSource({ revision: 1, source: guestSource, finished: true });
      const init1Id = r1.effects.find((e) => e.type === "initState")!.operationId;
      drive(bridge, s, r1, "source", initMap, writeMap, actionMap);
      await new Promise((r) => setTimeout(r, 25));
      expect(initMap.get(init1Id)).toEqual([
        expect.objectContaining({ type: "uncertain", operationId: init1Id }),
      ]);

      // Bob commits IDENTICAL state `{ count: 0, label: "ready" }` at `revision: 1`!
      authEngine.proposeState("viewer:bob", {
        identity: IDENTITY,
        sourceRevision: 1,
        expectedRevision: 0,
        operationId: "bob-init-same-state",
        operations: [{ op: "init", initialState: { count: 0, label: "ready" } }],
      });
      bridge.applyPush({
        identity: IDENTITY,
        revision: 1,
        state: { count: 0, label: "ready" },
        origin: { actorId: "viewer:bob", operationId: "bob-init-same-state" },
      });

      // State equality + foreign actor MUST NOT settle `init1Id` when `revisionFence` is `false`!
      expect(initMap.get(init1Id)).toHaveLength(1);
      expect(bridge.session.inFlightStatus).toBe("uncertain");

      // Bounded automatic recheck (`retryUncertainWriteWithStatus`) sends the frozen `init1Id` once and settles with `snapshot`!
      const retryListenerReceipts: BridgeStateReceipt[] = [];
      const recheck = bridge.retryUncertainWriteWithStatus(undefined, (rec) => retryListenerReceipts.push(rec));
      expect(recheck).toEqual({ ok: true, id: init1Id, attempts: 2 });
      await new Promise((r) => setTimeout(r, 10));

      expect(wireCalls).toHaveLength(2);
      expect(wireCalls[1]).toBe(wireCalls[0]);
      expect(initMap.get(init1Id)?.at(-1)).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        operationId: init1Id,
        revision: 1,
        state: { count: 0, label: "ready" },
      });
      expect(retryListenerReceipts).toEqual([
        {
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "snapshot",
          operationId: init1Id,
          revision: 1,
          state: { count: 0, label: "ready" },
        },
      ]);

      // Subsequent edit saves ONCE at `revision: 2`!
      const [incBtn] = findButtons(s.current()!.tree as unknown as readonly unknown[]);
      const click = s.dispatch({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        epoch: s.current()!.envelope.runtimeEpoch,
        frameRevision: s.current()!.envelope.frameRevision,
        nodeId: incBtn!.i,
        name: "click",
        handler: incBtn!.e.click!.h,
        args: [],
      });
      drive(bridge, s, click, "dispatch", initMap, writeMap, actionMap);
      await new Promise((r) => setTimeout(r, 10));
      expect(wireCalls).toHaveLength(3);
      expect(authEngine.getRequestStatus("viewer:alice", IDENTITY, "probe")).toMatchObject({
        currentRevision: 2,
        currentState: { count: 1, label: "ready" },
      });

      unsub();
      s.dispose();
      bridge.dispose();

      // Provenance-verified self-push (`origin: { actorId: "viewer:alice", operationId: selfInitId }`) DOES correlate and settle!
      const selfEngine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: { current: () => 1 } });
      const selfBridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-b0855d52-selfpush",
        uncertainAfterMs: 10,
        transport: {
          sendStateProposal(input) {
            selfEngine.proposeState("viewer:alice", input);
            return new Promise<ProposeStateOutcome>(() => {});
          },
        },
      });
      const selfInitMap = new Map<string, BridgeStateReceipt[]>();
      const sSelf = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const rSelf = sSelf.setSource({ revision: 1, source: guestSource, finished: true });
      const selfInitId = rSelf.effects.find((e) => e.type === "initState")!.operationId;
      drive(selfBridge, sSelf, rSelf, "source", selfInitMap, new Map(), new Map());
      await new Promise((r) => setTimeout(r, 25));
      expect(selfInitMap.get(selfInitId)).toHaveLength(1);

      // Mismatched actorId even with matching `operationId` MUST NOT correlate as own commit!
      selfBridge.applyPush({
        identity: IDENTITY,
        revision: 1,
        state: { count: 0, label: "ready" },
        origin: { actorId: "viewer:mallory", operationId: selfInitId },
      });
      expect(selfInitMap.get(selfInitId)).toHaveLength(1);

      // Genuine self-push on a fresh surface settles immediately with `snapshot` and isolates late HTTP reply!
      sSelf.dispose();
      selfBridge.dispose();

      const selfEngine2 = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: { current: () => 1 } });
      let resolveSelfHttp2!: (outcome: ProposeStateOutcome) => void;
      let committedSelfOutcome2!: ProposeStateOutcome;
      const selfBridge2 = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-b0855d52-selfpush-2",
        uncertainAfterMs: 10,
        transport: {
          sendStateProposal(input) {
            committedSelfOutcome2 = selfEngine2.proposeState("viewer:alice", input);
            return new Promise<ProposeStateOutcome>((resolve) => {
              resolveSelfHttp2 = resolve;
            });
          },
        },
      });
      const selfInitMap2 = new Map<string, BridgeStateReceipt[]>();
      const sSelf2 = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const rSelf2 = sSelf2.setSource({ revision: 1, source: guestSource, finished: true });
      const selfInitId2 = rSelf2.effects.find((e) => e.type === "initState")!.operationId;
      drive(selfBridge2, sSelf2, rSelf2, "source", selfInitMap2, new Map(), new Map());
      await new Promise((r) => setTimeout(r, 25));
      expect(selfInitMap2.get(selfInitId2)).toEqual([
        expect.objectContaining({ type: "uncertain", operationId: selfInitId2 }),
      ]);

      // Bare `origin` without `clientSessionId` does not prematurely answer an uncertain request when `revisionFence` is false
      expect(
        selfBridge2.applyPush({
          identity: IDENTITY,
          revision: 1,
          state: { count: 0, label: "ready" },
          origin: { actorId: "viewer:alice", operationId: selfInitId2 },
        }),
      ).toBeNull();
      expect(selfInitMap2.get(selfInitId2)).toHaveLength(1);

      // Mismatched `clientSessionId` in `cause` MUST NOT correlate as own commit
      selfBridge2.applyPush({
        identity: IDENTITY,
        revision: 1,
        state: { count: 0, label: "ready" },
        cause: {
          actorId: "viewer:alice",
          operationId: selfInitId2,
          clientSessionId: "other-session-tab",
          baseRevision: 0,
        },
      });
      expect(selfInitMap2.get(selfInitId2)).toHaveLength(1);

      // Full session-verified `cause` (`actorId` + `operationId` + `clientSessionId` + `baseRevision`) proves own commit and settles!
      const selfEngine3 = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: { current: () => 1 } });
      let resolveSelfHttp3!: (outcome: ProposeStateOutcome) => void;
      let committedSelfOutcome3!: ProposeStateOutcome;
      const selfBridge3 = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-b0855d52-selfpush-3",
        uncertainAfterMs: 10,
        transport: {
          sendStateProposal(input) {
            committedSelfOutcome3 = selfEngine3.proposeState("viewer:alice", input);
            return new Promise<ProposeStateOutcome>((resolve) => {
              resolveSelfHttp3 = resolve;
            });
          },
        },
      });
      const selfInitMap3 = new Map<string, BridgeStateReceipt[]>();
      const sSelf3 = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const rSelf3 = sSelf3.setSource({ revision: 1, source: guestSource, finished: true });
      const selfInitId3 = rSelf3.effects.find((e) => e.type === "initState")!.operationId;
      drive(selfBridge3, sSelf3, rSelf3, "source", selfInitMap3, new Map(), new Map());
      await new Promise((r) => setTimeout(r, 25));
      expect(selfInitMap3.get(selfInitId3)).toEqual([
        expect.objectContaining({ type: "uncertain", operationId: selfInitId3 }),
      ]);
      expect(
        selfBridge3.applyPush({
          identity: IDENTITY,
          revision: 1,
          state: { count: 0, label: "ready" },
          cause: {
            actorId: "viewer:alice",
            operationId: selfInitId3,
            clientSessionId: "sess-b0855d52-selfpush-3",
            baseRevision: 0,
          },
        }),
      ).toBeNull();
      expect(selfInitMap3.get(selfInitId3)?.at(-1)).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        operationId: selfInitId3,
        revision: 1,
        state: { count: 0, label: "ready" },
      });
      resolveSelfHttp3(committedSelfOutcome3);
      await new Promise((r) => setTimeout(r, 10));
      expect(selfInitMap3.get(selfInitId3)).toHaveLength(2);
      resolveSelfHttp2(committedSelfOutcome2);

      sSelf3.dispose();
      selfBridge3.dispose();
      sSelf2.dispose();
      selfBridge2.dispose();
    }
  });

  it("msg=b0855d52: marks never-external local denials with local: true by operationId while omitting local on server-answered denials and mixed waiter-group external members", async () => {
    const engineRuntime = await prepare();

    const makeSource = (revLabel: string) => `export default function View() {
      const [note] = useSharedState("note", "${revLabel}");
      return <Text>{note}</Text>;
    }`;

    for (const retireMode of ["switch-to-v3", "unbind"] as const) {
      const wireIds: string[] = [];
      let resolveV1Init!: (outcome: ProposeStateOutcome) => void;

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: `sess-b0855d52-local-${retireMode}`,
        transport: {
          sendStateProposal(input) {
            wireIds.push(input.operationId);
            if (wireIds.length === 1) {
              return new Promise<ProposeStateOutcome>((resolve) => {
                resolveV1Init = resolve;
              });
            }
            return Promise.resolve({
              kind: "denied",
              identity: IDENTITY,
              operationId: input.operationId,
              code: "FORBIDDEN",
              message: "server policy denied",
            });
          },
        },
      });

      const receiptsByOp = new Map<string, BridgeStateReceipt[]>();
      const record = (id: string, receipt: BridgeStateReceipt) => {
        const list = receiptsByOp.get(id) ?? [];
        list.push(receipt);
        receiptsByOp.set(id, list);
      };

      const s = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const driveInit = (res: ReturnType<typeof s.setSource>, kind: "source" | "state" = "source") => {
        bridge.onResult(
          res as unknown as BridgeFrameResultLike,
          kind,
          res.frame
            ? { revisionSpace: "authority", sourceRevision: res.frame.envelope.sourceRevision, surface: s }
            : { surface: s },
        );
        for (const eff of res.effects) {
          if (eff.type === "initState") {
            bridge.adapters.proposeState(eff as BridgeStateEffect, (receipt) => {
              record(eff.operationId, receipt);
              const applied = s.applyState(receipt as Parameters<typeof s.applyState>[0]);
              driveInit(applied, "state");
            });
          }
        }
      };

      // 1. Preview / unbound local refusals BEFORE committed source binding carry `local: true`!
      const previewInit: BridgeStateEffect = {
        type: "initState",
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        sourceRevision: 1,
        operationId: "preview-init-local",
        expectedRevision: 0,
        defaults: { note: "preview" },
        schemaVersion: 1,
      };
      bridge.adapters.proposeState(previewInit, (r) => record(previewInit.operationId, r));
      expect(receiptsByOp.get("preview-init-local")).toEqual([
        {
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "denied",
          operationId: "preview-init-local",
          code: "PREVIEW_NOT_FINISHED",
          local: true,
        },
      ]);

      // 2. Mount v1 -> `init1Id` actually goes on the wire (`wireIds = [init1Id]`).
      const r1 = s.setSource({ revision: 1, source: makeSource("v1"), finished: true });
      const init1Id = r1.effects.find((e) => e.type === "initState")!.operationId;
      driveInit(r1);
      expect(wireIds).toEqual([init1Id]);

      // 3. Switch source `1 -> 2` -> `init2Id` is staged in `queuedInitTrack` (never sent!).
      const r2 = s.setSource({ revision: 2, source: makeSource("v2"), finished: true });
      const init2Id = r2.effects.find((e) => e.type === "initState")!.operationId;
      driveInit(r2);
      expect(wireIds).toEqual([init1Id]);

      // 4. Suspend external capabilities BEFORE `init1Id` receives server `STALE_EVENT`:
      //    `init1Id` (already external!) is carried onto `init2Id`'s staged waiter group!
      bridge.suspendExternalCapabilities({ cause: "authentication", reason: "token expired" });
      resolveV1Init({
        kind: "denied",
        identity: IDENTITY,
        operationId: init1Id,
        code: "STALE_EVENT",
        message: "source revision 1 superseded on server",
      });
      await new Promise((r) => setTimeout(r, 0));

      // Both `init1Id` and `init2Id` were notified `uncertain` (`FORBIDDEN`) while held on suspended v2 stage
      expect(receiptsByOp.get(init1Id)?.at(-1)).toMatchObject({ type: "uncertain", operationId: init1Id, code: "FORBIDDEN" });

      // 5. Retire v2 BEFORE `init2Id` is ever sent externally:
      if (retireMode === "switch-to-v3") {
        const r3 = s.setSource({ revision: 3, source: makeSource("v3"), finished: true });
        const init3Id = r3.effects.find((e) => e.type === "initState")!.operationId;
        driveInit(r3);

        // `init2Id` was NEVER sent externally -> `local: true`!
        expect(wireIds).toEqual([init1Id]);
        const init2Final = receiptsByOp.get(init2Id)?.at(-1);
        expect(init2Final).toEqual({
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "denied",
          operationId: init2Id,
          code: "STALE_EVENT",
          local: true,
        });

        // `init1Id` WAS sent externally (`wireIds = [init1Id]`) and got server `STALE_EVENT` -> `local` MUST be omitted!
        const init1Final = receiptsByOp.get(init1Id)?.at(-1);
        expect(init1Final).toEqual({
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "denied",
          operationId: init1Id,
          code: "STALE_EVENT",
        });
        expect("local" in (init1Final as Record<string, unknown>)).toBe(false);

        // `init3Id` refused locally while suspended -> `local: true`!
        expect(receiptsByOp.get(init3Id)).toEqual([
          {
            surfaceId: IDENTITY.surfaceId,
            surfaceGeneration: 1,
            type: "denied",
            operationId: init3Id,
            code: "FORBIDDEN",
            local: true,
          },
        ]);

        // 6. Resume and send `init4Id` to server -> server-answered denial MUST omit `local`!
        bridge.resumeExternalCapabilities();
        const r4 = s.setSource({ revision: 4, source: makeSource("v4"), finished: true });
        const init4Id = r4.effects.find((e) => e.type === "initState")!.operationId;
        driveInit(r4);
        await new Promise((r) => setTimeout(r, 0));
        expect(wireIds).toEqual([init1Id, init4Id]);
        const init4Final = receiptsByOp.get(init4Id)?.at(-1);
        expect(init4Final).toEqual({
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "denied",
          operationId: init4Id,
          code: "FORBIDDEN",
        });
        expect("local" in (init4Final as Record<string, unknown>)).toBe(false);
      } else {
        bridge.unbindSource("unbound before v2 ever sent");
        expect(wireIds).toEqual([init1Id]);

        // `init2Id` was NEVER sent externally -> `SOURCE_UNBOUND` + `local: true`!
        const init2Final = receiptsByOp.get(init2Id)?.at(-1);
        expect(init2Final).toEqual({
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "denied",
          operationId: init2Id,
          code: "SOURCE_UNBOUND",
          local: true,
        });

        // `init1Id` WAS sent externally -> server `STALE_EVENT` without `local`!
        const init1Final = receiptsByOp.get(init1Id)?.at(-1);
        expect(init1Final).toEqual({
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "denied",
          operationId: init1Id,
          code: "STALE_EVENT",
        });
        expect("local" in (init1Final as Record<string, unknown>)).toBe(false);

        // Subsequent `initState` while unbound -> `SOURCE_UNBOUND` + `local: true`!
        const unboundInit: BridgeStateEffect = {
          type: "initState",
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: IDENTITY.surfaceGeneration,
          sourceRevision: 2,
          operationId: "unbound-init-local",
          expectedRevision: 0,
          defaults: { note: "unbound" },
          schemaVersion: 1,
        };
        bridge.adapters.proposeState(unboundInit, (r) => record(unboundInit.operationId, r));
        expect(receiptsByOp.get("unbound-init-local")).toEqual([
          {
            surfaceId: IDENTITY.surfaceId,
            surfaceGeneration: 1,
            type: "denied",
            operationId: "unbound-init-local",
            code: "SOURCE_UNBOUND",
            local: true,
          },
        ]);
      }

      s.dispose();
      bridge.dispose();
    }
  });

  it("P10-1: requires complete well-typed self-commit proof (locally known non-empty actorId + sessionInstanceId and exact operationId + actorId + clientSessionId + baseRevision) before settling either pure init or ordinary write", async () => {
    const engineRuntime = await prepare();

    const guestSource = `export default function Counter() {
      const [count, setCount] = useSharedState("count", 0);
      return (
        <Stack>
          <Text>{"c:" + String(count)}</Text>
          <Button onClick={() => setCount(count + 1)}>Inc</Button>
        </Stack>
      );
    }`;

    type TreeElement = { i: string; t: string; c: readonly unknown[]; e: Record<string, { h: number }> };
    const findButton = (nodes: readonly unknown[]): TreeElement | null => {
      for (const n of nodes) {
        if (!n || typeof n !== "object") continue;
        const el = n as TreeElement;
        if (el.t === "Button" && el.e?.click) return el;
        if (Array.isArray(el.c)) {
          const found = findButton(el.c);
          if (found) return found;
        }
      }
      return null;
    };

    // ---- 1. Pure `init` negative matrix (missing `baseRevision`, missing `clientSessionId`, missing `actorId`,
    //         unconfigured bridge `actorId`, wrong `baseRevision` / `actorId` / `clientSessionId` / `operationId`) + complete valid proof ----
    const incompleteOrWrongInitCases: Array<{
      readonly label: string;
      readonly bridgeActorId: string | undefined;
      readonly buildCause: (opId: string) => Record<string, unknown>;
    }> = [
      {
        label: "missing baseRevision",
        bridgeActorId: "viewer:alice",
        buildCause: (opId) => ({ actorId: "viewer:alice", operationId: opId, clientSessionId: "sess-p10-init" }),
      },
      {
        label: "non-integer baseRevision",
        bridgeActorId: "viewer:alice",
        buildCause: (opId) => ({
          actorId: "viewer:alice",
          operationId: opId,
          clientSessionId: "sess-p10-init",
          baseRevision: "0",
        }),
      },
      {
        label: "wrong baseRevision",
        bridgeActorId: "viewer:alice",
        buildCause: (opId) => ({
          actorId: "viewer:alice",
          operationId: opId,
          clientSessionId: "sess-p10-init",
          baseRevision: 1,
        }),
      },
      {
        label: "missing clientSessionId",
        bridgeActorId: "viewer:alice",
        buildCause: (opId) => ({ actorId: "viewer:alice", operationId: opId, baseRevision: 0 }),
      },
      {
        label: "wrong clientSessionId",
        bridgeActorId: "viewer:alice",
        buildCause: (opId) => ({
          actorId: "viewer:alice",
          operationId: opId,
          clientSessionId: "sess-other",
          baseRevision: 0,
        }),
      },
      {
        label: "missing actorId on configured bridge",
        bridgeActorId: "viewer:alice",
        buildCause: (opId) => ({ operationId: opId, clientSessionId: "sess-p10-init", baseRevision: 0 }),
      },
      {
        label: "wrong actorId on configured bridge",
        bridgeActorId: "viewer:alice",
        buildCause: (opId) => ({
          actorId: "viewer:bob",
          operationId: opId,
          clientSessionId: "sess-p10-init",
          baseRevision: 0,
        }),
      },
      {
        label: "missing actorId when bridge has no configured actorId",
        bridgeActorId: undefined,
        buildCause: (opId) => ({ operationId: opId, clientSessionId: "sess-p10-init", baseRevision: 0 }),
      },
      {
        label: "supplied actorId when bridge has no configured actorId",
        bridgeActorId: undefined,
        buildCause: (opId) => ({
          actorId: "viewer:alice",
          operationId: opId,
          clientSessionId: "sess-p10-init",
          baseRevision: 0,
        }),
      },
      {
        label: "wrong operationId",
        bridgeActorId: "viewer:alice",
        buildCause: () => ({
          actorId: "viewer:alice",
          operationId: "other-op-id",
          clientSessionId: "sess-p10-init",
          baseRevision: 0,
        }),
      },
    ];

    for (const tc of incompleteOrWrongInitCases) {
      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        ...(tc.bridgeActorId !== undefined ? { actorId: tc.bridgeActorId } : {}),
        sessionInstanceId: "sess-p10-init",
        uncertainAfterMs: 10,
        transport: {
          sendStateProposal() {
            return new Promise<ProposeStateOutcome>(() => {});
          },
        },
      });
      const initReceipts: BridgeStateReceipt[] = [];
      const s = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const r1 = s.setSource({ revision: 1, source: guestSource, finished: true });
      const initId = r1.effects.find((e) => e.type === "initState")!.operationId;
      bridge.onResult(
        r1 as unknown as BridgeFrameResultLike,
        "source",
        { revisionSpace: "authority", sourceRevision: 1, surface: s },
      );
      bridge.adapters.proposeState(r1.effects[0] as BridgeStateEffect, (rec) => {
        initReceipts.push(rec);
        s.applyState(rec as Parameters<typeof s.applyState>[0]);
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(initReceipts, tc.label).toEqual([
        expect.objectContaining({ type: "uncertain", operationId: initId }),
      ]);

      const pushed = bridge.applyPush({
        identity: IDENTITY,
        revision: 1,
        state: { count: 0 },
        cause: tc.buildCause(initId) as unknown as SurfaceHostPush["cause"],
      });
      // Falls through to conservative foreign-snapshot treatment (never invents `accepted` and never settles non-fenced `init`)!
      expect(pushed, tc.label).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        revision: 1,
        state: { count: 0 },
      });
      expect(initReceipts, tc.label).toHaveLength(1);
      expect(bridge.session.inFlightStatus, tc.label).toBe("uncertain");

      s.dispose();
      bridge.dispose();
    }

    // ---- 2. Ordinary `proposeState` write negative matrix + complete valid proof ----
    const incompleteOrWrongWriteCases: Array<{
      readonly label: string;
      readonly bridgeActorId: string | undefined;
      readonly buildCause: (opId: string) => Record<string, unknown>;
    }> = [
      {
        label: "ordinary write missing baseRevision",
        bridgeActorId: "viewer:alice",
        buildCause: (opId) => ({ actorId: "viewer:alice", operationId: opId, clientSessionId: "sess-p10-write" }),
      },
      {
        label: "ordinary write wrong baseRevision (0 instead of 1)",
        bridgeActorId: "viewer:alice",
        buildCause: (opId) => ({
          actorId: "viewer:alice",
          operationId: opId,
          clientSessionId: "sess-p10-write",
          baseRevision: 0,
        }),
      },
      {
        label: "ordinary write missing clientSessionId",
        bridgeActorId: "viewer:alice",
        buildCause: (opId) => ({ actorId: "viewer:alice", operationId: opId, baseRevision: 1 }),
      },
      {
        label: "ordinary write wrong clientSessionId",
        bridgeActorId: "viewer:alice",
        buildCause: (opId) => ({
          actorId: "viewer:alice",
          operationId: opId,
          clientSessionId: "sess-other",
          baseRevision: 1,
        }),
      },
      {
        label: "ordinary write missing actorId on configured bridge",
        bridgeActorId: "viewer:alice",
        buildCause: (opId) => ({ operationId: opId, clientSessionId: "sess-p10-write", baseRevision: 1 }),
      },
      {
        label: "ordinary write wrong actorId on configured bridge",
        bridgeActorId: "viewer:alice",
        buildCause: (opId) => ({
          actorId: "viewer:bob",
          operationId: opId,
          clientSessionId: "sess-p10-write",
          baseRevision: 1,
        }),
      },
      {
        label: "ordinary write missing actorId when bridge has no configured actorId",
        bridgeActorId: undefined,
        buildCause: (opId) => ({ operationId: opId, clientSessionId: "sess-p10-write", baseRevision: 1 }),
      },
      {
        label: "ordinary write supplied actorId when bridge has no configured actorId",
        bridgeActorId: undefined,
        buildCause: (opId) => ({
          actorId: "viewer:alice",
          operationId: opId,
          clientSessionId: "sess-p10-write",
          baseRevision: 1,
        }),
      },
    ];

    for (const tc of incompleteOrWrongWriteCases) {
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: { current: () => 1 } });
      let hangOrdinaryWrite = false;
      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        ...(tc.bridgeActorId !== undefined ? { actorId: tc.bridgeActorId } : {}),
        sessionInstanceId: "sess-p10-write",
        uncertainAfterMs: 10,
        transport: {
          sendStateProposal(input) {
            if (hangOrdinaryWrite) {
              return new Promise<ProposeStateOutcome>(() => {});
            }
            return Promise.resolve(authEngine.proposeState("viewer:alice", input));
          },
        },
      });
      const writeReceipts: BridgeStateReceipt[] = [];
      const outcomes: BridgeInteractionOutcomeEvent[] = [];
      const s = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const r1 = s.setSource({ revision: 1, source: guestSource, finished: true });
      bridge.onResult(
        r1 as unknown as BridgeFrameResultLike,
        "source",
        { revisionSpace: "authority", sourceRevision: 1, surface: s },
      );
      bridge.adapters.proposeState(r1.effects[0] as BridgeStateEffect, (rec) => {
        const applied = s.applyState(rec as Parameters<typeof s.applyState>[0]);
        bridge.onResult(
          applied as unknown as BridgeFrameResultLike,
          "state",
          { revisionSpace: "authority", sourceRevision: 1, surface: s },
        );
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(bridge.session.currentStateRevision).toBe(1);

      hangOrdinaryWrite = true;
      const btn = findButton(s.current()!.tree as unknown as readonly unknown[])!;
      const click = s.dispatch({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        epoch: s.current()!.envelope.runtimeEpoch,
        frameRevision: s.current()!.envelope.frameRevision,
        nodeId: btn.i,
        name: "click",
        handler: btn.e.click!.h,
        args: [],
      });
      const writeOpId = click.effects.find((e) => e.type === "proposeState")!.operationId;
      bridge.notifyTrustedGesture();
      bridge.onResult(
        click as unknown as BridgeFrameResultLike,
        "dispatch",
        { revisionSpace: "authority", sourceRevision: 1, surface: s },
      );
      bridge.adapters.proposeState(click.effects[0] as BridgeStateEffect, (rec) => {
        writeReceipts.push(rec);
        s.applyState(rec as Parameters<typeof s.applyState>[0]);
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(writeReceipts, tc.label).toEqual([
        expect.objectContaining({ type: "uncertain", operationId: writeOpId }),
      ]);

      const pushed = bridge.applyPush({
        identity: IDENTITY,
        revision: 2,
        state: { count: 1 },
        cause: tc.buildCause(writeOpId) as unknown as SurfaceHostPush["cause"],
      });
      // Incomplete or mismatched proof NEVER produces `accepted`: falls through as conservative foreign snapshot,
      // keeping `writeOpId` open/uncertain for same-request reconciliation!
      expect(pushed, tc.label).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        revision: 2,
        state: { count: 1 },
      });
      expect(writeReceipts.some((r) => r.type === "accepted"), tc.label).toBe(false);
      expect(writeReceipts, tc.label).toHaveLength(1);
      expect(outcomes, tc.label).toHaveLength(0);
      expect(bridge.session.inFlightStatus, tc.label).toBe("uncertain");

      s.dispose();
      bridge.dispose();
    }

    // ---- 3. Complete valid proof on an ordinary `proposeState` write settles `accepted` once and isolates late HTTP reply ----
    {
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: { current: () => 1 } });
      let holdSecondCall = false;
      let resolveSecondHttp!: (outcome: ProposeStateOutcome) => void;
      let committedWriteOutcome!: ProposeStateOutcome;
      const outcomes: BridgeInteractionOutcomeEvent[] = [];

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-p10-write-valid",
        uncertainAfterMs: 10,
        onInteractionOutcome: (ev) => outcomes.push(ev),
        transport: {
          sendStateProposal(input) {
            const out = authEngine.proposeState("viewer:alice", input);
            if (holdSecondCall) {
              committedWriteOutcome = out;
              return new Promise<ProposeStateOutcome>((resolve) => {
                resolveSecondHttp = resolve;
              });
            }
            return Promise.resolve(out);
          },
        },
      });
      const writeReceipts: BridgeStateReceipt[] = [];
      const s = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const r1 = s.setSource({ revision: 1, source: guestSource, finished: true });
      bridge.onResult(
        r1 as unknown as BridgeFrameResultLike,
        "source",
        { revisionSpace: "authority", sourceRevision: 1, surface: s },
      );
      bridge.adapters.proposeState(r1.effects[0] as BridgeStateEffect, (rec) => {
        const applied = s.applyState(rec as Parameters<typeof s.applyState>[0]);
        bridge.onResult(
          applied as unknown as BridgeFrameResultLike,
          "state",
          { revisionSpace: "authority", sourceRevision: 1, surface: s },
        );
      });
      await new Promise((r) => setTimeout(r, 10));

      holdSecondCall = true;
      const btn = findButton(s.current()!.tree as unknown as readonly unknown[])!;
      const click = s.dispatch({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        epoch: s.current()!.envelope.runtimeEpoch,
        frameRevision: s.current()!.envelope.frameRevision,
        nodeId: btn.i,
        name: "click",
        handler: btn.e.click!.h,
        args: [],
      });
      const writeOpId = click.effects.find((e) => e.type === "proposeState")!.operationId;
      bridge.notifyTrustedGesture();
      bridge.onResult(
        click as unknown as BridgeFrameResultLike,
        "dispatch",
        { revisionSpace: "authority", sourceRevision: 1, surface: s },
      );
      bridge.adapters.proposeState(click.effects[0] as BridgeStateEffect, (rec) => {
        writeReceipts.push(rec);
        s.applyState(rec as Parameters<typeof s.applyState>[0]);
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(writeReceipts).toEqual([
        expect.objectContaining({ type: "uncertain", operationId: writeOpId }),
      ]);

      expect(
        bridge.applyPush({
          identity: IDENTITY,
          revision: 2,
          state: { count: 1 },
          cause: {
            actorId: "viewer:alice",
            operationId: writeOpId,
            clientSessionId: "sess-p10-write-valid",
            baseRevision: 1,
          },
        }),
      ).toBeNull();
      expect(writeReceipts.at(-1)).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "accepted",
        operationId: writeOpId,
        revision: 2,
        state: { count: 1 },
      });
      expect(outcomes).toEqual([
        {
          dispatchSeq: 1,
          kind: "write",
          operationId: writeOpId,
          result: "uncertain",
          code: "STATE_UNCERTAIN",
        },
        {
          dispatchSeq: 1,
          kind: "write",
          operationId: writeOpId,
          result: "saved",
        },
      ]);

      // Late HTTP response is isolated without duplicate settlement
      resolveSecondHttp(committedWriteOutcome);
      await new Promise((r) => setTimeout(r, 10));
      expect(writeReceipts).toHaveLength(2);
      expect(outcomes).toHaveLength(2);

      s.dispose();
      bridge.dispose();
    }

    // ---- 3. CAS-guaranteed fallback on incomplete `cause`: settles pure `init` with `snapshot` (NEVER `accepted`) and keeps ordinary write `uncertain` ----
    {
      const bridgeInitCas = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-p10-cas-fallback",
        uncertainAfterMs: 10,
        transport: {
          sendStateProposal() {
            return new Promise<ProposeStateOutcome>(() => {});
          },
        },
      });
      const initReceipts: BridgeStateReceipt[] = [];
      const sInit = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const r1 = sInit.setSource({ revision: 1, source: guestSource, finished: true });
      const initId = r1.effects.find((e) => e.type === "initState")!.operationId;
      bridgeInitCas.onResult(
        r1 as unknown as BridgeFrameResultLike,
        "source",
        { revisionSpace: "authority", sourceRevision: 1, surface: sInit },
      );
      bridgeInitCas.adapters.proposeState(r1.effects[0] as BridgeStateEffect, (rec) => {
        initReceipts.push(rec);
        sInit.applyState(rec as Parameters<typeof sInit.applyState>[0]);
      });
      await new Promise((r) => setTimeout(r, 25));

      const pushedInit = bridgeInitCas.applyPush({
        identity: IDENTITY,
        revision: 1,
        state: { count: 0 },
        monotonicCasGuaranteed: true,
        // Incomplete cause (missing `baseRevision`): must NOT take self-commit fast path (`return null`), must settle pure `init` via `snapshot`!
        cause: {
          actorId: "viewer:alice",
          operationId: initId,
          clientSessionId: "sess-p10-cas-fallback",
        } as unknown as SurfaceHostPush["cause"],
      });
      expect(pushedInit).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        revision: 1,
        state: { count: 0 },
      });
      expect(initReceipts.at(-1)).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        operationId: initId,
        revision: 1,
        state: { count: 0 },
      });
      expect(initReceipts.some((r) => r.type === "accepted")).toBe(false);
      expect(bridgeInitCas.session.inFlightStatus).toBe("idle");

      sInit.dispose();
      bridgeInitCas.dispose();
    }
  });

  it("P10-3: lets CAS-declared pure init settle via snapshot even when push carries weak own-viewer origin (no cause), across per-push CAS, bridge-level revisionFence, and CAS-off control without settling ordinary writes or actions", async () => {
    const engineRuntime = await prepare();
    const guestSource = `
      export default function App() {
        const [count, setCount] = useSharedState("count", 0);
        return (
          <Stack>
            <Text>count:{String(count)}</Text>
            <Button onClick={() => setCount(count + 1)}>Inc</Button>
            <Button onClick={() => { setCount(count + 10); raft.reply("submit:" + String(count + 10)); }}>SaveSubmit</Button>
          </Stack>
        );
      }
    `;

    type TreeElement = { i: string; t: string; e: Record<string, { h: number }>; c?: unknown[] };
    const findButtons = (nodes: readonly unknown[]): TreeElement[] => {
      const out: TreeElement[] = [];
      for (const n of nodes) {
        if (!n || typeof n !== "object") continue;
        const el = n as TreeElement;
        if (el.t === "Button" && el.e?.click) out.push(el);
        if (Array.isArray(el.c)) out.push(...findButtons(el.c));
      }
      return out;
    };

    // ---- 1 & 2. Own-origin + CAS cross-case under BOTH per-push `monotonicCasGuaranteed: true` and bridge `revisionFence: true` ----
    for (const mode of ["per-push", "bridge-fence"] as const) {
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: { current: () => 1 } });
      const wireCalls: ProposeStateInput[] = [];
      const pendingInitHttpResolvers: Array<() => void> = [];
      let committedInitOutcome: ProposeStateOutcome | null = null;

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: `sess-p10-3-${mode}`,
        uncertainAfterMs: 10,
        ...(mode === "bridge-fence" ? { revisionFence: true } : {}),
        transport: {
          sendStateProposal(input) {
            wireCalls.push(structuredClone(input));
            if (input.operations[0]?.op === "init") {
              if (!committedInitOutcome) {
                committedInitOutcome = authEngine.proposeState("viewer:alice", input);
              }
              const toResolve = committedInitOutcome;
              return new Promise<ProposeStateOutcome>((resolve) => {
                pendingInitHttpResolvers.push(() => resolve(toResolve));
              });
            }
            return Promise.resolve(authEngine.proposeState("viewer:alice", input));
          },
        },
      });

      const waiter1Receipts: BridgeStateReceipt[] = [];
      const waiter2Receipts: BridgeStateReceipt[] = [];
      const writeReceipts: BridgeStateReceipt[] = [];
      const s1 = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const s2 = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: false, navigation: false },
        host: { now: () => 1_000 },
      });
      const unsub = bridge.adapters.subscribeState(IDENTITY.surfaceId, (snap) => {
        s1.applyState(snap as Parameters<typeof s1.applyState>[0]);
        s2.applyState(snap as Parameters<typeof s2.applyState>[0]);
      });

      const r1 = s1.setSource({ revision: 1, source: guestSource, finished: true });
      const init1Id = r1.effects.find((e) => e.type === "initState")!.operationId;
      bridge.onResult(
        r1 as unknown as BridgeFrameResultLike,
        "source",
        { revisionSpace: "authority", sourceRevision: 1, surface: s1 },
      );
      bridge.adapters.proposeState(r1.effects[0] as BridgeStateEffect, (rec) => {
        waiter1Receipts.push(rec);
        s1.applyState(rec as Parameters<typeof s1.applyState>[0]);
      });

      // Coalesce a second waiter (`init1bId`) onto the same open pure-`init` track!
      const r2 = s2.setSource({ revision: 1, source: guestSource, finished: true });
      const init1bId = r2.effects.find((e) => e.type === "initState")!.operationId;
      expect(init1bId).not.toBe(init1Id);
      bridge.adapters.proposeState(r2.effects[0] as BridgeStateEffect, (rec) => {
        waiter2Receipts.push(rec);
        s2.applyState(rec as Parameters<typeof s2.applyState>[0]);
      });
      expect(wireCalls).toHaveLength(1);

      // Let `init1Id` enter `uncertain` and arm a live hanging retry with `retryListeners`!
      await new Promise((r) => setTimeout(r, 25));
      expect(waiter1Receipts, mode).toEqual([expect.objectContaining({ type: "uncertain", operationId: init1Id })]);
      expect(waiter2Receipts, mode).toEqual([expect.objectContaining({ type: "uncertain", operationId: init1bId })]);

      const retryListeners: BridgeStateReceipt[] = [];
      expect(bridge.retryUncertainWriteWithStatus(undefined, (rec) => retryListeners.push(rec)), mode).toEqual({
        ok: true,
        id: init1Id,
        attempts: 2,
      });
      expect(wireCalls).toHaveLength(2);

      // Under `bridge-fence`, an explicit `monotonicCasGuaranteed: false` override (e.g., halted/unpersisted greeting) MUST NOT settle!
      if (mode === "bridge-fence") {
        expect(
          bridge.applyPush({
            identity: IDENTITY,
            revision: 1,
            state: { count: 0 },
            monotonicCasGuaranteed: false,
            origin: { actorId: "viewer:alice", operationId: init1Id },
          }),
          mode,
        ).toBeNull();
        expect(waiter1Receipts, mode).toHaveLength(1);
        expect(retryListeners, mode).toHaveLength(0);
      }

      // Now push arrives with weak own-viewer `origin` (`actorId` + `init1Id`, NO `cause`) and CAS guarantee!
      const pushed = bridge.applyPush({
        identity: IDENTITY,
        revision: 1,
        state: { count: 0 },
        ...(mode === "per-push" ? { monotonicCasGuaranteed: true } : {}),
        origin: { actorId: "viewer:alice", operationId: init1Id },
      });
      expect(pushed, mode).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        revision: 1,
        state: { count: 0 },
      });

      // Each waiter receives `snapshot` with ITS OWN `operationId` (NEVER `accepted`!), and retry listener + timer are retired!
      expect(waiter1Receipts.at(-1), mode).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        operationId: init1Id,
        revision: 1,
        state: { count: 0 },
      });
      expect(waiter2Receipts.at(-1), mode).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        operationId: init1bId,
        revision: 1,
        state: { count: 0 },
      });
      expect(retryListeners, mode).toEqual([
        {
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "snapshot",
          operationId: init1Id,
          revision: 1,
          state: { count: 0 },
        },
      ]);
      expect(waiter1Receipts.some((r) => r.type === "accepted"), mode).toBe(false);
      expect(waiter2Receipts.some((r) => r.type === "accepted"), mode).toBe(false);

      // Wait past `uncertainAfterMs` to prove the hanging retry's timer was retired cleanly!
      await new Promise((r) => setTimeout(r, 25));
      expect(waiter1Receipts, mode).toHaveLength(2);
      expect(waiter2Receipts, mode).toHaveLength(2);
      expect(retryListeners, mode).toHaveLength(1);
      expect(bridge.retryUncertainWriteWithStatus(), mode).toMatchObject({
        ok: false,
        code: "STALE_RECEIPT",
      });

      // Subsequent write on `s1` sends ONCE (`expectedRevision: 1`) and saves at `revision: 2`!
      const [incBtn] = findButtons(s1.current()!.tree as unknown as readonly unknown[]);
      const click = s1.dispatch({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        epoch: s1.current()!.envelope.runtimeEpoch,
        frameRevision: s1.current()!.envelope.frameRevision,
        nodeId: incBtn!.i,
        name: "click",
        handler: incBtn!.e.click!.h,
        args: [],
      });
      const editOpId = click.effects.find((e) => e.type === "proposeState")!.operationId;
      bridge.notifyTrustedGesture();
      bridge.onResult(
        click as unknown as BridgeFrameResultLike,
        "dispatch",
        { revisionSpace: "authority", sourceRevision: 1, surface: s1 },
      );
      bridge.adapters.proposeState(click.effects[0] as BridgeStateEffect, (rec) => {
        writeReceipts.push(rec);
        s1.applyState(rec as Parameters<typeof s1.applyState>[0]);
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(wireCalls, mode).toHaveLength(3);
      expect(wireCalls[2], mode).toMatchObject({
        operationId: editOpId,
        expectedRevision: 1,
        operations: [{ op: "set", key: "count", value: 1 }],
      });
      expect(writeReceipts, mode).toEqual([
        {
          surfaceId: IDENTITY.surfaceId,
          surfaceGeneration: 1,
          type: "accepted",
          operationId: editOpId,
          revision: 2,
          state: { count: 1 },
        },
      ]);

      // Late HTTP responses for both the initial `init1Id` and the hanging retry arrive -> completely harmless!
      expect(pendingInitHttpResolvers, mode).toHaveLength(2);
      for (const resolveLate of pendingInitHttpResolvers) resolveLate();
      await new Promise((r) => setTimeout(r, 15));
      expect(waiter1Receipts, mode).toHaveLength(2);
      expect(waiter2Receipts, mode).toHaveLength(2);
      expect(retryListeners, mode).toHaveLength(1);
      expect(bridge.session.currentStateRevision, mode).toBe(2);
      expect(bridge.session.view().confirmed, mode).toEqual({ count: 1 });

      unsub();
      s1.dispose();
      s2.dispose();
      bridge.dispose();
    }

    // ---- 3. CAS-off control + ordinary write & action non-settlement under own-viewer `origin` + CAS ----
    {
      const authEngine = new AuthoritativeStateEngine(AUTHORIZER, { sourceAuthority: { current: () => 1 } });
      let hangInitOnce = true;
      let hangOrdinaryWrite = false;
      let hangAction = false;
      let lastActionSaveOpId = "";
      let releaseHangingOrdinaryWrite!: () => void;
      let releaseHangingAction!: () => void;

      const bridge = createSurfaceHostBridge({
        identity: IDENTITY,
        actorId: "viewer:alice",
        sessionInstanceId: "sess-p10-3-control",
        uncertainAfterMs: 10,
        transport: {
          sendStateProposal(input) {
            if (input.operations[0]?.op === "init" && hangInitOnce) {
              hangInitOnce = false;
              authEngine.proposeState("viewer:alice", input);
              return new Promise<ProposeStateOutcome>(() => {});
            }
            if (hangOrdinaryWrite) {
              const committed = authEngine.proposeState("viewer:alice", input);
              return new Promise<ProposeStateOutcome>((resolve) => {
                releaseHangingOrdinaryWrite = () => resolve(committed);
              });
            }
            return Promise.resolve(authEngine.proposeState("viewer:alice", input));
          },
          sendAction(input) {
            if (input.saveOperations) {
              lastActionSaveOpId = input.saveOperations.operationId;
            }
            if (hangAction) {
              const committed = authEngine.emitAction("viewer:alice", input);
              return new Promise<EmitActionOutcome>((resolve) => {
                releaseHangingAction = () => resolve(committed);
              });
            }
            return Promise.resolve(authEngine.emitAction("viewer:alice", input));
          },
          atomicSaveWithAction: true,
        },
      });

      const initReceipts: BridgeStateReceipt[] = [];
      const writeReceipts: BridgeStateReceipt[] = [];
      const actionReceipts: BridgeResultReceipt[] = [];
      const s = engineRuntime.createSurface({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        catalog: RAFT_UI_CATALOG,
        adapters: { state: true, action: true, navigation: false },
        host: { now: () => 1_000 },
      });
      const r1 = s.setSource({ revision: 1, source: guestSource, finished: true });
      const initId = r1.effects.find((e) => e.type === "initState")!.operationId;
      bridge.onResult(
        r1 as unknown as BridgeFrameResultLike,
        "source",
        { revisionSpace: "authority", sourceRevision: 1, surface: s },
      );
      bridge.adapters.proposeState(r1.effects[0] as BridgeStateEffect, (rec) => {
        initReceipts.push(rec);
        s.applyState(rec as Parameters<typeof s.applyState>[0]);
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(initReceipts).toEqual([expect.objectContaining({ type: "uncertain", operationId: initId })]);

      // Control (`CAS-off`): weak own-viewer `origin` without CAS returns `null` and keeps `initId` uncertain for same-ID reconciliation!
      expect(
        bridge.applyPush({
          identity: IDENTITY,
          revision: 1,
          state: { count: 0 },
          origin: { actorId: "viewer:alice", operationId: initId },
        }),
      ).toBeNull();
      expect(initReceipts).toHaveLength(1);
      expect(bridge.session.inFlightStatus).toBe("uncertain");

      const retryInitRes = bridge.retryUncertainWriteWithStatus();
      expect(retryInitRes).toEqual({ ok: true, id: initId, attempts: 2 });
      await new Promise((r) => setTimeout(r, 15));
      expect(initReceipts.at(-1)).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "snapshot",
        operationId: initId,
        revision: 1,
        state: { count: 0 },
      });

      // Ordinary write (`!track.isInit`) with own-viewer `origin` + `monotonicCasGuaranteed: true` MUST NOT settle or fabricate `accepted`!
      hangOrdinaryWrite = true;
      const [incBtn] = findButtons(s.current()!.tree as unknown as readonly unknown[]);
      const clickInc = s.dispatch({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        epoch: s.current()!.envelope.runtimeEpoch,
        frameRevision: s.current()!.envelope.frameRevision,
        nodeId: incBtn!.i,
        name: "click",
        handler: incBtn!.e.click!.h,
        args: [],
      });
      const writeOpId = clickInc.effects.find((e) => e.type === "proposeState")!.operationId;
      bridge.notifyTrustedGesture();
      bridge.onResult(
        clickInc as unknown as BridgeFrameResultLike,
        "dispatch",
        { revisionSpace: "authority", sourceRevision: 1, surface: s },
      );
      bridge.adapters.proposeState(clickInc.effects[0] as BridgeStateEffect, (rec) => {
        writeReceipts.push(rec);
        s.applyState(rec as Parameters<typeof s.applyState>[0]);
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(writeReceipts).toEqual([expect.objectContaining({ type: "uncertain", operationId: writeOpId })]);

      expect(
        bridge.applyPush({
          identity: IDENTITY,
          revision: 2,
          state: { count: 1 },
          monotonicCasGuaranteed: true,
          origin: { actorId: "viewer:alice", operationId: writeOpId },
        }),
      ).toBeNull();
      expect(writeReceipts).toHaveLength(1);
      expect(bridge.session.inFlightStatus).toBe("uncertain");

      releaseHangingOrdinaryWrite();
      await new Promise((r) => setTimeout(r, 10));
      expect(writeReceipts.at(-1)).toEqual({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: 1,
        type: "accepted",
        operationId: writeOpId,
        revision: 2,
        state: { count: 1 },
      });

      // Action `saveOperations` (`inFlightAction`) with own-viewer `origin` + `monotonicCasGuaranteed: true` MUST NOT settle!
      hangAction = true;
      const [, saveSubmitBtn] = findButtons(s.current()!.tree as unknown as readonly unknown[]);
      const clickSubmit = s.dispatch({
        surfaceId: IDENTITY.surfaceId,
        surfaceGeneration: IDENTITY.surfaceGeneration,
        epoch: s.current()!.envelope.runtimeEpoch,
        frameRevision: s.current()!.envelope.frameRevision,
        nodeId: saveSubmitBtn!.i,
        name: "click",
        handler: saveSubmitBtn!.e.click!.h,
        args: [],
      });
      bridge.notifyTrustedGesture();
      bridge.onResult(
        clickSubmit as unknown as BridgeFrameResultLike,
        "dispatch",
        { revisionSpace: "authority", sourceRevision: 1, surface: s },
      );
      for (const eff of clickSubmit.effects) {
        if (eff.type === "proposeState") {
          bridge.adapters.proposeState(eff as BridgeStateEffect, (rec) => {
            writeReceipts.push(rec);
            s.applyState(rec as Parameters<typeof s.applyState>[0]);
          });
        } else if (eff.type === "emitAction") {
          bridge.adapters.emitAction!(eff as BridgeActionEffect, (rec) => {
            actionReceipts.push(rec);
            if (!rec.uncertain) {
              s.applyResult(rec as Parameters<typeof s.applyResult>[0]);
            }
          });
        }
      }
      await new Promise((r) => setTimeout(r, 25));
      expect(actionReceipts).toEqual([
        expect.objectContaining({ uncertain: true, status: "uncertain: RESULT_UNCONFIRMED" }),
      ]);
      const committedSnap = authEngine.readSnapshot("viewer:alice", IDENTITY);
      expect(committedSnap).toMatchObject({ kind: "snapshot", revision: 3 });

      // Push with own-viewer `origin` naming `lastActionSaveOpId` + `monotonicCasGuaranteed: true` stays suppressed and never settles inFlightAction!
      expect(lastActionSaveOpId.length).toBeGreaterThan(0);
      expect(
        bridge.applyPush({
          identity: IDENTITY,
          revision: 3,
          state: { count: 11 },
          monotonicCasGuaranteed: true,
          origin: { actorId: "viewer:alice", operationId: lastActionSaveOpId },
        }),
      ).toBeNull();
      expect(actionReceipts).toHaveLength(1);

      releaseHangingAction();
      await new Promise((r) => setTimeout(r, 15));
      expect(actionReceipts).toEqual([
        expect.objectContaining({ uncertain: true, status: "uncertain: RESULT_UNCONFIRMED" }),
        expect.objectContaining({ status: "queued for the agent" }),
      ]);

      s.dispose();
      bridge.dispose();
    }
  });
});
