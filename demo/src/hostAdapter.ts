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
import type { SproutCallKind, SproutHostAdapters, SproutResultInfo } from "@genui/renderer-react";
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
  /**
   * Give it every session result of the pane's surface, with what the surface says about it
   * (SproutSurface onResult's third argument). The source revision of everything this
   * bridge sends is the HOST's, and it is read from there and nowhere else: `info` says
   * whose numbers the result's are. Only a result in the host's numbers ("authority")
   * binds the bridge; a preview's or a local surface's does not, and from then until the
   * next authoritative result no request is built at all.
   */
  onResult(result: FrameResult, kind: SproutCallKind, info: SproutResultInfo): void;
  /** The element the surface is drawn in: real input events inside it are the gestures. */
  attach(element: HTMLElement | null): void;
  dispose(): void;
}

export interface PaneHostOptions {
  connection: ServerConnection;
  identity: SurfaceIdentity;
  viewerId: string;
  /** ms to wait before a write is sent (makes conflicts reproducible). */
  latency(): number;
  log(entry: StateLogEntry): void;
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
  const where = { surfaceId: identity.surfaceId, surfaceGeneration: identity.surfaceGeneration };
  const log = (what: string) => options.log({ at: Date.now(), client: viewerId, what });

  /** The log this pane was made under. A fake connection of a test has none: never replaced. */
  const born = connection.logEpoch;
  const replaced = () => connection.logEpoch !== born;
  let disposed = false;
  let listener: Reply<StateReceipt> | null = null;
  /** The frame the coordinator's tokens are bound to, and the newest committed one. */
  let committed = { sourceRevision: 0, runtimeEpoch: 1, frameRevision: 0 };
  /** The surface's program is one the host published, and `committed` is of it (onResult). */
  let authoritative = false;
  let bound = committed;
  let token: UserActivationToken | null = null;
  let element: HTMLElement | null = null;

  /**
   * ONE BINDING of this pane to a program the host published: its own coordinator, the
   * requests it sent, the replies it owes, the actions that wait in it.
   *
   * A binding lasts while the surface runs sources of the host's (one revision after
   * another: the coordinator's own source-switch rule, driven by the host's real numbers
   * through advanceFrame). When the surface stops being bound to any published source (it
   * becomes a preview) the binding is RETIRED, whole: there is no number to tell its
   * coordinator, and none is made up (not 0, not "the next one"). What it had not sent is
   * withdrawn and answered; the request it had out keeps its envelope and its answer is
   * still applied to ITS coordinator and handed on for what it is; nothing is promoted in
   * it afterwards. When the surface is bound again, to whatever revision the host says, a
   * NEW binding is made with a new coordinator, as the surface itself makes a new session
   * surface: it learns the saved state from the server's snapshots and knows nothing of the
   * old one's queue.
   */
  function makeBinding() {
  const coordinator = new ClientStateSession({ identity, sessionInstanceId });
  /** Retired (see above): its queue is dead; only the answer of what was out is still taken. */
  let retired = false;
  let initReply: { id: string; reply: Reply<StateReceipt> } | null = null;
  /** How many times pending writes were taken back (a conflict, a denial, a newer snapshot). */
  let discards = 0;
  /** Writes this binding has decided to send (the coordinator's outbound proposal was taken). */
  const sent = new Set<string>();
  /**
   * Writes that were HANDED TO THE TRANSPORT (connection.request was called for them at
   * least once). Only these are "out": between the decision to send and the hand-over
   * there can be a wait (the simulated latency), and a write that is still in that wait
   * when its program is left has not gone anywhere and must not go.
   */
  const handed = new Set<string>();
  const chains = new Map<string, Chain>();
  const waiting: WaitingAction[] = [];

  const drain = () => {
    for (const diagnostic of coordinator.drainDiagnostics()) {
      if (diagnostic.code === "STATE_CONFLICT") discards++;
      log(`${diagnostic.code}: ${diagnostic.message}`);
    }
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
    if (retired || !proposal || sent.has(proposal.operationId) || disposed || replaced()) return;
    sent.add(proposal.operationId);
    void transmit(proposal);
  }

  async function transmit(input: ProposeStateInput): Promise<void> {
    const latency = options.latency();
    if (latency > 0) await sleep(latency);
    // Only scheduled so far. Its binding was retired meanwhile: it was withdrawn and answered
    // there (leaveSource), and it never leaves the page.
    if (retired || disposed) return;
    const outcome = await untilAnswered<ProposeStateOutcome>(
      `write ${input.operationId}`,
      // The hand-over. From here the request is OUT with this envelope. A later attempt of
      // the loop (no answer came) sends the SAME envelope again under the same id, also
      // after its binding was retired: whether the first attempt was applied is not known,
      // and asking again under that id is the only way to learn it and to record it. It is
      // never a new request and never another revision.
      // 507: the server's record quota, with a denied outcome in the body.
      async () => (handed.add(input.operationId), (await connection.request<ProposeResponse>("POST", "/api/state/propose", { viewerId, input }, [200, 507])).outcome),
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
      }
    } else {
      for (const id of chain.ids) chains.delete(id);
      if (outcome.kind === "denied") chain.reply({ type: "denied", ...where, operationId: chain.effectId, code: outcome.code });
      else chain.reply({ type: outcome.kind === "accepted" ? "accepted" : "conflict", ...where, operationId: chain.effectId, revision: outcome.revision, state: asState(outcome.state) });
    }
    pump();
    flushActions();
  }

  function onPush(push: StatePush): void {
    if (retired || disposed || replaced() || !sameIdentity(push.identity, identity)) return;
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

  // ---- a source switch ------------------------------------------------------------------------
  /**
   * The surface no longer runs the program this bridge's unsent work was made in. What has
   * NOT left the page is withdrawn here and answered at once, so the person is told and
   * nothing of it can go out later (never under a new id either):
   *   - a write that was queued behind the one that is out: denied with `code`;
   *   - an action that waited for that write: "not sent", with `code`;
   *   - the gesture token: gone (it was of the old program's frame).
   * The request that IS out keeps the envelope it left with (its source revision
   * included). Its answer is still applied to the coordinator and handed to the surface as
   * what it is; it ends that request and starts nothing. For a NEW REVISION of the host's
   * the coordinator is told that revision by the caller (advanceFrame) and its own
   * source-switch rule withdraws its queue; for a PREVIEW the whole binding is retired
   * (makeBinding). `code`: "STALE_EVENT" (a newer revision took the program's place) or
   * "PREVIEW_NOT_FINISHED" (there is no published source any more).
   */
  function leaveSource(code: "STALE_EVENT" | "PREVIEW_NOT_FINISHED"): void {
    discards++;
    for (const action of waiting.splice(0)) {
      log(`action ${action.input.action} not sent: the interface's source changed before the write it waited for was answered (${code})`);
      action.reply({ requestId: action.input.requestId, ...where, status: `not sent: ${code}` });
    }
    for (const chain of new Set(chains.values())) {
      // Out (handed to the transport): answered by its own request. One that was only
      // scheduled is withdrawn with the rest.
      if (chain.ids.some((id) => handed.has(id))) {
        chain.broken = true;
        continue;
      }
      for (const id of chain.ids) chains.delete(id);
      log(`write ${chain.effectId} withdrawn before it was sent: the interface's source changed (${code})`);
      chain.reply({ type: "denied", ...where, operationId: chain.effectId, code });
    }
    // An initialisation that was not sent belongs to the old program too; the new one makes its own.
    if (initReply && !handed.has(initReply.id)) initReply = null;
  }

  // ---- actions ------------------------------------------------------------------------------
  function flushActions(): void {
    if (retired || coordinator.pendingCount > 0) return;
    for (const action of waiting.splice(0)) {
      if (action.discards !== discards) action.reply({ requestId: action.input.requestId, ...where, status: "not sent: the change it was made with was not saved" });
      else void sendAction({ ...action.input, expectedStateRevision: coordinator.currentStateRevision }, action.reply);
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
    } else if (outcome.kind === "conflict") {
      log(`action ${input.action} NOT sent to the agent: the state is at revision ${outcome.currentStateRevision}, the action stood on ${input.expectedStateRevision}`);
      if (outcome.currentStateRevision > coordinator.currentStateRevision) {
        coordinator.applyAuthoritativePush(outcome.currentStateRevision, outcome.state, identity);
        drain();
      }
      reply({ requestId: input.requestId, ...where, status: "conflict: the state changed first; not sent", committedStateRevision: outcome.currentStateRevision, state: asState(outcome.state) });
    } else {
      log(`action ${input.action} denied: ${outcome.code}: ${outcome.message}`);
      reply({ requestId: input.requestId, ...where, status: `denied: ${outcome.code}` });
    }
  }

  let unsubscribePush: () => void = () => undefined;

  return {
    coordinator,
    drain,
    /** Begins to take the server's snapshots (the newest known one at once). Called when the
     *  pane holds this binding: a snapshot goes to the surface, whose result comes back here. */
    start() {
      if (!retired) unsubscribePush = connection.onPush(identity.scopeId, identity.surfaceId, onPush);
    },
    /** A write was decided on and has not been handed to the transport yet (it waits out the simulated latency). */
    scheduled: () => [...sent].some((id) => !handed.has(id)),
    /** The surface runs another revision of the host's now (the caller tells the coordinator which). */
    leave: leaveSource,
    /** The surface is bound to no published source any more: see makeBinding. */
    retire(code: "PREVIEW_NOT_FINISHED" | "STALE_EVENT") {
      leaveSource(code);
      retired = true;
      unsubscribePush();
    },
    dispose: () => unsubscribePush(),
    proposeState(effect: Parameters<NonNullable<SproutHostAdapters["proposeState"]>>[0], reply: Reply<StateReceipt>) {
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
          return;
        }
        chains.set(ids[index]!, chain);
      }
      pump();
    },
    /** `used`: the gesture token of the event that asked (taken from the pane, used up). */
    emitAction(effect: Parameters<NonNullable<SproutHostAdapters["emitAction"]>>[0], reply: Reply<ResultReceipt>, used: UserActivationToken | null, refuse: (why: string) => void) {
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
  };
  }

  /** The pane's present binding; null while the surface is bound to no published source. */
  let binding: ReturnType<typeof makeBinding> | null = null;
  const bind = () => {
    bound = committed;
    binding?.coordinator.advanceFrame(bound);
    // (A new revision: the coordinator's own rule withdrew what it had queued; said in the log.)
    binding?.drain();
  };

  // ---- gestures ---------------------------------------------------------------------------
  // A token exists only from a trusted input event inside this pane's element until the
  // end of that event's task, for this mount, this identity and the frame committed then.
  const onGesture = (event: Event) => {
    if (!event.isTrusted) return;
    token = binding ? binding.coordinator.mintActivationToken() : null;
    setTimeout(() => (token = null), 0);
  };

  return {
    adapters: {
      proposeState(effect, reply) {
        // No published source stands behind what the surface shows (a preview, or a surface
        // that numbers its own sources): there is no revision of the host's to send this
        // under, so nothing is sent. (Such a surface is not given these adapters by the
        // renderer in the first place; this is the bridge's own side of the same rule.)
        if (!authoritative || !binding) {
          log(`${effect.type} ${effect.operationId} not sent: the surface's source has no revision of the host's (a preview)`);
          if (effect.type === "proposeState") reply({ type: "denied", ...where, operationId: effect.operationId, code: "PREVIEW_NOT_FINISHED" });
          return;
        }
        binding.proposeState(effect, reply);
      },
      subscribeState(_surfaceId, receive) {
        listener = receive;
        // What the coordinator already holds (a snapshot that came before the surface subscribed).
        if (binding && binding.coordinator.currentStateRevision > 0) receive({ type: "snapshot", ...where, revision: binding.coordinator.currentStateRevision, state: asState(binding.coordinator.effectiveState()) });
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
        };
        if (!authoritative || !binding) return refuse("PREVIEW_NOT_FINISHED");
        binding.emitAction(effect, reply, used, refuse);
      },
    },
    onResult(result, kind, info) {
      // Whose numbers this result's are, and which of the host's revisions (null: none).
      const was = authoritative ? committed.sourceRevision : null;
      const now = info?.revisionSpace === "authority" && info.sourceRevision !== null ? info.sourceRevision : null;
      authoritative = now !== null;
      if (now === null) {
        // Not the host's numbers: nothing of the result is taken (its envelope's revision is
        // the surface's own count and must never be sent as the host's). Becoming a preview
        // is NOT the publication of another revision: the coordinator is told no number.
        // The binding is retired instead (makeBinding), and the gesture with it.
        token = null;
        binding?.retire("PREVIEW_NOT_FINISHED");
        binding = null;
        return;
      }
      // Bound to a source of the host's: a new binding after a preview (or at the start); on
      // the present one, another revision withdraws what this bridge still held for the old
      // program, before the coordinator is told the new number (bind, below).
      let fresh = false;
      if (!binding) fresh = true;
      else if (was !== null && now !== was) {
        token = null;
        // A write that was decided on and has not left yet must not leave under the old
        // revision, and the coordinator (which counts it as in flight) has no way to take it
        // back: that binding is retired, and the new revision gets a binding of its own.
        if (binding.scheduled()) {
          binding.retire("STALE_EVENT");
          fresh = true;
        } else binding.leave("STALE_EVENT");
      }
      if (fresh) binding = makeBinding();
      const present = binding!;
      const coordinator = present.coordinator;
      const envelope = result.frame?.envelope;
      // The host's revision, as the surface was given it and the session carried it (the envelope's is the same number).
      if (envelope) committed = { sourceRevision: now, runtimeEpoch: envelope.runtimeEpoch, frameRevision: envelope.frameRevision };
      else committed = { ...committed, sourceRevision: now };
      if (result.status === "ready") coordinator.markSourceFinished(committed.sourceRevision);
      else coordinator.markSourceStreaming(committed.sourceRevision);
      // An event's own result is handed over before its effects: the frame the gesture was
      // made on stays bound until they are through. Every other frame binds at once, so a
      // token never outlives the frame it was minted on.
      if (kind === "dispatch") queueMicrotask(bind);
      else bind();
      // Last: the snapshot it brings goes to the surface, and the surface's result comes back into this function.
      if (fresh) present.start();
    },
    attach(next) {
      if (element) for (const name of GESTURE_EVENTS) element.removeEventListener(name, onGesture, true);
      element = next;
      if (element) for (const name of GESTURE_EVENTS) element.addEventListener(name, onGesture, true);
    },
    dispose() {
      disposed = true;
      binding?.dispose();
      if (element) for (const name of GESTURE_EVENTS) element.removeEventListener(name, onGesture, true);
      element = null;
      listener = null;
    },
  };
}
