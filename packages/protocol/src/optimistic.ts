import { PROTOCOL_VERSION } from "./constants.js";
import { compareOrderKeys } from "./fractionalIndex.js";
import { resolveListInsertOrderKey } from "./reducer.js";
import type {
  LocalPendingOp,
  SharedSchema,
  StoredListItem,
  ViewerFieldState,
  ViewerListState,
  ViewerPerUserState,
  ViewerSetState,
  ViewerSnapshot,
  ViewerStateValue,
} from "./types.js";

export interface OptimisticProjection {
  readonly snapshot: ViewerSnapshot;
  /** State keys that have at least one unconfirmed local operation in flight. */
  readonly pendingStates: readonly string[];
  /** Triggering `sourceNodeId`s with unconfirmed operations (used for 1s local "Saving..." UI). */
  readonly pendingNodeIds: readonly string[];
  /** Stage operations waiting for server confirmation (never applied optimistically). */
  readonly pendingStageOps: readonly LocalPendingOp[];
}

/**
 * Deterministically overlays client-local pending operations onto the latest
 * server-confirmed `ViewerSnapshot`.
 *
 * Per raft-design rules:
 * - `stage.advance` is NEVER applied optimistically (recorded in `pendingStageOps` only).
 * - Delayed `list.remove` (5s undo window) removes the item optimistically immediately,
 *   unless the state has since been locked by a stage transition.
 */
export function projectOptimisticSnapshot(
  schema: SharedSchema,
  confirmed: ViewerSnapshot,
  pendingOps: readonly LocalPendingOp[],
  viewerId: string,
): OptimisticProjection {
  const locked = new Set(confirmed.lockedStates);
  const states: Record<string, ViewerStateValue> = { ...confirmed.states };
  const pendingStates = new Set<string>();
  const pendingNodeIds = new Set<string>();
  const pendingStageOps: LocalPendingOp[] = [];

  for (const op of pendingOps) {
    if (!Object.hasOwn(schema, op.state)) continue;
    if (locked.has(op.state)) continue;
    const spec = schema[op.state]!;
    const current = states[op.state];
    if (!current || current.kind !== spec.kind) continue;

    pendingStates.add(op.state);
    if (op.sourceNodeId) pendingNodeIds.add(op.sourceNodeId);

    if (spec.kind === "stage") {
      pendingStageOps.push(op);
      continue;
    }

    switch (spec.kind) {
      case "field": {
        if (op.op.type === "set") {
          const prev = current as ViewerFieldState;
          states[op.state] = { ...prev, value: op.op.value, updatedBy: viewerId };
        }
        break;
      }

      case "perUser": {
        const prev = current as ViewerPerUserState;
        const prevMine = prev.mine;
        const nextCounts = prev.counts ? { ...prev.counts } : undefined;
        let nextTotal = prev.total;

        if (op.op.type === "set") {
          const nextVal = op.op.value;
          if (prevMine !== nextVal) {
            if (prevMine !== null) {
              const oldKey = String(prevMine);
              if (nextCounts && nextCounts[oldKey]) {
                nextCounts[oldKey] -= 1;
                if (nextCounts[oldKey] <= 0) delete nextCounts[oldKey];
              }
            } else {
              nextTotal += 1;
            }
            if (nextCounts) {
              const newKey = String(nextVal);
              nextCounts[newKey] = (nextCounts[newKey] ?? 0) + 1;
            }
          }
          states[op.state] = {
            ...prev,
            mine: nextVal,
            total: nextTotal,
            ...(nextCounts ? { counts: nextCounts } : {}),
          };
        } else if (op.op.type === "clear" && prevMine !== null) {
          const oldKey = String(prevMine);
          if (nextCounts && nextCounts[oldKey]) {
            nextCounts[oldKey] -= 1;
            if (nextCounts[oldKey] <= 0) delete nextCounts[oldKey];
          }
          nextTotal = Math.max(0, nextTotal - 1);
          states[op.state] = {
            ...prev,
            mine: null,
            total: nextTotal,
            ...(nextCounts ? { counts: nextCounts } : {}),
          };
        }
        break;
      }

      case "set": {
        const prev = current as ViewerSetState;
        if (op.op.type === "add" && "value" in op.op && !prev.items.includes(op.op.value)) {
          states[op.state] = { ...prev, items: [...prev.items, op.op.value] };
        } else if (op.op.type === "remove" && "value" in op.op) {
          const removeVal = op.op.value;
          states[op.state] = { ...prev, items: prev.items.filter((v) => v !== removeVal) };
        }
        break;
      }

      case "list": {
        const prev = current as ViewerListState;
        if (op.op.type === "append") {
          const id = op.provisionalItemId ?? `pending_${op.opId}`;
          let orderKey: string | undefined;
          if (spec.order) {
            const pos = resolveListInsertOrderKey(prev.items, op.op.afterId, op.op.beforeId);
            if (pos.ok) orderKey = pos.orderKey;
          }
          const newItem: StoredListItem = {
            id,
            value: op.op.item,
            owner: viewerId,
            seq: prev.seq,
            updatedBy: viewerId,
            ...(orderKey ? { orderKey } : {}),
          };
          const items = spec.order
            ? [...prev.items, newItem].sort((a, b) => compareOrderKeys(a.orderKey ?? "", b.orderKey ?? ""))
            : [...prev.items, newItem];
          states[op.state] = { ...prev, items };
        } else if (op.op.type === "update") {
          const opUpdate = op.op;
          states[op.state] = {
            ...prev,
            items: prev.items.map((it) =>
              it.id === opUpdate.id ? { ...it, value: opUpdate.item, updatedBy: viewerId } : it,
            ),
          };
        } else if (op.op.type === "remove" && "id" in op.op) {
          const removeId = op.op.id;
          states[op.state] = {
            ...prev,
            items: prev.items.filter((it) => it.id !== removeId),
          };
        } else if (op.op.type === "move" && spec.order) {
          const moveOp = op.op;
          const pos = resolveListInsertOrderKey(
            prev.items,
            moveOp.afterId,
            moveOp.beforeId,
            moveOp.id,
          );
          if (pos.ok) {
            const items = prev.items
              .map((it) => (it.id === moveOp.id ? { ...it, orderKey: pos.orderKey } : it))
              .sort((a, b) => compareOrderKeys(a.orderKey ?? "", b.orderKey ?? ""));
            states[op.state] = { ...prev, items };
          }
        }
        break;
      }

      case "counter": {
        if (op.op.type === "add" && "delta" in op.op) {
          const prev = current as { kind: "counter"; value: number; seq: number; redacted?: boolean };
          states[op.state] = { ...prev, value: prev.value + op.op.delta };
        }
        break;
      }
    }
  }

  return {
    snapshot: {
      protocolVersion: PROTOCOL_VERSION,
      seq: confirmed.seq,
      lockedStates: confirmed.lockedStates,
      states,
    },
    pendingStates: Array.from(pendingStates).sort(),
    pendingNodeIds: Array.from(pendingNodeIds).sort(),
    pendingStageOps,
  };
}
