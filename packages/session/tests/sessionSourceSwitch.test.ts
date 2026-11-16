// Shared-state requests across a source switch (architect's review of 51fd54e), beside
// the vectors: (1) a retry is byte-identical to the first send, (2) the old request's
// late receipt in each variant, with and without the fence, (3) unsent writes of the old
// program are withdrawn. Before the fix: OutRequest did not keep the envelope, so a
// retry after the switch said sourceRevision 2; and startRevision left the old queue,
// so the old program's waiting writes went out under the new program.
import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "../src/index";
import type { Effect, Prepared, StateReceipt } from "../src/index";
import { allText, click, codes, surfaceOf } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

const ONE = `export default function A() {
  const [v, setV] = useSharedState("v", 0);
  return <Stack><Button onClick={() => setV(v + 1)}>v</Button><Text> v {v}</Text></Stack>;
}
`;
const TWO = `export default function B() {
  const [v, setV] = useSharedState("v", 0);
  return <Stack><Button onClick={() => setV(v + 10)}>t</Button><Text> two {v}</Text></Stack>;
}
`;
const proposals = (effects: readonly Effect[]) => effects.filter((e): e is Extract<Effect, { type: "proposeState" }> => e.type === "proposeState");
const text = (surface: { current(): { tree: Parameters<typeof allText>[0] } | null }) => allText(surface.current()!.tree);

function sentAtOne(options: Parameters<typeof surfaceOf>[1] = {}) {
  const surface = surfaceOf(prepared, { surfaceGeneration: 7, initialState: { revision: 2, state: { v: 0 } }, ...options });
  surface.setSource({ revision: 1, finished: true, source: ONE });
  const first = click(surface, "v");
  const [sent] = proposals(first.effects);
  return { surface, sent: sent!, wire: JSON.stringify(sent) };
}

describe("a request that is out when the source is replaced", () => {
  it("(1) retryState after the switch emits the effect of the first send, byte for byte (sourceRevision 1, the generation, id, base, body)", () => {
    const { surface, sent, wire } = sentAtOne();
    expect(sent).toEqual({ type: "proposeState", surfaceId: sent.surfaceId, surfaceGeneration: 7, sourceRevision: 1, operationId: sent.operationId, baseRevision: 2, operations: [{ op: "set", key: "v", value: 1 }] });
    surface.applyState({ type: "uncertain", operationId: sent.operationId });

    const switched = surface.setSource({ revision: 2, finished: true, source: TWO });
    expect(codes(switched)).toEqual(["STATE_CONFLICT"]);
    expect(switched.diagnostics[0]!.message).toContain("the source changed from revision 1 to 2");
    expect(switched.droppedOperations).toEqual([{ operationId: sent.operationId, operations: [{ op: "set", key: "v", value: 1 }], reason: "source-switched" }]);
    expect(switched.effects).toEqual([]);
    // The new program shows the confirmed value, not the old program's unconfirmed one.
    expect(text(surface)).toBe("t two 0");
    expect(switched.uncertain).toEqual({ operationId: sent.operationId, attempts: 1, withdrawn: true });
    expect(surface.current()!.envelope.sourceRevision).toBe(2);

    const again = surface.retryState();
    expect(again.effects).toHaveLength(1);
    expect(JSON.stringify(again.effects[0])).toBe(wire);
    // And once more, after a third source and another lost answer.
    surface.applyState({ type: "uncertain", operationId: sent.operationId });
    surface.setSource({ revision: 3, finished: true, source: ONE });
    expect(JSON.stringify(surface.retryState().effects[0])).toBe(wire);
    expect(surface.uncertainOperation()).toBe(null);
    surface.dispose();
  });

  it("(1b) a retry never mutates what was frozen: the host changing the effect it was handed changes nothing", () => {
    const { surface, sent, wire } = sentAtOne();
    sent.operations[0]!.value = 999;
    (sent as { sourceRevision: number }).sourceRevision = 55;
    surface.applyState({ type: "uncertain", operationId: sent.operationId });
    expect(JSON.stringify(surface.retryState().effects[0])).toBe(wire);
    surface.dispose();
  });

  const variants: [string, (id: string) => StateReceipt, { codes: string[]; text: string; revision: number; sends: number }][] = [
    ["accepted", (id) => ({ type: "accepted", operationId: id, revision: 3, state: { v: 1 } }), { codes: ["STATE_CONFLICT"], text: "t two 1", revision: 3, sends: 0 }],
    ["conflict", (id) => ({ type: "conflict", operationId: id, revision: 3, state: { v: 40 } }), { codes: ["STATE_CONFLICT"], text: "t two 40", revision: 3, sends: 0 }],
    ["denied", (id) => ({ type: "denied", operationId: id, code: "FORBIDDEN" }), { codes: [], text: "t two 10", revision: 2, sends: 1 }],
  ];
  it.each(variants)("(2) the old request's late %s receipt: no rollback, no old write revived, the new program goes on", (_name, receipt, expected) => {
    const { surface, sent } = sentAtOne();
    surface.setSource({ revision: 2, finished: true, source: TWO });
    // The new program's own write waits behind the request that is still out.
    const queued = click(surface, "t");
    expect([queued.effects, text(surface), surface.pendingOperations().map((p) => [p.sent, p.operations[0]!.value])]).toEqual([[], "t two 10", [[false, 10]]]);

    const late = surface.applyState(receipt(sent.operationId));
    expect(codes(late)).toEqual(expected.codes);
    expect(text(surface)).toBe(expected.text);
    const out = proposals(late.effects);
    expect(out).toHaveLength(expected.sends);
    // Whatever goes out now is the NEW program's request under its own id.
    for (const effect of out) expect(effect).toMatchObject({ sourceRevision: 2, baseRevision: 2, operations: [{ op: "set", key: "v", value: 10 }] });
    for (const effect of out) expect(effect.operationId).not.toBe(sent.operationId);
    // Nothing of the old program is pending, and the old id is not waited for any more.
    expect(surface.pendingOperations().every((p) => p.operationId !== sent.operationId && p.operations[0]!.value !== 1)).toBe(true);
    expect(codes(surface.applyState(receipt(sent.operationId)))).toEqual(["STALE_RECEIPT"]);
    expect(text(surface)).toBe(expected.text);
    // An older snapshot never moves the state back.
    expect(codes(surface.applyState({ type: "snapshot", revision: 1, state: { v: -5 } }))).toEqual(["STALE_RECEIPT"]);
    expect(text(surface)).toBe(expected.text);
    if (expected.sends === 0) {
      const next = proposals(click(surface, "t").effects);
      expect(next).toMatchObject([{ sourceRevision: 2, baseRevision: expected.revision }]);
    }
    surface.dispose();
  });

  it("(2, fence) with the declared guarantee a newer snapshot after the switch releases the old request; its late receipt is reconciled only", () => {
    const { surface, sent } = sentAtOne({ stateGuarantees: { revisionFence: true } });
    surface.setSource({ revision: 2, finished: true, source: TWO });
    expect(proposals(click(surface, "t").effects)).toEqual([]); // still blocked: nothing proves the old request is over
    const snapshot = surface.applyState({ type: "snapshot", revision: 5, state: { v: 7 } });
    expect([codes(snapshot), text(surface)]).toEqual([["STATE_CONFLICT"], "t two 7"]);
    const next = proposals(click(surface, "t").effects);
    expect(next).toMatchObject([{ sourceRevision: 2, baseRevision: 5, operations: [{ op: "set", key: "v", value: 17 }] }]);
    // The old request's answer arrives at last: an older state. Nothing moves.
    const late = surface.applyState({ type: "accepted", operationId: sent.operationId, revision: 3, state: { v: 1 } });
    expect([codes(late), late.effects, text(surface), surface.pendingOperations().length]).toEqual([[], [], "t two 17", 1]);
    surface.dispose();
  });

  it("(2, without the fence) a newer snapshot after the switch releases nothing: the old request still blocks until its own answer", () => {
    const { surface, sent } = sentAtOne();
    surface.setSource({ revision: 2, finished: true, source: TWO });
    surface.applyState({ type: "snapshot", revision: 5, state: { v: 7 } });
    expect(proposals(click(surface, "t").effects)).toEqual([]);
    const answered = surface.applyState({ type: "conflict", operationId: sent.operationId, revision: 5, state: { v: 7 } });
    expect(proposals(answered.effects)).toMatchObject([{ sourceRevision: 2, baseRevision: 5, operations: [{ op: "set", key: "v", value: 17 }] }]);
    surface.dispose();
  });

  it("(3) writes of the old program that were not sent are withdrawn at the switch and are never sent", () => {
    const { surface, sent } = sentAtOne();
    click(surface, "v");
    click(surface, "v");
    expect(surface.pendingOperations().map((p) => [p.sent, p.operations[0]!.value])).toEqual([[true, 1], [false, 2], [false, 3]]);
    const all: Effect[] = [];
    const switched = surface.setSource({ revision: 2, finished: true, source: TWO });
    all.push(...switched.effects);
    expect(codes(switched)).toEqual(["STATE_CONFLICT"]);
    expect(switched.droppedOperations!.map((p) => p.operations[0]!.value)).toEqual([1, 2, 3]);
    expect(surface.pendingOperations()).toEqual([]);
    expect(text(surface)).toBe("t two 0");
    const accepted = surface.applyState({ type: "accepted", operationId: sent.operationId, revision: 3, state: { v: 1 } });
    all.push(...accepted.effects);
    expect([codes(accepted), text(surface)]).toEqual([[], "t two 1"]);
    expect(proposals(all)).toEqual([]);
    surface.dispose();
  });

  it("(3, streamed) the first segment of a new revision withdraws them too; the same revision arriving again does not", () => {
    const { surface, sent } = sentAtOne();
    click(surface, "v");
    // More of the SAME finished revision: a duplicate, nothing is withdrawn.
    expect(surface.setSource({ revision: 1, finished: true, source: ONE }).droppedOperations).toBeUndefined();
    expect(surface.pendingOperations()).toHaveLength(2);
    const first = surface.appendSource({ revision: 2, offset: 0, text: TWO.slice(0, 40) });
    expect(first.droppedOperations!.map((p) => p.operations[0]!.value)).toEqual([1, 2]);
    expect(surface.pendingOperations()).toEqual([]);
    // The rest of the stream withdraws nothing more.
    expect(surface.appendSource({ revision: 2, offset: 40, text: TWO.slice(40) }).droppedOperations).toBeUndefined();
    const done = surface.finishSource({ revision: 2 });
    expect([done.status, proposals(done.effects), text(surface)]).toEqual(["ready", [], "t two 0"]);
    expect(surface.uncertainOperation()).toBe(null);
    expect(codes(surface.applyState({ type: "denied", operationId: sent.operationId, code: "X" }))).toEqual([]);
    surface.dispose();
  });
});
