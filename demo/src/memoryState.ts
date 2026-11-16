/**
 * IN-MEMORY DEMO, NOT A REAL SERVER. A stand-in for the state service a host would
 * have: one record per surface id, compare-and-set on a revision, a snapshot to every
 * other subscriber when a write is accepted. It lives in this page's memory: a reload
 * loses it, there is no actor, no permission check, no persistence, no second browser.
 * The real contract (identity, schema versions, outbox, receipts) is another package.
 */
import type { JsonValue } from "@genui/protocol";
import type { StateReceipt } from "@genui/session";
import { applyOperations } from "@genui/session";
import type { SproutHostAdapters } from "@genui/renderer-react";

interface Record_ {
  revision: number;
  state: Record<string, JsonValue>;
}
export interface StateLogEntry {
  at: number;
  surfaceId: string;
  client: string;
  what: string;
}

export interface MemoryStateServer {
  /** The adapters of one client (one pane). */
  adapters(client: string): Pick<SproutHostAdapters, "proposeState" | "subscribeState">;
  read(surfaceId: string): Record_;
  /** As an agent or another service would: a write that did not come from a pane. */
  patch(surfaceId: string, key: string, value: JsonValue): void;
  reset(surfaceId: string): void;
  onLog(listener: (entry: StateLogEntry) => void): () => void;
}

export function createMemoryStateServer(latencyMs: () => number): MemoryStateServer {
  const records = new Map<string, Record_>();
  const subscribers = new Map<string, Set<{ client: string; listener: (receipt: StateReceipt) => void }>>();
  const logListeners = new Set<(entry: StateLogEntry) => void>();
  const read = (surfaceId: string): Record_ => records.get(surfaceId) ?? { revision: 0, state: {} };
  const log = (surfaceId: string, client: string, what: string) => {
    for (const listener of [...logListeners]) listener({ at: Date.now(), surfaceId, client, what });
  };
  const later = (run: () => void) => {
    const ms = latencyMs();
    if (ms > 0) setTimeout(run, ms);
    else run();
  };
  const broadcast = (surfaceId: string, except: string | null) => {
    const record = read(surfaceId);
    for (const subscriber of [...(subscribers.get(surfaceId) ?? [])]) {
      if (subscriber.client !== except) subscriber.listener({ type: "snapshot", revision: record.revision, state: record.state });
    }
  };
  return {
    read,
    adapters(client) {
      return {
        proposeState(effect, reply) {
          later(() => {
            const record = read(effect.surfaceId);
            if (effect.type === "initState") {
              // Create-if-absent: only the first one makes the record.
              if (record.revision === 0) {
                records.set(effect.surfaceId, { revision: 1, state: effect.defaults });
                log(effect.surfaceId, client, `init -> revision 1 ${JSON.stringify(effect.defaults)}`);
                broadcast(effect.surfaceId, client);
              }
              const now = read(effect.surfaceId);
              reply({ type: "snapshot", revision: now.revision, state: now.state });
              return;
            }
            const keys = effect.operations.map((o) => o.key).join(", ");
            if (effect.baseRevision !== record.revision) {
              log(effect.surfaceId, client, `CONFLICT set ${keys}: based on revision ${effect.baseRevision}, the record is at ${record.revision}`);
              reply({ type: "conflict", operationId: effect.operationId, revision: record.revision, state: record.state });
              return;
            }
            const next = { revision: record.revision + 1, state: applyOperations(record.state, effect.operations) };
            records.set(effect.surfaceId, next);
            log(effect.surfaceId, client, `accepted set ${keys} -> revision ${next.revision}`);
            reply({ type: "accepted", operationId: effect.operationId, revision: next.revision, state: next.state });
            broadcast(effect.surfaceId, client);
          });
        },
        subscribeState(surfaceId, listener) {
          const entry = { client, listener };
          let set = subscribers.get(surfaceId);
          if (!set) subscribers.set(surfaceId, (set = new Set()));
          set.add(entry);
          return () => void set.delete(entry);
        },
      };
    },
    patch(surfaceId, key, value) {
      const record = read(surfaceId);
      const next = { revision: record.revision + 1, state: { ...record.state, [key]: value } };
      records.set(surfaceId, next);
      log(surfaceId, "agent (simulated)", `patch ${key} -> revision ${next.revision}`);
      broadcast(surfaceId, null);
    },
    reset(surfaceId) {
      records.delete(surfaceId);
      log(surfaceId, "page", "record deleted");
    },
    onLog(listener) {
      logListeners.add(listener);
      return () => void logListeners.delete(listener);
    },
  };
}
