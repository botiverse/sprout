import { PROTOCOL_VERSION } from "../constants.js";
import type { SharedSchema, SharedSnapshot, SharedStateSpec, StageStateSpec, StoredStateValue } from "../types.js";
import { compareCodePoints, setOwnProp } from "../value.js";

/**
 * Constructs the initial seq-0 authoritative snapshot from a validated schema.
 */
export function createInitialSnapshot(schema: SharedSchema): SharedSnapshot {
  const states: Record<string, StoredStateValue> = {};

  for (const [key, spec] of Object.entries(schema)) {
    setOwnProp(states, key, createInitialStateValue(spec));
  }

  return {
    protocolVersion: PROTOCOL_VERSION,
    seq: 0,
    states,
  };
}

function createInitialStateValue(spec: SharedStateSpec): StoredStateValue {
  switch (spec.kind) {
    case "field": {
      const val =
        typeof spec.initial === "number" && Object.is(spec.initial, -0)
          ? 0
          : (spec.initial ?? null);
      return { kind: "field", value: val, seq: 0, updatedBy: null };
    }
    case "perUser":
      return { kind: "perUser", entries: {}, seq: 0 };
    case "set":
      return {
        kind: "set",
        items: spec.initial
          ? spec.initial.map((v) => (typeof v === "number" && Object.is(v, -0) ? 0 : v))
          : [],
        seq: 0,
      };
    case "list":
      return { kind: "list", items: [], seq: 0 };
    case "counter": {
      const init = spec.initial ?? 0;
      return { kind: "counter", value: Object.is(init, -0) ? 0 : init, seq: 0 };
    }
    case "stage":
      return {
        kind: "stage",
        current: spec.initial ?? spec.stages[0]!,
        seq: 0,
        updatedBy: null,
      };
  }
}

/**
 * Returns the Unicode code-point sorted list of state keys currently locked by any stage state in `snapshot`.
 */
export function getLockedStates(schema: SharedSchema, snapshot: SharedSnapshot): string[] {
  const locked = new Set<string>();
  for (const [key, spec] of Object.entries(schema)) {
    if (spec.kind !== "stage" || !spec.locks) continue;
    const stored = Object.hasOwn(snapshot.states, key) ? snapshot.states[key] : undefined;
    if (!stored || stored.kind !== "stage") continue;
    if (!Object.hasOwn(spec.locks, stored.current)) continue;
    const targets = spec.locks[stored.current];
    if (!Array.isArray(targets)) continue;
    for (const target of targets) {
      locked.add(target);
    }
  }
  return Array.from(locked).sort(compareCodePoints);
}

/**
 * Returns `true` iff `stateKey` is locked in `snapshot` AND remains locked in EVERY
 * stage reachable from the current stage of at least one locking `stage` state.
 * Guarantees reversible locks (e.g. `open <-> paused`) NEVER trigger permanent HMAC key destruction.
 */
export function isStatePermanentlyLocked(
  schema: SharedSchema,
  snapshot: SharedSnapshot,
  stateKey: string,
): boolean {
  for (const [key, spec] of Object.entries(schema)) {
    if (spec.kind !== "stage" || !spec.locks) continue;
    const stored = Object.hasOwn(snapshot.states, key) ? snapshot.states[key] : undefined;
    if (!stored || stored.kind !== "stage") continue;

    const locksState = (stageName: string): boolean => {
      if (!spec.locks || !Object.hasOwn(spec.locks, stageName)) return false;
      const targets = spec.locks[stageName];
      return Array.isArray(targets) && targets.includes(stateKey);
    };

    if (!locksState(stored.current)) continue;

    // BFS all stages reachable from `stored.current` (including itself).
    const adj = new Map<string, string[]>();
    for (const edge of Object.keys(spec.advance)) {
      const [src, dst] = edge.split("->");
      if (!src || !dst) continue;
      const list = adj.get(src);
      if (list) list.push(dst);
      else adj.set(src, [dst]);
    }
    const visited = new Set<string>([stored.current]);
    const queue: string[] = [stored.current];
    let escaped = false;
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (!locksState(cur)) {
        escaped = true;
        break;
      }
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    if (!escaped) return true;
  }
  return false;
}

/**
 * Determines whether advancing `stage` from `from` to `to` has no path back to `from`.
 * Drives the host's "confirm once before an irreversible stage" rule consistently across clients.
 */
export function isTransitionIrreversible(
  spec: StageStateSpec,
  from: string,
  to: string,
): boolean {
  if (!Object.hasOwn(spec.advance, `${from}->${to}`)) return true;

  const adj = new Map<string, string[]>();
  for (const edge of Object.keys(spec.advance)) {
    const [src, dst] = edge.split("->");
    if (!src || !dst) continue;
    const list = adj.get(src);
    if (list) list.push(dst);
    else adj.set(src, [dst]);
  }

  const visited = new Set<string>([to]);
  const queue: string[] = [to];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const nexts = adj.get(cur);
    if (!nexts) continue;
    for (const nxt of nexts) {
      if (nxt === from) return false;
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return true;
}

