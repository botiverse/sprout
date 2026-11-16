/**
 * One pane's state bridge: the library's shared bridge (@sprout-ui/state-action,
 * createSurfaceHostBridge) between a SproutSurface and demo-server, over this page's
 * connection. This file is the TRANSPORT and the wiring, and nothing else.
 *
 * What the shared bridge owns (and this file therefore does not have): the coordinator,
 * the queue of writes and the one that is in flight, an action that waits for a write,
 * one dispatch's writes and its action as ONE atomic save-and-submit, the gesture token
 * and its verification, the binding to the host's source revision (taken from committed
 * frames in the host's numbers; a preview or a local surface is unbound, and unbinding
 * withdraws what was never handed to the transport), "no answer" as an UNCERTAIN request
 * that is retried only on request and only as the same envelope, and the receipts the
 * surface is given.
 *
 * What is here:
 *   - `sendStateProposal`: POST /api/state/propose { viewerId, input } -> the outcome;
 *   - `sendAction`: POST /api/action { viewerId, input, gesture } -> the outcome (with
 *     `input.saveOperations` when the bridge merged a dispatch's writes into it: the server
 *     commits both or neither);
 *   - `subscribeStatePush`: the connection's snapshots of this surface;
 *   - the rules of THIS page's transport. An ANSWER TO A REQUEST is only: the engine's
 *     outcome that names that request's id, or the server's refusal of that request's body
 *     (`refusesBody` below). Everything else says nothing about the request and is thrown,
 *     which the bridge turns into an uncertain request that keeps its id: no answer, a 5xx
 *     (also 503 RESULT_UNCONFIRMED and NOT_READY of a halted server), a 401/403 (the server
 *     does not accept THIS PAGE now: the request may well have been committed before, its
 *     answer lost), a 404/409/429 without an outcome, an error that is not this server's
 *     JSON, an outcome of another id. While the server refuses the page's access
 *     (ServerConnection.accessRefused) nothing is sent from the pane: an attempt first asks
 *     the server whether it accepts the page again, and sends only if it does;
 *   - a pane belongs to the server log it was made under (ServerConnection.logEpoch) and,
 *     once that log was replaced, neither sends nor hands on an answer or a snapshot, and
 *     is disposed;
 *   - how often an unanswered request may be asked again (`PAGE_RETRY_BUDGET`);
 *   - the simulated latency (tests, the old page): a wait INSIDE the transport, before the
 *     request. For the bridge the write is out from the moment it calls the transport.
 */
import type { SproutCallKind, SproutHostAdapters, SproutResultInfo } from "@genui/renderer-react";
import type { FrameResult } from "@genui/session";
import { attachDomActivation, createSurfaceHostBridge } from "@sprout-ui/state-action";
import type { BridgeFrameResultLike, BridgeInteractionOutcomeEvent, BridgeResultReceipt, EmitActionOutcome, ProposeStateOutcome, SurfaceHostBridge, SurfaceHostTransport, SurfaceIdentity } from "@sprout-ui/state-action";
import type { ActionResponse, ProposeResponse } from "../../demo-server/src/wire";
import { sameIdentity } from "../../demo-server/src/wire";
import { ServerError } from "./serverClient";
import type { ServerConnection } from "./serverClient";

export interface StateLogEntry {
  at: number;
  client: string;
  what: string;
}

export interface PaneHost {
  adapters: Pick<SproutHostAdapters, "proposeState" | "subscribeState" | "emitAction">;
  /** Give it every session result of the pane's surface, with the surface's third argument
   *  (whose numbers the source revision is): the bridge binds to the host's revision from
   *  committed authoritative frames and unbinds on a preview or a local surface. */
  onResult(result: FrameResult, kind: SproutCallKind, info: SproutResultInfo): void;
  /** The element the surface is drawn in: trusted input events inside it are the gestures. */
  attach(element: HTMLElement | null): void;
  /** Ask again for an action whose answer never came: the SAME request (id, body, gesture).
   *  false: there is none, or it may not be asked again. */
  retryAction(requestId?: string, onResult?: (receipt: BridgeResultReceipt) => void): boolean;
  /** The shared bridge itself (tests; nothing in the page reaches into it). */
  bridge: SurfaceHostBridge;
  dispose(): void;
}

export interface PaneHostOptions {
  connection: ServerConnection;
  identity: SurfaceIdentity;
  viewerId: string;
  /** ms the transport waits before a request is made (makes conflicts reproducible). */
  latency(): number;
  log(entry: StateLogEntry): void;
  /** How each write and action of the person ended, as the bridge says it (blockNotice.ts). */
  onOutcome?(event: BridgeInteractionOutcomeEvent): void;
  /** A request with no answer after this long is "uncertain". Default 10 s. */
  uncertainAfterMs?: number;
  /** How often and for how long an unanswered request may be asked again. Default: PAGE_RETRY_BUDGET. */
  retryBudget?: { maxAttempts?: number; maxElapsedMs?: number };
}

/**
 * The library's default is 5 attempts within 30 s of the first "no answer"
 * (@sprout-ui/state-action coordinator.ts, DEFAULT_RETRY_MAX_ATTEMPTS / _MAX_ELAPSED_MS):
 * the bounds of an AUTOMATIC retry loop. This page has none. An unanswered request is asked
 * again only when the person presses "Check again", or once when a server that had stopped
 * is confirmed ready again, and always as the same envelope under the same id, which the
 * server answers from its record of that id (demo-server keeps every such record for the
 * life of its log, app.ts "NOTHING IS EVICTED"; a replaced log ends the pane). A server may
 * be down for longer than 30 s, and a person may check more than five times: neither makes
 * asking again unsafe, so this host sets no bound of its own. (The library measures the
 * window from the first "no answer", not per attempt, and has no way to open it again:
 * a bounded host must tell the person so. ChatBlock does, for any budget.)
 */
export const PAGE_RETRY_BUDGET = { maxAttempts: Number.MAX_SAFE_INTEGER, maxElapsedMs: Number.MAX_SAFE_INTEGER } as const;

/**
 * The server's refusal of THIS request's body. demo-server answers so only after it has
 * accepted the page's token (server.ts: the token is checked before any /api route), only
 * in its own JSON error body, and on these two routes only from reading and validating the
 * body of the request it is answering (readJson, parsePropose / parseAction / parseGesture
 * / parseViewer in validate.ts): the engine was never asked. The same body is refused the
 * same way every time. A 400 or 413 without that code (a proxy's, not JSON) proves nothing.
 */
const refusesBody = (error: unknown): error is ServerError =>
  error instanceof ServerError && ((error.status === 400 && error.code === "INVALID_REQUEST") || (error.status === 413 && error.code === "PAYLOAD_TOO_LARGE"));

/** ServerError.code of an answer that carries no outcome of the request it was given for. */
const NO_OUTCOME = "NO_OUTCOME";
/** The outcome of an answer, when it is an outcome of THAT request (its id); otherwise the answer says nothing about it. */
function outcomeOf<T>(answer: { outcome?: unknown } | null | undefined, field: "operationId" | "requestId", id: string): T {
  const outcome = answer?.outcome as Record<string, unknown> | null | undefined;
  if (typeof outcome !== "object" || outcome === null || typeof outcome.kind !== "string" || outcome[field] !== id) throw new ServerError(0, NO_OUTCOME, "the server's answer is not an outcome of this request");
  return outcome as T;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** An answer that is never given: of a pane whose log was replaced. */
const never = <T>() => new Promise<T>(() => undefined);

export function createPaneHost(options: PaneHostOptions): PaneHost {
  const { connection, identity, viewerId } = options;
  /** The log this pane was made under. */
  const born = connection.logEpoch;
  let disposed = false;
  let detach: () => void = () => undefined;
  let bridge: SurfaceHostBridge | null = null;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    detach();
    bridge?.dispose();
  };
  /** The log was replaced: this pane is over (its surface id may exist again in the new log and is not this surface). */
  const replaced = () => {
    if (connection.logEpoch === born) return false;
    queueMicrotask(dispose);
    return true;
  };
  /** What a request's end means: an outcome, the server's refusal of that body, or not known (thrown). */
  async function asked<T>(run: () => Promise<T>, refused: (error: ServerError) => T): Promise<T> {
    if (disposed || replaced()) return never();
    const latency = options.latency();
    if (latency > 0) await sleep(latency);
    if (disposed || replaced()) return never();
    // The server does not accept this page: nothing is sent. Whether it does again is asked
    // first (a read of its health); only then is the request made.
    if (connection.accessRefused && !(await connection.probeAccess())) {
      if (disposed || replaced()) return never();
      throw new ServerError(401, "UNAUTHORIZED", "not sent: the server does not accept this page's access token");
    }
    if (disposed || replaced()) return never();
    try {
      const outcome = await run();
      return replaced() ? never() : outcome;
    } catch (error) {
      if (replaced()) return never();
      // The server read this body and refused it: repeating it cannot change that.
      if (refusesBody(error)) return refused(error);
      // Anything else (no answer, a 5xx, a refusal of the page's access, an answer that is not
      // about this request): whether it was applied is not known. The bridge keeps the request,
      // under its id, as uncertain.
      throw error;
    }
  }

  const transport: SurfaceHostTransport = {
    sendStateProposal: (input) =>
      asked<ProposeStateOutcome>(
        // 507: the server's record quota, with a denied outcome in the body.
        async () => outcomeOf<ProposeStateOutcome>(await connection.request<ProposeResponse>("POST", "/api/state/propose", { viewerId, input }, [200, 507]), "operationId", input.operationId),
        (error) => ({ kind: "denied", identity, code: "INVALID_JSON_VALUE", message: error.message, operationId: input.operationId }),
      ),
    sendAction: (input, gesture) =>
      asked<EmitActionOutcome>(
        // 429: over the quota, with a denied outcome in the body.
        async () => outcomeOf<EmitActionOutcome>(await connection.request<ActionResponse>("POST", "/api/action", { viewerId, input, gesture: { sessionInstanceId: gesture.sessionInstanceId, runtimeEpoch: gesture.runtimeEpoch, frameRevision: gesture.frameRevision } }, [200, 429, 507]), "requestId", input.requestId),
        (error) => ({ kind: "denied", requestId: input.requestId, code: "INVALID_JSON_VALUE", message: error.message }),
      ),
    // demo-server commits an action's saveOperations with the action, or neither.
    atomicSaveWithAction: true,
    subscribeStatePush: (listener) =>
      connection.onPush(identity.scopeId, identity.surfaceId, (push) => {
        if (disposed || replaced() || !sameIdentity(push.identity, identity)) return;
        listener({ identity: push.identity, revision: push.revision, state: push.state, origin: push.origin ?? null });
      }),
  };

  const made = createSurfaceHostBridge({
    identity,
    actorId: `viewer:${viewerId}`,
    sessionInstanceId: crypto.randomUUID(),
    transport,
    uncertainAfterMs: options.uncertainAfterMs ?? 10_000,
    // demo-server's request validators take exactly the fields of its wire and refuse any
    // other (validate.ts, parsePropose / parseAction): the envelopes go out without the
    // library's optional `clientSessionId`, as its option for such a wire provides.
    sessionOptions: { includeClientSessionId: false, retryBudget: { ...PAGE_RETRY_BUDGET, ...options.retryBudget } },
    onLog: (entry) => options.log({ at: entry.at, client: viewerId, what: entry.message }),
    ...(options.onOutcome ? { onInteractionOutcome: options.onOutcome } : {}),
  });
  bridge = made;

  return {
    adapters: made.adapters as unknown as PaneHost["adapters"],
    onResult(result, kind, info) {
      if (disposed || replaced()) return;
      made.onResult(result as unknown as BridgeFrameResultLike, kind, info);
    },
    attach(element) {
      detach();
      detach = attachDomActivation(made, element as never);
    },
    retryAction: (requestId, onResult) => !disposed && !replaced() && made.retryUncertainAction(requestId, onResult),
    bridge: made,
    dispose,
  };
}
