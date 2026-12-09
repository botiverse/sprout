import {
  DEFAULT_MAX_COLLECTION_ITEMS,
  IDENTIFIER_PATTERN,
  MAX_SAFE_INT,
  MIN_SAFE_INT,
  PROTOCOL_VERSION,
  SPROUT_OP_REJECT_CODE,
} from "../constants.js";
import { canWrite, validateRequestEnvelope } from "../reducer.js";
import {
  OP_KEYS_CLEAR,
  OP_KEYS_COUNTER_ADD,
  OP_KEYS_SET_VALUE,
  OP_KEYS_STAGE_ADVANCE,
  hasOnlyAllowedKeys,
  isNonEmptyId,
  mapToOwnRecord,
  sortStrings,
} from "../state/opKeys.js";
import type {
  ActorIdentity,
  LocalPendingOp,
  SharedSchema,
  ViewerCounterState,
  ViewerFieldState,
  ViewerListState,
  ViewerPerUserState,
  ViewerSetState,
  ViewerSnapshot,
  ViewerStageState,
  ViewerStateValue,
} from "../types.js";
import {
  formatCanonicalPrimitive,
  isPlainObject,
  isSafeInt,
  isSafeRecordKey,
  isValidScalarValue,
  setOwnProp,
} from "../value.js";
import { projectListOp } from "./projectListOp.js";
import { validateStaticOpForRedactedState } from './validateRedacted.js';
import type { OptimisticProjection, RejectedLocalOp } from './validateRedacted.js';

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
        code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
        message: env.message,
      });
      continue;
    }

    if (!Object.hasOwn(schema, env.state)) {
      rejectedLocalOps.push({
        opId: env.opId,
        state: env.state,
        code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
        message: `Unknown shared state "${env.state}".`,
      });
      continue;
    }

    if (locked.has(env.state)) {
      rejectedLocalOps.push({
        opId: env.opId,
        state: env.state,
        code: SPROUT_OP_REJECT_CODE.STAGE_LOCKED,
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
        code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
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
          code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
          message: 'Stage requires only `{ type: "advance", to }` with a valid stage identifier.',
        });
        continue;
      }
      const edge = `${(current as ViewerStageState).current}->${env.rawOp.to}`;
      if (!Object.hasOwn(spec.advance, edge)) {
        rejectedLocalOps.push({
          opId: env.opId,
          state: env.state,
          code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
          message: `Stage transition "${edge}" is not declared.`,
        });
        continue;
      }
      if (!canWrite(spec.advance[edge]!, actor)) {
        rejectedLocalOps.push({
          opId: env.opId,
          state: env.state,
          code: SPROUT_OP_REJECT_CODE.NOT_WRITER,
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
        code: SPROUT_OP_REJECT_CODE.NOT_WRITER,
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
          code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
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
            code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
            message: 'Field requires `{ type: "set", value }` with no extra keys.',
          });
          continue;
        }
        const effectiveSeq = localFieldSeq.get(env.state) ?? prev.seq;
        if (env.ifSeq !== undefined && env.ifSeq !== effectiveSeq) {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: SPROUT_OP_REJECT_CODE.CONFLICT,
            message: `Field "${env.state}" is at seq ${effectiveSeq} (expected ${env.ifSeq}).`,
          });
          continue;
        }
        const rawVal = env.rawOp.value;
        if (rawVal !== null && !isValidScalarValue(spec.value, rawVal)) {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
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
              code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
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
              code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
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
            code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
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
              code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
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
                code: SPROUT_OP_REJECT_CODE.OVER_MAX,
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
              code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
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
            code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
            message: "Unsupported set op.",
          });
          continue;
        }
        break;
      }

      case "list": {
        const listCtx = {
          spec,
          env,
          rawOpEntry,
          actor,
          current: current as ViewerListState,
          states,
          rejectedLocalOps,
          localItemSeq,
          localGlobalSeq,
        };
        const accepted = projectListOp(listCtx);
        localGlobalSeq = listCtx.localGlobalSeq;
        if (!accepted) continue;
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
            code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
            message: 'Counter `add` requires only `{ type: "add", delta: safeInt }`.',
          });
          continue;
        }
        if (!isSafeInt(prev.value)) {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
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
            code: SPROUT_OP_REJECT_CODE.OVER_MAX,
            message: `Counter "${env.state}" would exceed max ${effectiveMax}.`,
          });
          continue;
        }
        if (nextVal < effectiveMin) {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: SPROUT_OP_REJECT_CODE.UNDER_MIN,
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
