/**
 * The one place that decides whether an event may reach the guest.
 *
 * A handler id is an opaque number that means something only in the handler table the
 * guest holds now; that table is replaced by every render. It is never enough to call
 * the guest. An event is live exactly when all of these hold:
 *  1. the surface is not disposed, is not inert (a finishSource that failed leaves the
 *     old picture with every interaction off), and the event names this surface and its
 *     generation (when it names them);
 *  2. the guest's handler table is the one of the committed tree (it is not after a
 *     render whose tree the session did not commit);
 *  3. the event's runtime epoch is the epoch of the current guest instance, which is
 *     the epoch of the committed frame (a replaced or reset guest has another);
 *  4. the event names the committed frame (ids are positions: the same number in an
 *     older frame may be another function);
 *  5. the committed tree has, on the node with this id, an event of this name whose
 *     binding is this handler id and this epoch.
 * Node ids are opaque here: they are compared, never parsed.
 *
 * A part the guest kept across a streamed append is in the committed tree with a binding
 * of the same epoch (an append does not change the epoch), so its handler stays live. A
 * part that was replaced or removed is not in the tree any more, and after the guest
 * instance was replaced no earlier binding matches rule 3.
 */
import type { EventBinding, VNode } from "@genui/protocol";

/** node id -> its events, for every node of one tree that has any. */
export type LiveBindings = Map<string, Record<string, EventBinding>>;

export function collectBindings(tree: readonly VNode[], into: LiveBindings = new Map()): LiveBindings {
  for (const node of tree) {
    if (typeof node === "string") continue;
    for (const name in node.e) {
      if (Object.hasOwn(node.e, name)) {
        into.set(node.i, node.e);
        break;
      }
    }
    collectBindings(node.c, into);
  }
  return into;
}

export interface SurfaceEvent {
  /** When given it must be the surface's id. An adapter that routes events to surfaces
   *  gives it (and the generation): a Surface object checks them against itself. */
  surfaceId?: string;
  /** When given it must be the surface's persistent generation. */
  surfaceGeneration?: number;
  /** `runtimeEpoch` of the frame the event comes from (the binding's `e`). */
  epoch: number;
  frameRevision: number;
  nodeId: string;
  /** The event's name as in the node's `e` ("click"). */
  name: string;
  /** The binding's `h`. */
  handler: number;
}

export interface EventValidityInput {
  disposed: boolean;
  surfaceId: string;
  /** The surface's persistent generation (undefined for a local-only surface). */
  surfaceGeneration?: number;
  /** The epoch of the guest instance the surface runs now. */
  runtimeEpoch: number;
  /** The committed frame, null when the surface has none. */
  frame: { runtimeEpoch: number; frameRevision: number } | null;
  /** The guest's handler table belongs to that frame. */
  tableIsCurrent: boolean;
  /** finishSource failed: the tree on screen is a picture, none of its events is live. */
  inert?: boolean;
  /** The bindings of the committed tree. */
  bindings: LiveBindings | null;
  event: SurfaceEvent;
}

/** null: the event is live. Otherwise why it is not (the text of the STALE_EVENT diagnostic). */
export function staleEventReason(input: EventValidityInput): string | null {
  const { event, frame } = input;
  if (input.disposed) return "the surface is disposed";
  if (event.surfaceId !== undefined && event.surfaceId !== input.surfaceId) return `the event is for surface ${String(event.surfaceId).slice(0, 60)}`;
  if (event.surfaceGeneration !== undefined && event.surfaceGeneration !== input.surfaceGeneration) return `the event is for generation ${String(event.surfaceGeneration).slice(0, 20)} of the surface`;
  if (input.inert) return "the finished source is invalid: the tree on screen is inert until a new source revision";
  if (!frame || !input.bindings) return "the surface has no frame";
  if (frame.runtimeEpoch !== input.runtimeEpoch || !input.tableIsCurrent) return "the handlers of the frame on screen are gone (the guest was replaced, or rendered a tree that was not shown)";
  if (event.epoch !== input.runtimeEpoch) return `runtime epoch ${event.epoch} is not the current epoch ${input.runtimeEpoch}`;
  if (event.frameRevision !== frame.frameRevision) return `frame ${event.frameRevision} is not the current frame ${frame.frameRevision}`;
  const events = typeof event.nodeId === "string" ? input.bindings.get(event.nodeId) : undefined;
  const binding = events && typeof event.name === "string" && Object.hasOwn(events, event.name) ? events[event.name] : undefined;
  if (!binding) return "the current frame has no such event on such a node";
  if (binding.h !== event.handler || binding.e !== event.epoch) return "the handler is not the one the current frame binds to this event";
  return null;
}
