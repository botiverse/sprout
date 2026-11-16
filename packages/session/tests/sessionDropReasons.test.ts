/// <reference types="node" />
// FrameResult.droppedOperations: every entry says WHY the local edit was withdrawn
// (DroppedOperation.reason), fixed where the session decides to drop it. Each reason from
// its real path; the reason is not the server's verdict on a request that is in flight.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { DROP_REASONS, SESSION_DROP_REASONS, UNSPECIFIED_DROP_REASON, droppedReasonOf, isDropReason, prepare } from "../src/index";
import type { DropReason, DroppedOperation, DroppedReason, Effect, SessionDropReason, FrameResult, Prepared } from "../src/index";
import { allText, click, codes, surfaceOf } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

const ONE = `export default function A() {
  const [v, setV] = useSharedState("v", 0);
  return <Stack><Button onClick={() => setV(v + 1)}>v</Button><Button onClick={() => raft.reply("go")}>say</Button><Text> v {v}</Text></Stack>;
}
`;
const TWO = `export default function B() {
  const [v, setV] = useSharedState("v", 0);
  return <Stack><Button onClick={() => setV(v + 10)}>t</Button><Text> two {v}</Text></Stack>;
}
`;
const proposal = (result: FrameResult) => result.effects.find((e): e is Extract<Effect, { type: "proposeState" }> => e.type === "proposeState");
const text = (surface: { current(): { tree: Parameters<typeof allText>[0] } | null }) => allText(surface.current()!.tree);
/** A finished surface with `edits` local edits: the first was handed to the host (in flight), the others wait behind it. */
function edited(edits: number) {
  const surface = surfaceOf(prepared, { initialState: { revision: 2, state: { v: 0 } } });
  surface.setSource({ revision: 1, finished: true, source: ONE });
  const sent = proposal(click(surface, "v"))!;
  for (let i = 1; i < edits; i++) expect(click(surface, "v").effects).toEqual([]);
  const ids = surface.pendingOperations().map((p) => p.operationId);
  expect(ids).toHaveLength(edits);
  expect(ids[0]).toBe(sent.operationId);
  expect(surface.pendingOperations().map((p) => p.sent)).toEqual([true, ...Array.from({ length: edits - 1 }, () => false)]);
  return { surface, sent, ids };
}
const reasons = (result: FrameResult) => (result.droppedOperations ?? []).map((d) => [d.operationId, d.reason]);

describe("DroppedOperation.reason: each reason from its real path", () => {
  it('"source-switched": another source revision; the in-flight edit and the ones never handed over are all in the list, and the in-flight one still gets its own answer', () => {
    const { surface, sent, ids } = edited(3);
    const switched = surface.setSource({ revision: 2, finished: true, source: TWO });
    // One list: an id the host already holds (in flight) and two it never saw.
    expect(reasons(switched)).toEqual(ids.map((id) => [id, "source-switched"]));
    expect(switched.droppedOperations!.map((d) => d.operations)).toEqual([[{ op: "set", key: "v", value: 1 }], [{ op: "set", key: "v", value: 2 }], [{ op: "set", key: "v", value: 3 }]]);
    expect(text(surface)).toBe("t two 0");
    // The reason said why the local edit went, not what became of the request: its answer
    // comes for its own id, and it was saved. The two that were never sent have no answer to come.
    const answered = surface.applyState({ type: "accepted", operationId: sent.operationId, revision: 3, state: { v: 1 } });
    expect(codes(answered)).toEqual([]);
    expect(answered.droppedOperations).toBeUndefined();
    expect(text(surface)).toBe("t two 1");
    for (const id of ids.slice(1)) expect(codes(surface.applyState({ type: "accepted", operationId: id, revision: 9, state: { v: 9 } }))).toEqual(["STALE_RECEIPT"]);
    surface.dispose();
  });

  it('"concurrent-state": a newer snapshot from elsewhere; again the in-flight edit is listed and is answered later by its own receipt', () => {
    const { surface, sent, ids } = edited(2);
    const snapshot = surface.applyState({ type: "snapshot", revision: 5, state: { v: 40 } });
    expect(reasons(snapshot)).toEqual(ids.map((id) => [id, "concurrent-state"]));
    expect(text(surface)).toBe("vsay v 40");
    // Its real outcome: denied, as it turns out. Nothing is dropped a second time.
    const late = surface.applyState({ type: "denied", operationId: sent.operationId, code: "FORBIDDEN" });
    expect(late.droppedOperations).toBeUndefined();
    expect(codes(late)).toEqual([]);
    surface.dispose();
  });

  it('"concurrent-state": the state an action committed (applyResult) is a state from elsewhere too', () => {
    const { surface, ids } = edited(2);
    const request = click(surface, "say").effects.find((e): e is Extract<Effect, { type: "emitAction" }> => e.type === "emitAction")!;
    const result = surface.applyResult({ requestId: request.requestId, status: "done", committedStateRevision: 6, state: { v: 60 } });
    expect(reasons(result)).toEqual(ids.map((id) => [id, "concurrent-state"]));
    surface.dispose();
  });

  it('"concurrent-state": an accepted receipt whose state is not this surface\'s own next state: the LATER edits go, the accepted one is not in the list', () => {
    const { surface, sent, ids } = edited(3);
    const accepted = surface.applyState({ type: "accepted", operationId: sent.operationId, revision: 3, state: { v: 70 } });
    expect(reasons(accepted)).toEqual(ids.slice(1).map((id) => [id, "concurrent-state"]));
    expect(text(surface)).toBe("vsay v 70");
    surface.dispose();
  });

  it("an accepted receipt that IS the surface's own next state drops nothing", () => {
    const { surface, sent } = edited(3);
    const accepted = surface.applyState({ type: "accepted", operationId: sent.operationId, revision: 3, state: { v: 1 } });
    expect(accepted.droppedOperations).toBeUndefined();
    expect(surface.pendingOperations()).toHaveLength(2);
    surface.dispose();
  });

  it('"conflict": the answered edit and the edits behind it', () => {
    const { surface, sent, ids } = edited(3);
    const conflict = surface.applyState({ type: "conflict", operationId: sent.operationId, revision: 9, state: { v: 90 } });
    expect(reasons(conflict)).toEqual(ids.map((id) => [id, "conflict"]));
    surface.dispose();
  });

  it('"denied": the answered edit and the edits that depended on it', () => {
    const { surface, sent, ids } = edited(3);
    const denied = surface.applyState({ type: "denied", operationId: sent.operationId, code: "FORBIDDEN" });
    expect(reasons(denied)).toEqual(ids.map((id) => [id, "denied"]));
    expect(text(surface)).toBe("vsay v 0");
    surface.dispose();
  });

  it("all four of the session's own reasons were produced above (never \"source-unbound\", which only a host gives), and every entry of every such result has one", () => {
    const seen = new Set<string>();
    const take = (result: FrameResult) => {
      for (const entry of result.droppedOperations ?? []) {
        // What the session decides itself is always one of the four.
        expect(SESSION_DROP_REASONS as readonly string[]).toContain(entry.reason);
        expect(Object.keys(entry).sort()).toEqual(["operationId", "operations", "reason"]);
        if (isDropReason(entry.reason)) seen.add(entry.reason);
      }
    };
    let s = edited(2);
    take(s.surface.setSource({ revision: 2, finished: true, source: TWO }));
    s = edited(2);
    take(s.surface.applyState({ type: "snapshot", revision: 5, state: { v: 4 } }));
    s = edited(2);
    take(s.surface.applyState({ type: "conflict", operationId: s.sent.operationId, revision: 9, state: { v: 9 } }));
    s = edited(2);
    take(s.surface.applyState({ type: "denied", operationId: s.sent.operationId, code: "NO" }));
    expect([...seen].sort()).toEqual([...SESSION_DROP_REASONS].sort());
    expect(DROP_REASONS).toEqual([...SESSION_DROP_REASONS, "source-unbound"]);
  });
});

describe("the reason is data, decided where the drop is decided", () => {
  it("it does not follow the words of the diagnostic: a denial whose code reads like another drop's message is still \"denied\"", () => {
    for (const code of ["the source changed from revision 1 to 2", "the state changed to revision 9 from elsewhere", "STATE_CONFLICT", "conflict", ""]) {
      const { surface, sent, ids } = edited(2);
      const denied = surface.applyState({ type: "denied", operationId: sent.operationId, code });
      expect(reasons(denied), code).toEqual(ids.map((id) => [id, "denied"]));
      expect(codes(denied)).toEqual(["STATE_DENIED"]);
      surface.dispose();
    }
    // And the two drops that share a diagnostic CODE (STATE_CONFLICT) have their own reasons.
    const a = edited(1);
    const conflict = a.surface.applyState({ type: "conflict", operationId: a.sent.operationId, revision: 9, state: { v: 9 } });
    const b = edited(1);
    const snapshot = b.surface.applyState({ type: "snapshot", revision: 9, state: { v: 9 } });
    const c = edited(1);
    const switched = c.surface.setSource({ revision: 2, finished: true, source: TWO });
    expect([codes(conflict), codes(snapshot), codes(switched)]).toEqual([["STATE_CONFLICT"], ["STATE_CONFLICT"], ["STATE_CONFLICT"]]);
    expect([conflict, snapshot, switched].map((r) => r.droppedOperations![0]!.reason)).toEqual(["conflict", "concurrent-state", "source-switched"]);
  });

  it("in the source: drop() is the one place entries are made, every call gives a literal reason, each reason has a call, and nothing reads a diagnostic's message", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/surface.ts", import.meta.url)), "utf8");
    const calls = [...source.matchAll(/this\.drop\(([^;]*?),\s*"([a-z-]+)",\s*"(STATE_CONFLICT|STATE_DENIED)"/g)].map((m) => m[2]!);
    expect(source.match(/this\.drop\(/g)).toHaveLength(calls.length);
    // Besides drop() itself, ONE call hands back with a reason that is not the session's decision: the host's, from a "withdrawn" receipt, validated.
    expect(source.match(/this\.handBack\(/g)).toHaveLength(2);
    expect(source).toContain("const reason = droppedReasonOf(receipt.reason);");
    expect(source.match(/this\.handBack\(gone, reason, "STATE_CONFLICT"/g)).toHaveLength(1);
    expect(calls.sort()).toEqual(["concurrent-state", "concurrent-state", "conflict", "denied", "source-switched"]);
    for (const reason of calls) expect(DROP_REASONS).toContain(reason);
    // The list is written in drop() and nowhere else.
    expect(source.match(/\.dropped\.push\(/g)).toHaveLength(1);
    // No decision anywhere in the session is taken from the text of a diagnostic.
    for (const file of ["surface.ts", "sharedOps.ts", "coordinator.ts"]) {
      const text = readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), "utf8");
      expect(text.match(/diagnostics?(\[[^\]]*\]|\.at\([^)]*\))?!?\.message|\bd\.message\b/g) ?? [], file).toEqual([]);
    }
  });
});

describe("the type", () => {
  it("DropReason is the five known reasons (four the session gives, plus the host's 'source-unbound'); a dropped entry's reason is a DroppedReason: a switch over it needs a default, isDropReason narrows", () => {
    // Over the known reasons a switch is exhaustive (the compiler knows there is no sixth).
    const own = (reason: DropReason): string => {
      switch (reason) {
        case "source-switched":
          return "replaced by a new version";
        case "concurrent-state":
          return "the saved data changed";
        case "conflict":
          return "someone else's change came first";
        case "denied":
          return "not allowed";
        case "source-unbound":
          return "this interface cannot save now; the change was not sent";
      }
    };
    // Over an entry's reason it is NOT: a host's `withdrawn` receipt may have given another word.
    // @ts-expect-error -- not all code paths return a value: the switch has no default
    const withoutDefault = (reason: DroppedReason): string => {
      switch (reason) {
        case "source-switched":
        case "concurrent-state":
        case "conflict":
        case "denied":
        case "source-unbound":
          return "known";
      }
    };
    // What a host does: the reasons it knows, and neutral words for everything else. No cast.
    const words = (reason: DroppedReason | undefined): string => (isDropReason(reason) ? own(reason) : "your local change was withdrawn, for a reason this host does not know");
    expect(DROP_REASONS.map(words)).toEqual(["replaced by a new version", "the saved data changed", "someone else's change came first", "not allowed", "this interface cannot save now; the change was not sent"]);
    expect([words(undefined), words("something-newer"), words(UNSPECIFIED_DROP_REASON)]).toEqual(Array.from({ length: 3 }, () => "your local change was withdrawn, for a reason this host does not know"));
    expect(withoutDefault("something-newer")).toBeUndefined();
    // isDropReason narrows to the known reasons.
    const narrowed = (reason: DroppedReason): DropReason | null => (isDropReason(reason) ? reason : null);
    expect([narrowed("denied"), narrowed("unspecified"), narrowed("Denied"), narrowed("")]).toEqual(["denied", null, null, null]);
    expect([isDropReason(undefined), isDropReason(null), isDropReason(3), isDropReason(["denied"]), isDropReason("toString")]).toEqual([false, false, false, false, false]);
    expect(new Set(DROP_REASONS).size).toBe(5);
    // What the session decides itself is narrower: "source-unbound" is not assignable to it.
    // @ts-expect-error -- the session never gives "source-unbound" on its own
    const sessionOwn: SessionDropReason = "source-unbound";
    expect(sessionOwn).toBe("source-unbound");
    expect((DROP_REASONS as readonly string[]).includes(UNSPECIFIED_DROP_REASON)).toBe(false);
  });

  it("an entry needs a reason; the known values stay literals for an editor; the session's own drop() takes the four only", () => {
    // @ts-expect-error -- an entry without a reason is not a DroppedOperation
    const missing: DroppedOperation = { operationId: "o", operations: [] };
    // @ts-expect-error -- a reason is a string
    const number: DroppedOperation = { operationId: "o", operations: [], reason: 4 };
    const known: DroppedOperation = { operationId: "o", operations: [], reason: "denied" };
    const hosts: DroppedOperation = { operationId: "o", operations: [], reason: "superseded-by-policy" };
    const list: FrameResult["droppedOperations"] = [known, hosts];
    expect([missing, number, list].length).toBe(3);
    // @ts-expect-error -- DropReason itself is closed: another word is not one
    const closed: DropReason = "superseded-by-policy";
    expect(closed).toBe("superseded-by-policy");
    // In the source: drop() is typed with DropReason; only the receipt's path goes through handBack with a DroppedReason.
    const source = readFileSync(fileURLToPath(new URL("../src/surface.ts", import.meta.url)), "utf8");
    expect(source).toContain("private drop(operations: PendingOperation[], reason: SessionDropReason,");
    expect(source).toContain("private handBack(operations: PendingOperation[], reason: DroppedReason,");
    // No cast of a reason anywhere in the session.
    for (const file of ["surface.ts", "types.ts", "sharedOps.ts"]) {
      const text = readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), "utf8");
      expect(text.match(/as (DropReason|DroppedReason|SessionDropReason)\b/g) ?? [], file).toEqual([]);
    }
  });

  it("droppedReasonOf: the validation of a host's reason (1 to 64 UTF-16 units of string, as given; anything else is \"unspecified\")", () => {
    for (const known of DROP_REASONS) expect(droppedReasonOf(known)).toBe(known);
    expect(droppedReasonOf("superseded-by-policy")).toBe("superseded-by-policy");
    expect(droppedReasonOf("x")).toBe("x");
    expect(droppedReasonOf("x".repeat(64))).toBe("x".repeat(64));
    for (const bad of ["", "x".repeat(65), undefined, null, 0, 7, true, {}, { reason: "denied" }, ["denied"], Symbol("denied")]) expect(droppedReasonOf(bad)).toBe("unspecified");
    // As given: not trimmed, not lower-cased, not mapped onto a known one.
    expect([droppedReasonOf(" denied "), droppedReasonOf("DENIED")]).toEqual([" denied ", "DENIED"]);
    expect([isDropReason(droppedReasonOf(" denied ")), isDropReason(droppedReasonOf("DENIED"))]).toEqual([false, false]);
  });
});
