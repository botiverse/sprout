import {
  DEFAULT_MAX_COLLECTION_ITEMS,
  IDENTIFIER_PATTERN,
  MAX_SAFE_INT,
  MAX_SNAPSHOT_BYTES,
  MIN_SAFE_INT,
  PROTOCOL_VERSION,
  SNAPSHOT_STAGE_HEADROOM_BYTES,
  SPROUT_OP_REJECT_CODE,
} from "../constants.js";
import { getLockedStates, isStatePermanentlyLocked } from "../schema.js";
import {
  OP_KEYS_CLEAR,
  OP_KEYS_COUNTER_ADD,
  OP_KEYS_LIST_APPEND,
  OP_KEYS_LIST_MOVE,
  OP_KEYS_LIST_REMOVE,
  OP_KEYS_LIST_UPDATE,
  OP_KEYS_SET_VALUE,
  OP_KEYS_STAGE_ADVANCE,
  hasOnlyAllowedKeys,
  isNonEmptyId,
  isValidAnchor,
  normalizeZero,
} from "../state/opKeys.js";
import type {
  ApplyOpResult,
  SharedOpAction,
  SharedOpContext,
  SharedOpRequest,
  SharedSchema,
  SharedSnapshot,
  StoredCounterState,
  StoredFieldState,
  StoredListItem,
  StoredListState,
  StoredPerUserEntry,
  StoredPerUserState,
  StoredSetState,
  StoredStageState,
  StoredStateValue,
} from "../types.js";
import {
  canonicalJsonStringify,
  isPlainObject,
  isSafeInt,
  isSafeRecordKey,
  isValidScalarValue,
  setOwnProp,
  utf8ByteLength,
  validateObjectValue,
} from "../value.js";
import { canWrite, matchWakeRules, validateRequestEnvelope } from "./envelope.js";
import { applyOrderedListPlacement } from "./ordering.js";

/**
 * Pure, deterministic, never-throwing authoritative reducer for Sprout V2 shared state.
 *
 * Validation order is fixed across all implementations (Web, Server, Android, iOS):
 * 0. Strict wire request envelope validation (`state`, `opId`, `messageId`, `ifSeq`, `op` shape)
 * 1. `opId` idempotency check
 * 2. State existence
 * 3. Stage lock check (`stage_locked`)
 * 4. Permission check (`not_writer`)
 * 5. Kind-specific op-key whitelist, value/bounds, item existence/ownership, `ifSeq` `conflict`,
 *    and deterministic ordered-list placement (with automatic rebalance if key length > 128)
 * 6. Canonical UTF-8 snapshot byte-budget check (`snapshot_too_large` <= 64 KiB)
 */
export function applySharedOp(
  schema: SharedSchema,
  snapshot: SharedSnapshot,
  request: SharedOpRequest,
  ctx: SharedOpContext,
): ApplyOpResult {
  if (
    !isPlainObject(schema) ||
    !isPlainObject(snapshot) ||
    !isPlainObject(snapshot.states) ||
    !isSafeInt(snapshot.seq) ||
    snapshot.seq < 0 ||
    snapshot.seq >= MAX_SAFE_INT ||
    !isPlainObject(ctx) ||
    !isNonEmptyId(ctx.actorId) ||
    !isSafeInt(ctx.timestamp) ||
    ctx.timestamp < 0
  ) {
    return {
      ok: false,
      code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
      message: "Invalid reducer schema, snapshot, or context arguments.",
    };
  }
  const safeTimestamp = normalizeZero(ctx.timestamp);

  const env = validateRequestEnvelope(request, false);
  if (!env.ok) {
    return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: env.message };
  }

  if (!Object.hasOwn(schema, env.state)) {
    return {
      ok: false,
      code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
      message: `Unknown shared state "${env.state}".`,
    };
  }

  const spec = schema[env.state]!;
  // Verify actor authorization before returning idempotent ok so unauthorized actors cannot
  // replay observed `opId`s from broadcasts.
  if (spec.kind !== "stage" && !canWrite(spec.write, ctx)) {
    return { ok: false, code: SPROUT_OP_REJECT_CODE.NOT_WRITER, message: `Actor is not permitted to write "${env.state}".` };
  }
  if (ctx.seenOpIds?.has(env.opId)) {
    return {
      ok: true,
      snapshot,
      seq: normalizeZero(snapshot.seq),
      idempotent: true,
      newlyLockedStates: [],
      destroyAnonymousKeysFor: [],
      triggeredWakes: [],
    };
  }

  const prevLocked = new Set(getLockedStates(schema, snapshot));
  if (prevLocked.has(env.state)) {
    return {
      ok: false,
      code: SPROUT_OP_REJECT_CODE.STAGE_LOCKED,
      message: `State "${env.state}" is locked by the current stage.`,
    };
  }

  const currentStored = Object.hasOwn(snapshot.states, env.state)
    ? snapshot.states[env.state]
    : undefined;
  if (!currentStored || currentStored.kind !== spec.kind) {
    return {
      ok: false,
      code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
      message: `Snapshot state "${env.state}" does not match schema kind "${spec.kind}".`,
    };
  }

  const nextSeq = snapshot.seq + 1;
  let nextStateValue: StoredStateValue;
  let cleanOp: SharedOpAction;
  let advancedTo: string | undefined;
  let generatedItemId: string | undefined;
  let rebalanced = false;
  let anonymousTarget = false;

  switch (spec.kind) {
    case "field": {
      if (!canWrite(spec.write, ctx)) {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.NOT_WRITER, message: "Actor is not permitted to write this field." };
      }
      if (env.opType !== "set" || !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_SET_VALUE) || !Object.hasOwn(env.rawOp, "value")) {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "Field requires `{ type: \"set\", value }` with no extra keys." };
      }
      const prev = currentStored as StoredFieldState;
      if (env.ifSeq !== undefined && env.ifSeq !== prev.seq) {
        return {
          ok: false,
          code: SPROUT_OP_REJECT_CODE.CONFLICT,
          message: `Field "${env.state}" was modified at seq ${prev.seq} (expected ${env.ifSeq}).`,
          conflict: {
            currentSeq: prev.seq,
            currentValue: prev.value,
            updatedBy: prev.updatedBy,
          },
        };
      }
      const rawVal = env.rawOp.value;
      if (rawVal !== null && !isValidScalarValue(spec.value, rawVal)) {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "Field value fails schema validation." };
      }
      const cleanVal = rawVal === null ? null : normalizeZero(rawVal);
      cleanOp = { type: "set", value: cleanVal };
      nextStateValue = {
        kind: "field",
        value: cleanVal,
        seq: nextSeq,
        updatedBy: ctx.actorId,
      };
      break;
    }

    case "perUser": {
      if (!canWrite(spec.write, ctx)) {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.NOT_WRITER, message: "Actor is not permitted to write this perUser state." };
      }
      anonymousTarget = spec.anonymous === true;
      const entryKey = anonymousTarget ? ctx.actorKey : ctx.actorId;
      if (!isNonEmptyId(entryKey) || !isSafeRecordKey(entryKey)) {
        return {
          ok: false,
          code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
          message: "Anonymous perUser op requires a valid server-derived `actorKey`.",
        };
      }
      if (anonymousTarget && entryKey === ctx.actorId) {
        return {
          ok: false,
          code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
          message: "Anonymous `actorKey` must be a derived opaque key, never the raw `actorId`.",
        };
      }
      const prev = currentStored as StoredPerUserState;
      const entries: Record<string, StoredPerUserEntry> = {};
      for (const [k, v] of Object.entries(prev.entries)) {
        setOwnProp(entries, k, v);
      }

      if (env.opType === "set") {
        if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_SET_VALUE) || !Object.hasOwn(env.rawOp, "value")) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "perUser `set` requires only `{ type, value }`." };
        }
        if (!isValidScalarValue(spec.value, env.rawOp.value)) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "perUser value fails schema validation." };
        }
        const cleanVal = normalizeZero(env.rawOp.value);
        cleanOp = { type: "set", value: cleanVal };
        setOwnProp(entries, entryKey, {
          value: cleanVal,
          seq: nextSeq,
          updatedAt: anonymousTarget ? 0 : safeTimestamp,
        });
      } else if (env.opType === "clear") {
        if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_CLEAR)) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "perUser `clear` accepts no extra keys." };
        }
        cleanOp = { type: "clear" };
        delete entries[entryKey];
      } else {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: `Unsupported op "${env.opType}" for perUser.` };
      }

      nextStateValue = {
        kind: "perUser",
        entries,
        seq: nextSeq,
      };
      break;
    }

    case "set": {
      if (!canWrite(spec.write, ctx)) {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.NOT_WRITER, message: "Actor is not permitted to modify this set." };
      }
      const prev = currentStored as StoredSetState;
      const max = spec.max ?? DEFAULT_MAX_COLLECTION_ITEMS;
      if (env.opType === "add") {
        if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_SET_VALUE) || !Object.hasOwn(env.rawOp, "value")) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "Set `add` requires only `{ type, value }`." };
        }
        if (!isValidScalarValue(spec.value, env.rawOp.value)) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "Set element fails schema validation." };
        }
        const val = normalizeZero(env.rawOp.value);
        cleanOp = { type: "add", value: val };
        if (prev.items.includes(val)) {
          nextStateValue = { kind: "set", items: [...prev.items], seq: nextSeq };
        } else {
          if (prev.items.length >= max) {
            return { ok: false, code: SPROUT_OP_REJECT_CODE.OVER_MAX, message: `Set "${env.state}" reached max size ${max}.` };
          }
          nextStateValue = { kind: "set", items: [...prev.items, val], seq: nextSeq };
        }
      } else if (env.opType === "remove") {
        if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_SET_VALUE) || !Object.hasOwn(env.rawOp, "value")) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "Set `remove` requires only `{ type, value }`." };
        }
        if (!isValidScalarValue(spec.value, env.rawOp.value)) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "Set element fails schema validation." };
        }
        const removeVal = normalizeZero(env.rawOp.value);
        cleanOp = { type: "remove", value: removeVal };
        nextStateValue = {
          kind: "set",
          items: prev.items.filter((item) => item !== removeVal),
          seq: nextSeq,
        };
      } else {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: `Unsupported op "${env.opType}" for set.` };
      }
      break;
    }

    case "list": {
      if (!canWrite(spec.write, ctx)) {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.NOT_WRITER, message: "Actor is not permitted to modify this list." };
      }
      const prev = currentStored as StoredListState;
      const max = spec.max ?? DEFAULT_MAX_COLLECTION_ITEMS;

      if (env.opType === "append") {
        if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_APPEND)) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "List `append` contains unknown keys." };
        }
        if (!isValidAnchor(env.rawOp.afterId) || !isValidAnchor(env.rawOp.beforeId)) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "List anchor `afterId`/`beforeId` must be a non-empty string or null." };
        }
        const afterId = env.rawOp.afterId;
        const beforeId = env.rawOp.beforeId;

        if (prev.items.length >= max) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.OVER_MAX, message: `List "${env.state}" reached max length ${max}.` };
        }
        const validatedItem = validateObjectValue(spec.item, env.rawOp.item);
        if (!validatedItem) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "List item fails schema validation." };
        }
        const itemId = ctx.generatedItemId ?? `item_${nextSeq}`;
        if (!isNonEmptyId(itemId) || prev.items.some((it) => it.id === itemId)) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "Invalid or duplicate `generatedItemId`." };
        }
        generatedItemId = itemId;

        cleanOp = {
          type: "append",
          item: validatedItem,
          ...(afterId !== undefined ? { afterId } : {}),
          ...(beforeId !== undefined ? { beforeId } : {}),
        };

        if (spec.order) {
          const placed = applyOrderedListPlacement(
            prev.items,
            (orderKey): StoredListItem => ({
              id: itemId,
              value: validatedItem,
              owner: ctx.actorId,
              seq: nextSeq,
              updatedBy: ctx.actorId,
              orderKey,
            }),
            afterId,
            beforeId,
          );
          if (!placed.ok) {
            return { ok: false, code: placed.code, message: placed.message };
          }
          rebalanced = placed.rebalanced;
          nextStateValue = { kind: "list", items: placed.items, seq: nextSeq };
        } else {
          if (afterId !== undefined || beforeId !== undefined) {
            return {
              ok: false,
              code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
              message: `List "${env.state}" does not enable ordering; positional anchors are not allowed.`,
            };
          }
          const newItem: StoredListItem = {
            id: itemId,
            value: validatedItem,
            owner: ctx.actorId,
            seq: nextSeq,
            updatedBy: ctx.actorId,
          };
          nextStateValue = { kind: "list", items: [...prev.items, newItem], seq: nextSeq };
        }
      } else if (env.opType === "update") {
        if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_UPDATE) || !isNonEmptyId(env.rawOp.id)) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "List `update` requires only `{ type, id, item }`." };
        }
        const targetId = env.rawOp.id;
        const idx = prev.items.findIndex((it) => it.id === targetId);
        if (idx === -1) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.NOT_FOUND, message: `List item "${targetId}" not found.` };
        }
        const existing = prev.items[idx]!;
        if (
          spec.itemWrite !== "writers" &&
          existing.owner !== ctx.actorId &&
          !ctx.isAuthor
        ) {
          return {
            ok: false,
            code: SPROUT_OP_REJECT_CODE.NOT_WRITER,
            message: "Only the item creator or message author can update this item.",
          };
        }
        if (env.ifSeq !== undefined && env.ifSeq !== existing.seq) {
          return {
            ok: false,
            code: SPROUT_OP_REJECT_CODE.CONFLICT,
            message: `List item "${existing.id}" was modified at seq ${existing.seq} (expected ${env.ifSeq}).`,
            conflict: {
              currentSeq: existing.seq,
              currentValue: existing.value,
              updatedBy: existing.updatedBy,
            },
          };
        }
        const validatedItem = validateObjectValue(spec.item, env.rawOp.item);
        if (!validatedItem) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "List item update fails schema validation." };
        }
        cleanOp = { type: "update", id: targetId, item: validatedItem };
        const items = prev.items.slice();
        items[idx] = {
          ...existing,
          value: validatedItem,
          seq: nextSeq,
          updatedBy: ctx.actorId,
        };
        nextStateValue = { kind: "list", items, seq: nextSeq };
      } else if (env.opType === "remove") {
        if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_REMOVE) || !isNonEmptyId(env.rawOp.id)) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "List `remove` requires only `{ type, id }`." };
        }
        const targetId = env.rawOp.id;
        const existing = prev.items.find((it) => it.id === targetId);
        if (!existing) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.NOT_FOUND, message: `List item "${targetId}" not found.` };
        }
        if (
          spec.itemWrite !== "writers" &&
          existing.owner !== ctx.actorId &&
          !ctx.isAuthor
        ) {
          return {
            ok: false,
            code: SPROUT_OP_REJECT_CODE.NOT_WRITER,
            message: "Only the item creator or message author can remove this item.",
          };
        }
        cleanOp = { type: "remove", id: targetId };
        nextStateValue = {
          kind: "list",
          items: prev.items.filter((it) => it.id !== targetId),
          seq: nextSeq,
        };
      } else if (env.opType === "move") {
        if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_MOVE) || !isNonEmptyId(env.rawOp.id)) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "List `move` requires `{ type, id, afterId?, beforeId? }`." };
        }
        if (!isValidAnchor(env.rawOp.afterId) || !isValidAnchor(env.rawOp.beforeId)) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "List anchor `afterId`/`beforeId` must be a non-empty string or null." };
        }
        if (!spec.order) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: `List "${env.state}" does not enable ordering.` };
        }
        const targetId = env.rawOp.id;
        const existing = prev.items.find((it) => it.id === targetId);
        if (!existing) {
          return { ok: false, code: SPROUT_OP_REJECT_CODE.NOT_FOUND, message: `List item "${targetId}" not found.` };
        }
        const afterId = env.rawOp.afterId;
        const beforeId = env.rawOp.beforeId;
        // Issue #31: `list.move` updates ONLY `orderKey` (preserving content `seq` and `updatedBy`)
        // so collaborative drag-reordering never causes false `ifSeq` conflicts on item value edits.
        const placed = applyOrderedListPlacement(
          prev.items,
          (orderKey): StoredListItem => ({
            ...existing,
            orderKey,
          }),
          afterId,
          beforeId,
          existing.id,
        );
        if (!placed.ok) {
          return { ok: false, code: placed.code, message: placed.message };
        }
        rebalanced = placed.rebalanced;
        cleanOp = {
          type: "move",
          id: targetId,
          ...(afterId !== undefined ? { afterId } : {}),
          ...(beforeId !== undefined ? { beforeId } : {}),
        };
        nextStateValue = { kind: "list", items: placed.items, seq: nextSeq };
      } else {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: `Unsupported op "${env.opType}" for list.` };
      }
      break;
    }

    case "counter": {
      if (!canWrite(spec.write, ctx)) {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.NOT_WRITER, message: "Actor is not permitted to update this counter." };
      }
      if (
        env.opType !== "add" ||
        !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_COUNTER_ADD) ||
        !isSafeInt(env.rawOp.delta)
      ) {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "Counter `add` requires only `{ type: \"add\", delta: safeInt }`." };
      }
      const delta = normalizeZero(env.rawOp.delta);
      const prev = currentStored as StoredCounterState;
      if (!isSafeInt(prev.value)) {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "Corrupt counter snapshot value." };
      }
      const nextValue = prev.value + delta;
      const effectiveMax = spec.max !== undefined ? Math.min(spec.max, MAX_SAFE_INT) : MAX_SAFE_INT;
      const effectiveMin = spec.min !== undefined ? Math.max(spec.min, MIN_SAFE_INT) : MIN_SAFE_INT;
      if (nextValue > effectiveMax) {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.OVER_MAX, message: `Counter "${env.state}" would exceed max ${effectiveMax}.` };
      }
      if (nextValue < effectiveMin) {
        return { ok: false, code: SPROUT_OP_REJECT_CODE.UNDER_MIN, message: `Counter "${env.state}" would drop below min ${effectiveMin}.` };
      }
      cleanOp = { type: "add", delta };
      nextStateValue = { kind: "counter", value: normalizeZero(nextValue), seq: nextSeq };
      break;
    }

    case "stage": {
      if (
        env.opType !== "advance" ||
        !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_STAGE_ADVANCE) ||
        typeof env.rawOp.to !== "string" ||
        !IDENTIFIER_PATTERN.test(env.rawOp.to) ||
        !isSafeRecordKey(env.rawOp.to)
      ) {
        return {
          ok: false,
          code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
          message: 'Stage requires only `{ type: "advance", to }` with a valid stage identifier.',
        };
      }
      const prev = currentStored as StoredStageState;
      const to = env.rawOp.to;
      const edge = `${prev.current}->${to}`;
      if (!Object.hasOwn(spec.advance, edge)) {
        return {
          ok: false,
          code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
          message: `Stage transition "${edge}" is not declared.`,
        };
      }
      const edgeRule = spec.advance[edge]!;
      if (!canWrite(edgeRule, ctx)) {
        return {
          ok: false,
          code: SPROUT_OP_REJECT_CODE.NOT_WRITER,
          message: `Actor is not permitted to advance stage "${env.state}" along "${edge}".`,
        };
      }
      advancedTo = to;
      cleanOp = { type: "advance", to };
      nextStateValue = {
        kind: "stage",
        current: to,
        seq: nextSeq,
        updatedBy: ctx.actorId,
      };
      break;
    }
  }

  const nextStates: Record<string, StoredStateValue> = {};
  for (const [k, v] of Object.entries(snapshot.states)) {
    setOwnProp(nextStates, k, v);
  }
  setOwnProp(nextStates, env.state, nextStateValue);

  const nextSnapshot: SharedSnapshot = {
    protocolVersion: PROTOCOL_VERSION,
    seq: nextSeq,
    states: nextStates,
  };

  // Issue #30 / P0-7: Reserve headroom for `stage.advance` and size-reducing ops (`remove`, `clear`,
  // `field.set(null)`) so a full collection near 64 KiB can never deadlock closing/locking a Sprout.
  const isExemptFromGrowthCap =
    spec.kind === "stage" ||
    cleanOp.type === "remove" ||
    cleanOp.type === "clear" ||
    (cleanOp.type === "set" && cleanOp.value === null);
  const nextBytes = utf8ByteLength(canonicalJsonStringify(nextSnapshot));
  const byteCeiling = isExemptFromGrowthCap
    ? MAX_SNAPSHOT_BYTES + SNAPSHOT_STAGE_HEADROOM_BYTES
    : MAX_SNAPSHOT_BYTES;
  if (nextBytes > byteCeiling) {
    return {
      ok: false,
      code: SPROUT_OP_REJECT_CODE.SNAPSHOT_TOO_LARGE,
      message: `Canonical snapshot exceeds ${byteCeiling} bytes.`,
    };
  }

  const nextLocked = getLockedStates(schema, nextSnapshot);
  const newlyLockedStates = nextLocked.filter((k) => !prevLocked.has(k));
  const anonymityMode = ctx.anonymityMode ?? "hmac_until_lock";
  // P1-15: Only signal permanent HMAC key destruction when the state is permanently locked
  // (locked in the new stage AND every stage reachable from it; reversible locks preserve keys).
  const destroyAnonymousKeysFor =
    anonymityMode === "hmac_until_lock"
      ? nextLocked.filter((k) => {
          const target = Object.hasOwn(schema, k) ? schema[k] : undefined;
          return (
            target?.kind === "perUser" &&
            target.anonymous === true &&
            !isStatePermanentlyLocked(schema, snapshot, k) &&
            isStatePermanentlyLocked(schema, nextSnapshot, k)
          );
        })
      : [];

  const triggeredWakes = matchWakeRules(
    schema,
    ctx.wakeRules,
    env.state,
    cleanOp.type,
    advancedTo,
  );

  return {
    ok: true,
    snapshot: nextSnapshot,
    seq: nextSeq,
    idempotent: false,
    event: {
      seq: nextSeq,
      opId: env.opId,
      timestamp: anonymousTarget ? 0 : safeTimestamp,
      actorId: anonymousTarget ? null : ctx.actorId,
      state: env.state,
      op: cleanOp,
      ...(generatedItemId !== undefined ? { generatedItemId } : {}),
      ...(rebalanced ? { rebalanced: true } : {}),
    },
    newlyLockedStates,
    destroyAnonymousKeysFor,
    triggeredWakes,
    ...(rebalanced ? { rebalanced: true } : {}),
  };
}

