/**
 * Shared state on the session side: the confirmed snapshot, the bounded list of
 * operations that were handed to the host and are not answered, and the mapping from
 * the guest's whole-object write to per-key operations.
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
  baseRevision: number;
  operations: StateOperation[];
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

export class SharedState {
  revision: number;
  confirmed: SharedObject;
  readonly pending: PendingOperation[] = [];

  constructor(initial: { revision: number; state: SharedObject } | undefined, private readonly maxPending: number) {
    this.revision = initial?.revision ?? 0;
    this.confirmed = initial?.state ?? {};
  }

  /** What the surface shows: the confirmed state with the unanswered operations on top. */
  view(): SharedObject {
    let view = this.confirmed;
    for (const pending of this.pending) view = applyOperations(view, pending.operations);
    return view;
  }

  get full(): boolean {
    return this.pending.length >= this.maxPending;
  }

  /** The host accepted `operationId`: it leaves the list, the snapshot is the base. */
  accept(operationId: string, revision: number, state: SharedObject): boolean {
    const at = this.pending.findIndex((p) => p.operationId === operationId);
    if (at < 0) return false;
    this.pending.splice(at, 1);
    this.revision = revision;
    this.confirmed = state;
    return true;
  }

  /** Conflict or denial: the operation and every later one (they were computed on what
   *  it left) are taken back. Returns the ids that were dropped. */
  rollback(operationId: string): string[] | null {
    const at = this.pending.findIndex((p) => p.operationId === operationId);
    if (at < 0) return null;
    return this.pending.splice(at).map((p) => p.operationId);
  }
}
