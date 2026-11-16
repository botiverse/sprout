// TEST-ONLY. Drives a pane's state bridge (demo/src/hostAdapter.ts) the way a SproutSurface
// drives it, without a surface: every effect is preceded by the RESULT of the call that
// made it (the shared bridge plans from results), stamped as the session stamps it (the
// program's source revision, the confirmed state revision it stands on), and a gesture is
// an input event on the element the pane was attached to.
import type { ResultReceipt, StateReceipt } from "@genui/session";
import type { SurfaceIdentity } from "@sprout-ui/state-action";
import type { PaneHost } from "../../demo/src/hostAdapter";

export type DriverRequest =
  | { write: [string, unknown][]; action?: undefined; id: string; reply?: (receipt: StateReceipt) => void }
  | { action: string; write?: undefined; id: string; reply?: (receipt: ResultReceipt) => void };

export function driveSurface(host: PaneHost, identity: SurfaceIdentity, onEffects: (effects: readonly { type: string; operationId?: string; requestId?: string }[]) => void = () => undefined) {
  /** The host's revision of the program the "surface" runs; null: a preview. */
  let sourceRevision: number | null = null;
  let stateRevision = 0;
  let frameRevision = 0;
  const pushed: StateReceipt[] = [];
  const sentEffects = new Map<string, unknown>();
  const took = (revision: unknown) => {
    if (typeof revision === "number" && revision > stateRevision) stateRevision = revision;
  };
  host.adapters.subscribeState!(identity.surfaceId, (receipt) => {
    took((receipt as { revision?: number }).revision);
    pushed.push(receipt);
  });
  const listeners = new Set<(event: { isTrusted: boolean; type: string }) => void>();
  host.attach({ addEventListener: (_: string, handler: (event: { isTrusted: boolean; type: string }) => void) => void listeners.add(handler), removeEventListener: (_: string, handler: (event: { isTrusted: boolean; type: string }) => void) => void listeners.delete(handler) } as unknown as HTMLElement);
  const info = () => (sourceRevision === null ? { revisionSpace: "preview" as const, sourceRevision: null } : { revisionSpace: "authority" as const, sourceRevision });
  // `onEffects`: told the effects of every result before the bridge is (as ChatBlock notes one result's effects as one gesture).
  const result = (status: string, effects: unknown[], next = true) => (
    onEffects(effects as never),
    { status, changed: true, effects, frame: { envelope: { surfaceId: identity.surfaceId, surfaceGeneration: identity.surfaceGeneration, sourceRevision: sourceRevision ?? 1, stateRevision, runtimeEpoch: 1, frameRevision: next ? ++frameRevision : frameRevision } } } as never);
  const at = { surfaceId: identity.surfaceId, surfaceGeneration: identity.surfaceGeneration };
  return {
    /** Snapshots the bridge handed to the surface (other people's writes, the state at mount). */
    pushed,
    get stateRevision() {
      return stateRevision;
    },
    get sourceRevision() {
      return sourceRevision;
    },
    /** The surface finished (or, `status` "preview", is still receiving) a source at the host's `revision`. */
    source(revision: number, status: "ready" | "preview" = "ready") {
      sourceRevision = revision;
      host.onResult(result(status, []), status === "ready" ? "finish" : "source", info());
    },
    /** The surface is a preview now: no revision of the host's stands behind it. */
    preview() {
      sourceRevision = null;
      host.onResult(result("preview", []), "source", info());
    },
    /** Another frame of the same program (a timer's render). */
    tick() {
      host.onResult(result(sourceRevision === null ? "preview" : "ready", []), "tick", info());
    },
    /** An input event in the block. */
    gesture(isTrusted = true) {
      for (const listener of [...listeners]) listener({ isTrusted, type: "click" });
    },
    /** The program's create-if-absent initialisation (the surface emits it when a source has finished). */
    init(id: string, defaults: Record<string, unknown>, reply: (receipt: StateReceipt) => void = () => undefined) {
      const effect = { type: "initState" as const, ...at, sourceRevision: sourceRevision ?? 1, operationId: id, expectedRevision: 0 as const, defaults: defaults as never, schemaVersion: 1 };
      host.onResult(result("ready", [effect], false), "finish", info());
      host.adapters.proposeState!(effect, (receipt) => (took((receipt as { revision?: number }).revision), reply(receipt)));
    },
    /** The surface asks again for a write that has no answer (its retryState): the SAME effect, in a result of a "state" call. */
    retry(id: string, reply: (receipt: StateReceipt) => void = () => undefined) {
      const effect = sentEffects.get(id);
      if (!effect) throw new Error(`no write ${id} was made`);
      host.onResult(result("ready", [effect], false), "state", info());
      host.adapters.proposeState!(effect as never, (receipt) => (took((receipt as { revision?: number }).revision), reply(receipt)));
    },
    /** ONE dispatch (one handler run) with these effects, in order. */
    dispatch(...requests: DriverRequest[]) {
      const effects = requests.map((request) =>
        request.write !== undefined
          ? { type: "proposeState" as const, ...at, sourceRevision: sourceRevision ?? 1, operationId: request.id, baseRevision: stateRevision, operations: request.write.map(([key, value]) => ({ op: "set" as const, key, value: value as never })) }
          : { type: "emitAction" as const, ...at, sourceRevision: sourceRevision ?? 1, action: "reply", requestId: request.id, expectedStateRevision: stateRevision, payload: { text: request.action } });
      for (const effect of effects) if (effect.type === "proposeState") sentEffects.set(effect.operationId, effect);
      host.onResult(result(sourceRevision === null ? "preview" : "ready", effects), "dispatch", info());
      effects.forEach((effect, index) => {
        const request = requests[index]!;
        if (effect.type === "proposeState") host.adapters.proposeState!(effect, (receipt) => (took((receipt as { revision?: number }).revision), (request as { reply?: (receipt: StateReceipt) => void }).reply?.(receipt)));
        else host.adapters.emitAction!(effect, (receipt) => (took(receipt.committedStateRevision), (request as { reply?: (receipt: ResultReceipt) => void }).reply?.(receipt)));
      });
    },
  };
}
