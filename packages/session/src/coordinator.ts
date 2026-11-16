/**
 * ONE client queue per mounted surface (CONTRACT-step6, A and E).
 *
 * This file is the INTERFACE the session would delegate its shared-state bookkeeping to,
 * written down so that the package that owns the client coordinator
 * (@sprout-ui/state-action, `ClientStateSession`; another engineer's, not changed from
 * here) can implement it. It is NOT wired in yet: today the session still keeps its own
 * queue (sharedOps.ts: one request out, the overlay, uncertain, the revision fence) and a
 * host that also runs a coordinator has two overlays in memory, of which only the
 * session's decides what is sent (NOTES, step 6b "K5", and step 7 item 7). The session's
 * own queue implements exactly the behaviour this interface asks for, and the vectors
 * in protocol/vectors/session-semantic.json are the common test for both.
 *
 * What the session keeps when it delegates: the mapping from the guest's whole-object
 * write to operations (operationsOfWrite), the origin rule (only a dispatched event may
 * propose), the guest's view (`__sharedLoad`), ids from the host's generator. What it
 * gives up: `pending`, `out`, the confirmed revision, receipts.
 */
import type { JsonValue } from "@genui/protocol";
import type { StateOperation } from "./types";

/** One interaction's writes: ONE id, one compare-and-set on the surface's revision, one result. */
export interface StateIntent {
  operationId: string;
  sourceRevision: number;
  /** At most 64. All of them at the coordinator's confirmed base, or none. */
  operations: StateOperation[];
}

export type CoordinatorRequestState =
  /** Waits behind the request that is out; shown locally. */
  | "queued"
  /** Out with the server, no answer yet. */
  | "sent"
  /** Out, and the transport gave no answer (timeout, disconnect, 5xx): unknown, not cancelled. */
  | "uncertain";

export interface CoordinatorView {
  /** The confirmed revision and state (the server's), and the state to SHOW: confirmed
   *  with the unconfirmed batches on top, in order. */
  confirmedRevision: number;
  confirmed: Record<string, JsonValue>;
  shown: Record<string, JsonValue>;
  /** Unconfirmed batches, oldest first; at most one is "sent" or "uncertain". */
  requests: { operationId: string; state: CoordinatorRequestState; expectedRevision: number | null; operations: StateOperation[]; attempts: number }[];
}

export type CoordinatorChange =
  /** The view changed (a receipt, a push, a batch taken or sent): re-read `view()`. */
  | { type: "view" }
  /** Batches lost their place (a conflict, a denial, a concurrent commit): no longer shown,
   *  not sent again. The session reports STATE_CONFLICT / STATE_DENIED and hands them on
   *  as FrameResult.droppedOperations (the host's unsaved draft). */
  | { type: "dropped"; code: "STATE_CONFLICT" | "STATE_DENIED"; reason: string; requests: { operationId: string; operations: StateOperation[] }[] }
  /** A request has no answer: the session reports STATE_UNCERTAIN and shows the retry entry. */
  | { type: "uncertain"; operationId: string; attempts: number; reason?: string };

/**
 * What @sprout-ui/state-action's client coordinator must offer for the session to
 * delegate to it. Everything is synchronous for the caller; the transport is the
 * coordinator's (or its host's).
 */
export interface StateCoordinator {
  /**
   * Take one batch. "sent": it went out now, frozen on the confirmed base. "queued": it
   * waits behind the request that is out (the caller must NOT send it itself). "refused":
   * nothing was taken (queue or byte quota, more than 64 operations, an invalid value).
   * The coordinator, not the session, decides `expectedRevision`, when it first sends.
   */
  proposeOperations(intent: StateIntent): { status: "sent" | "queued" } | { status: "refused"; code: string; message: string };
  view(): CoordinatorView;
  /** Called after every change, synchronously, in the order the changes happened. */
  subscribe(listener: (change: CoordinatorChange) => void): () => void;
  /** The retry entry: the SAME request again (id, expected revision, body). Returns false
   *  when that request is not uncertain. Never a new id. */
  retry(operationId: string): boolean;
  /**
   * The host's declared guarantee (ruling 5) under which a confirmed commit above an
   * unanswered request's expected revision releases that request. Without it the
   * coordinator waits for the request's own answer, however long.
   */
  readonly revisionFence: boolean;
}

/**
 * For the author of @sprout-ui/state-action. Against v7 as vendored here, the gaps are:
 *   1. a batch entry (`proposeOperations`, one id for `operations[]`): v7 has `proposeSet`
 *      for one key only (K5);
 *   2. the answer "sent" / "queued" from that entry, and no way for a queued proposal to
 *      reach the server from outside;
 *   3. `view()` with `shown` (confirmed + overlay) and the per-request state, including
 *      "uncertain" with its attempt count, and `retry(operationId)` that re-sends the
 *      frozen request (K6);
 *   4. changes as events in order (`subscribe`), with the dropped batches' bodies;
 *   5. own-commit echoes (a push with the server's cause that matches the request in
 *      flight) reduced like the accepted receipt (K2), so that the session never sees
 *      its own write as a concurrent snapshot;
 *   6. the fence as an option that is OFF unless the host declares the server's guarantee.
 * The session's side of the wiring (use `view().shown` for `__sharedLoad`, turn changes
 * into diagnostics and FrameResult fields, drop sharedOps.ts's queue) is NOT DONE.
 */
export const STATE_COORDINATOR_REQUIREMENTS = ["proposeOperations (batch, one id)", "sent | queued | refused", "view().shown and per-request state incl. uncertain", "retry(operationId)", "subscribe (ordered changes, dropped bodies)", "own-commit echo = accepted", "revisionFence off by default"] as const;
