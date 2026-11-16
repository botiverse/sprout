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
 *     outcome, checked to be one of that route's for that request's id and this surface
 *     (`proposeOutcomeOf` / `actionOutcomeOf`), or the server's refusal of that request's body
 *     (`refusesBody` below). Everything else says nothing about the request and is thrown,
 *     which the bridge turns into an uncertain request that keeps its id: no answer, a 5xx
 *     (also 503 RESULT_UNCONFIRMED and NOT_READY of a halted server), a 401/403 (the server
 *     does not accept THIS PAGE now: the request may well have been committed before, its
 *     answer lost), a 404/409/429 without an outcome, an error that is not this server's
 *     JSON, an outcome of another id. While the server refuses the page's access
 *     (ServerConnection.accessRefused) nothing is sent from the pane: the bridge is
 *     suspended (its suspendExternalCapabilities / resumeExternalCapabilities), and the
 *     transport itself sends nothing either;
 *   - a pane belongs to the server log it was made under (ServerConnection.logEpoch) and,
 *     once that log was replaced, neither sends nor hands on an answer or a snapshot, and
 *     is disposed;
 *   - how often an unanswered request may be asked again (`PAGE_RETRY_BUDGET`);
 *   - the simulated latency (tests, the old page): a wait INSIDE the transport, before the
 *     request. For the bridge the write is out from the moment it calls the transport.
 */
import type { SproutCallKind, SproutHostAdapters, SproutResultInfo } from "@genui/renderer-react";
import type { FrameResult } from "@genui/session";
import { attachDomActivation, createSurfaceHostBridge, isActionDenialCode, isStateDenialCode } from "@sprout-ui/state-action";
import type { BridgeFrameResultLike, BridgeInteractionOutcomeEvent, BridgeResultReceipt, EmitActionOutcome, ProposeStateOutcome, SurfaceHostBridge, SurfaceHostTransport, SurfaceIdentity, UncertainRetryResult } from "@sprout-ui/state-action";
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
  /**
   * Ask again for an action whose answer never came: the SAME request (id, body, gesture).
   * Not asked, by the bridge's code: "FORBIDDEN" (the server does not accept this page),
   * "RETRY_BUDGET_EXHAUSTED" (the bounds for asking by itself are used up),
   * "STALE_RECEIPT" (the bridge holds no such request as unanswered).
   * `byPerson`: the person asked; the bounds are opened again for this request first.
   */
  retryAction(requestId?: string, onResult?: (receipt: BridgeResultReceipt) => void, options?: { byPerson?: boolean }): UncertainRetryResult;
  /**
   * The person asks again: opens the bounds again for whatever of this pane is without an
   * answer (a change, a request to the agent), each still the request it was. Call it
   * before the surface's own retry of a change. false: not while the server does not
   * accept this page.
   */
  rearm(): boolean;
  /**
   * Whether this pane ever put that change ("write", its operation id) or that request to the
   * agent ("action", its request id) ON THE WIRE: the page's own record, made at the one
   * place a request is made. false: whatever was said of it, the server never saw it.
   * A change that was saved WITH a request to the agent travels inside that request under
   * an id the bridge makes for the save, and is answered under its own: each such change is
   * recorded under its own id too, when (and only when) that request is really made. Which
   * changes those are is read from the dispatch they came from (`onResult`: the changes
   * and the request of one handler run), not from any timing.
   */
  wasSent(kind: "write" | "action", id: string): boolean;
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
 * The bounds for asking again BY ITSELF for a request without an answer (the library's
 * `retryBudget`: attempts, and time since the first "no answer"). The page asks by itself
 * only once per event: when a server that had stopped is confirmed ready again, or when it
 * accepts the page again. The library's default window is 30 s, and a server is seldom
 * back that fast: this page gives itself ten minutes and the library's five attempts.
 * Beyond them it stops asking by itself and says so; the PERSON can always ask
 * ("Check again"), which re-opens the bounds for that same request first
 * (`rearm` / `resetBudget`: the library's way; the id, the body and the revisions stay,
 * and the server answers from its record of that id, which demo-server keeps for the life
 * of its log). So the page needs no unlimited budget of its own.
 */
export const PAGE_RETRY_BUDGET = { maxAttempts: 5, maxElapsedMs: 10 * 60_000 } as const;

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
const notAnOutcome = (why: string) => new ServerError(0, NO_OUTCOME, `the server's answer is not an outcome of this request (${why})`);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isRevision = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
/** A surface identity on the wire, and the pane's own. */
const isOwn = (value: unknown, identity: SurfaceIdentity): boolean =>
  isObject(value) && typeof value.scopeId === "string" && typeof value.surfaceId === "string" && typeof value.surfaceGeneration === "number" && typeof value.stateSchemaVersion === "number" && sameIdentity(value as unknown as SurfaceIdentity, identity);

/**
 * THE BOUNDARY of an answer. What the routes return is the library's `ProposeStateOutcome`
 * / `EmitActionOutcome` (types.ts), and a body is one of them only when it is checked to
 * be: a kind that route returns, every field that kind requires, with a legal value, for
 * THIS request (its id) and THIS surface (the pane's identity). The denial codes are the
 * library's lists (`isStateDenialCode`, `isActionDenialCode`), not a copy. Anything else
 * (an unknown kind, a missing field, a code that is not one, another surface, another id)
 * is not an answer: thrown, so the request is unconfirmed under its id AT ONCE, and the
 * person can ask again. (The bridge checks the shape at its own entry too, and what it
 * does with a body that is none is different: it ignores it without a word, the request
 * stays "in flight", and only its no-answer timer, 10 s on this page and none by default,
 * makes it unconfirmed. So this check is kept: it is this transport's rule of what an
 * answer is, and the bridge's is the net behind it.)
 * A `denied` may come without an identity (demo-server's own denials of an action do,
 * app.ts `deny`); when it has one it must be the pane's.
 */
function proposeOutcomeOf(answer: unknown, identity: SurfaceIdentity, operationId: string): ProposeStateOutcome {
  const outcome = isObject(answer) ? answer.outcome : undefined;
  if (!isObject(outcome)) throw notAnOutcome("no outcome");
  if (outcome.operationId !== operationId) throw notAnOutcome("another operation's");
  if (outcome.kind === "accepted" || outcome.kind === "conflict") {
    if (!isOwn(outcome.identity, identity)) throw notAnOutcome("not this surface's");
    if (!isRevision(outcome.revision) || !isObject(outcome.state)) throw notAnOutcome(`a malformed "${outcome.kind}"`);
    if (outcome.kind === "accepted" && outcome.committedRevision !== undefined && !isRevision(outcome.committedRevision)) throw notAnOutcome('a malformed "accepted"');
    return outcome as unknown as ProposeStateOutcome;
  }
  if (outcome.kind === "denied") {
    if (outcome.identity !== undefined && !isOwn(outcome.identity, identity)) throw notAnOutcome("not this surface's");
    if (!isStateDenialCode(outcome.code) || typeof outcome.message !== "string") throw notAnOutcome('a malformed "denied"');
    return outcome as unknown as ProposeStateOutcome;
  }
  throw notAnOutcome("an unknown kind");
}
function actionOutcomeOf(answer: unknown, identity: SurfaceIdentity, requestId: string): EmitActionOutcome {
  const outcome = isObject(answer) ? answer.outcome : undefined;
  if (!isObject(outcome)) throw notAnOutcome("no outcome");
  if (outcome.requestId !== requestId) throw notAnOutcome("another request's");
  if (outcome.kind === "receipt") {
    if (!isOwn(outcome.identity, identity)) throw notAnOutcome("not this surface's");
    if (typeof outcome.actionId !== "string" || outcome.actionId === "" || !isRevision(outcome.committedStateRevision) || !isObject(outcome.state) || (outcome.status !== "queued" && outcome.status !== "duplicate") || (outcome.stateRevision !== undefined && !isRevision(outcome.stateRevision))) throw notAnOutcome('a malformed "receipt"');
    return outcome as unknown as EmitActionOutcome;
  }
  if (outcome.kind === "conflict") {
    if (!isOwn(outcome.identity, identity)) throw notAnOutcome("not this surface's");
    if (!isRevision(outcome.currentStateRevision) || !isObject(outcome.state)) throw notAnOutcome('a malformed "conflict"');
    return outcome as unknown as EmitActionOutcome;
  }
  if (outcome.kind === "denied") {
    if (outcome.identity !== undefined && !isOwn(outcome.identity, identity)) throw notAnOutcome("not this surface's");
    if (!isActionDenialCode(outcome.code) || typeof outcome.message !== "string") throw notAnOutcome('a malformed "denied"');
    return outcome as unknown as EmitActionOutcome;
  }
  throw notAnOutcome("an unknown kind");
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
  let unwatch: () => void = () => undefined;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unwatch();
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
  /** What was put on the wire ("w:<operationId>" / "a:<requestId>"), noted just before the request is made. */
  const wired = new Set<string>();
  const wire = (ids: readonly string[]) => {
    for (const id of ids) wired.add(id);
    for (const id of wired) {
      if (wired.size <= 512) break;
      wired.delete(id);
    }
  };
  /**
   * For each request to the agent: the changes made in the SAME handler run (the same
   * dispatch result), by their own operation ids. When the bridge sends that request with
   * the changes inside it (`saveOperations`), these are the changes that are on the wire.
   */
  const savedWith = new Map<string, string[]>();
  async function asked<T>(ids: () => readonly string[], run: () => Promise<T>, refused: (error: ServerError) => T): Promise<T> {
    if (disposed || replaced()) return never();
    const latency = options.latency();
    if (latency > 0) await sleep(latency);
    if (disposed || replaced()) return never();
    // The server does not accept this page: nothing is sent. (The bridge is suspended for as
    // long, below, and hands nothing over; this is the same rule at the last step before the
    // wire.) Whether the page is accepted again is asked by the page, not from here.
    if (connection.accessRefused) throw new ServerError(401, "UNAUTHORIZED", "not sent: the server does not accept this page's access token");
    // Here, and only here, the request is really made: what it carries is on the wire from now.
    wire(ids());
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
        () => [`w:${input.operationId}`],
        // 507: the server's record quota, with a denied outcome in the body.
        async () => proposeOutcomeOf(await connection.request<unknown>("POST", "/api/state/propose", { viewerId, input }, [200, 507]), identity, input.operationId),
        (error) => ({ kind: "denied", identity, code: "INVALID_JSON_VALUE", message: error.message, operationId: input.operationId }),
      ),
    sendAction: (input, gesture) =>
      asked<EmitActionOutcome>(
        // Changes saved with the action travel in it: the bridge's id for the save, and each change's own id.
        () => [`a:${input.requestId}`, ...(input.saveOperations ? [`w:${input.saveOperations.operationId}`, ...(savedWith.get(input.requestId) ?? []).map((id) => `w:${id}`)] : [])],
        // 429: over the quota, with a denied outcome in the body.
        async () => actionOutcomeOf(await connection.request<unknown>("POST", "/api/action", { viewerId, input, gesture: { sessionInstanceId: gesture.sessionInstanceId, runtimeEpoch: gesture.runtimeEpoch, frameRevision: gesture.frameRevision } }, [200, 429, 507]), identity, input.requestId),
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
    // The clock for the bounds of asking again, given explicitly: without one the bridge
    // asks the coordinator about a change's retry with no time, and the window is not applied.
    now: () => Date.now(),
    // demo-server's request validators take exactly the fields of its wire and refuse any
    // other (validate.ts, parsePropose / parseAction): the envelopes go out without the
    // library's optional `clientSessionId`, as its option for such a wire provides.
    sessionOptions: { includeClientSessionId: false, retryBudget: { ...PAGE_RETRY_BUDGET, ...options.retryBudget } },
    onLog: (entry) => options.log({ at: entry.at, client: viewerId, what: entry.message }),
    ...(options.onOutcome ? { onInteractionOutcome: options.onOutcome } : {}),
  });
  bridge = made;
  // The server does not accept this page (ServerConnection.accessRefused): the bridge's own
  // state for that. While suspended it hands nothing to the transport and asks again for
  // nothing; what is out and unanswered keeps its id and stays unanswered; a new change or
  // request is refused at once, locally, with the code FORBIDDEN (the block says it as "not
  // sent: no access", never as the server's refusal of it). Resumed when access is back.
  const access = (refused: boolean) => (refused ? made.suspendExternalCapabilities("the server does not accept this page's access token") : made.resumeExternalCapabilities());
  if (connection.accessRefused) access(true);
  unwatch = connection.onAccess((refused) => {
    if (!disposed && !replaced()) access(refused);
  });

  return {
    adapters: made.adapters as unknown as PaneHost["adapters"],
    onResult(result, kind, info) {
      if (disposed || replaced()) return;
      if (kind === "dispatch") {
        // One handler run: its changes and its requests to the agent (see savedWith).
        const effects = result.effects as readonly { type: string; operationId?: string; requestId?: string }[];
        const changes = effects.flatMap((effect) => (effect.type === "proposeState" && typeof effect.operationId === "string" ? [effect.operationId] : []));
        if (changes.length > 0) {
          for (const effect of effects) if (effect.type === "emitAction" && typeof effect.requestId === "string") savedWith.set(effect.requestId, changes);
          for (const id of savedWith.keys()) {
            if (savedWith.size <= 256) break;
            savedWith.delete(id);
          }
        }
      }
      made.onResult(result as unknown as BridgeFrameResultLike, kind, info);
    },
    attach(element) {
      detach();
      detach = attachDomActivation(made, element as never);
    },
    retryAction: (requestId, onResult, retry) =>
      disposed || replaced()
        ? { ok: false, code: "STALE_RECEIPT", message: "this pane is over" }
        : made.retryUncertainActionWithStatus(requestId, onResult, retry?.byPerson ? { resetBudget: true } : undefined),
    rearm: () => !disposed && !replaced() && made.rearmUncertainRecovery().ok,
    wasSent: (kind, id) => wired.has(`${kind === "write" ? "w" : "a"}:${id}`),
    bridge: made,
    dispose,
  };
}
