/**
 * What the page knows about a server that is up but takes no changes, and what it says.
 * Pure: a reducer over what the server said, and the sentences.
 *
 * Two ways a server is in that state (demo-server server.ts, `notReady`):
 *   - HALTED while running ("DURABILITY_UNCONFIRMED"): a change was written and could not
 *     be confirmed saved. The request of that change was answered 503 RESULT_UNCONFIRMED,
 *     every write after it 503 NOT_READY, readers get the event `halted` (live, and in the
 *     greeting of every connect while it lasts), and GET /api/health answers 503 with the
 *     reason;
 *   - NOT READY from its start (the data file could not be loaded): every route but the
 *     health answers 503 NOT_READY; there is no event stream at all.
 *
 * What `halted` does NOT mean: that anything confirmed failed or became unconfirmed.
 * Nothing the page holds is changed by it. Only new writes wait, and ONE request, the one
 * that was answered RESULT_UNCONFIRMED, has its own marker (chatStore, sendStates; the
 * block's notice), which is a different thing from this global state.
 *
 * RULES of the hold.
 *   - It is of the CONNECTION it was said on. Every attempt of the page's connection has a
 *     number (ServerConnection, `connectionGeneration`); a `halted` that arrives from an attempt
 *     older than the one a server was last confirmed ready on is late and is not taken:
 *     it must not lock a server that has recovered. (The log's identity cannot tell this:
 *     a restart on the same data keeps the same logId.)
 *   - It ends only by the server's own word: a `hello` on a connection AND a health answer
 *     that says ready, asked after that hello (by then the greeting has re-read the log).
 *     Never by a timeout, never by the page clearing a flag, never by the connection being
 *     lost or made again.
 *   - A health answer is judged by when it was ASKED: one asked before the hold it would
 *     clear was said is stale and changes nothing.
 */

export interface ServerHold {
  /** "halted": it stopped while running. "not-ready": it never got ready (its data). */
  kind: "halted" | "not-ready";
  /** The server's code, for the operator ("DURABILITY_UNCONFIRMED", "ENGINE_SNAPSHOT_REFUSED", ...). */
  code: string;
  /** The server's own words for it. */
  reason: string;
}
export interface HoldState {
  hold: ServerHold | null;
  /** The page's own count of what it has heard (below), when the hold was said. */
  holdAt: number;
  /** The connection attempt on which a server was last confirmed ready (0: never). */
  readyGeneration: number;
  /** How many times a server was confirmed ready. A request that went unconfirmed before
   *  the latest confirmation can be settled against the log that was re-read for it. */
  readyCount: number;
  /** Counts everything heard, so that "asked before" and "said after" can be told apart. */
  clock: number;
}
export const NO_HOLD: HoldState = { hold: null, holdAt: 0, readyGeneration: 0, readyCount: 0, clock: 0 };

export type HoldEvent =
  /** The scope event `halted`, with the connection attempt that delivered it. */
  | { type: "halted"; generation: number; code: string; reason: string }
  /** GET /api/health answered. `asked`: the state's `clock` when it was asked; `generation`:
   *  the connection attempt then; `afterHello`: asked because that attempt delivered a `hello`. */
  | { type: "health"; generation: number; asked: number; afterHello: boolean; notReady: { code: string; reason: string } | null };

const holdOf = (code: string, reason: string): ServerHold => ({ kind: code === "DURABILITY_UNCONFIRMED" ? "halted" : "not-ready", code, reason });

export function reduceHold(state: HoldState, event: HoldEvent): HoldState {
  const clock = state.clock + 1;
  if (event.type === "halted") {
    // Late, from a connection that a ready server has since replaced: not this server's word.
    if (event.generation < state.readyGeneration) return { ...state, clock };
    return { ...state, hold: holdOf(event.code, event.reason), holdAt: clock, clock };
  }
  // An answer that was asked before the hold was said knows nothing of it.
  if (state.hold !== null && event.asked < state.holdAt) return { ...state, clock };
  if (event.notReady) return { ...state, hold: holdOf(event.notReady.code, event.notReady.reason), holdAt: clock, clock };
  // Ready. That alone resumes nothing: the log must have been read again on this connection (its hello).
  if (!event.afterHello) return { ...state, clock };
  return { hold: null, holdAt: 0, readyGeneration: Math.max(state.readyGeneration, event.generation), readyCount: state.readyCount + 1, clock };
}

/** GET /api/health as the page reads it (200, or 503 with `notReady`). */
export interface HealthAnswer {
  ok?: boolean;
  provider?: string;
  model?: string | null;
  notReady?: { code: string; reason: string } | null;
}

/** The answer to a request says the server takes no changes (so: ask its health). */
export const saysNotTakingChanges = (error: { status?: number; code?: string }): boolean => error.status === 503 && (error.code === "RESULT_UNCONFIRMED" || error.code === "NOT_READY");
/** This request's own result is not known: it may or may not have been saved. Not "failed", not "not sent". */
export const isUnconfirmed = (error: { status?: number; code?: string }): boolean => error.status === 503 && error.code === "RESULT_UNCONFIRMED";

// ---- the sentences ---------------------------------------------------------------------------

export interface HoldWords {
  title: string;
  description: string;
  /** Under the composer. */
  composer: string;
  /** The sidebar's status line. */
  status: string;
}
export function holdWords(hold: ServerHold): HoldWords {
  if (hold.kind === "halted") {
    return {
      title: "The server stopped taking changes",
      description: "It could not confirm that the last one was saved. Nothing new is accepted until it is restarted. What you see may include a change that is not confirmed.",
      composer: "The server is not taking changes until it is restarted. You can write again when it is back.",
      status: "stopped taking changes",
    };
  }
  return {
    title: "The server is running, but it is not ready",
    description: "It could not load its saved data, so nothing can be sent or changed until that is fixed and the server is started again.",
    composer: "The server is not ready: nothing can be sent until it is fixed and started again.",
    status: "not ready: its data could not be loaded",
  };
}

/** A person's message whose send was answered "unconfirmed". */
export const SEND_UNCONFIRMED = "Unconfirmed: the server could not confirm that it saved this message. After it is restarted, this row shows whether it was kept.";
/** ...and the server came back without it. */
export const SEND_NOT_KEPT = "Not kept: the server came back without this message.";
/** The answer's place under an unconfirmed message. */
export const ANSWER_WAITS = "No answer yet: the message it answers is not confirmed.";
/** An answer (or an action's reply) that was being written when the server stopped. It is not failed. */
export const ANSWER_PAUSED = "The server stopped taking changes while this was being written. After it is restarted, this row shows what was kept; a reply to a button is delivered again.";

/** How a generate stream ended when the server halted under it (wire.ts, GenerateEvent `error` with a code). */
export function streamEndWords(code: string | undefined): string | null {
  if (code === "RESULT_UNCONFIRMED") return "Unconfirmed: the answer was written, but the server could not confirm that it was saved. After the server is restarted, what it kept is what counts.";
  if (code === "NOT_READY") return "Stopped: the server is not taking changes until it is restarted. The end of this answer was not saved.";
  return null;
}

/** The line under an interface while the server takes no changes. `before` / `during`:
 *  requests of this interface that are unanswered, made before / after the hold was known. */
export function blockHoldWords(hold: ServerHold | null, waiting: { before: number; during: number }): string | null {
  if (hold === null) return null;
  if (waiting.before > 0) return "Unconfirmed: the server stopped before it confirmed your last change here. It may or may not be saved. It is settled when the server is back.";
  if (waiting.during > 0) return "Paused: the server is not taking changes. What you did here just now is not saved; it is sent again when the server is back.";
  return "Paused: the server is not taking changes, so nothing you do here is saved for now.";
}
