/**
 * Shared state on the session side: the confirmed snapshot, the bounded list of
 * operations that are not confirmed (at most ONE of them is out with the host; the others
 * are shown locally, in order, and wait), and the mapping from the guest's whole-object
 * write to per-key operations.
 *
 * THE OVERLAY (SPEC section 15, item 6). What the surface shows is the confirmed state
 * with the unconfirmed operations on top, and that overlay continues only along ONE
 * confirmation chain:
 *   - `accepted` for the operation that is out, with a state that is exactly the
 *     confirmed state plus that operation and a later revision: the base advances, the
 *     operation leaves, the later ones stay on top, and the next one is sent on the new
 *     revision;
 *   - a newer snapshot from anywhere else, or an `accepted` whose state is not that
 *     (the chain cannot be proven): every operation computed on the old data loses its
 *     overlay (STATE_CONFLICT; handed back as `droppedOperations` for the host to keep as
 *     an unsaved draft). Nothing is recomputed, nothing is sent again;
 *   - the request that is out cannot be assumed cancelled: its id stays as the one
 *     outstanding request (`out`, `withdrawn`), nothing else is sent until it is
 *     answered, and its late receipt only moves the confirmed state forward by revision.
 *     It never brings an overlay back;
 *   - an older or equal snapshot changes nothing; a newer snapshot proves nothing about
 *     the request that is out.
 *
 * THE MAPPING. The guest runtime (unchanged from the prototype here) answers a
 * useSharedState setter by calling the host function __sharedWrite with the JSON text
 * of the surface's WHOLE shared object, once per setter call. The session keeps the
 * object it last knew the guest to hold (`view` = confirmed state with the pending
 * operations applied in order). For each write:
 *   1. parse the whole object W;
 *   2. for every own key k of W, in W's key order: if JSON.stringify(W[k]) differs from
 *      JSON.stringify(view[k]) (or view has no k), emit { op: "set", key: k, value: W[k] };
 *   3. view := W.
 * A setter changes exactly one key and can never remove one (undefined is saved as
 * null), so a write gives one operation, or none when the setter stored a value equal to
 * the one already there (nothing is sent for that). Keys present in view and absent
 * from W cannot occur and are ignored. Several setter calls in one handler give several
 * writes, hence several one-key operations in call order, grouped into one proposeState
 * effect per session call. The value is the JSON copy the guest stored, not a patch
 * relative to the old value: two reads of the same old array are not merged.
 */
import { RESERVED_KEYS } from "@genui/protocol";
import type { JsonValue } from "@genui/protocol";
import type { StateOperation } from "./types";

export type SharedObject = Record<string, JsonValue>;

export interface PendingOperation {
  operationId: string;
  /** The confirmed revision it was sent on (for one that waits: the revision when it was made). */
  baseRevision: number;
  operations: StateOperation[];
  /** It went out as a proposeState effect. At most one operation of a surface is out at a time. */
  sent: boolean;
}

/** JSON values compared by content, whatever the order of an object's keys. */
export function sameJson(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as JsonValue[];
    return a.length === other.length && a.every((value, index) => sameJson(value, other[index]));
  }
  const keys = Object.keys(a);
  const other = b as { [key: string]: JsonValue };
  return keys.length === Object.keys(other).length && keys.every((key) => has(other, key) && sameJson(a[key], other[key]));
}

const has = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

/** Steps 1 and 2 above. Null when the text is not a JSON object. */
export function operationsOfWrite(view: SharedObject, wholeJson: string): { whole: SharedObject; operations: StateOperation[] } | null {
  let whole: unknown;
  try {
    whole = JSON.parse(wholeJson);
  } catch {
    return null;
  }
  if (!whole || typeof whole !== "object" || Array.isArray(whole)) return null;
  const operations: StateOperation[] = [];
  for (const key of Object.keys(whole)) {
    // A key that would name the object's prototype is never a state key.
    if (RESERVED_KEYS.includes(key)) continue;
    const value = (whole as SharedObject)[key]!;
    if (!has(view, key) || JSON.stringify(view[key]) !== JSON.stringify(value)) operations.push({ op: "set", key, value });
  }
  for (const key of RESERVED_KEYS) if (has(whole, key)) delete (whole as SharedObject)[key];
  return { whole: whole as SharedObject, operations };
}

export function applyOperations(state: SharedObject, operations: readonly StateOperation[]): SharedObject {
  const next: SharedObject = { ...state };
  for (const operation of operations) next[operation.key] = operation.value;
  return next;
}

/** A proposeState effect's envelope: everything of it but the request's id, base and body. */
export interface RequestEnvelope {
  surfaceId: string;
  surfaceGeneration?: number;
  /** The source revision of the program that made the write. */
  sourceRevision: number;
}

/** The one request that is out with the host. */
export interface OutRequest {
  operationId: string;
  /** The envelope it FIRST went out with, kept as it was: a retry sends this, whatever
   *  program the surface runs by then ("same id, same body" is the whole effect). */
  envelope: RequestEnvelope;
  /** Its overlay was taken back (a newer snapshot came first); it still has to be answered. */
  withdrawn: boolean;
  /** The confirmed revision it was sent on: its expectedRevision. */
  baseRevision: number;
  /** Its body, exactly as sent. */
  operations: StateOperation[];
  /** The host got no answer for it (ruling 5): unknown, not cancelled. */
  uncertain: boolean;
  /** How often it went out (1 + retries). */
  attempts: number;
}

const MAX_FENCED = 32;

export class SharedState {
  revision: number;
  confirmed: SharedObject;
  /** Unconfirmed operations, oldest first. Only the first can be `sent`. */
  readonly pending: PendingOperation[] = [];
  /** The one request that is out with the host. `withdrawn`: its overlay was taken back
   *  (a newer snapshot came first); it still has to be answered before another is sent. */
  out: OutRequest | null = null;
  /** Requests released by the revision fence (ruling 5): id -> the revision they expected.
   *  Their late receipt is only reconciled. Bounded: the oldest is forgotten first (its
   *  late receipt is then a STALE_RECEIPT, which changes nothing either). */
  readonly fenced = new Map<string, number>();

  constructor(initial: { revision: number; state: SharedObject } | undefined, private readonly maxPending: number) {
    this.revision = initial?.revision ?? 0;
    this.confirmed = initial?.state ?? {};
  }

  /** What the surface shows: the confirmed state with the unconfirmed operations on top. */
  view(): SharedObject {
    let view = this.confirmed;
    for (const pending of this.pending) view = applyOperations(view, pending.operations);
    return view;
  }

  get full(): boolean {
    return this.pending.length >= this.maxPending;
  }

  /** The operation to send now, marked sent on the confirmed revision; null when one is out or none waits.
   *  `envelope`: the effect's envelope at this first send, frozen with the request. */
  next(envelope: RequestEnvelope): PendingOperation | null {
    const head = this.pending[0];
    if (this.out || !head) return null;
    head.sent = true;
    head.baseRevision = this.revision;
    // The request as it went out: its id and canonical body are kept until it is
    // answered, also when its overlay is withdrawn (a retry sends exactly this again).
    this.out = { operationId: head.operationId, envelope: { ...envelope }, withdrawn: false, baseRevision: head.baseRevision, operations: head.operations.map((o) => ({ ...o })), uncertain: false, attempts: 1 };
    return head;
  }

  /** A confirmed state, taken only when it is newer. */
  advance(revision: number, state: SharedObject): boolean {
    if (revision <= this.revision) return false;
    this.revision = revision;
    this.confirmed = state;
    return true;
  }

  /**
   * The revision fence (ruling 5). Precondition, DECLARED BY THE HOST: every write of
   * this surface is the same monotonic compare-and-set on the revision, and a retry with
   * the same id never executes twice. Then a confirmed state of revision R > the
   * request's expected revision means the request can no longer add a write after R:
   * either it was the one that made a revision <= R, or it lost. The request stops
   * blocking; its late receipt is reconciled only. Returns the released request.
   */
  fence(revision: number): OutRequest | null {
    const out = this.out;
    if (!out || revision <= out.baseRevision) return null;
    this.out = null;
    this.fenced.set(out.operationId, out.baseRevision);
    while (this.fenced.size > MAX_FENCED) this.fenced.delete(this.fenced.keys().next().value!);
    return out;
  }

  /** Every unconfirmed operation loses its overlay. The one that is out stays outstanding. */
  withdrawAll(): PendingOperation[] {
    if (this.out) this.out.withdrawn = true;
    return this.pending.splice(0);
  }
}
