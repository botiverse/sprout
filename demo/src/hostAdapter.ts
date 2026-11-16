/**
 * One pane's host adapter: between a SproutSurface (the session's effects and receipts)
 * and demo-server, through @sprout-ui/state-action's ClientStateSession.
 *
 * What the coordinator does here: the full identity on every request and every answer,
 * one write in flight, answers and pushes applied only forward by revision, gesture
 * tokens bound to this mount and the committed frame, the action request.
 * What this file adds (each is listed for the package's author in NOTES.md):
 *   - a push of revision 0 is never given to the coordinator (it would end the in-flight
 *     write and suppress the create-if-absent initialisation);
 *   - the echo of this pane's own write (a push that arrives before the answer) is
 *     skipped: the coordinator would take it for someone else's write;
 *   - an action is not prepared while a write is unanswered (prepareAction would send
 *     that write a second time as saveOperations): the gesture is verified at once, the
 *     action waits for the write's answer and goes out on the revision it confirmed, or
 *     is not sent when the write was not accepted;
 *   - the session's proposeState effect may carry several one-key operations under one
 *     id, which must be ONE compare-and-set batch; the coordinator takes one key per call
 *     and has no batch entry, so such an effect is refused whole (UNSUPPORTED_CAPABILITY,
 *     nothing saved) rather than split into a chain that could half-apply;
 *   - a request that could not be answered (network) is repeated with the same id and
 *     body until it is; nothing else is sent meanwhile and the page says so;
 *   - a pane belongs to the server log it was made under (ServerConnection.logEpoch). Once
 *     that log was replaced by another one, the pane takes no push and no answer and sends
 *     nothing more: its surface id may exist again in the new log and is not this surface.
 * Nothing here re-sends a write after a conflict or a newer snapshot.
 */
import type { JsonValue as ProtocolJson } from "@genui/protocol";
import type { SproutCallKind, SproutHostAdapters } from "@genui/renderer-react";
import type { FrameResult, ResultReceipt, StateReceipt } from "@genui/session";
import { ClientStateSession, verifyUserActivationToken } from "@sprout-ui/state-action";
import type { EmitActionInput, EmitActionOutcome, JsonObject, ProposeStateInput, ProposeStateOutcome, SurfaceIdentity, UserActivationToken } from "@sprout-ui/state-action";
import type { ActionResponse, ProposeResponse, StatePush } from "../../demo-server/src/wire";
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
  /** Give it every session result of the pane's surface (SproutSurface onResult). */
  onResult(result: FrameResult, kind: SproutCallKind): void;
  /** The element the surface is drawn in: real input events inside it are the gestures. */
  attach(element: HTMLElement | null): void;
  dispose(): void;
}

/**
 * How one thing the person did in the surface ended, for the page to say on the block
 * itself (chat/blockNotice.ts): a write of shared state, or an action for the agent. The
 * same moments the log lines above are written at; `code` is for "Details", not for a sentence.
 *   write:  "saved" | "unsupported" (refused here, whole: see the header) | "denied" | "conflict"
 *           (someone else's write came first; this one's change is taken back)
 *   action: "sent" (accepted and queued, or already queued) | "not-sent" (it never left the
 *           page: no verified gesture, or the write it came with was not saved) | "conflict"
 *           (the state it stood on changed first) | "denied" (the server refused it)
 */
export type PaneInteraction =
  | { kind: "write"; result: "saved" | "unsupported" | "denied" | "conflict"; code?: string }
  | { kind: "action"; result: "sent" | "not-sent" | "conflict" | "denied"; code?: string };

export interface PaneHostOptions {
  connection: ServerConnection;
  identity: SurfaceIdentity;
  viewerId: string;
  /** ms to wait before a write is sent (makes conflicts reproducible). */
  latency(): number;
  log(entry: StateLogEntry): void;
  /** Every write and action of the person, when its end is known. Not the create-if-absent
   *  initialisation and not other people's snapshots: those are not something this person did. */
  onInteraction?(interaction: PaneInteraction): void;
}

type Reply<T> = (receipt: T) => void;
interface Chain {
  /** The session's operation id, and the coordinator's ids that stand for it, in order. */
  effectId: string;
  ids: string[];
  reply: Reply<StateReceipt>;
  /** A newer snapshot took its operations back: whatever answer comes next for it ends it. */
  broken?: boolean;
}
interface WaitingAction {
  input: Omit<EmitActionInput, "expectedStateRevision">;
  reply: Reply<ResultReceipt>;
  discards: number;
}

const GESTURE_EVENTS = ["click", "input", "change", "keydown", "pointerup"] as const;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const asState = (state: JsonObject) => state as unknown as Record<string, ProtocolJson>;

export function createPaneHost(options: PaneHostOptions): PaneHost {
  const { connection, identity, viewerId } = options;
  const actorId = `viewer:${viewerId}`;
  const sessionInstanceId = crypto.randomUUID();
  const coordinator = new ClientStateSession({ identity, sessionInstanceId });
  const where = { surfaceId: identity.surfaceId, surfaceGeneration: identity.surfaceGeneration };
  const log = (what: string) => options.log({ at: Date.now(), client: viewerId, what });
  const tell = (interaction: PaneInteraction) => options.onInteraction?.(interaction);

  /** The log this pane was made under. A fake connection of a test has none: never replaced. */
  const born = connection.logEpoch;
  const replaced = () => connection.logEpoch !== born;
  let disposed = false;
  let listener: Reply<StateReceipt> | null = null;
  let initReply: { id: string; reply: Reply<StateReceipt> } | null = null;
  /** The frame the coordinator's tokens are bound to, and the newest committed one. */
  let committed = { sourceRevision: 1, runtimeEpoch: 1, frameRevision: 0 };
  let bound = committed;
  let token: UserActivationToken | null = null;
  let element: HTMLElement | null = null;
  /** How many times pending writes were taken back (a conflict, a denial, a newer snapshot). */
  let discards = 0;
  const sent = new Set<string>();
  const chains = new Map<string, Chain>();
  const waiting: WaitingAction[] = [];

  const drain = () => {
    for (const diagnostic of coordinator.drainDiagnostics()) {
      if (diagnostic.code === "STATE_CONFLICT") discards++;
      log(`${diagnostic.code}: ${diagnostic.message}`);
    }
  };
  const bind = () => {
    bound = committed;
    coordinator.advanceFrame(bound);
  };

  // ---- gestures ---------------------------------------------------------------------------
  // A token exists only from a trusted input event inside this pane's element until the
  // end of that event's task, for this mount, this identity and the frame committed then.
  const onGesture = (event: Event) => {
    if (!event.isTrusted) return;
    token = coordinator.mintActivationToken();
    setTimeout(() => (token = null), 0);
  };

  // ---- writes -----------------------------------------------------------------------------
  /** One request until it is answered: the same id and body again after a failure. */
  async function untilAnswered<T>(what: string, run: () => Promise<T>, refused: (error: ServerError) => T): Promise<T | null> {
    for (let attempt = 1; !disposed && !replaced(); attempt++) {
      try {
        const answer = await run();
        // Of the log that is gone (the connection refuses such an answer itself; this is the same rule, held here too).
        return replaced() ? null : answer;
      } catch (error) {
        if (replaced()) return null;
        // A 4xx is the server's answer to this body: repeating it cannot change it.
        if (error instanceof ServerError && error.status >= 400 && error.status < 500) return refused(error);
        log(`UNCONFIRMED ${what}: ${error instanceof Error ? error.message : "no answer"}. Its result is not known; the same request is repeated (attempt ${attempt + 1}) and nothing else is sent until it is answered.`);
        await sleep(Math.min(500 * 2 ** (attempt - 1), 8000));
      }
    }
    return null;
  }

  function pump(): void {
    const proposal = coordinator.currentOutboundProposal();
    if (!proposal || sent.has(proposal.operationId) || disposed || replaced()) return;
    sent.add(proposal.operationId);
    void transmit(proposal);
  }

  async function transmit(input: ProposeStateInput): Promise<void> {
    const latency = options.latency();
    if (latency > 0) await sleep(latency);
    const outcome = await untilAnswered<ProposeStateOutcome>(
      `write ${input.operationId}`,
      // 507: the server's record quota, with a denied outcome in the body.
      async () => (await connection.request<ProposeResponse>("POST", "/api/state/propose", { viewerId, input }, [200, 507])).outcome,
      (error) => ({ kind: "denied", identity, code: "INVALID_JSON_VALUE", message: error.message, operationId: input.operationId }),
    );
    if (outcome && !disposed) onOutcome(outcome);
  }

  function onOutcome(outcome: ProposeStateOutcome): void {
    const before = discards;
    if (outcome.kind !== "accepted") discards++;
    coordinator.applyServerOutcome(outcome);
    drain();
    log(outcome.kind === "denied" ? `denied ${outcome.operationId}: ${outcome.code}` : `${outcome.kind} ${outcome.operationId} -> revision ${outcome.revision}`);
    const chain = chains.get(outcome.operationId);
    if (!chain) {
      // The create-if-absent initialisation: the session takes its answer as a snapshot.
      if (initReply?.id === outcome.operationId) {
        if (outcome.kind !== "denied") initReply.reply({ type: "snapshot", ...where, operationId: outcome.operationId, revision: outcome.revision, state: asState(outcome.state) });
        initReply = null;
      }
    } else if (outcome.kind === "accepted" && discards === before && !chain.broken) {
      if (outcome.operationId === chain.ids[chain.ids.length - 1]) {
        for (const id of chain.ids) chains.delete(id);
        chain.reply({ type: "accepted", ...where, operationId: chain.effectId, revision: outcome.revision, state: asState(outcome.state) });
        tell({ kind: "write", result: "saved" });
      }
    } else {
      for (const id of chain.ids) chains.delete(id);
      if (outcome.kind === "denied") chain.reply({ type: "denied", ...where, operationId: chain.effectId, code: outcome.code });
      else chain.reply({ type: outcome.kind === "accepted" ? "accepted" : "conflict", ...where, operationId: chain.effectId, revision: outcome.revision, state: asState(outcome.state) });
      tell(outcome.kind === "denied" ? { kind: "write", result: "denied", code: outcome.code } : { kind: "write", result: outcome.kind === "accepted" ? "saved" : "conflict" });
    }
    pump();
    flushActions();
  }

  function onPush(push: StatePush): void {
    if (disposed || replaced() || !sameIdentity(push.identity, identity)) return;
    // This pane's own write: its answer comes (or came) on the request itself.
    if (push.origin && push.origin.actorId === actorId && sent.has(push.origin.operationId)) return;
    // Revision 0 says "nothing saved yet": it confirms nothing and must not end a write that is out.
    if (push.revision === 0 || push.revision <= coordinator.currentStateRevision) return;
    coordinator.applyAuthoritativePush(push.revision, push.state, push.identity);
    drain();
    for (const chain of chains.values()) chain.broken = true;
    log(`snapshot revision ${push.revision}${push.origin ? ` (written by ${push.origin.actorId})` : ""}`);
    listener?.({ type: "snapshot", ...where, revision: push.revision, state: asState(push.state) });
    flushActions();
  }

  // ---- actions ------------------------------------------------------------------------------
  function flushActions(): void {
    if (coordinator.pendingCount > 0) return;
    for (const action of waiting.splice(0)) {
      if (action.discards !== discards) {
        action.reply({ requestId: action.input.requestId, ...where, status: "not sent: the change it was made with was not saved" });
        tell({ kind: "action", result: "not-sent", code: "WRITE_NOT_SAVED" });
      } else void sendAction({ ...action.input, expectedStateRevision: coordinator.currentStateRevision }, action.reply);
    }
  }

  async function sendAction(input: EmitActionInput, reply: Reply<ResultReceipt>): Promise<void> {
    const gesture = { sessionInstanceId, runtimeEpoch: bound.runtimeEpoch, frameRevision: bound.frameRevision };
    const outcome = await untilAnswered<EmitActionOutcome>(
      `action ${input.requestId}`,
      // 429: over the quota, with a denied outcome in the body.
      async () => (await connection.request<ActionResponse>("POST", "/api/action", { viewerId, input, gesture }, [200, 429, 507])).outcome,
      (error) => ({ kind: "denied", requestId: input.requestId, code: "INVALID_JSON_VALUE", message: error.message }),
    );
    if (!outcome || disposed) return;
    if (outcome.kind === "receipt") {
      // Accepted and saved, waiting for the agent. Not "the agent has read it": that is the turn that follows.
      log(`action ${input.action} ${outcome.actionId}: ${outcome.status === "queued" ? "accepted and queued for the agent" : "already accepted (same request)"}, on state revision ${outcome.committedStateRevision}`);
      reply({ requestId: input.requestId, ...where, status: outcome.status === "queued" ? "queued for the agent" : "duplicate (already queued)", committedStateRevision: outcome.committedStateRevision, state: asState(outcome.state) });
      tell({ kind: "action", result: "sent" });
    } else if (outcome.kind === "conflict") {
      log(`action ${input.action} NOT sent to the agent: the state is at revision ${outcome.currentStateRevision}, the action stood on ${input.expectedStateRevision}`);
      if (outcome.currentStateRevision > coordinator.currentStateRevision) {
        coordinator.applyAuthoritativePush(outcome.currentStateRevision, outcome.state, identity);
        drain();
      }
      reply({ requestId: input.requestId, ...where, status: "conflict: the state changed first; not sent", committedStateRevision: outcome.currentStateRevision, state: asState(outcome.state) });
      tell({ kind: "action", result: "conflict" });
    } else {
      log(`action ${input.action} denied: ${outcome.code}: ${outcome.message}`);
      reply({ requestId: input.requestId, ...where, status: `denied: ${outcome.code}` });
      tell({ kind: "action", result: "denied", code: outcome.code });
    }
  }

  const unsubscribePush = connection.onPush(identity.scopeId, identity.surfaceId, onPush);

  return {
    adapters: {
      proposeState(effect, reply) {
        if (effect.type === "initState") {
          // Exactly one create-if-absent per finished source, with its own operation id.
          const proposal = coordinator.buildCreateIfAbsentProposal(effect.defaults as JsonObject, effect.operationId);
          drain();
          if (!proposal) return;
          initReply = { id: proposal.operationId, reply };
          pump();
          return;
        }
        // One effect is ONE compare-and-set batch (K5 decision). The coordinator carries one
        // key per write and has no batch entry, and a second queue beside it is not an
        // option, so an effect with several keys is refused here, whole and visibly: it is
        // never sent as a chain whose partial success could be reported as the batch's.
        // (demo-server itself commits a batch atomically: POST /api/state/propose.)
        if (effect.operations.length !== 1) {
          log(`UNSUPPORTED_CAPABILITY: one interaction changed ${effect.operations.length} shared keys (${effect.operations.map((o) => o.key).join(", ")}); this page's coordinator saves one key per write, so nothing was saved. Change one key per handler.`);
          reply({ type: "denied", ...where, operationId: effect.operationId, code: "UNSUPPORTED_CAPABILITY" });
          tell({ kind: "write", result: "unsupported", code: "UNSUPPORTED_CAPABILITY" });
          return;
        }
        const ids = [effect.operationId];
        const chain: Chain = { effectId: effect.operationId, ids, reply };
        for (const [index, operation] of effect.operations.entries()) {
          const proposed = coordinator.proposeSet(operation.key, operation.value, ids[index]);
          if (!proposed.ok) {
            drain();
            for (const id of ids) chains.delete(id);
            reply({ type: "denied", ...where, operationId: effect.operationId, code: proposed.diagnostic.code });
            tell({ kind: "write", result: "denied", code: proposed.diagnostic.code });
            return;
          }
          chains.set(ids[index]!, chain);
        }
        pump();
      },
      subscribeState(_surfaceId, receive) {
        listener = receive;
        // What the coordinator already holds (a snapshot that came before the surface subscribed).
        if (coordinator.currentStateRevision > 0) receive({ type: "snapshot", ...where, revision: coordinator.currentStateRevision, state: asState(coordinator.effectiveState()) });
        return () => {
          if (listener === receive) listener = null;
        };
      },
      emitAction(effect, reply) {
        const used = token;
        token = null;
        const refuse = (why: string) => {
          log(`action ${effect.action} not sent: ${why}`);
          reply({ requestId: effect.requestId, ...where, status: `not sent: ${why}` });
          tell({ kind: "action", result: "not-sent", code: why });
        };
        if (coordinator.pendingCount === 0) {
          const prepared = coordinator.prepareAction({ action: effect.action, payload: effect.payload, requestId: effect.requestId, activationToken: used });
          drain();
          if (!prepared.ok) return refuse(prepared.diagnostic.code);
          void sendAction(prepared.request, reply);
          return;
        }
        // A write of this pane is unanswered (temporary guard, see the header): the gesture is
        // checked and used up now, the action goes out when the write is confirmed.
        const gesture = verifyUserActivationToken(used, { identity, sessionInstanceId, ...bound, action: effect.action });
        if (!gesture.ok) return refuse(gesture.code);
        waiting.push({ input: { identity, sourceRevision: bound.sourceRevision, action: effect.action, requestId: effect.requestId, payload: effect.payload as EmitActionInput["payload"] }, reply, discards });
        log(`action ${effect.action} waits for this pane's unanswered write`);
      },
    },
    onResult(result, kind) {
      const envelope = result.frame?.envelope;
      if (envelope) committed = { sourceRevision: envelope.sourceRevision, runtimeEpoch: envelope.runtimeEpoch, frameRevision: envelope.frameRevision };
      if (result.status === "ready") coordinator.markSourceFinished(committed.sourceRevision);
      else coordinator.markSourceStreaming(committed.sourceRevision);
      // An event's own result is handed over before its effects: the frame the gesture was
      // made on stays bound until they are through. Every other frame binds at once, so a
      // token never outlives the frame it was minted on.
      if (kind === "dispatch") queueMicrotask(bind);
      else bind();
    },
    attach(next) {
      if (element) for (const name of GESTURE_EVENTS) element.removeEventListener(name, onGesture, true);
      element = next;
      if (element) for (const name of GESTURE_EVENTS) element.addEventListener(name, onGesture, true);
    },
    dispose() {
      disposed = true;
      unsubscribePush();
      if (element) for (const name of GESTURE_EVENTS) element.removeEventListener(name, onGesture, true);
      element = null;
      listener = null;
    },
  };
}
