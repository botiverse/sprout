// Ruling 5 in the session, beside the vectors (protocol/vectors/session-semantic.json):
// the uncertain request as data, the retry's body after its overlay was withdrawn, and
// what an `uncertain` for another id does.
import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "../src/index";
import type { Effect, Prepared } from "../src/index";
import { allText, click, codes, surfaceOf } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

const SOURCE = `export default function A() {
  const [v, setV] = useSharedState("v", 0);
  return <Stack><Button onClick={() => setV(v + 1)}>v</Button><Text> v {v}</Text></Stack>;
}
`;
const proposals = (effects: readonly Effect[]) => effects.filter((e): e is Extract<Effect, { type: "proposeState" }> => e.type === "proposeState");

describe("a request without an answer", () => {
  it("is kept with its id and body while a newer snapshot withdraws its overlay; a retry sends that body, not a recomputed one", () => {
    const surface = surfaceOf(prepared, { initialState: { revision: 2, state: { v: 0 } } });
    surface.setSource({ revision: 1, finished: true, source: SOURCE });
    const [sent] = proposals(click(surface, "v").effects);
    expect(surface.uncertainOperation()).toBe(null);
    expect(surface.retryState()).toMatchObject({ effects: [], diagnostics: [] });

    const lost = surface.applyState({ type: "uncertain", operationId: sent!.operationId });
    expect(lost.uncertain).toEqual({ operationId: sent!.operationId, attempts: 1, withdrawn: false });
    expect(surface.uncertainOperation()).toEqual({ operationId: sent!.operationId, baseRevision: 2, operations: [{ op: "set", key: "v", value: 1 }], attempts: 1, withdrawn: false });

    // Someone else's state: the overlay goes, the request does not (no fence was declared).
    const other = surface.applyState({ type: "snapshot", revision: 3, state: { v: 40 } });
    expect([codes(other), allText(surface.current()!.tree), other.uncertain]).toEqual([["STATE_CONFLICT"], "v v 40", { operationId: sent!.operationId, attempts: 1, withdrawn: true }]);
    expect(surface.pendingOperations()).toEqual([]);
    // The retry is the request as it was sent: expected revision 2, v = 1. It will conflict on the server; that is its answer.
    const again = surface.retryState();
    expect(proposals(again.effects)).toEqual([sent]);
    expect(again.uncertain).toBeUndefined();
    // Lost again, then answered.
    expect(surface.applyState({ type: "uncertain", operationId: sent!.operationId, reason: "502" }).uncertain).toMatchObject({ attempts: 2 });
    const end = surface.applyState({ type: "conflict", operationId: sent!.operationId, revision: 3, state: { v: 40 } });
    expect([codes(end), end.uncertain, allText(surface.current()!.tree)]).toEqual([[], undefined, "v v 40"]);
    expect(proposals(click(surface, "v").effects)).toMatchObject([{ baseRevision: 3, operations: [{ op: "set", key: "v", value: 41 }] }]);
    surface.dispose();
  });

  it("an uncertain for an id that is not out is a stale receipt and holds nothing; with the fence, one for a released id is ignored", () => {
    const surface = surfaceOf(prepared, { initialState: { revision: 2, state: { v: 0 } }, stateGuarantees: { revisionFence: true } });
    surface.setSource({ revision: 1, finished: true, source: SOURCE });
    expect(codes(surface.applyState({ type: "uncertain", operationId: "nobody" }))).toEqual(["STALE_RECEIPT"]);
    const [sent] = proposals(click(surface, "v").effects);
    // Released by the fence before the transport gave up.
    expect(surface.applyState({ type: "snapshot", revision: 5, state: { v: 9 } }).uncertain).toBeUndefined();
    const late = surface.applyState({ type: "uncertain", operationId: sent!.operationId });
    expect([codes(late), late.uncertain]).toEqual([[], undefined]);
    // A late denial of the released request changes nothing either.
    expect(surface.applyState({ type: "denied", operationId: sent!.operationId, code: "X" })).toMatchObject({ diagnostics: [], changed: false });
    expect(allText(surface.current()!.tree)).toBe("v v 9");
    surface.dispose();
  });
});
