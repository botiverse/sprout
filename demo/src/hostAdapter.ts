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
 *     outcome, which the bridge checks to be one of that route's for that request's id and
 *     this surface (`outcomeIn` below), or the server's refusal of that request's body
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
import { attachDomActivation, createSurfaceHostBridge } from "@sprout-ui/state-action";
import type { BridgeFrameResultLike, BridgeInteractionOutcomeEvent, BridgeResultReceipt, EmitActionOutcome, ProposeStateOutcome, SurfaceHostBridge, SurfaceHostTransport, SurfaceIdentity, UncertainRetryResult } from "@sprout-ui/state-action";
import { sameIdentity } from "../../demo-server/src/wire";
import { accessWords } from "./access";
import { ServerError } from "./serverClient";
import type { AccessCause, ServerConnection } from "./serverClient";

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
   * before the surface's own retry of a change. Not ok: the bridge is suspended, and for
   * what cause (the library's, frozen on its answer to this call).
   */
  rearm(): { ok: true } | { ok: false; cause: AccessCause | null };
  /**
   * Ask again for the INITIALISATION of the surface's saved state (its create-if-absent
   * request) when it has no answer: the bridge sends the SAME frozen request again (the id
   * the first one left with, its body, its revisions; a later initialisation of the surface
   * only waits on that one, it never becomes a second request). The answer goes to the
   * surface as the answer of its initialisation. Not asked: the bridge's code, and for
   * FORBIDDEN the cause it is suspended for, both on this answer.
   * `byPerson`: the person asked; the bounds for asking by itself are opened again first.
   */
  retryInit(options?: { byPerson?: boolean }): UncertainRetryResult;
  /**
   * Why the BRIDGE is suspended at this moment (its own `suspensionCause`; null: it is
   * not). For a decision the bridge reports without its cause (a change's retry that it
   * declines says only FORBIDDEN on the receipt): read it inside that same call, where it
   * is the cause of that decision.
   */
  suspensionCause(): AccessCause | null;
  /**
   * Whether this pane ever put that change ("write", its operation id) or that request to the
   * agent ("action", its request id) ON THE WIRE: the page's own record, made at the one
   * place a request is made. false: whatever was said of it, the server never saw it.
   * A change that was saved WITH a request to the agent travels inside that request under
   * an id the bridge makes for the save, and is answered under its own: each such change is
   * recorded under its own id too, when (and only when) that request is really made. Which
   * changes those are is said by the bridge with the request (`gesture.coalescedOperationIds`).
   */
  wasSent(kind: "write" | "action", id: string): boolean;
  /** The shared bridge itself (tests; nothing in the page reaches into it). */
  bridge: SurfaceHostBridge;
  dispose(): void;
}

/**
 * The host's own fact about a request, taken when the bridge reports its end: whether it
 * was put on the wire (wasSent). WHY a request was refused before it left is not the
 * host's to record any more: the bridge freezes its suspension cause on the event.
 */
export interface PaneOutcomeFacts {
  sent: boolean;
}

export interface PaneHostOptions {
  connection: ServerConnection;
  identity: SurfaceIdentity;
  viewerId: string;
  /** ms the transport waits before a request is made (makes conflicts reproducible). */
  latency(): number;
  log(entry: StateLogEntry): void;
  /**
   * How each write and action of the person ended, as the bridge says it (blockNotice.ts),
   * with what THIS HOST knows of that request at the moment the bridge says it (`facts`,
   * frozen then: what changes afterwards does not change them).
   */
  onOutcome?(event: BridgeInteractionOutcomeEvent, facts: PaneOutcomeFacts): void;
  /** A request with no answer after this long is "uncertain". Default 10 s. */
  uncertainAfterMs?: number;
  /** How often and for how long an unanswered request may be asked again. Default: PAGE_RETRY_BUDGET. */
  retryBudget?: { maxAttempts?: number; maxElapsedMs?: number };
  /**
   * Which of the server's snapshots this host declares to the bridge as "monotonic, and
   * initialisation is a compare-and-set on revision 0" (see PUSH_GUARANTEE). Default:
   * PUSH_GUARANTEE: those the server itself marks `committed`. "none": a host that cannot say so of any (the bridge then settles
   * nothing by a snapshot; the page asks again by itself, ChatBlock).
   */
  pushGuarantee?: "committed-snapshots" | "none";
  /** A snapshot of this surface was handed to the bridge (after it took it). `declared`: with the guarantee. */
  onPush?(push: { revision: number; declared: boolean }): void;
}

/**
 * WHAT THIS HOST GUARANTEES OF A SNAPSHOT, and of which snapshots.
 *
 * The bridge may end an unanswered INITIALISATION when a snapshot shows that the state
 * exists (revision > 0), but only if the host declares, for that snapshot, that revisions
 * of the surface only grow and that initialisation is a compare-and-set on revision 0: then
 * "the state exists at revision N" can never stop being true, and the initialisation can
 * never create anything any more. The declaration must be TRUE. For demo-server:
 *
 *   - initialisation is a compare-and-set on 0: the engine refuses an `init` whose
 *     expectedRevision is not 0 and answers "conflict" when the record's revision is not the
 *     expected one (packages/state-action coordinator.ts, proposeStateInternal: the `init`
 *     check and `currentRevision !== input.expectedRevision`);
 *   - a surface's revision only grows by one per commit (`record.revision += 1`, there and in
 *     the action's save); it starts at 0 again only in a new GENERATION, which is another
 *     identity (the bridge takes a snapshot only with its own full identity), and demo-server
 *     never starts one; a new source revision does not touch the state's revision; a restart
 *     loads the engine's snapshot as it was written, and the legacy migration imports the
 *     old engine's records with their revisions (demo-server app.ts, dataFile.ts);
 *   - every snapshot carries the full identity (app.ts `read` / wire.ts `normalIdentity`).
 *
 * WHEN a snapshot is not yet that fact: whenever the server's memory is ahead of what it
 * has confirmed on disk. Above all a commit that was written and could not be confirmed
 * durable HALTS the server with the change still in memory (app.ts `persist`: "the next
 * start decides from the file that is there"), and a snapshot sent from memory during that
 * halt (the greeting of a connect) may show that commit. If the disk did not keep the file,
 * the server starts again one revision lower and gives that number to another change.
 *
 * THE CONTRACT is the wire's own field for exactly this: `committed` on every snapshot the
 * server sends (demo-server wire.ts, StatePush). true: this snapshot's full identity,
 * revision and state are confirmed persisted, and the server will never be below that
 * revision nor reuse its number. false, or absent (an older server): not established. The
 * server sets it per snapshot from its record of the last confirmed commit (app.ts
 * `confirmedSnapshots` / `toSend`: true only for a snapshot built from that record, never
 * while halted, false whenever memory is ahead of it), for a live push and for a greeting
 * alike; not from "the host is healthy" nor from `origin`. This host declares the guarantee
 * to the bridge for a snapshot whose `committed` is true, and for no other; it reads no
 * other field for it (not `origin`, which says who wrote). The bridge's own
 * `revisionFence` (which would cover every snapshot) stays off. An initialisation that a
 * snapshot without the declaration could have settled is asked again by the page instead,
 * as the same request (ChatBlock).
 *
 * OWN ECHOES are not declared: a snapshot whose `origin` is this viewer's own actor AND
 * names a write that THIS pane put on the wire (the echo of its own request, whose answer is
 * the request's to give) goes to the bridge without the guarantee, whatever its
 * `committed`. `origin` is no proof of WHICH request made it (demo-server sends no `cause`;
 * the envelopes carry no clientSessionId), so a declared echo would end this pane's own
 * initialisation as "a state exists" (a snapshot) and withdraw a change made meanwhile on
 * that very state. Undeclared, the bridge treats it as the origin-only echo of its open
 * request (state-action hostBridge.ts), and the request's own answer under its operation id
 * settles it (or the page's re-check, as the same request). A pane that did NOT send that
 * write (a newer version of the interface, given the newest snapshot the connection knows)
 * has no answer coming for it: there the snapshot is declared by `committed` alone.
 * Withholding a declaration only ever makes the bridge settle less.
 */
export const PUSH_GUARANTEE = "committed-snapshots" as const;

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

/**
 * The outcome in a body the server gave for a request (200, or 429 / 507 with an outcome).
 * WHETHER IT IS ONE is the bridge's check, at its entry: a kind that route returns, every
 * field that kind requires, the request's own id, this surface's identity, a denial code
 * from the library's lists. A body that fails it (also: no outcome at all) makes that
 * attempt unconfirmed at once, under its id, with what waits behind it held. This
 * transport used to make the same check itself; it would be a copy now, and is gone
 * (paneAnswers.test.ts holds the cases, through whichever layer decides). What stays here
 * is what the bridge cannot know: that an HTTP exchange failed around the request.
 */
const outcomeIn = <T>(answer: unknown): T => (typeof answer === "object" && answer !== null ? (answer as { outcome?: unknown }).outcome : undefined) as T;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** An answer that is never given: of a pane whose log was replaced. */
const never = <T>() => new Promise<T>(() => undefined);

export function createPaneHost(options: PaneHostOptions): PaneHost {
  const { connection, identity, viewerId } = options;
  /** This page's actor at demo-server (validate.ts, parseViewer). */
  const actorId = `viewer:${viewerId}`;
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
  async function asked<T>(ids: () => readonly string[], run: () => Promise<T>, refused: (error: ServerError) => T): Promise<T> {
    if (disposed || replaced()) return never();
    const latency = options.latency();
    if (latency > 0) await sleep(latency);
    if (disposed || replaced()) return never();
    // The server does not accept this page: nothing is sent. (The bridge is suspended for as
    // long, below, and hands nothing over; this is the same rule at the last step before the
    // wire.) Whether the page is accepted again is asked by the page, not from here.
    // (The bridge, suspended, hands nothing over; this is the same rule at the last step before the wire.)
    if (connection.accessRefused) throw new ServerError(0, "ACCESS_REFUSED", `not sent: ${accessWords(connection.accessCause).action}`);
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
        async () => outcomeIn<ProposeStateOutcome>(await connection.request<unknown>("POST", "/api/state/propose", { viewerId, input }, [200, 507])),
        (error) => ({ kind: "denied", identity, code: "INVALID_JSON_VALUE", message: error.message, operationId: input.operationId }),
      ),
    sendAction: (input, gesture) =>
      asked<EmitActionOutcome>(
        // Changes saved with the action travel in it: the bridge's id for the save, and each change's own id, which the bridge names (`coalescedOperationIds`).
        () => [`a:${input.requestId}`, ...(input.saveOperations ? [`w:${input.saveOperations.operationId}`, ...(gesture.coalescedOperationIds ?? []).map((id) => `w:${id}`)] : [])],
        // 429: over the quota, with a denied outcome in the body.
        async () => outcomeIn<EmitActionOutcome>(await connection.request<unknown>("POST", "/api/action", { viewerId, input, gesture: { sessionInstanceId: gesture.sessionInstanceId, runtimeEpoch: gesture.runtimeEpoch, frameRevision: gesture.frameRevision } }, [200, 429, 507])),
        (error) => ({ kind: "denied", requestId: input.requestId, code: "INVALID_JSON_VALUE", message: error.message }),
      ),
    // demo-server commits an action's saveOperations with the action, or neither.
    atomicSaveWithAction: true,
    subscribeStatePush: (listener) =>
      connection.onPush(identity.scopeId, identity.surfaceId, (push) => {
        if (disposed || replaced() || !sameIdentity(push.identity, identity)) return;
        // Declared per snapshot, by the server's own word for it (PUSH_GUARANTEE): `committed` is true. Absent or anything else: not declared.
        // Withheld for the echo of a write THIS pane put on the wire (see PUSH_GUARANTEE, "OWN ECHOES"): its own answer settles it.
        const ownEcho = push.origin !== null && push.origin !== undefined && push.origin.actorId === actorId && wired.has(`w:${push.origin.operationId}`);
        const declared = (options.pushGuarantee ?? PUSH_GUARANTEE) === "committed-snapshots" && push.committed === true && !ownEcho;
        listener({ identity: push.identity, revision: push.revision, state: push.state, origin: push.origin ?? null, monotonicCasGuaranteed: declared });
        options.onPush?.({ revision: push.revision, declared });
      }),
  };

  const made = createSurfaceHostBridge({
    identity,
    actorId,
    sessionInstanceId: crypto.randomUUID(),
    transport,
    uncertainAfterMs: options.uncertainAfterMs ?? 10_000,
    // Not for every snapshot (see PUSH_GUARANTEE): the declaration is made per snapshot, in subscribeStatePush.
    revisionFence: false,
    // demo-server's request validators take exactly the fields of its wire and refuse any
    // other (validate.ts, parsePropose / parseAction): the envelopes go out without the
    // library's optional `clientSessionId`, as its option for such a wire provides.
    sessionOptions: { includeClientSessionId: false, retryBudget: { ...PAGE_RETRY_BUDGET, ...options.retryBudget } },
    onLog: (entry) => options.log({ at: entry.at, client: viewerId, what: entry.message }),
    ...(options.onOutcome ? { onInteractionOutcome: (event: BridgeInteractionOutcomeEvent) => {
      const key = event.kind === "write" ? `w:${event.operationId}` : `a:${event.requestId}`;
      // Taken now, while the bridge says it.
      options.onOutcome!(event, { sent: wired.has(key) });
    } } : {}),
  });
  bridge = made;
  // The server does not accept this page (ServerConnection.accessRefused): the bridge's own
  // state for that. While suspended it hands nothing to the transport and asks again for
  // nothing; what is out and unanswered keeps its id and stays unanswered; a new change or
  // request is refused at once, locally, with the code FORBIDDEN (the block says it as "not
  // sent: no access", never as the server's refusal of it). Resumed when access is back.
  // The cause of the refusal that stands goes to the bridge with the suspension (its
  // `SuspensionCause`, the same four words as the connection's AccessCause): the bridge
  // freezes it on every refusal it makes itself while suspended, and the block words that
  // refusal by the event's cause. The connection tells a cause again when the SAME refusal
  // is made precise by its body ("unknown" -> "host-policy"), or a newer refusal has
  // another: the bridge is then suspended again with that cause, which replaces the one it
  // held (what it refused before keeps the cause frozen on its own event).
  const access = (refused: boolean, cause: AccessCause | null) => (refused ? made.suspendExternalCapabilities({ cause: cause ?? "unknown", reason: `the server does not accept this page (${cause ?? "unknown"})` }) : made.resumeExternalCapabilities());
  if (connection.accessRefused) access(true, connection.accessCause);
  unwatch = connection.onAccess((refused, cause) => {
    if (!disposed && !replaced()) access(refused, cause);
  });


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
    retryAction: (requestId, onResult, retry) =>
      disposed || replaced()
        ? { ok: false, code: "STALE_RECEIPT", message: "this pane is over" }
        : made.retryUncertainActionWithStatus(requestId, onResult, retry?.byPerson ? { resetBudget: true } : undefined),
    rearm: () => {
      if (disposed || replaced()) return { ok: false, cause: null };
      const opened = made.rearmUncertainRecovery();
      return opened.ok ? { ok: true } : { ok: false, cause: opened.suspensionCause ?? null };
    },
    suspensionCause: () => (disposed ? null : made.session.suspensionCause ?? null),
    retryInit: (retry) =>
      disposed || replaced()
        ? { ok: false, code: "STALE_RECEIPT", message: "this pane is over" }
        // No id given: the bridge takes the request that is out, which is the first (canonical) initialisation.
        : made.retryUncertainWriteWithStatus(undefined, undefined, retry?.byPerson ? { resetBudget: true } : undefined),
    wasSent: (kind, id) => wired.has(`${kind === "write" ? "w" : "a"}:${id}`),
    bridge: made,
    dispose,
  };
}
