import { describe, expect, it } from "vitest";
import type { VNode } from "@genui/protocol";
import { collectBindings, staleEventReason } from "../src/index";
import type { SurfaceEvent } from "../src/index";
import semantic from "../../protocol/vectors/semantic.json";

// vectors/semantic.json, "events": hand-derived (see the file). The same rule on real
// guests is in sessionEvents.test.ts.
interface State {
  surfaceId: string;
  runtimeEpoch: number;
  tableIsCurrent: boolean;
  frame: { runtimeEpoch: number; frameRevision: number };
  tree: VNode[];
}
const states = semantic.events.states as unknown as Record<string, State>;

describe("vectors/semantic.json: events (hand-derived)", () => {
  it.each(semantic.events.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const state = states[c.state]!;
    const reason = staleEventReason({
      disposed: false,
      surfaceId: state.surfaceId,
      runtimeEpoch: state.runtimeEpoch,
      frame: state.frame,
      tableIsCurrent: state.tableIsCurrent,
      bindings: collectBindings(state.tree),
      event: c.event as SurfaceEvent,
    });
    expect(reason === null ? "live" : "stale", reason ?? "").toBe(c.expect);
  });
});
