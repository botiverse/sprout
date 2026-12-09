
import type { SproutOpRejectCode } from '../constants.js';
import {
  OP_KEYS_COUNTER_ADD,
  OP_KEYS_LIST_APPEND,
  OP_KEYS_LIST_MOVE,
  OP_KEYS_LIST_REMOVE,
  OP_KEYS_LIST_UPDATE,
  OP_KEYS_SET_VALUE,
  hasOnlyAllowedKeys,
  isNonEmptyId,
  isValidAnchor,
} from "../state/opKeys.js";
import type {
  LocalPendingOp,
  SharedStateSpec,
  ViewerSnapshot,
} from "../types.js";
import type { EnvelopeValidationResult } from "../reducer.js";
import { isPlainObject, isSafeInt, isValidScalarValue, validateObjectValue } from "../value.js";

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
  /**
   * Operations targeting a `redacted: true` state that passed static shape/lock/permission checks
   * and wait for authoritative server confirmation without computing on redacted placeholders.
   */
  readonly pendingRedactedOps: readonly LocalPendingOp[];
  /** Pending ops rejected immediately by local schema/permission/ownership/ifSeq/lock validation. */
  readonly rejectedLocalOps: readonly RejectedLocalOp[];
}

/**
 * Validates static op shape and value schema for ops targeting a `redacted: true` state,
 * without touching redacted placeholder data (so we never produce bogus values or false `not_found`).
 */
export function validateStaticOpForRedactedState(
  spec: SharedStateSpec,
  env: Extract<EnvelopeValidationResult, { ok: true }>,
): string | null {
  switch (spec.kind) {
    case "field": {
      if (
        env.opType !== "set" ||
        !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_SET_VALUE) ||
        !Object.hasOwn(env.rawOp, "value")
      ) {
        return 'Field requires `{ type: "set", value }` with no extra keys.';
      }
      if (env.rawOp.value !== null && !isValidScalarValue(spec.value, env.rawOp.value)) {
        return "Field value fails schema validation.";
      }
      return null;
    }
    case "set": {
      if (
        (env.opType !== "add" && env.opType !== "remove") ||
        !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_SET_VALUE) ||
        !Object.hasOwn(env.rawOp, "value") ||
        !isValidScalarValue(spec.value, env.rawOp.value)
      ) {
        return "Set op fails schema validation.";
      }
      return null;
    }
    case "list": {
      if (env.opType === "append") {
        if (
          !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_APPEND) ||
          !isValidAnchor(env.rawOp.afterId) ||
          !isValidAnchor(env.rawOp.beforeId)
        ) {
          return "Invalid list `append` shape or anchor.";
        }
        if (!spec.order && (env.rawOp.afterId !== undefined || env.rawOp.beforeId !== undefined)) {
          return "Anchors require order: true.";
        }
        if (!validateObjectValue(spec.item, env.rawOp.item)) {
          return "List item fails schema validation.";
        }
        return null;
      }
      if (env.opType === "update") {
        if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_UPDATE) || !isNonEmptyId(env.rawOp.id)) {
          return "Invalid list `update` shape.";
        }
        if (!validateObjectValue(spec.item, env.rawOp.item)) {
          return "List item update fails schema validation.";
        }
        return null;
      }
      if (env.opType === "remove") {
        if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_REMOVE) || !isNonEmptyId(env.rawOp.id)) {
          return "Invalid list `remove` shape.";
        }
        return null;
      }
      if (env.opType === "move") {
        if (
          !spec.order ||
          !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_MOVE) ||
          !isNonEmptyId(env.rawOp.id) ||
          !isValidAnchor(env.rawOp.afterId) ||
          !isValidAnchor(env.rawOp.beforeId)
        ) {
          return "Invalid list `move` shape or ordering disabled.";
        }
        return null;
      }
      return "Unsupported list op.";
    }
    case "counter": {
      if (
        env.opType !== "add" ||
        !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_COUNTER_ADD) ||
        !isSafeInt(env.rawOp.delta)
      ) {
        return 'Counter `add` requires only `{ type: "add", delta: safeInt }`.';
      }
      return null;
    }
    default:
      return "Unsupported redacted op.";
  }
}

/**
 * Rewrites queued pending ops that reference a client-generated `provisionalItemId`
 * (from an in-flight `list.append`) to the server-assigned `serverItemId` once ACK arrives
 * (and optionally adjusts `ifSeq` on follow-up `update` ops to `ackSeq`).
 */
export function remapProvisionalItemId(
  pendingOps: readonly LocalPendingOp[],
  stateName: string,
  provisionalId: string,
  serverItemId: string,
  ackSeq?: number,
): LocalPendingOp[] {
  return pendingOps.map((entry) => {
    if (entry.state !== stateName || !isPlainObject(entry.op)) return entry;
    const op = entry.op;
    let changed = false;
    let nextOp: LocalPendingOp["op"] = op;
    let nextIfSeq = entry.ifSeq;

    if (op.type === "update" && op.id === provisionalId) {
      nextOp = { ...op, id: serverItemId };
      if (ackSeq !== undefined && entry.ifSeq !== undefined) {
        nextIfSeq = ackSeq;
      }
      changed = true;
    } else if (op.type === "remove" && "id" in op && op.id === provisionalId) {
      nextOp = { ...op, id: serverItemId };
      changed = true;
    } else if (op.type === "move") {
      const id = op.id === provisionalId ? serverItemId : op.id;
      const afterId = op.afterId === provisionalId ? serverItemId : op.afterId;
      const beforeId = op.beforeId === provisionalId ? serverItemId : op.beforeId;
      if (id !== op.id || afterId !== op.afterId || beforeId !== op.beforeId) {
        nextOp = { ...op, id, afterId, beforeId };
        changed = true;
      }
    } else if (op.type === "append") {
      const afterId = op.afterId === provisionalId ? serverItemId : op.afterId;
      const beforeId = op.beforeId === provisionalId ? serverItemId : op.beforeId;
      if (afterId !== op.afterId || beforeId !== op.beforeId) {
        nextOp = { ...op, afterId, beforeId };
        changed = true;
      }
    }

    if (!changed) return entry;
    return nextIfSeq !== undefined
      ? { ...entry, op: nextOp, ifSeq: nextIfSeq }
      : { ...entry, op: nextOp };
  });
}

