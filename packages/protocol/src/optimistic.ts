import {
  DEFAULT_MAX_COLLECTION_ITEMS,
  MAX_SAFE_INT,
  MIN_SAFE_INT,
  PROTOCOL_VERSION,
} from "./constants.js";
import type { SproutOpRejectCode } from "./constants.js";
import { compareOrderKeys } from "./fractionalIndex.js";
import { resolveListInsertOrderKey } from "./reducer.js";
import type {
  LocalPendingOp,
  SharedSchema,
  StoredListItem,
  ViewerCounterState,
  ViewerFieldState,
  ViewerListState,
  ViewerPerUserState,
  ViewerSetState,
  ViewerSnapshot,
  ViewerStateValue,
} from "./types.js";
import {
  formatCanonicalPrimitive,
  isSafeInt,
  isValidScalarValue,
  setOwnProp,
  validateObjectValue,
} from "./value.js";

export interface RejectedLocalOp {
  readonly opId: string;
  readonly state: string;
  readonly code: SproutOpRejectCode;
  readonly message: string;
}

export interface OptimisticProjection {
  readonly snapshot: ViewerSnapshot;
  /** State keys that have at least one valid unconfirmed local operation in flight. */
  readonly pendingStates: readonly string[];
  /** Triggering `sourceNodeId`s with unconfirmed operations (used for 1s local "Saving..." UI). */
  readonly pendingNodeIds: readonly string[];
  /** Stage operations waiting for server confirmation (never applied optimistically). */
  readonly pendingStageOps: readonly LocalPendingOp[];
  /** Pending ops rejected immediately by local schema/bounds/lock validation (never flashed in UI). */
  readonly rejectedLocalOps: readonly RejectedLocalOp[];
}

function asciiSort(values: Iterable<string>): string[] {
  return Array.from(values).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Deterministically overlays client-local pending operations onto the latest
 * server-confirmed `ViewerSnapshot`, applying the EXACT same value, bounds, lock,
 * and ordering rules as `applySharedOp` so invalid ops never flash bogus values.
 *
 * Per raft-design rules:
 * - `stage.advance` is NEVER applied optimistically (recorded in `pendingStageOps` only).
 * - Delayed `list.remove` (5s undo window) removes the item optimistically immediately,
 *   and is dropped cleanly if the state has since been locked by a stage transition.
 * - Never throws on any input.
 */
export function projectOptimisticSnapshot(
  schema: SharedSchema,
  confirmed: ViewerSnapshot,
  pendingOps: readonly LocalPendingOp[],
  viewerId: string,
): OptimisticProjection {
  const locked = new Set(confirmed.lockedStates);
  const states: Record<string, ViewerStateValue> = {};
  for (const [k, v] of Object.entries(confirmed.states)) {
    setOwnProp(states, k, v);
  }

  const pendingStates = new Set<string>();
  const pendingNodeIds = new Set<string>();
  const pendingStageOps: LocalPendingOp[] = [];
  const rejectedLocalOps: RejectedLocalOp[] = [];

  for (const op of pendingOps) {
    if (!Object.hasOwn(schema, op.state)) {
      rejectedLocalOps.push({
        opId: op.opId,
        state: op.state,
        code: "validation_failed",
        message: `Unknown shared state "${op.state}".`,
      });
      continue;
    }

    if (locked.has(op.state)) {
      rejectedLocalOps.push({
        opId: op.opId,
        state: op.state,
        code: "stage_locked",
        message: `State "${op.state}" is locked by the current stage.`,
      });
      continue;
    }

    const spec = schema[op.state]!;
    const current = Object.hasOwn(states, op.state) ? states[op.state] : undefined;
    if (!current || current.kind !== spec.kind) {
      rejectedLocalOps.push({
        opId: op.opId,
        state: op.state,
        code: "validation_failed",
        message: `Viewer snapshot state "${op.state}" does not match schema kind "${spec.kind}".`,
      });
      continue;
    }

    if (spec.kind === "stage") {
      if (op.op.type !== "advance") {
        rejectedLocalOps.push({
          opId: op.opId,
          state: op.state,
          code: "validation_failed",
          message: `Unsupported op "${op.op.type}" for stage.`,
        });
        continue;
      }
      const edge = `${(current as { current: string }).current}->${op.op.to}`;
      if (!Object.hasOwn(spec.advance, edge)) {
        rejectedLocalOps.push({
          opId: op.opId,
          state: op.state,
          code: "validation_failed",
          message: `Stage transition "${edge}" is not declared.`,
        });
        continue;
      }
      pendingStates.add(op.state);
      if (op.sourceNodeId) pendingNodeIds.add(op.sourceNodeId);
      pendingStageOps.push(op);
      continue;
    }

    switch (spec.kind) {
      case "field": {
        const prev = current as ViewerFieldState;
        if (op.op.type !== "set") {
          rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "validation_failed", message: "Unsupported field op." });
          continue;
        }
        if (op.op.value !== null && !isValidScalarValue(spec.value, op.op.value)) {
          rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "validation_failed", message: "Field value fails schema validation." });
          continue;
        }
        const val = typeof op.op.value === "number" && Object.is(op.op.value, -0) ? 0 : op.op.value;
        setOwnProp(states, op.state, { ...prev, value: val, updatedBy: viewerId });
        break;
      }

      case "perUser": {
        const prev = current as ViewerPerUserState;
        const prevMine = prev.mine;
        const countsMap = prev.counts ? new Map<string, number>(Object.entries(prev.counts)) : null;
        let nextTotal = prev.total;

        if (op.op.type === "set") {
          const nextVal = typeof op.op.value === "number" && Object.is(op.op.value, -0) ? 0 : op.op.value;
          if (!isValidScalarValue(spec.value, nextVal)) {
            rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "validation_failed", message: "perUser value fails schema validation." });
            continue;
          }
          if (prevMine !== nextVal) {
            if (prevMine !== null) {
              const oldKey = formatCanonicalPrimitive(prevMine);
              if (countsMap) {
                const dec = (countsMap.get(oldKey) ?? 0) - 1;
                if (dec <= 0) countsMap.delete(oldKey);
                else countsMap.set(oldKey, dec);
              }
            } else {
              nextTotal += 1;
            }
            if (countsMap) {
              const newKey = formatCanonicalPrimitive(nextVal);
              countsMap.set(newKey, (countsMap.get(newKey) ?? 0) + 1);
            }
          }
          const nextCounts = countsMap ? mapToOwnRecord(countsMap) : undefined;
          setOwnProp(states, op.state, {
            ...prev,
            mine: nextVal,
            total: nextTotal,
            ...(nextCounts !== undefined ? { counts: nextCounts } : {}),
          });
        } else if (op.op.type === "clear") {
          if (prevMine !== null) {
            const oldKey = formatCanonicalPrimitive(prevMine);
            if (countsMap) {
              const dec = (countsMap.get(oldKey) ?? 0) - 1;
              if (dec <= 0) countsMap.delete(oldKey);
              else countsMap.set(oldKey, dec);
            }
            nextTotal = Math.max(0, nextTotal - 1);
          }
          const nextCounts = countsMap ? mapToOwnRecord(countsMap) : undefined;
          setOwnProp(states, op.state, {
            ...prev,
            mine: null,
            total: nextTotal,
            ...(nextCounts !== undefined ? { counts: nextCounts } : {}),
          });
        } else {
          rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "validation_failed", message: "Unsupported perUser op." });
          continue;
        }
        break;
      }

      case "set": {
        const prev = current as ViewerSetState;
        const max = spec.max ?? DEFAULT_MAX_COLLECTION_ITEMS;
        if (op.op.type === "add" && "value" in op.op) {
          const val = typeof op.op.value === "number" && Object.is(op.op.value, -0) ? 0 : op.op.value;
          if (!isValidScalarValue(spec.value, val)) {
            rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "validation_failed", message: "Set element fails schema validation." });
            continue;
          }
          if (!prev.items.includes(val)) {
            if (prev.items.length >= max) {
              rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "over_max", message: `Set "${op.state}" reached max size ${max}.` });
              continue;
            }
            setOwnProp(states, op.state, { ...prev, items: [...prev.items, val] });
          }
        } else if (op.op.type === "remove" && "value" in op.op) {
          const removeVal = typeof op.op.value === "number" && Object.is(op.op.value, -0) ? 0 : op.op.value;
          if (!isValidScalarValue(spec.value, removeVal)) {
            rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "validation_failed", message: "Set element fails schema validation." });
            continue;
          }
          setOwnProp(states, op.state, {
            ...prev,
            items: prev.items.filter((v) => v !== removeVal),
          });
        } else {
          rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "validation_failed", message: "Unsupported set op." });
          continue;
        }
        break;
      }

      case "list": {
        const prev = current as ViewerListState;
        const max = spec.max ?? DEFAULT_MAX_COLLECTION_ITEMS;
        if (op.op.type === "append") {
          if (prev.items.length >= max) {
            rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "over_max", message: `List "${op.state}" reached max length ${max}.` });
            continue;
          }
          const validated = validateObjectValue(spec.item, op.op.item);
          if (!validated) {
            rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "validation_failed", message: "List item fails schema validation." });
            continue;
          }
          const id = op.provisionalItemId ?? `pending_${op.opId}`;
          let orderKey: string | undefined;
          if (spec.order) {
            const pos = resolveListInsertOrderKey(prev.items, op.op.afterId, op.op.beforeId);
            if (!pos.ok) {
              rejectedLocalOps.push({ opId: op.opId, state: op.state, code: pos.code, message: pos.message });
              continue;
            }
            orderKey = pos.orderKey;
          } else if (op.op.afterId !== undefined || op.op.beforeId !== undefined) {
            rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "validation_failed", message: "Anchors require order: true." });
            continue;
          }
          const newItem: StoredListItem = {
            id,
            value: validated,
            owner: viewerId,
            seq: prev.seq,
            updatedBy: viewerId,
            ...(orderKey !== undefined ? { orderKey } : {}),
          };
          const items = spec.order
            ? [...prev.items, newItem].sort((a, b) => compareOrderKeys(a.orderKey ?? "", b.orderKey ?? ""))
            : [...prev.items, newItem];
          setOwnProp(states, op.state, { ...prev, items });
        } else if (op.op.type === "update") {
          const targetId = op.op.id;
          if (!prev.items.some((it) => it.id === targetId)) {
            rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "not_found", message: `List item "${targetId}" not found.` });
            continue;
          }
          const validated = validateObjectValue(spec.item, op.op.item);
          if (!validated) {
            rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "validation_failed", message: "List item update fails schema validation." });
            continue;
          }
          setOwnProp(states, op.state, {
            ...prev,
            items: prev.items.map((it) =>
              it.id === targetId ? { ...it, value: validated, updatedBy: viewerId } : it,
            ),
          });
        } else if (op.op.type === "remove" && "id" in op.op) {
          const removeId = op.op.id;
          if (!prev.items.some((it) => it.id === removeId)) {
            rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "not_found", message: `List item "${removeId}" not found.` });
            continue;
          }
          setOwnProp(states, op.state, {
            ...prev,
            items: prev.items.filter((it) => it.id !== removeId),
          });
        } else if (op.op.type === "move") {
          if (!spec.order) {
            rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "validation_failed", message: "List does not enable ordering." });
            continue;
          }
          const moveId = op.op.id;
          if (!prev.items.some((it) => it.id === moveId)) {
            rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "not_found", message: `List item "${moveId}" not found.` });
            continue;
          }
          const pos = resolveListInsertOrderKey(prev.items, op.op.afterId, op.op.beforeId, moveId);
          if (!pos.ok) {
            rejectedLocalOps.push({ opId: op.opId, state: op.state, code: pos.code, message: pos.message });
            continue;
          }
          const items = prev.items
            .map((it) => (it.id === moveId ? { ...it, orderKey: pos.orderKey } : it))
            .sort((a, b) => compareOrderKeys(a.orderKey ?? "", b.orderKey ?? ""));
          setOwnProp(states, op.state, { ...prev, items });
        } else {
          rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "validation_failed", message: "Unsupported list op." });
          continue;
        }
        break;
      }

      case "counter": {
        const prev = current as ViewerCounterState;
        if (op.op.type !== "add" || !("delta" in op.op) || !isSafeInt(op.op.delta)) {
          rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "validation_failed", message: "Counter `add` requires a safe integer `delta`." });
          continue;
        }
        const nextVal = prev.value + op.op.delta;
        const effectiveMax = spec.max !== undefined ? Math.min(spec.max, MAX_SAFE_INT) : MAX_SAFE_INT;
        const effectiveMin = spec.min !== undefined ? Math.max(spec.min, MIN_SAFE_INT) : MIN_SAFE_INT;
        if (nextVal > effectiveMax) {
          rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "over_max", message: `Counter "${op.state}" would exceed max ${effectiveMax}.` });
          continue;
        }
        if (nextVal < effectiveMin) {
          rejectedLocalOps.push({ opId: op.opId, state: op.state, code: "under_min", message: `Counter "${op.state}" would drop below min ${effectiveMin}.` });
          continue;
        }
        setOwnProp(states, op.state, { ...prev, value: Object.is(nextVal, -0) ? 0 : nextVal });
        break;
      }
    }

    pendingStates.add(op.state);
    if (op.sourceNodeId) pendingNodeIds.add(op.sourceNodeId);
  }

  return {
    snapshot: {
      protocolVersion: PROTOCOL_VERSION,
      seq: confirmed.seq,
      lockedStates: confirmed.lockedStates,
      states,
    },
    pendingStates: asciiSort(pendingStates),
    pendingNodeIds: asciiSort(pendingNodeIds),
    pendingStageOps,
    rejectedLocalOps,
  };
}

function mapToOwnRecord(map: Map<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  const keys = Array.from(map.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const k of keys) {
    setOwnProp(out, k, map.get(k)!);
  }
  return out;
}
