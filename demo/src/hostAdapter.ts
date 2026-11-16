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
 *   - the rules of THIS page's transport: a 4xx is the server's answer to that body (a
 *     denial); anything else that is not an outcome (no answer, 5xx: also 503
 *     RESULT_UNCONFIRMED and NOT_READY of a halted server) is "not known" and is thrown,
 *     which the bridge turns into an uncertain request; a pane belongs to the server log it
 *     was made under (ServerConnection.logEpoch) and, once that log was replaced, neither
 *     sends nor hands on an answer or a snapshot, and is disposed;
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
  /** What a failed request means: the server's refusal of that body (a 4xx), or not known. */
  async function asked<T>(run: () => Promise<T>, refused: (error: ServerError) => T): Promise<T> {
    if (disposed || replaced()) return never();
    const latency = options.latency();
    if (latency > 0) await sleep(latency);
    if (disposed || replaced()) return never();
    try {
      const outcome = await run();
      return replaced() ? never() : outcome;
    } catch (error) {
      if (replaced()) return never();
      // A 4xx is the server's answer to this body: repeating it cannot change it.
      if (error instanceof ServerError && error.status >= 400 && error.status < 500) return refused(error);
      // No answer, or a 5xx: whether it was applied is not known. The bridge keeps the request as uncertain.
      throw error;
    }
  }

  const transport: SurfaceHostTransport = {
    sendStateProposal: (input) =>
      asked<ProposeStateOutcome>(
        // 507: the server's record quota, with a denied outcome in the body.
        async () => (await connection.request<ProposeResponse>("POST", "/api/state/propose", { viewerId, input }, [200, 507])).outcome,
        (error) => ({ kind: "denied", identity, code: "INVALID_JSON_VALUE", message: error.message, operationId: input.operationId }),
      ),
    sendAction: (input, gesture) =>
      asked<EmitActionOutcome>(
        // 429: over the quota, with a denied outcome in the body.
        async () => (await connection.request<ActionResponse>("POST", "/api/action", { viewerId, input, gesture: { sessionInstanceId: gesture.sessionInstanceId, runtimeEpoch: gesture.runtimeEpoch, frameRevision: gesture.frameRevision } }, [200, 429, 507])).outcome,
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
    sessionOptions: { includeClientSessionId: false },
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
