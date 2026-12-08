import {
  DEFAULT_MAX_COLLECTION_ITEMS,
  IDENTIFIER_PATTERN,
  MAX_SAFE_INT,
  MIN_SAFE_INT,
  PROTOCOL_VERSION,
} from "./constants.js";
import type { SproutOpRejectCode } from "./constants.js";
import {
  applyOrderedListPlacement,
  canWrite,
  hasOnlyAllowedKeys,
  validateRequestEnvelope,
} from "./reducer.js";
import type { EnvelopeValidationResult } from "./reducer.js";
import type {
  ActorIdentity,
  LocalPendingOp,
  SharedSchema,
  SharedStateSpec,
  StoredListItem,
  ViewerCounterState,
  ViewerFieldState,
  ViewerListState,
  ViewerPerUserState,
  ViewerSetState,
  ViewerSnapshot,
  ViewerStageState,
  ViewerStateValue,
} from "./types.js";
import {
  compareCodePoints,
  formatCanonicalPrimitive,
  hasForbiddenUnicode,
  isPlainObject,
  isSafeInt,
  isSafeRecordKey,
  isValidScalarValue,
  setOwnProp,
  validateObjectValue,
} from "./value.js";

const OP_KEYS_SET_VALUE: ReadonlySet<string> = new Set(["type", "value"]);
const OP_KEYS_CLEAR: ReadonlySet<string> = new Set(["type"]);
const OP_KEYS_LIST_APPEND: ReadonlySet<string> = new Set(["type", "item", "afterId", "beforeId"]);
const OP_KEYS_LIST_UPDATE: ReadonlySet<string> = new Set(["type", "id", "item"]);
const OP_KEYS_LIST_REMOVE: ReadonlySet<string> = new Set(["type", "id"]);
const OP_KEYS_LIST_MOVE: ReadonlySet<string> = new Set(["type", "id", "afterId", "beforeId"]);
const OP_KEYS_COUNTER_ADD: ReadonlySet<string> = new Set(["type", "delta"]);
const OP_KEYS_STAGE_ADVANCE: ReadonlySet<string> = new Set(["type", "to"]);

function isNonEmptyId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    !hasForbiddenUnicode(value)
  );
}

function isValidAnchor(value: unknown): value is string | null | undefined {
  if (value === undefined || value === null) return true;
  return isNonEmptyId(value);
}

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

function sortStrings(values: Iterable<string>): string[] {
  return Array.from(values).sort(compareCodePoints);
}

function mapToOwnRecord(map: Map<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of Array.from(map.keys()).sort(compareCodePoints)) {
    setOwnProp(out, k, map.get(k)!);
  }
  return out;
}

/**
 * Validates static op shape and value schema for ops targeting a `redacted: true` state,
 * without touching redacted placeholder data (so we never produce bogus values or false `not_found`).
 */
function validateStaticOpForRedactedState(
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
 * Deterministically overlays client-local pending operations onto the latest
 * server-confirmed `ViewerSnapshot`, applying the EXACT same envelope, lock,
 * permission (`write` / `itemWrite`), local `ifSeq` progression, value, bounds,
 * and deterministic ordered-list rebalance rules as `applySharedOp`.
 *
 * Special server-authoritative cases:
 * - `stage.advance` is NEVER applied optimistically (recorded in `pendingStageOps` only).
 * - Operations targeting `redacted: true` states NEVER mutate redacted placeholders or fail
 *   with false `not_found`/`over_max` (recorded in `pendingRedactedOps` to wait for server).
 * - The 64 KiB `snapshot_too_large` budget remains server-authoritative.
 * - Never throws on any input.
 */
export function projectOptimisticSnapshot(
  schema: SharedSchema,
  confirmed: ViewerSnapshot,
  pendingOps: readonly LocalPendingOp[],
  actor: ActorIdentity,
): OptimisticProjection {
  const safeSeq = isPlainObject(confirmed) && isSafeInt(confirmed.seq) ? confirmed.seq : 0;
  const safeLockedStates =
    isPlainObject(confirmed) && Array.isArray(confirmed.lockedStates)
      ? confirmed.lockedStates.filter((s): s is string => typeof s === "string")
      : [];
  const locked = new Set(safeLockedStates);

  const states: Record<string, ViewerStateValue> = {};
  if (isPlainObject(confirmed) && isPlainObject(confirmed.states)) {
    for (const [k, v] of Object.entries(confirmed.states)) {
      setOwnProp(states, k, v as ViewerStateValue);
    }
  }

  const pendingStates = new Set<string>();
  const pendingNodeIds = new Set<string>();
  const pendingStageOps: LocalPendingOp[] = [];
  const pendingRedactedOps: LocalPendingOp[] = [];
  const rejectedLocalOps: RejectedLocalOp[] = [];

  // Track local optimistic global seq progression (matching reducer's `nextSeq = snapshot.seq + 1`)
  // for `field` and `list` items so pipelined ops use server-accurate `ifSeq` and duplicate stale
  // `ifSeq` ops reject the second locally instead of letting both pass.
  let localGlobalSeq = safeSeq;
  const localFieldSeq = new Map<string, number>();
  const localItemSeq = new Map<string, number>();

  if (!isPlainObject(schema) || !Array.isArray(pendingOps) || !isPlainObject(actor)) {
    return {
      snapshot: {
        protocolVersion: PROTOCOL_VERSION,
        seq: safeSeq,
        lockedStates: safeLockedStates,
        states,
      },
      pendingStates: [],
      pendingNodeIds: [],
      pendingStageOps: [],
      pendingRedactedOps: [],
      rejectedLocalOps: [],
    };
  }

  // Execute immediate wire ops before local 5s `delayedRemove` ops so capacity (`max`) and
  // fractional-index anchors match actual server arrival order.
  const orderedOps: LocalPendingOp[] = [];
  const delayedOps: LocalPendingOp[] = [];
  for (const entry of pendingOps) {
    if (entry !== null && typeof entry === "object" && entry.delayedRemove === true) {
      delayedOps.push(entry);
    } else {
      orderedOps.push(entry);
    }
  }
  const replayOps = delayedOps.length > 0 ? [...orderedOps, ...delayedOps] : pendingOps;

  for (const rawOpEntry of replayOps) {
    const rawObj = isPlainObject(rawOpEntry) ? rawOpEntry : null;
    const safeOpId =
      rawObj && isNonEmptyId(rawObj.opId) ? rawObj.opId : "";
    const safeState =
      rawObj && typeof rawObj.state === "string" && IDENTIFIER_PATTERN.test(rawObj.state)
        ? rawObj.state
        : "";

    const env = validateRequestEnvelope(rawOpEntry, true);
    if (!env.ok) {
      rejectedLocalOps.push({
        opId: safeOpId,
        state: safeState,
        code: "validation_failed",
        message: env.message,
      });
      continue;
    }

    if (!Object.hasOwn(schema, env.state)) {
      rejectedLocalOps.push({
        opId: env.opId,
        state: env.state,
        code: "validation_failed",
        message: `Unknown shared state "${env.state}".`,
      });
      continue;
    }

    if (locked.has(env.state)) {
      rejectedLocalOps.push({
        opId: env.opId,
        state: env.state,
        code: "stage_locked",
        message: `State "${env.state}" is locked by the current stage.`,
      });
      continue;
    }

    const spec = schema[env.state]!;
    const current = Object.hasOwn(states, env.state) ? states[env.state] : undefined;
    if (!current || current.kind !== spec.kind) {
      rejectedLocalOps.push({
        opId: env.opId,
        state: env.state,
        code: "validation_failed",
        message: `Viewer snapshot state "${env.state}" does not match schema kind "${spec.kind}".`,
      });
      continue;
    }

    if (spec.kind === "stage") {
      if (
        env.opType !== "advance" ||
        !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_STAGE_ADVANCE) ||
        typeof env.rawOp.to !== "string" ||
        !IDENTIFIER_PATTERN.test(env.rawOp.to) ||
        !isSafeRecordKey(env.rawOp.to)
      ) {
        rejectedLocalOps.push({
          opId: env.opId,
          state: env.state,
          code: "validation_failed",
          message: 'Stage requires only `{ type: "advance", to }` with a valid stage identifier.',
        });
        continue;
      }
      const edge = `${(current as ViewerStageState).current}->${env.rawOp.to}`;
      if (!Object.hasOwn(spec.advance, edge)) {
        rejectedLocalOps.push({
          opId: env.opId,
          state: env.state,
          code: "validation_failed",
          message: `Stage transition "${edge}" is not declared.`,
        });
        continue;
      }
      if (!canWrite(spec.advance[edge]!, actor)) {
        rejectedLocalOps.push({
          opId: env.opId,
          state: env.state,
          code: "not_writer",
          message: `Actor is not permitted to advance stage "${env.state}" along "${edge}".`,
        });
        continue;
      }
      pendingStates.add(env.state);
      if (env.sourceNodeId) pendingNodeIds.add(env.sourceNodeId);
      pendingStageOps.push(rawOpEntry);
      localGlobalSeq += 1;
      continue;
    }

    if (!canWrite(spec.write, actor)) {
      rejectedLocalOps.push({
        opId: env.opId,
        state: env.state,
        code: "not_writer",
        message: `Actor is not permitted to write state "${env.state}".`,
      });
      continue;
    }

    // Never compute local optimistic values against `redacted: true` placeholder states;
    // validate static shape/schema and wait for the authoritative server response instead.
    if ("redacted" in current && current.redacted === true) {
      const staticErr = validateStaticOpForRedactedState(spec, env);
      if (staticErr !== null) {
        rejectedLocalOps.push({
          opId: env.opId,
          state: env.state,
          code: "validation_failed",
          message: staticErr,
        });
        continue;
      }
      pendingStates.add(env.state);
      if (env.sourceNodeId) pendingNodeIds.add(env.sourceNodeId);
      pendingRedactedOps.push(rawOpEntry);
      if (rawOpEntry.delayedRemove !== true) localGlobalSeq += 1;
      continue;
    }

    switch (spec.kind) {
      case "field": {
        const prev = current as ViewerFieldState;
        if (
          env.opType !== "set" ||
          !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_SET_VALUE) ||
          !Object.hasOwn(env.rawOp, "value")
        ) {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: "validation_failed",
            message: 'Field requires `{ type: "set", value }` with no extra keys.',
          });
          continue;
        }
        const effectiveSeq = localFieldSeq.get(env.state) ?? prev.seq;
        if (env.ifSeq !== undefined && env.ifSeq !== effectiveSeq) {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: "conflict",
            message: `Field "${env.state}" is at seq ${effectiveSeq} (expected ${env.ifSeq}).`,
          });
          continue;
        }
        const rawVal = env.rawOp.value;
        if (rawVal !== null && !isValidScalarValue(spec.value, rawVal)) {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: "validation_failed",
            message: "Field value fails schema validation.",
          });
          continue;
        }
        const val = typeof rawVal === "number" && Object.is(rawVal, -0) ? 0 : rawVal;
        localGlobalSeq += 1;
        localFieldSeq.set(env.state, localGlobalSeq);
        setOwnProp(states, env.state, { ...prev, value: val, updatedBy: actor.actorId });
        break;
      }

      case "perUser": {
        const prev = current as ViewerPerUserState;
        const prevMine = prev.mine;
        const countsMap = prev.counts ? new Map<string, number>(Object.entries(prev.counts)) : null;
        let nextTotal = prev.total;

        if (env.opType === "set") {
          if (
            !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_SET_VALUE) ||
            !Object.hasOwn(env.rawOp, "value") ||
            !isValidScalarValue(spec.value, env.rawOp.value)
          ) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "validation_failed",
              message: "perUser `set` fails schema validation.",
            });
            continue;
          }
          const nextVal =
            typeof env.rawOp.value === "number" && Object.is(env.rawOp.value, -0)
              ? 0
              : env.rawOp.value;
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
          let nextEntries = prev.entries;
          if (Array.isArray(prev.entries) && !spec.anonymous) {
            const filtered = prev.entries.filter((e) => e.userId !== actor.actorId);
            nextEntries = [
              { userId: actor.actorId, value: nextVal, seq: localGlobalSeq + 1 },
              ...filtered,
            ];
          }
          setOwnProp(states, env.state, {
            ...prev,
            mine: nextVal,
            total: nextTotal,
            ...(nextCounts !== undefined ? { counts: nextCounts } : {}),
            ...(nextEntries !== undefined ? { entries: nextEntries } : {}),
          });
        } else if (env.opType === "clear") {
          if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_CLEAR)) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "validation_failed",
              message: "perUser `clear` accepts no extra keys.",
            });
            continue;
          }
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
          let nextEntries = prev.entries;
          if (Array.isArray(prev.entries) && !spec.anonymous) {
            nextEntries = prev.entries.filter((e) => e.userId !== actor.actorId);
          }
          setOwnProp(states, env.state, {
            ...prev,
            mine: null,
            total: nextTotal,
            ...(nextCounts !== undefined ? { counts: nextCounts } : {}),
            ...(nextEntries !== undefined ? { entries: nextEntries } : {}),
          });
        } else {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: "validation_failed",
            message: "Unsupported perUser op.",
          });
          continue;
        }
        break;
      }

      case "set": {
        const prev = current as ViewerSetState;
        const max = spec.max ?? DEFAULT_MAX_COLLECTION_ITEMS;
        if (env.opType === "add") {
          if (
            !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_SET_VALUE) ||
            !Object.hasOwn(env.rawOp, "value") ||
            !isValidScalarValue(spec.value, env.rawOp.value)
          ) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "validation_failed",
              message: "Set `add` fails schema validation.",
            });
            continue;
          }
          const val =
            typeof env.rawOp.value === "number" && Object.is(env.rawOp.value, -0)
              ? 0
              : env.rawOp.value;
          if (!prev.items.includes(val)) {
            if (prev.items.length >= max) {
              rejectedLocalOps.push({
                opId: env.opId,
                state: env.state,
                code: "over_max",
                message: `Set "${env.state}" reached max size ${max}.`,
              });
              continue;
            }
            setOwnProp(states, env.state, { ...prev, items: [...prev.items, val] });
          }
        } else if (env.opType === "remove") {
          if (
            !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_SET_VALUE) ||
            !Object.hasOwn(env.rawOp, "value") ||
            !isValidScalarValue(spec.value, env.rawOp.value)
          ) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "validation_failed",
              message: "Set `remove` fails schema validation.",
            });
            continue;
          }
          const removeVal =
            typeof env.rawOp.value === "number" && Object.is(env.rawOp.value, -0)
              ? 0
              : env.rawOp.value;
          setOwnProp(states, env.state, {
            ...prev,
            items: prev.items.filter((v) => v !== removeVal),
          });
        } else {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: "validation_failed",
            message: "Unsupported set op.",
          });
          continue;
        }
        break;
      }

      case "list": {
        const prev = current as ViewerListState;
        const max = spec.max ?? DEFAULT_MAX_COLLECTION_ITEMS;
        if (env.opType === "append") {
          if (
            !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_APPEND) ||
            !isValidAnchor(env.rawOp.afterId) ||
            !isValidAnchor(env.rawOp.beforeId)
          ) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "validation_failed",
              message: "Invalid list `append` shape or anchor.",
            });
            continue;
          }
          if (prev.items.length >= max) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "over_max",
              message: `List "${env.state}" reached max length ${max}.`,
            });
            continue;
          }
          const validated = validateObjectValue(spec.item, env.rawOp.item);
          if (!validated) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "validation_failed",
              message: "List item fails schema validation.",
            });
            continue;
          }
          const id = env.provisionalItemId ?? `pending_${env.opId}`;
          if (prev.items.some((it) => it.id === id)) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "validation_failed",
              message: `Duplicate provisional list item id "${id}".`,
            });
            continue;
          }
          const afterId = env.rawOp.afterId;
          const beforeId = env.rawOp.beforeId;
          const nextItemSeq = localGlobalSeq + 1;

          if (spec.order) {
            const placed = applyOrderedListPlacement(
              prev.items,
              (orderKey): StoredListItem => ({
                id,
                value: validated,
                owner: actor.actorId,
                seq: nextItemSeq,
                updatedBy: actor.actorId,
                orderKey,
              }),
              afterId,
              beforeId,
            );
            if (!placed.ok) {
              rejectedLocalOps.push({
                opId: env.opId,
                state: env.state,
                code: placed.code,
                message: placed.message,
              });
              continue;
            }
            localItemSeq.set(`${env.state}\0${id}`, nextItemSeq);
            setOwnProp(states, env.state, { ...prev, items: placed.items });
          } else {
            if (afterId !== undefined || beforeId !== undefined) {
              rejectedLocalOps.push({
                opId: env.opId,
                state: env.state,
                code: "validation_failed",
                message: "Anchors require order: true.",
              });
              continue;
            }
            const newItem: StoredListItem = {
              id,
              value: validated,
              owner: actor.actorId,
              seq: nextItemSeq,
              updatedBy: actor.actorId,
            };
            localItemSeq.set(`${env.state}\0${id}`, nextItemSeq);
            setOwnProp(states, env.state, { ...prev, items: [...prev.items, newItem] });
          }
        } else if (env.opType === "update") {
          if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_UPDATE) || !isNonEmptyId(env.rawOp.id)) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "validation_failed",
              message: "Invalid list `update` shape.",
            });
            continue;
          }
          const targetId = env.rawOp.id;
          const existing = prev.items.find((it) => it.id === targetId);
          if (!existing) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "not_found",
              message: `List item "${targetId}" not found.`,
            });
            continue;
          }
          if (
            spec.itemWrite !== "writers" &&
            existing.owner !== actor.actorId &&
            !actor.isAuthor
          ) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "not_writer",
              message: "Only the item creator or message author can update this item.",
            });
            continue;
          }
          const itemSeqKey = `${env.state}\0${existing.id}`;
          const effectiveItemSeq = localItemSeq.get(itemSeqKey) ?? existing.seq;
          if (env.ifSeq !== undefined && env.ifSeq !== effectiveItemSeq) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "conflict",
              message: `List item "${existing.id}" is at seq ${effectiveItemSeq} (expected ${env.ifSeq}).`,
            });
            continue;
          }
          const validated = validateObjectValue(spec.item, env.rawOp.item);
          if (!validated) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "validation_failed",
              message: "List item update fails schema validation.",
            });
            continue;
          }
          localGlobalSeq += 1;
          localItemSeq.set(itemSeqKey, localGlobalSeq);
          setOwnProp(states, env.state, {
            ...prev,
            items: prev.items.map((it) =>
              it.id === targetId ? { ...it, value: validated, updatedBy: actor.actorId } : it,
            ),
          });
        } else if (env.opType === "remove") {
          if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_REMOVE) || !isNonEmptyId(env.rawOp.id)) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "validation_failed",
              message: "Invalid list `remove` shape.",
            });
            continue;
          }
          const removeId = env.rawOp.id;
          const existing = prev.items.find((it) => it.id === removeId);
          if (!existing) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "not_found",
              message: `List item "${removeId}" not found.`,
            });
            continue;
          }
          if (
            spec.itemWrite !== "writers" &&
            existing.owner !== actor.actorId &&
            !actor.isAuthor
          ) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "not_writer",
              message: "Only the item creator or message author can remove this item.",
            });
            continue;
          }
          setOwnProp(states, env.state, {
            ...prev,
            items: prev.items.filter((it) => it.id !== removeId),
          });
        } else if (env.opType === "move") {
          if (
            !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_MOVE) ||
            !isNonEmptyId(env.rawOp.id) ||
            !isValidAnchor(env.rawOp.afterId) ||
            !isValidAnchor(env.rawOp.beforeId)
          ) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "validation_failed",
              message: "Invalid list `move` shape or anchor.",
            });
            continue;
          }
          if (!spec.order) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "validation_failed",
              message: "List does not enable ordering.",
            });
            continue;
          }
          const moveId = env.rawOp.id;
          const existing = prev.items.find((it) => it.id === moveId);
          if (!existing) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: "not_found",
              message: `List item "${moveId}" not found.`,
            });
            continue;
          }
          // Issue #31: `list.move` updates ONLY `orderKey` (preserving content `seq` and `updatedBy`).
          const placed = applyOrderedListPlacement(
            prev.items,
            (orderKey): StoredListItem => ({
              ...existing,
              orderKey,
            }),
            env.rawOp.afterId,
            env.rawOp.beforeId,
            moveId,
          );
          if (!placed.ok) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: placed.code,
              message: placed.message,
            });
            continue;
          }
          localGlobalSeq += 1;
          setOwnProp(states, env.state, { ...prev, items: placed.items });
        } else {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: "validation_failed",
            message: "Unsupported list op.",
          });
          continue;
        }
        break;
      }

      case "counter": {
        const prev = current as ViewerCounterState;
        if (
          env.opType !== "add" ||
          !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_COUNTER_ADD) ||
          !isSafeInt(env.rawOp.delta)
        ) {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: "validation_failed",
            message: 'Counter `add` requires only `{ type: "add", delta: safeInt }`.',
          });
          continue;
        }
        if (!isSafeInt(prev.value)) {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: "validation_failed",
            message: "Corrupt counter snapshot value.",
          });
          continue;
        }
        const nextVal = prev.value + env.rawOp.delta;
        const effectiveMax = spec.max !== undefined ? Math.min(spec.max, MAX_SAFE_INT) : MAX_SAFE_INT;
        const effectiveMin = spec.min !== undefined ? Math.max(spec.min, MIN_SAFE_INT) : MIN_SAFE_INT;
        if (nextVal > effectiveMax) {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: "over_max",
            message: `Counter "${env.state}" would exceed max ${effectiveMax}.`,
          });
          continue;
        }
        if (nextVal < effectiveMin) {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: "under_min",
            message: `Counter "${env.state}" would drop below min ${effectiveMin}.`,
          });
          continue;
        }
        setOwnProp(states, env.state, { ...prev, value: Object.is(nextVal, -0) ? 0 : nextVal });
        break;
      }
    }

    if (
      spec.kind !== "field" &&
      !(spec.kind === "list" && (env.opType === "update" || env.opType === "move")) &&
      rawOpEntry.delayedRemove !== true
    ) {
      localGlobalSeq += 1;
    }
    pendingStates.add(env.state);
    if (env.sourceNodeId) pendingNodeIds.add(env.sourceNodeId);
  }

  return {
    snapshot: {
      protocolVersion: PROTOCOL_VERSION,
      seq: safeSeq,
      lockedStates: safeLockedStates,
      states,
    },
    pendingStates: sortStrings(pendingStates),
    pendingNodeIds: sortStrings(pendingNodeIds),
    pendingStageOps,
    pendingRedactedOps,
    rejectedLocalOps,
  };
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
