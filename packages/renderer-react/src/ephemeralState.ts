/**
 * An EXPLICIT adapter for a demo on one machine (ruling 15(8)): shared state that lives
 * in this window, in memory, for as long as the object does. Nothing is saved and nobody
 * else sees it; a reload starts again. It is never a default: a surface without a state
 * adapter has no shared state at all (UNSUPPORTED_CAPABILITY). A surface given this
 * adapter labels the block ("Only in this window: ..."): `ephemeral: true` is that mark.
 *
 * Its receipts are real answers of this small store (a revision that counts its own
 * writes), so the program behaves as it would with a host; they say nothing about any
 * other reader, about durability or about an agent having received anything.
 *
 * One object per surface: pass the same one for the surface's life.
 */
import type { JsonValue } from "@genui/protocol";
import type { StateOperation, StateReceipt } from "@genui/session";
import type { SproutHostAdapters } from "./SproutSurface";

export interface EphemeralState extends Required<Pick<SproutHostAdapters, "proposeState">> {
  readonly ephemeral: true;
  /** What it holds now (for the demo's own display). */
  read(): { revision: number; state: Record<string, JsonValue> };
}

export function createEphemeralState(initial: { revision: number; state: Record<string, JsonValue> } = { revision: 0, state: {} }): EphemeralState {
  let held = { revision: initial.revision, state: { ...initial.state } };
  const applied = (state: Record<string, JsonValue>, operations: readonly StateOperation[]): Record<string, JsonValue> => {
    const next = { ...state };
    for (const operation of operations) next[operation.key] = operation.value;
    return next;
  };
  return {
    ephemeral: true,
    read: () => ({ revision: held.revision, state: { ...held.state } }),
    proposeState(effect, reply: (receipt: StateReceipt) => void) {
      if (effect.type === "initState") {
        if (held.revision === 0) held = { revision: 1, state: { ...effect.defaults } };
        reply({ type: "snapshot", operationId: effect.operationId, revision: held.revision, state: held.state });
        return;
      }
      held = { revision: held.revision + 1, state: applied(held.state, effect.operations) };
      reply({ type: "accepted", operationId: effect.operationId, revision: held.revision, state: held.state });
    },
  };
}
