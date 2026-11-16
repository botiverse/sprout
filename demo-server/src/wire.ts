/**
 * What goes over HTTP between the demo page and the demo server. Types and pure
 * functions only (no node, no DOM): the page imports this file too.
 *
 * The state / action shapes are @sprout-ui/state-action's (ProposeStateInput,
 * ProposeStateOutcome, EmitActionInput, EmitActionOutcome, SurfaceIdentity); this file
 * adds the envelopes around them and the events of the server's SSE stream.
 */
import type { EmitActionInput, EmitActionOutcome, JsonObject, ProposeStateInput, ProposeStateOutcome, SurfaceIdentity } from "@sprout-ui/state-action";

export const MAX_ID_CHARS = 200;
export const VIEWER_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The id in a fence's info string: ```genui id=todos */
export const SURFACE_ID = /^[A-Za-z0-9_.-]{1,64}$/;

/** A confirmed state of one surface. */
export interface Snapshot {
  identity: SurfaceIdentity;
  revision: number;
  state: JsonObject;
}

/** A snapshot pushed to the viewers of a scope. `origin`: the write that made this
 *  revision (null for the snapshot sent on connect). A viewer uses it to recognise the
 *  echo of its own write, whose answer it gets on the request itself. */
export interface StatePush extends Snapshot {
  origin: { actorId: string; operationId: string } | null;
}

export interface ProposeRequest {
  viewerId: string;
  input: ProposeStateInput;
}
export interface ProposeResponse {
  outcome: ProposeStateOutcome;
}

/** What the page says about the gesture behind an action. The token itself
 *  (@sprout-ui/state-action's UserActivationToken) cannot leave the page: it is verified
 *  and consumed there. The server records this claim; it cannot check it. */
export interface GestureClaim {
  sessionInstanceId: string;
  runtimeEpoch: number;
  frameRevision: number;
}
export interface ActionRequest {
  viewerId: string;
  input: EmitActionInput;
  gesture: GestureClaim;
}
export interface ActionResponse {
  outcome: EmitActionOutcome;
}

export interface GenerateRequest {
  viewerId: string;
  prompt: string;
  /** The surface the answer is for, and the source it has now (context for the model;
   *  the scripted provider replays it when the prompt names none of its canned sources). */
  surface?: { identity: SurfaceIdentity; currentSource?: string };
}

/** Why an agent turn runs. */
export type TurnCause =
  | { kind: "generate"; surfaceId: string | null }
  | { kind: "action"; actionId: string; surfaceId: string; action: string; actorId: string };

/** One agent turn of a scope's conversation, as it is stored and listed. */
export interface TurnEntry {
  turnId: string;
  cause: TurnCause;
  status: "running" | "done" | "failed";
  /** Everything the agent said in the turn (prose and fenced blocks). */
  text: string;
  /** One line per tool call. */
  tools: string[];
  error?: string;
}

/** The events of GET /api/events (SSE `event:` is the `type`). */
export type ServerEvent =
  | { type: "hello"; scopeId: string; provider: string }
  | ({ type: "snapshot" } & StatePush)
  | { type: "turn-start"; scopeId: string; turnId: string; cause: TurnCause }
  | { type: "turn-text"; scopeId: string; turnId: string; text: string }
  | { type: "turn-tool"; scopeId: string; turnId: string; line: string }
  | { type: "turn-end"; scopeId: string; turnId: string; status: "done" | "failed"; error?: string };

/**
 * The events of POST /api/generate (SSE). One response is one stream: `start` names it,
 * every `text` carries its sequence number (from 1, no gaps) and the UTF-16 offset of
 * its first character in the whole answer, and only `done` completes it, with the
 * answer's length in UTF-16 code units. A response that ends without `done` is not
 * complete: the reader must not finish a source from it.
 */
export type GenerateEvent =
  | { type: "start"; streamId: string; provider: string }
  | { type: "text"; seq: number; offset: number; text: string }
  | { type: "tool"; line: string }
  | { type: "done"; length: number }
  | { type: "error"; message: string };

export interface ErrorBody {
  error: { code: string; message: string };
}

/** An identity with its fields in one order, so that JSON texts of the same identity are equal. */
export function normalIdentity(identity: SurfaceIdentity): SurfaceIdentity {
  return { scopeId: identity.scopeId, surfaceId: identity.surfaceId, surfaceGeneration: identity.surfaceGeneration, stateSchemaVersion: identity.stateSchemaVersion };
}

export function sameIdentity(a: SurfaceIdentity, b: SurfaceIdentity): boolean {
  return a.scopeId === b.scopeId && a.surfaceId === b.surfaceId && a.surfaceGeneration === b.surfaceGeneration && a.stateSchemaVersion === b.stateSchemaVersion;
}

/** An injective text of (scopeId, surfaceId): a JSON array, never a joined string. */
export function surfaceKey(scopeId: string, surfaceId: string): string {
  return JSON.stringify([scopeId, surfaceId]);
}
