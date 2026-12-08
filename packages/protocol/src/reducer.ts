import {
  DEFAULT_MAX_COLLECTION_ITEMS,
  IDENTIFIER_PATTERN,
  MAX_ORDER_KEY_LENGTH,
  MAX_SAFE_INT,
  MAX_SNAPSHOT_BYTES,
  MIN_SAFE_INT,
  PROTOCOL_VERSION,
  SNAPSHOT_STAGE_HEADROOM_BYTES,
} from "./constants.js";
import {
  compareOrderKeys,
  generateOrderKey,
  generateSequentialOrderKeys,
  validateOrderKey,
} from "./fractionalIndex.js";
import {
  getLockedStates,
  isStatePermanentlyLocked,
  resolveAdvanceWakeState,
} from "./schema.js";
import type {
  ActorIdentity,
  ApplyOpResult,
  LocalPendingOp,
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
  WakeRule,
  WriteRule,
} from "./types.js";
import {
  canonicalJsonStringify,
  compareCodePoints,
  hasForbiddenUnicode,
  isPlainObject,
  isSafeInt,
  isSafeRecordKey,
  isValidScalarValue,
  setOwnProp,
  utf8ByteLength,
  validateObjectValue,
} from "./value.js";

const WIRE_REQUEST_KEYS: ReadonlySet<string> = new Set([
  "messageId",
  "state",
  "op",
  "opId",
  "ifSeq",
]);

const LOCAL_PENDING_OP_KEYS: ReadonlySet<string> = new Set([
  "messageId",
  "state",
  "op",
  "opId",
  "ifSeq",
  "sourceNodeId",
  "enqueuedAt",
  "delayedRemove",
  "provisionalItemId",
]);

const OP_KEYS_SET_VALUE: ReadonlySet<string> = new Set(["type", "value"]);
const OP_KEYS_CLEAR: ReadonlySet<string> = new Set(["type"]);
const OP_KEYS_LIST_APPEND: ReadonlySet<string> = new Set(["type", "item", "afterId", "beforeId"]);
const OP_KEYS_LIST_UPDATE: ReadonlySet<string> = new Set(["type", "id", "item"]);
const OP_KEYS_LIST_REMOVE: ReadonlySet<string> = new Set(["type", "id"]);
const OP_KEYS_LIST_MOVE: ReadonlySet<string> = new Set(["type", "id", "afterId", "beforeId"]);
const OP_KEYS_COUNTER_ADD: ReadonlySet<string> = new Set(["type", "delta"]);
const OP_KEYS_STAGE_ADVANCE: ReadonlySet<string> = new Set(["type", "to"]);

export function hasOnlyAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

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

export type EnvelopeValidationResult =
  | {
      readonly ok: true;
      readonly messageId: string;
      readonly state: string;
      readonly opId: string;
      readonly ifSeq: number | undefined;
      readonly rawOp: Record<string, unknown>;
      readonly opType: string;
      readonly sourceNodeId: string | undefined;
      readonly provisionalItemId: string | undefined;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

/**
 * Strictly validates the wire (or local pending) request envelope before any state lookup.
 * Prevents type-coercion attacks (e.g. `state: ["vote"]` bypassing `Set.has` stage locks),
 * null/missing `op` crashes, invalid `ifSeq`, and oversized unknown top-level fields.
 */
export function validateRequestEnvelope(
  raw: unknown,
  allowLocalFields: boolean,
): EnvelopeValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, message: "Operation request must be a plain object." };
  }
  const allowed = allowLocalFields ? LOCAL_PENDING_OP_KEYS : WIRE_REQUEST_KEYS;
  if (!hasOnlyAllowedKeys(raw, allowed)) {
    return { ok: false, message: "Operation request contains unknown properties." };
  }
  if (!isNonEmptyId(raw.messageId)) {
    return { ok: false, message: "`messageId` must be a valid non-empty string (<= 128 chars)." };
  }
  if (!isNonEmptyId(raw.opId)) {
    return { ok: false, message: "`opId` must be a valid non-empty string (<= 128 chars)." };
  }
  if (
    typeof raw.state !== "string" ||
    !IDENTIFIER_PATTERN.test(raw.state) ||
    !isSafeRecordKey(raw.state)
  ) {
    return { ok: false, message: "`state` must be a valid state identifier (<= 48 ASCII identifier chars)." };
  }
  if (raw.ifSeq !== undefined && (!isSafeInt(raw.ifSeq) || raw.ifSeq < 0)) {
    return { ok: false, message: "`ifSeq` must be a non-negative safe integer when provided." };
  }
  if (
    !isPlainObject(raw.op) ||
    typeof raw.op.type !== "string" ||
    raw.op.type.length === 0 ||
    raw.op.type.length > 32 ||
    hasForbiddenUnicode(raw.op.type)
  ) {
    return { ok: false, message: "`op` must be a plain object with a valid string `type`." };
  }
  if (allowLocalFields) {
    if (
      raw.sourceNodeId !== undefined &&
      (typeof raw.sourceNodeId !== "string" ||
        raw.sourceNodeId.length > 128 ||
        hasForbiddenUnicode(raw.sourceNodeId))
    ) {
      return { ok: false, message: "`sourceNodeId` must be a valid string when provided." };
    }
    if (raw.enqueuedAt !== undefined && (!isSafeInt(raw.enqueuedAt) || raw.enqueuedAt < 0)) {
      return { ok: false, message: "`enqueuedAt` must be a non-negative safe integer." };
    }
    if (raw.delayedRemove !== undefined && typeof raw.delayedRemove !== "boolean") {
      return { ok: false, message: "`delayedRemove` must be a boolean when provided." };
    }
    if (raw.delayedRemove === true && raw.op.type !== "remove") {
      return { ok: false, message: "`delayedRemove` may only be set on `list.remove` operations." };
    }
    if (raw.provisionalItemId !== undefined && !isNonEmptyId(raw.provisionalItemId)) {
      return { ok: false, message: "`provisionalItemId` must be a non-empty string when provided." };
    }
  }

  return {
    ok: true,
    messageId: raw.messageId,
    state: raw.state,
    opId: raw.opId,
    ifSeq: raw.ifSeq as number | undefined,
    rawOp: raw.op,
    opType: raw.op.type,
    sourceNodeId: allowLocalFields ? (raw.sourceNodeId as string | undefined) : undefined,
    provisionalItemId: allowLocalFields ? (raw.provisionalItemId as string | undefined) : undefined,
  };
}

/**
 * Strips all client-local fields (`sourceNodeId`, `enqueuedAt`, `delayedRemove`,
 * `provisionalItemId`) so only the canonical wire fields leave the client.
 */
export function toWireOp(local: LocalPendingOp): SharedOpRequest {
  return local.ifSeq !== undefined
    ? {
        messageId: local.messageId,
        state: local.state,
        op: local.op,
        opId: local.opId,
        ifSeq: local.ifSeq,
      }
    : {
        messageId: local.messageId,
        state: local.state,
        op: local.op,
        opId: local.opId,
      };
}

export function canWrite(rule: WriteRule, actor: ActorIdentity): boolean {
  if (rule === "author") return actor.isAuthor === true;
  if (rule === "channelMembers") return actor.isChannelMember === true;
  if (rule === "agent") return actor.isAgent === true && actor.isAuthor === true;
  return isPlainObject(rule) && Array.isArray(rule.users) && rule.users.includes(actor.actorId);
}

function matchWakeRules(
  schema: SharedSchema,
  wakeRules: readonly WakeRule[] | undefined,
  stateName: string,
  opType: string,
  advancedTo?: string,
): WakeRule[] {
  if (!Array.isArray(wakeRules) || wakeRules.length === 0) return [];
  const matched: WakeRule[] = [];
  for (const rule of wakeRules) {
    if (rule.on === "advance" && advancedTo !== undefined) {
      const targetStage = resolveAdvanceWakeState(schema, rule.state);
      if (targetStage !== stateName) continue;
      const targets = Array.isArray(rule.to) ? rule.to : [rule.to];
      if (targets.includes(advancedTo)) matched.push(rule);
    } else if (rule.on === "op") {
      if (rule.state !== stateName) continue;
      if (rule.op === undefined || rule.op === opType) matched.push(rule);
    }
  }
  return matched;
}

export type OrderedListPlacement =
  | {
      readonly ok: true;
      readonly items: readonly StoredListItem[];
      readonly rebalanced: boolean;
    }
  | {
      readonly ok: false;
      readonly code: "not_found" | "validation_failed";
      readonly message: string;
    };

/**
 * Deterministic ordered-list insertion/move with automatic key rebalancing.
 *
 * Concurrency & DoS-resistance invariants:
 * - Never throws on any input.
 * - Stale non-adjacent `(afterId, beforeId)` anchors use `(afterId, actualNextOf(afterId))`
 *   so keys NEVER collide with concurrently inserted intervening items.
 * - When a generated fractional key exceeds `MAX_ORDER_KEY_LENGTH` (128 ASCII chars) or
 *   hits fractional bounds overflow/underflow (e.g. repeated alternating moves by a malicious
 *   member), deterministically rebalances ALL items in the list to minimal sequential keys
 *   (`a0`, `a1`, `a2`, ...) while preserving sibling items' `seq`/`owner`/`updatedBy`.
 */
export function applyOrderedListPlacement(
  items: readonly StoredListItem[],
  buildTargetItem: (orderKey: string) => StoredListItem,
  afterId: string | null | undefined,
  beforeId: string | null | undefined,
  excludeId?: string,
): OrderedListPlacement {
  const others = (excludeId ? items.filter((item) => item.id !== excludeId) : items)
    .slice()
    .sort(
      (a, b) =>
        compareOrderKeys(a.orderKey ?? "", b.orderKey ?? "") || compareCodePoints(a.id, b.id),
    );

  let insertIndex = 0;
  let beforeKey: string | null = null;
  let afterKey: string | null = null;

  if (others.length === 0) {
    if (typeof afterId === "string" || typeof beforeId === "string") {
      return { ok: false, code: "not_found", message: "Anchor item not found." };
    }
    insertIndex = 0;
    beforeKey = null;
    afterKey = null;
  } else if (typeof afterId === "string" && typeof beforeId === "string") {
    const afterIdx = others.findIndex((it) => it.id === afterId);
    const beforeIdx = others.findIndex((it) => it.id === beforeId);
    if (afterIdx === -1 || beforeIdx === -1) {
      return { ok: false, code: "not_found", message: "Anchor item not found." };
    }
    if (afterIdx >= beforeIdx) {
      return {
        ok: false,
        code: "validation_failed",
        message: "Invalid anchor order: afterId must precede beforeId.",
      };
    }
    insertIndex = afterIdx + 1;
    beforeKey = others[afterIdx]!.orderKey ?? null;
    afterKey = others[afterIdx + 1]!.orderKey ?? null;
  } else if (typeof afterId === "string") {
    const idx = others.findIndex((it) => it.id === afterId);
    if (idx === -1) {
      return { ok: false, code: "not_found", message: `Item "${afterId}" not found.` };
    }
    insertIndex = idx + 1;
    beforeKey = others[idx]!.orderKey ?? null;
    afterKey = others[idx + 1]?.orderKey ?? null;
  } else if (typeof beforeId === "string") {
    const idx = others.findIndex((it) => it.id === beforeId);
    if (idx === -1) {
      return { ok: false, code: "not_found", message: `Item "${beforeId}" not found.` };
    }
    insertIndex = idx;
    beforeKey = others[idx - 1]?.orderKey ?? null;
    afterKey = others[idx]!.orderKey ?? null;
  } else if (afterId === null) {
    insertIndex = 0;
    beforeKey = null;
    afterKey = others[0]!.orderKey ?? null;
  } else {
    insertIndex = others.length;
    beforeKey = others[others.length - 1]!.orderKey ?? null;
    afterKey = null;
  }

  if (beforeKey !== null && !validateOrderKey(beforeKey)) {
    return { ok: false, code: "validation_failed", message: "Corrupt neighbor order key." };
  }
  if (afterKey !== null && !validateOrderKey(afterKey)) {
    return { ok: false, code: "validation_failed", message: "Corrupt neighbor order key." };
  }
  if (beforeKey !== null && afterKey !== null && beforeKey >= afterKey) {
    return { ok: false, code: "validation_failed", message: "Corrupt neighbor order bounds." };
  }

  let orderKey: string | null = null;
  try {
    const candidate = generateOrderKey(beforeKey, afterKey);
    if (candidate.length <= MAX_ORDER_KEY_LENGTH) {
      orderKey = candidate;
    }
  } catch {
    orderKey = null;
  }

  if (orderKey !== null) {
    const nextItems = [
      ...others.slice(0, insertIndex),
      buildTargetItem(orderKey),
      ...others.slice(insertIndex),
    ];
    return { ok: true, items: nextItems, rebalanced: false };
  }

  // Deterministic rebalance: compact all keys to `a0`, `a1`, ... without touching sibling seq/updatedBy.
  const ordered = [
    ...others.slice(0, insertIndex),
    buildTargetItem("a0"),
    ...others.slice(insertIndex),
  ];
  const freshKeys = generateSequentialOrderKeys(ordered.length);
  const rebalancedItems = ordered.map((it, idx) => ({
    ...it,
    orderKey: freshKeys[idx]!,
  }));
  return { ok: true, items: rebalancedItems, rebalanced: true };
}

function normalizeZero<T>(v: T): T {
  return (typeof v === "number" && Object.is(v, -0) ? 0 : v) as T;
}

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
      code: "validation_failed",
      message: "Invalid reducer schema, snapshot, or context arguments.",
    };
  }
  const safeTimestamp = normalizeZero(ctx.timestamp);

  const env = validateRequestEnvelope(request, false);
  if (!env.ok) {
    return { ok: false, code: "validation_failed", message: env.message };
  }

  if (!Object.hasOwn(schema, env.state)) {
    return {
      ok: false,
      code: "validation_failed",
      message: `Unknown shared state "${env.state}".`,
    };
  }

  const spec = schema[env.state]!;
  // Verify actor authorization before returning idempotent ok so unauthorized actors cannot
  // replay observed `opId`s from broadcasts.
  if (spec.kind !== "stage" && !canWrite(spec.write, ctx)) {
    return { ok: false, code: "not_writer", message: `Actor is not permitted to write "${env.state}".` };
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
      code: "stage_locked",
      message: `State "${env.state}" is locked by the current stage.`,
    };
  }

  const currentStored = Object.hasOwn(snapshot.states, env.state)
    ? snapshot.states[env.state]
    : undefined;
  if (!currentStored || currentStored.kind !== spec.kind) {
    return {
      ok: false,
      code: "validation_failed",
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
        return { ok: false, code: "not_writer", message: "Actor is not permitted to write this field." };
      }
      if (env.opType !== "set" || !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_SET_VALUE) || !Object.hasOwn(env.rawOp, "value")) {
        return { ok: false, code: "validation_failed", message: "Field requires `{ type: \"set\", value }` with no extra keys." };
      }
      const prev = currentStored as StoredFieldState;
      if (env.ifSeq !== undefined && env.ifSeq !== prev.seq) {
        return {
          ok: false,
          code: "conflict",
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
        return { ok: false, code: "validation_failed", message: "Field value fails schema validation." };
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
        return { ok: false, code: "not_writer", message: "Actor is not permitted to write this perUser state." };
      }
      anonymousTarget = spec.anonymous === true;
      const entryKey = anonymousTarget ? ctx.actorKey : ctx.actorId;
      if (!isNonEmptyId(entryKey) || !isSafeRecordKey(entryKey)) {
        return {
          ok: false,
          code: "validation_failed",
          message: "Anonymous perUser op requires a valid server-derived `actorKey`.",
        };
      }
      if (anonymousTarget && entryKey === ctx.actorId) {
        return {
          ok: false,
          code: "validation_failed",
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
          return { ok: false, code: "validation_failed", message: "perUser `set` requires only `{ type, value }`." };
        }
        if (!isValidScalarValue(spec.value, env.rawOp.value)) {
          return { ok: false, code: "validation_failed", message: "perUser value fails schema validation." };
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
          return { ok: false, code: "validation_failed", message: "perUser `clear` accepts no extra keys." };
        }
        cleanOp = { type: "clear" };
        delete entries[entryKey];
      } else {
        return { ok: false, code: "validation_failed", message: `Unsupported op "${env.opType}" for perUser.` };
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
        return { ok: false, code: "not_writer", message: "Actor is not permitted to modify this set." };
      }
      const prev = currentStored as StoredSetState;
      const max = spec.max ?? DEFAULT_MAX_COLLECTION_ITEMS;
      if (env.opType === "add") {
        if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_SET_VALUE) || !Object.hasOwn(env.rawOp, "value")) {
          return { ok: false, code: "validation_failed", message: "Set `add` requires only `{ type, value }`." };
        }
        if (!isValidScalarValue(spec.value, env.rawOp.value)) {
          return { ok: false, code: "validation_failed", message: "Set element fails schema validation." };
        }
        const val = normalizeZero(env.rawOp.value);
        cleanOp = { type: "add", value: val };
        if (prev.items.includes(val)) {
          nextStateValue = { kind: "set", items: [...prev.items], seq: nextSeq };
        } else {
          if (prev.items.length >= max) {
            return { ok: false, code: "over_max", message: `Set "${env.state}" reached max size ${max}.` };
          }
          nextStateValue = { kind: "set", items: [...prev.items, val], seq: nextSeq };
        }
      } else if (env.opType === "remove") {
        if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_SET_VALUE) || !Object.hasOwn(env.rawOp, "value")) {
          return { ok: false, code: "validation_failed", message: "Set `remove` requires only `{ type, value }`." };
        }
        if (!isValidScalarValue(spec.value, env.rawOp.value)) {
          return { ok: false, code: "validation_failed", message: "Set element fails schema validation." };
        }
        const removeVal = normalizeZero(env.rawOp.value);
        cleanOp = { type: "remove", value: removeVal };
        nextStateValue = {
          kind: "set",
          items: prev.items.filter((item) => item !== removeVal),
          seq: nextSeq,
        };
      } else {
        return { ok: false, code: "validation_failed", message: `Unsupported op "${env.opType}" for set.` };
      }
      break;
    }

    case "list": {
      if (!canWrite(spec.write, ctx)) {
        return { ok: false, code: "not_writer", message: "Actor is not permitted to modify this list." };
      }
      const prev = currentStored as StoredListState;
      const max = spec.max ?? DEFAULT_MAX_COLLECTION_ITEMS;

      if (env.opType === "append") {
        if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_APPEND)) {
          return { ok: false, code: "validation_failed", message: "List `append` contains unknown keys." };
        }
        if (!isValidAnchor(env.rawOp.afterId) || !isValidAnchor(env.rawOp.beforeId)) {
          return { ok: false, code: "validation_failed", message: "List anchor `afterId`/`beforeId` must be a non-empty string or null." };
        }
        const afterId = env.rawOp.afterId;
        const beforeId = env.rawOp.beforeId;

        if (prev.items.length >= max) {
          return { ok: false, code: "over_max", message: `List "${env.state}" reached max length ${max}.` };
        }
        const validatedItem = validateObjectValue(spec.item, env.rawOp.item);
        if (!validatedItem) {
          return { ok: false, code: "validation_failed", message: "List item fails schema validation." };
        }
        const itemId = ctx.generatedItemId ?? `item_${nextSeq}`;
        if (!isNonEmptyId(itemId) || prev.items.some((it) => it.id === itemId)) {
          return { ok: false, code: "validation_failed", message: "Invalid or duplicate `generatedItemId`." };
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
              code: "validation_failed",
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
          return { ok: false, code: "validation_failed", message: "List `update` requires only `{ type, id, item }`." };
        }
        const targetId = env.rawOp.id;
        const idx = prev.items.findIndex((it) => it.id === targetId);
        if (idx === -1) {
          return { ok: false, code: "not_found", message: `List item "${targetId}" not found.` };
        }
        const existing = prev.items[idx]!;
        if (
          spec.itemWrite !== "writers" &&
          existing.owner !== ctx.actorId &&
          !ctx.isAuthor
        ) {
          return {
            ok: false,
            code: "not_writer",
            message: "Only the item creator or message author can update this item.",
          };
        }
        if (env.ifSeq !== undefined && env.ifSeq !== existing.seq) {
          return {
            ok: false,
            code: "conflict",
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
          return { ok: false, code: "validation_failed", message: "List item update fails schema validation." };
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
          return { ok: false, code: "validation_failed", message: "List `remove` requires only `{ type, id }`." };
        }
        const targetId = env.rawOp.id;
        const existing = prev.items.find((it) => it.id === targetId);
        if (!existing) {
          return { ok: false, code: "not_found", message: `List item "${targetId}" not found.` };
        }
        if (
          spec.itemWrite !== "writers" &&
          existing.owner !== ctx.actorId &&
          !ctx.isAuthor
        ) {
          return {
            ok: false,
            code: "not_writer",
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
          return { ok: false, code: "validation_failed", message: "List `move` requires `{ type, id, afterId?, beforeId? }`." };
        }
        if (!isValidAnchor(env.rawOp.afterId) || !isValidAnchor(env.rawOp.beforeId)) {
          return { ok: false, code: "validation_failed", message: "List anchor `afterId`/`beforeId` must be a non-empty string or null." };
        }
        if (!spec.order) {
          return { ok: false, code: "validation_failed", message: `List "${env.state}" does not enable ordering.` };
        }
        const targetId = env.rawOp.id;
        const existing = prev.items.find((it) => it.id === targetId);
        if (!existing) {
          return { ok: false, code: "not_found", message: `List item "${targetId}" not found.` };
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
        return { ok: false, code: "validation_failed", message: `Unsupported op "${env.opType}" for list.` };
      }
      break;
    }

    case "counter": {
      if (!canWrite(spec.write, ctx)) {
        return { ok: false, code: "not_writer", message: "Actor is not permitted to update this counter." };
      }
      if (
        env.opType !== "add" ||
        !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_COUNTER_ADD) ||
        !isSafeInt(env.rawOp.delta)
      ) {
        return { ok: false, code: "validation_failed", message: "Counter `add` requires only `{ type: \"add\", delta: safeInt }`." };
      }
      const delta = normalizeZero(env.rawOp.delta);
      const prev = currentStored as StoredCounterState;
      if (!isSafeInt(prev.value)) {
        return { ok: false, code: "validation_failed", message: "Corrupt counter snapshot value." };
      }
      const nextValue = prev.value + delta;
      const effectiveMax = spec.max !== undefined ? Math.min(spec.max, MAX_SAFE_INT) : MAX_SAFE_INT;
      const effectiveMin = spec.min !== undefined ? Math.max(spec.min, MIN_SAFE_INT) : MIN_SAFE_INT;
      if (nextValue > effectiveMax) {
        return { ok: false, code: "over_max", message: `Counter "${env.state}" would exceed max ${effectiveMax}.` };
      }
      if (nextValue < effectiveMin) {
        return { ok: false, code: "under_min", message: `Counter "${env.state}" would drop below min ${effectiveMin}.` };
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
          code: "validation_failed",
          message: 'Stage requires only `{ type: "advance", to }` with a valid stage identifier.',
        };
      }
      const prev = currentStored as StoredStageState;
      const to = env.rawOp.to;
      const edge = `${prev.current}->${to}`;
      if (!Object.hasOwn(spec.advance, edge)) {
        return {
          ok: false,
          code: "validation_failed",
          message: `Stage transition "${edge}" is not declared.`,
        };
      }
      const edgeRule = spec.advance[edge]!;
      if (!canWrite(edgeRule, ctx)) {
        return {
          ok: false,
          code: "not_writer",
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
      code: "snapshot_too_large",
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
