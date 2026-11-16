// StateReceipt "withdrawn": the HOST took a local edit back before it left the host (its
// own queue dropped it; it was never sent to the server). It is not an answer of the
// server: the session withdraws the named edit and the ones made on it, with the
// receipt's reason, and leaves a request that is in flight ahead of it alone.
import { beforeAll, describe, expect, it } from "vitest";
import { DROP_REASONS, UNSPECIFIED_DROP_REASON, isDropReason, prepare } from "../src/index";
import type { DroppedReason, Effect, FrameResult, Prepared, StateOperation, StateReceipt, Surface } from "../src/index";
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
const proposal = (result: FrameResult) => result.effects.find((e): e is Extract<Effect, { type: "proposeState" }> => e.type === "proposeState");
const text = (surface: Surface) => allText(surface.current()!.tree);
const set = (value: number): StateOperation[] => [{ op: "set", key: "v", value }];
/** A finished surface on confirmed { v: 0 } at revision 2, with `edits` local edits: the first is in flight, the others wait. */
function edited(edits: number) {
  const surface = surfaceOf(prepared, { initialState: { revision: 2, state: { v: 0 } } });
  surface.setSource({ revision: 1, finished: true, source: ONE });
  const sent = proposal(click(surface, "v"))!;
  for (let i = 1; i < edits; i++) click(surface, "v");
  const ids = surface.pendingOperations().map((p) => p.operationId);
  expect(ids).toHaveLength(edits);
  expect(ids[0]).toBe(sent.operationId);
  return { surface, sent, ids };
}
const withdrawn = (operationId: string, reason: DroppedReason, more: Partial<Extract<StateReceipt, { type: "withdrawn" }>> = {}): StateReceipt => ({ type: "withdrawn", operationId, reason, revision: 2, state: { v: 0 }, ...more });
const dropped = (result: FrameResult) => (result.droppedOperations ?? []).map((d) => [d.operationId, d.reason]);
const tracked = (surface: Surface) => surface.pendingOperations().map((p) => [p.operationId, p.sent]);

describe.each(DROP_REASONS)('a queued edit withdrawn by the host, reason "%s"', (reason) => {
  it("the named edit and the one made on it go, with that reason and the host's draft; the edit in flight ahead of them is untouched; nothing says denied", () => {
    const { surface, ids } = edited(3);
    const result = surface.applyState(withdrawn(ids[1]!, reason, { draftOperations: set(2) }));
    expect(result.droppedOperations).toEqual([
      { operationId: ids[1], operations: set(2), reason, draftOperations: set(2) },
      { operationId: ids[2], operations: set(3), reason },
    ]);
    // Words for a log; never a denial, never the server's refusal.
    expect(codes(result)).toEqual(["STATE_CONFLICT"]);
    expect(result.diagnostics[0]!.message).toContain("the host withdrew");
    expect(result.diagnostics.some((d) => d.code === "STATE_DENIED")).toBe(false);
    expect(result.effects).toEqual([]);
    // The in-flight request is still the one that is out, and its edit is still shown.
    expect(tracked(surface)).toEqual([[ids[0], true]]);
    expect(text(surface)).toBe("v v 1");
    expect(surface.current()!.envelope.stateRevision).toBe(2);
    surface.dispose();
  });

  it("then the in-flight one is answered by its own receipt: accepted, or conflict", () => {
    const a = edited(3);
    a.surface.applyState(withdrawn(a.ids[1]!, reason));
    const accepted = a.surface.applyState({ type: "accepted", operationId: a.sent.operationId, revision: 3, state: { v: 1 } });
    expect([codes(accepted), accepted.droppedOperations, tracked(a.surface), text(a.surface)]).toEqual([[], undefined, [], "v v 1"]);
    a.surface.dispose();

    const b = edited(3);
    b.surface.applyState(withdrawn(b.ids[1]!, reason));
    const conflict = b.surface.applyState({ type: "conflict", operationId: b.sent.operationId, revision: 9, state: { v: 90 } });
    // Its own outcome, with its own reason; the withdrawn ones are not handed back again.
    expect(dropped(conflict)).toEqual([[b.ids[0], "conflict"]]);
    expect(text(b.surface)).toBe("v v 90");
    b.surface.dispose();
  });

  it("the other order: the in-flight one is answered first, the next edit is handed over, and THAT one is withdrawn (it never left the host)", () => {
    const { surface, sent, ids } = edited(3);
    const accepted = surface.applyState({ type: "accepted", operationId: sent.operationId, revision: 3, state: { v: 1 } });
    expect(proposal(accepted)!.operationId).toBe(ids[1]);
    expect(tracked(surface)).toEqual([[ids[1], true], [ids[2], false]]);
    const result = surface.applyState(withdrawn(ids[1]!, reason, { revision: 3, state: { v: 1 }, draftOperations: set(2) }));
    expect(dropped(result)).toEqual([[ids[1], reason], [ids[2], reason]]);
    expect(result.droppedOperations![0]!.draftOperations).toEqual(set(2));
    expect(result.diagnostics.some((d) => d.code === "STATE_DENIED")).toBe(false);
    // Nothing is out any more: no answer will come for it, and the next edit is sent at once.
    expect(tracked(surface)).toEqual([]);
    expect(text(surface)).toBe("v v 1");
    expect(proposal(click(surface, "v"))).toMatchObject({ baseRevision: 3, operations: set(2) });
    // A late answer for the withdrawn id is not waited for.
    expect(codes(surface.applyState({ type: "accepted", operationId: ids[1]!, revision: 4, state: { v: 2 } }))).toEqual(["STALE_RECEIPT"]);
    surface.dispose();
  });
});

describe("the confirmed state a withdrawn receipt carries", () => {
  it("newer than the surface's: taken as a confirmed state from elsewhere and drawn; the in-flight edit loses its overlay (concurrent-state) and is still waited for", () => {
    const { surface, sent, ids } = edited(3);
    const result = surface.applyState(withdrawn(ids[1]!, "source-switched", { revision: 5, state: { v: 50 } }));
    expect(dropped(result)).toEqual([[ids[1], "source-switched"], [ids[2], "source-switched"], [ids[0], "concurrent-state"]]);
    expect(text(surface)).toBe("v v 50");
    expect(surface.current()!.envelope.stateRevision).toBe(5);
    expect(result.diagnostics.some((d) => d.code === "STATE_DENIED")).toBe(false);
    // Still tracked: a new edit waits behind it, and its own late receipt is reconciled, not unknown.
    expect(click(surface, "v").effects).toEqual([]);
    const late = surface.applyState({ type: "accepted", operationId: sent.operationId, revision: 6, state: { v: 1 } });
    expect(codes(late).includes("STALE_RECEIPT")).toBe(false);
    surface.dispose();
  });

  it("the same revision, or an older one, moves nothing back: only the overlay of what was withdrawn goes", () => {
    for (const [revision, state] of [[2, { v: 0 }], [1, { v: 99 }], [0, {}]] as const) {
      const { surface, ids } = edited(2);
      const result = surface.applyState(withdrawn(ids[1]!, "concurrent-state", { revision, state }));
      expect(dropped(result)).toEqual([[ids[1], "concurrent-state"]]);
      expect([text(surface), surface.current()!.envelope.stateRevision]).toEqual(["v v 1", 2]);
      expect(tracked(surface)).toEqual([[ids[0], true]]);
      surface.dispose();
    }
  });

  it("a receipt without a usable revision or state is not a receipt: nothing is withdrawn", () => {
    const { surface, ids } = edited(2);
    for (const bad of [{ revision: -1 }, { revision: 1.5 }, { state: null as never }, { state: [] as never }]) {
      const result = surface.applyState(withdrawn(ids[1]!, "denied", bad));
      expect(codes(result)).toEqual(["STALE_RECEIPT"]);
      expect(result.droppedOperations).toBeUndefined();
    }
    expect(tracked(surface)).toEqual([[ids[0], true], [ids[1], false]]);
    surface.dispose();
  });
});

describe("a withdrawn receipt that names nothing that waits", () => {
  it("a repeated receipt is idempotent: STALE_RECEIPT, nothing handed back twice, nothing moved", () => {
    const { surface, ids } = edited(3);
    const first = surface.applyState(withdrawn(ids[1]!, "conflict"));
    expect(dropped(first)).toHaveLength(2);
    const before = [text(surface), tracked(surface), surface.current()!.envelope.frameRevision];
    for (let i = 0; i < 3; i++) {
      const again = surface.applyState(withdrawn(ids[1]!, "conflict", { revision: 7, state: { v: 70 } }));
      expect(codes(again)).toEqual(["STALE_RECEIPT"]);
      expect(again.droppedOperations).toBeUndefined();
      expect(again.changed).toBe(false);
    }
    // Also the edit that went WITH it (it is not waiting either).
    expect(codes(surface.applyState(withdrawn(ids[2]!, "conflict")))).toEqual(["STALE_RECEIPT"]);
    expect([text(surface), tracked(surface), surface.current()!.envelope.frameRevision]).toEqual(before);
    surface.dispose();
  });

  it("an id this surface never had: STALE_RECEIPT; its state is not taken either (a snapshot is the way to send one)", () => {
    const { surface, ids } = edited(2);
    const result = surface.applyState(withdrawn("not-an-operation", "denied", { revision: 9, state: { v: 9 } }));
    expect(codes(result)).toEqual(["STALE_RECEIPT"]);
    expect(result.droppedOperations).toBeUndefined();
    expect([text(surface), tracked(surface)]).toEqual(["v v 2", [[ids[0], true], [ids[1], false]]]);
    surface.dispose();
  });

  it("the request whose overlay a newer state already took: the host says it never left, so it stops being waited for; nothing is handed back again", () => {
    const { surface, sent, ids } = edited(2);
    expect(dropped(surface.applyState({ type: "snapshot", revision: 5, state: { v: 50 } }))).toEqual(ids.map((id) => [id, "concurrent-state"]));
    // Still out (unanswered): a new edit waits.
    expect(click(surface, "v").effects).toEqual([]);
    const result = surface.applyState(withdrawn(sent.operationId, "concurrent-state", { revision: 5, state: { v: 50 } }));
    expect([codes(result), result.droppedOperations]).toEqual([[], undefined]);
    // Released: the waiting edit goes out with this very result.
    expect(proposal(result)).toMatchObject({ baseRevision: 5, operations: set(51) });
    surface.dispose();
  });
});

describe("the reason and the draft are the host's words: passed on, not interpreted", () => {
  it("a reason outside the four is handed on as it is (typed: no cast); isDropReason says it is not a known one; nothing becomes a guess", () => {
    for (const given of ["superseded-by-policy", "x", "x".repeat(64), "DENIED"]) {
      const { surface, ids } = edited(2);
      // A string is a DroppedReason: the receipt is written without a cast.
      const result = surface.applyState(withdrawn(ids[1]!, given));
      expect(dropped(result)).toEqual([[ids[1], given]]);
      expect(isDropReason(result.droppedOperations![0]!.reason)).toBe(false);
      expect(result.diagnostics.some((d) => d.code === "STATE_DENIED")).toBe(false);
      surface.dispose();
    }
  });

  it("a reason that is not a string of 1 to 64 units (a broken host) is \"unspecified\", and the edit is still withdrawn", () => {
    // Outside the type on purpose: what a host that does not keep to it could send.
    const broken: unknown[] = ["", "x".repeat(65), undefined, null, 7, { reason: "denied" }, ["denied"]];
    for (const given of broken) {
      const { surface, ids } = edited(2);
      const receipt = { type: "withdrawn", operationId: ids[1]!, reason: given, revision: 2, state: { v: 0 } } as unknown as StateReceipt;
      const result = surface.applyState(receipt);
      expect(dropped(result)).toEqual([[ids[1], UNSPECIFIED_DROP_REASON]]);
      expect(isDropReason(UNSPECIFIED_DROP_REASON)).toBe(false);
      expect(tracked(surface)).toEqual([[ids[0], true]]);
      surface.dispose();
    }
  });

  it("draftOperations: a list of operations is copied to the named entry; anything else is left out (the entry's own operations are there)", () => {
    const { surface, ids } = edited(2);
    const draft = [{ op: "set", key: "v", value: 2 }, { op: "set", key: "note", value: "kept by the host" }] as StateOperation[];
    const result = surface.applyState(withdrawn(ids[1]!, "source-switched", { draftOperations: draft }));
    expect(result.droppedOperations![0]!.draftOperations).toEqual(draft);
    expect(result.droppedOperations![0]!.draftOperations).not.toBe(draft);
    surface.dispose();
    for (const bad of ["v=2", [{ op: "delete", key: "v" }], [null], Array.from({ length: 257 }, () => ({ op: "set", key: "v", value: 1 }))]) {
      const s = edited(2);
      const r = s.surface.applyState(withdrawn(s.ids[1]!, "source-switched", { draftOperations: bad as never }));
      expect(r.droppedOperations).toEqual([{ operationId: s.ids[1], operations: set(2), reason: "source-switched" }]);
      s.surface.dispose();
    }
  });
});
