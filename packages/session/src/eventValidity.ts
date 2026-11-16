/**
 * The one place that decides whether an event may reach the guest.
 *
 * A handler id means something only in the handler table the guest holds now, and that
 * table is replaced by every render. So an event is live exactly when
 *  1. the surface is not disposed,
 *  2. the guest's handler table is the one of the tree the surface holds (it is not
 *     after a render whose tree the session did not keep),
 *  3. it names the frame the surface holds now (ids are positions: the same number in
 *     an older frame may be another function), and
 *  4. the tree the surface holds has an event binding with this handler id and this
 *     epoch.
 * Rule 4 does not interpret the epoch: a binding is live because the current tree
 * carries it, whatever its number is. A part the guest kept across a load (reference
 * mode) carries the epoch it was issued under and stays live; a part that was replaced
 * or removed is not in the tree any more. How the guest numbers epochs can change
 * without touching this function.
 */
import type { VNode } from "@genui/protocol";

/** handler id -> the epoch of its binding, for every binding of one tree. */
export type LiveBindings = Map<number, number>;

export function collectBindings(tree: readonly VNode[], into: LiveBindings = new Map()): LiveBindings {
  for (const node of tree) {
    if (typeof node === "string") continue;
    for (const name in node.e) {
      const binding = node.e[name]!;
      into.set(binding.h, binding.e);
    }
    collectBindings(node.c, into);
  }
  return into;
}

export interface EventValidityInput {
  disposed: boolean;
  /** The frame the surface holds, null when it has none. */
  currentFrameRevision: number | null;
  /** The guest's handler table belongs to that frame. */
  tableIsCurrent: boolean;
  /** The bindings of the tree the surface holds. */
  bindings: LiveBindings | null;
  event: { frameRevision: number; handler: number; epoch: number };
}

/** null: the event is live. Otherwise why it is not (the text of the STALE_EVENT diagnostic). */
export function staleEventReason(input: EventValidityInput): string | null {
  const { event } = input;
  if (input.disposed) return "the surface is disposed";
  if (input.currentFrameRevision === null || !input.bindings) return "the surface has no frame";
  if (!input.tableIsCurrent) return "the handlers of the frame on screen were replaced by a render that was not shown";
  if (event.frameRevision !== input.currentFrameRevision) return `frame ${event.frameRevision} is not the current frame ${input.currentFrameRevision}`;
  if (!Number.isSafeInteger(event.handler) || !input.bindings.has(event.handler)) return `handler ${event.handler} is not in the current frame`;
  if (input.bindings.get(event.handler) !== event.epoch) return `handler ${event.handler} was issued under epoch ${input.bindings.get(event.handler)}, not ${event.epoch}`;
  return null;
}
